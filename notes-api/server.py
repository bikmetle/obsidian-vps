#!/usr/bin/env python3
"""Tiny API for the notes vault (stdlib only). Read-only for the web; only the courier MCP can change notes.

Sits behind nginx on https://<host>/notes/api/ and is the ONLY thing that writes to the vault.
Writes: create / update / move of .md notes, only for a scoped user (the courier MCP) and only inside WRITE_DIR
(Projects/courier). The main web user can not change anything, and there is no delete.
Login: a normal page (/notes/login) posts user + password to /notes/api/auth/login; on success a signed, HttpOnly session
cookie is set. Every other /notes/api/ route needs that cookie (nginx also uses /notes/api/auth/check as auth_request
for the static viewer and the raw files). Credentials live in a scrypt-hashed file outside git (see AUTH_FILE).
Design rules:
  * Never reachable without nginx: binds to localhost and requires the shared secret header nginx adds.
  * CSRF: mutations need a same-site Origin + a custom header (forces a CORS preflight cross-origin).
  * Optimistic concurrency: PUT needs If-Match: <sha256 of what the client loaded>
    (or If-None-Match: * to create). A stale version gets 409 and nothing is written.
  * Nothing is destroyed: overwritten files are first copied to the trash dir (outside the vault).
  * Paths are confined to the vault root: no '..', no dotfiles, no symlinks.

Share links: /notes/api/share(s) (need a session) create / list / revoke a random token for ONE file or ONE folder
(never the vault root). The public, read-only side is /s/<token> (small HTML page) and /s/<token>/raw (the file); a folder
share adds /s/<token>/list (its files, recursive) and /s/<token>/raw?path=<file inside the folder>. nginx exposes only /s/
without a session; the token is the only credential, so it is 256 random bits, revocable, and maps to exactly one path.
"""
import hashlib, hmac, html, http.server, json, os, re, secrets, shutil, stat, sys, threading, time, urllib.parse

ROOT = os.path.realpath(os.environ.get("NOTES_ROOT", "/notes"))
TRASH = os.environ.get("NOTES_TRASH", "/trash")
SECRET = os.environ.get("NOTES_API_SECRET", "")
ALLOWED_HOSTS = {h.strip().lower() for h in os.environ.get("NOTES_ALLOWED_HOSTS", "labhealth.pro").split(",") if h.strip()}
KEEP_VERSIONS = int(os.environ.get("NOTES_KEEP_VERSIONS", "30"))
MAX_TEXT = 20 * 1024 * 1024
WRITE_DIR = "Projects/courier"      # the only folder of the vault that can be changed
QUEUE = os.environ.get("NOTES_SYNC_QUEUE", "")  # spool dir read by the bridge; empty = bridge watches the folder itself
TMP_SUFFIX = ".websave.tmp"  # the sync bridge ignores this pattern
SHARES_FILE = os.environ.get("NOTES_SHARES_FILE", "/shares/shares.json")  # {token: {"path", "created"}}; outside the vault
TOKEN_RE = re.compile(r"[A-Za-z0-9_-]{43}")
AUTH_FILE = os.environ.get("NOTES_AUTH_FILE", "/auth/auth.json")  # {"user", "salt", "hash", "session_key"} from notes-api/authtool.py
SESSION_DAYS = int(os.environ.get("NOTES_SESSION_DAYS", "30"))
COOKIE = "notes_session"

IMAGE_EXT = {".png", ".jpg", ".jpeg", ".gif", ".webp", ".avif", ".bmp"}
IMAGE_MIME = {".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif",
              ".webp": "image/webp", ".avif": "image/avif", ".bmp": "image/bmp"}
SHARE_TEXT_EXT = {".md", ".txt"}          # what a share link can show: notes, plain text, drawings (*.excalidraw.md) and images (no bases / canvas)

LOCK = threading.Lock()


# ---------------------------------------------------------------- login / sessions
_auth_cache = {"mtime": None, "data": None}
_fails = {}                       # client ip -> [timestamps of recent failed logins]
_fails_all = []                   # same, all clients together (caps distributed guessing)
FAIL_WINDOW, FAIL_PER_IP, FAIL_TOTAL = 15 * 60, 5, 40
SCRYPT = dict(n=2 ** 14, r=8, p=1, maxmem=64 * 1024 * 1024, dklen=32)


def auth_config():
    """The parsed auth file, or None if it is missing / damaged (then nobody can log in and no session is valid)."""
    try:
        mtime = os.stat(AUTH_FILE).st_mtime_ns
        if _auth_cache["mtime"] != mtime:
            with open(AUTH_FILE) as f:
                d = json.load(f)
            for k in ("user", "salt", "hash", "session_key"):
                if not isinstance(d.get(k), str) or not d[k]:
                    raise ValueError("auth file: missing " + k)
            bytes.fromhex(d["salt"]); bytes.fromhex(d["hash"]); bytes.fromhex(d["session_key"])
            d["scoped"] = d.get("scoped") or []
            if not isinstance(d["scoped"], list):
                raise ValueError("auth file: scoped must be a list")
            for u in d["scoped"]:      # extra users limited to one folder of the vault (see Handler.need_scope)
                for k in ("id", "user", "salt", "hash", "scope"):
                    if not isinstance(u.get(k), str) or not u[k]:
                        raise ValueError("auth file: scoped user missing " + k)
                bytes.fromhex(u["salt"]); bytes.fromhex(u["hash"])
                if not re.fullmatch(r"[0-9a-f]{8}", u["id"]) or u["user"] == d["user"]:
                    raise ValueError("auth file: bad scoped user")
                split_rel(u["scope"])
            _auth_cache.update(mtime=mtime, data=d)
        return _auth_cache["data"]
    except (OSError, ValueError, json.JSONDecodeError) as e:
        sys.stderr.write("auth file unusable: %r\n" % (e,))
        return None


def password_hash(password, salt_hex):
    return hashlib.scrypt(password.encode("utf-8"), salt=bytes.fromhex(salt_hex), **SCRYPT).hex()


def session_mac(cfg, payload, user=None):
    # keyed with the random session key AND the password hash: changing the password logs every device out
    key = bytes.fromhex(cfg["session_key"]) + bytes.fromhex((user or cfg)["hash"])
    return hmac.new(key, payload.encode(), hashlib.sha256).hexdigest()


def session_make(cfg, now=None, user=None):
    """user: a scoped-user record from cfg["scoped"]; its id is part of the signed payload. None = the full-access user."""
    exp = int(now if now is not None else time.time()) + SESSION_DAYS * 86400
    payload = "%s.%d" % (secrets.token_hex(8), exp) + ("." + user["id"] if user else "")
    return payload + "." + session_mac(cfg, payload, user)


def session_principal(cookie_header, now=None):
    """None (no valid session), "full" (the main user) or the scope folder (str) of a scoped user."""
    cfg = auth_config()
    if not cfg or not cookie_header:
        return None
    for part in cookie_header.split(";"):
        name, _, value = part.strip().partition("=")
        if name != COOKIE:
            continue
        m = re.fullmatch(r"([0-9a-f]{16}\.(\d{1,12})(?:\.([0-9a-f]{8}))?)\.([0-9a-f]{64})", value)
        if not m or int(m.group(2)) <= (now if now is not None else time.time()):
            continue
        user = None
        if m.group(3):
            user = next((u for u in cfg["scoped"] if u["id"] == m.group(3)), None)
            if not user:
                continue
        if hmac.compare_digest(session_mac(cfg, m.group(1), user), m.group(4)):
            return user["scope"] if user else "full"
    return None


def session_valid(cookie_header, now=None):
    """Full-access session only. This is what nginx's auth_request asks (pages and /notes/files/), so scoped users never pass it."""
    return session_principal(cookie_header, now) == "full"


def login_throttled(ip, now):
    _fails_all[:] = [t for t in _fails_all if now - t < FAIL_WINDOW]
    mine = _fails[ip] = [t for t in _fails.get(ip, []) if now - t < FAIL_WINDOW]
    if not mine:
        _fails.pop(ip, None)
    return len(mine) >= FAIL_PER_IP or len(_fails_all) >= FAIL_TOTAL


def login_check(ip, user, password):
    """Verify credentials with throttling. Returns a new session cookie value or raises ApiError."""
    now = time.time()
    cfg = auth_config()
    if not cfg:
        raise ApiError(503, "login is not configured")
    with LOCK:
        if login_throttled(ip, now):
            raise ApiError(429, "Too many failed attempts. Try again in a few minutes.")
    # always do the (slow) hash and both comparisons, so timing says nothing about which part was wrong
    who = next((u for u in cfg["scoped"] if hmac.compare_digest(user.encode("utf-8"), u["user"].encode("utf-8"))), None)
    rec = who or cfg
    ok_pw = hmac.compare_digest(password_hash(password, rec["salt"]), rec["hash"])
    ok_user = who is not None or hmac.compare_digest(user.encode("utf-8"), cfg["user"].encode("utf-8"))
    if not (ok_pw and ok_user):
        with LOCK:
            _fails.setdefault(ip, []).append(now)
            _fails_all.append(now)
        time.sleep(0.5)
        raise ApiError(401, "Wrong username or password")
    with LOCK:
        _fails.pop(ip, None)
    return session_make(cfg, now, who)


def cookie_header(value, max_age):
    return "%s=%s; Path=/notes; Max-Age=%d; HttpOnly; Secure; SameSite=Lax" % (COOKIE, value, max_age)


class ApiError(Exception):
    def __init__(self, status, message, **extra):
        super().__init__(message)
        self.status, self.message, self.extra = status, message, extra


def split_rel(rel):
    """Validate a vault-relative path and return its parts."""
    if not isinstance(rel, str) or not rel or len(rel) > 1024 or "\x00" in rel or "\\" in rel or rel.startswith("/"):
        raise ApiError(400, "invalid path")
    parts = rel.split("/")
    if len(parts) > 30:
        raise ApiError(400, "path too deep")
    for p in parts:
        if p in ("", ".", "..") or p.startswith(".") or len(p.encode("utf-8")) > 255 or p.endswith(TMP_SUFFIX):
            raise ApiError(400, "invalid path component")
    return parts


def resolve(rel, must_exist=False):
    parts = split_rel(rel)
    cur = ROOT
    for i, p in enumerate(parts):
        cur = os.path.join(cur, p)
        try:
            st = os.lstat(cur)
        except FileNotFoundError:
            if must_exist:
                raise ApiError(404, "not found")
            continue
        if stat.S_ISLNK(st.st_mode):
            raise ApiError(400, "symlinks are not allowed")
    full = os.path.join(ROOT, *parts)
    if os.path.commonpath([os.path.realpath(os.path.dirname(full)), ROOT]) != ROOT:
        raise ApiError(400, "path escapes the vault")
    return full, parts


def ext_of(name):
    return os.path.splitext(name)[1].lower()


def sha256_file(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def stash(full, rel):
    """Copy a file into the trash (outside the vault) before it is overwritten; keeps the newest N versions."""
    dest_dir = os.path.join(TRASH, "versions", rel)
    os.makedirs(dest_dir, exist_ok=True)
    shutil.copy2(full, os.path.join(dest_dir, time.strftime("%Y%m%d-%H%M%S")))
    for name in sorted(os.listdir(dest_dir))[:-KEEP_VERSIONS]:
        try:
            os.remove(os.path.join(dest_dir, name))
        except OSError:
            pass


def ensure_parent_dirs(full):
    parent = os.path.dirname(full)
    if os.path.isdir(parent):
        return
    # create one level at a time so every new dir is verified to be inside ROOT
    rel_parent = os.path.relpath(parent, ROOT)
    cur = ROOT
    for p in rel_parent.split(os.sep):
        cur = os.path.join(cur, p)
        if not os.path.isdir(cur):
            if os.path.lexists(cur):
                raise ApiError(409, "a file is in the way: " + p)
            os.mkdir(cur, 0o755)


# ---------------------------------------------------------------- share links
def share_kind(name):
    """'markdown' | 'drawing' | 'text' | 'image' for files that may be shared, else None."""
    low = name.lower()
    if low.endswith(".excalidraw.md"):
        return "drawing"
    ext = ext_of(low)
    if ext == ".md":
        return "markdown"
    if ext == ".txt":
        return "text"
    return "image" if ext in IMAGE_EXT else None


def shares_load():
    try:
        with open(SHARES_FILE, encoding="utf-8") as f:
            data = json.load(f)
        return data if isinstance(data, dict) else {}
    except FileNotFoundError:
        return {}
    except (OSError, ValueError) as e:
        raise RuntimeError("shares file unreadable: %r" % (e,))   # fail closed: never treat a damaged file as "no shares"


def shares_save(data):
    os.makedirs(os.path.dirname(SHARES_FILE), exist_ok=True)
    tmp = SHARES_FILE + ".tmp"
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        json.dump(data, f, indent=1)
        f.flush()
        os.fsync(f.fileno())
    os.replace(tmp, SHARES_FILE)


def share_entry(token, rec):
    return {"token": token, "path": rec["path"], "created": rec["created"], "type": rec.get("type", "file")}


def op_share_create(rel):
    full, parts = resolve(rel, must_exist=True)
    is_dir = os.path.isdir(full)
    if not is_dir and not os.path.isfile(full):
        raise ApiError(404, "not a file or folder")
    if not is_dir and share_kind(parts[-1]) is None:
        raise ApiError(415, "this file type can not be shared (notes, drawings, .txt and images only)")
    path = "/".join(parts)
    data = shares_load()
    for token, rec in data.items():
        if rec.get("path") == path:                      # one link per file/folder; revoke it to get a new one
            return {**share_entry(token, rec), "existing": True}
    token = secrets.token_urlsafe(32)                    # 43 chars, 256 bits
    data[token] = {"path": path, "created": int(time.time())}
    if is_dir:
        data[token]["type"] = "folder"
    shares_save(data)
    return {**share_entry(token, data[token]), "existing": False}


def op_share_list():
    data = shares_load()
    out = []
    for token, rec in data.items():
        e = share_entry(token, rec)
        try:
            full, _ = resolve(rec["path"], must_exist=True)
            e["exists"] = os.path.isdir(full) if e["type"] == "folder" else os.path.isfile(full)
        except ApiError:
            e["exists"] = False
        out.append(e)
    out.sort(key=lambda e: e["created"], reverse=True)
    return {"shares": out}


def op_share_revoke(token):
    if not isinstance(token, str) or not TOKEN_RE.fullmatch(token):
        raise ApiError(400, "invalid token")
    data = shares_load()
    if token not in data:
        raise ApiError(404, "no such share")
    del data[token]
    shares_save(data)
    return {"revoked": token}


def shares_repath(src, dst):
    """A file was moved through the API: keep its share links pointing at it."""
    try:
        data = shares_load()
        changed = False
        for token in list(data):
            if data[token].get("path") == src:
                changed = True
                data[token]["path"] = dst
        if changed:
            shares_save(data)
    except (RuntimeError, OSError) as e:          # the file operation already happened; don't report it as failed
        sys.stderr.write("share bookkeeping failed (%s -> %s): %r\n" % (src, dst, e))


def share_record(token):
    rec = shares_load().get(token) if TOKEN_RE.fullmatch(token) else None
    if not rec:
        raise ApiError(404, "not found")
    return rec


def drawing_images(full):
    """Names of the images a drawing embeds: the '<fileId>: [[name]]' lines of its '## Embedded Files' section."""
    if os.path.getsize(full) > MAX_TEXT:
        return set()
    with open(full, encoding="utf-8", errors="replace") as f:
        text = f.read()
    sec = re.search(r"^## Embedded Files[ \t]*\n(.*?)(?=^## |^#+ Drawing|^%%|\Z)", text, re.M | re.S)
    if not sec:
        return set()
    names = (m.strip() for m in re.findall(r"^\w+:[ \t]*!?\[\[([^\]|#\n]+)", sec.group(1), re.M))
    return {n for n in names if ext_of(n.lower()) in IMAGE_EXT}


def find_image(name, drawing_dir):
    """An embedded image's [[name]] as the viewer resolves it: next to the drawing, from the vault root, then by file name.
    -> (full, parts) or ApiError 404. Dot entries and symlinks are never followed."""
    for rel in ([name] if "/" in name else ["/".join(drawing_dir + [name]), name]):
        try:
            full, parts = resolve(rel, must_exist=True)
            if os.path.isfile(full):
                return full, parts
        except ApiError:
            pass
    want = name.rsplit("/", 1)[-1].lower()
    for dirpath, dirnames, filenames in os.walk(ROOT):
        dirnames[:] = sorted(d for d in dirnames if not d.startswith(".") and not os.path.islink(os.path.join(dirpath, d)))
        for f in sorted(filenames):
            if f.lower() == want and not f.startswith("."):
                return resolve(os.path.relpath(os.path.join(dirpath, f), ROOT), must_exist=True)
    raise ApiError(404, "not found")


def share_lookup(token, sub=None):
    """(full path, parts, kind) of what the token opens, or ApiError 404 (same answer for unknown, revoked and vanished).
    File share: the file (sub is ignored, except for a drawing: there it names one of the images the drawing embeds, the
    only other files such a link opens). Folder share: kind 'folder' for the folder itself (sub None), else the file
    <folder>/<sub>; sub is validated like any vault path, so it can not leave the folder (no '..', dotfiles, symlinks)."""
    rec = share_record(token)
    try:
        if rec.get("type") != "folder":
            full, parts = resolve(rec["path"], must_exist=True)
            kind = share_kind(parts[-1])
            if kind is None or not os.path.isfile(full):
                raise ApiError(404, "not found")
            if kind == "drawing" and sub is not None:
                if sub not in drawing_images(full):
                    raise ApiError(404, "not found")
                full, parts = find_image(sub, parts[:-1])
                return full, parts, "image"
            return full, parts, kind
        base, base_parts = resolve(rec["path"], must_exist=True)
        if not os.path.isdir(base):
            raise ApiError(404, "not found")
        if sub is None:
            return base, base_parts, "folder"
        full, parts = resolve(rec["path"] + "/" + sub, must_exist=True)
        kind = share_kind(parts[-1])
        if kind is None or not os.path.isfile(full) or parts[:len(base_parts)] != base_parts:
            raise ApiError(404, "not found")
        return full, parts, kind
    except ApiError:
        raise ApiError(404, "not found")


SHARE_LIST_MAX = 5000


def share_list(token):
    """Shareable files below a shared folder (recursive): [{"path": relative, "kind": ...}], dot entries and symlinks skipped."""
    base, base_parts, _ = share_lookup(token)
    out, truncated = [], False

    def walk(dir_full, rel, depth):
        nonlocal truncated
        if depth > 20 or truncated:
            return
        try:
            entries = sorted(os.scandir(dir_full), key=lambda e: e.name.lower())
        except OSError:
            return
        for e in entries:
            if e.name.startswith(".") or e.name.endswith(TMP_SUFFIX) or e.is_symlink():
                continue
            r = rel + e.name
            if e.is_dir(follow_symlinks=False):
                walk(e.path, r + "/", depth + 1)
            elif e.is_file(follow_symlinks=False) and share_kind(e.name):
                if len(out) >= SHARE_LIST_MAX:
                    truncated = True
                    return
                out.append({"path": r, "kind": share_kind(e.name)})

    walk(base, "", 0)
    return {"name": base_parts[-1], "files": out, "truncated": truncated}


SHARE_PAGE = """<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow"><meta name="referrer" content="no-referrer">
<title>__TITLE__</title><link rel="stylesheet" href="/s-assets/share.css"></head>
<body data-kind="__KIND__"><main><h1 id="t">__TITLE__</h1><div id="layout"><nav id="files" hidden></nav><div id="content"><p id="crumb" class="muted" hidden></p><article id="doc"><p class="muted">Loading…</p></article></div></div>
<p class="foot muted">Shared read-only.</p></main>
<script src="/s-assets/marked.js"></script><script src="/s-assets/purify.js"></script><script src="/s-assets/share.js"></script>
</body></html>
"""

PAGE_CSP = ("default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; "
            "base-uri 'none'; form-action 'none'; frame-ancestors 'none'")
# Pages that can show a drawing: Excalidraw needs inline styles, its fonts and blob/data images. Still no inline or remote
# script, and no frames (embeddable elements in a drawing stay blank).
DRAWING_CSP = ("default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self' data:; "
               "img-src 'self' data: blob:; connect-src 'self' data: blob:; "
               "base-uri 'none'; form-action 'none'; frame-ancestors 'none'")


def op_get(rel):
    full, parts = resolve(rel, must_exist=True)
    if not os.path.isfile(full):
        raise ApiError(404, "not a file")
    if os.path.getsize(full) > 50 * 1024 * 1024:
        raise ApiError(413, "file too large")
    with open(full, "rb") as f:
        data = f.read()
    return data, hashlib.sha256(data).hexdigest()


def front_matter(full):
    """The raw YAML between the leading '---' lines of a note, '' if it has none, None if it is unreasonably long."""
    with open(full, "rb") as f:
        head = f.read(65536)
    m = re.match(rb"---[ \t]*\r?\n", head)
    if not m:
        return ""
    end = re.search(rb"\r?\n---[ \t]*(?:\r?\n|$)", head[m.end() - 1:])
    if not end:
        return None if len(head) >= 65536 else ""
    return head[m.end():m.end() - 1 + end.start()].decode("utf-8", "replace")


def op_index():
    """One request for everything the Bases view needs: every visible file with size, mtime and (md) front matter."""
    files = []
    for dirpath, dirnames, filenames in os.walk(ROOT, followlinks=False):
        dirnames[:] = sorted(d for d in dirnames if not d.startswith(".") and not os.path.islink(os.path.join(dirpath, d)))
        rel_dir = os.path.relpath(dirpath, ROOT)
        for name in sorted(filenames):
            if name.startswith(".") or name.endswith(TMP_SUFFIX):
                continue
            full = os.path.join(dirpath, name)
            if os.path.islink(full):
                continue
            try:
                st = os.stat(full)
            except OSError:
                continue
            rec = {"p": name if rel_dir == "." else rel_dir + "/" + name, "s": st.st_size, "m": int(st.st_mtime * 1000)}
            if name.lower().endswith(".md"):
                try:
                    fm = front_matter(full)
                except OSError:
                    fm = None
                rec["fm"] = fm
            files.append(rec)
    return {"files": files}


def enqueue(op, rel):
    """Tell the sync bridge that one file was saved (op "put") or removed (op "delete") through the API.
    The bridge does not watch the folder, so this is the only way a change reaches CouchDB / the devices."""
    if not QUEUE:
        return
    name = "%019d-%s" % (time.time_ns(), os.urandom(4).hex())
    tmp = os.path.join(QUEUE, name + ".tmp")
    try:
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump({"op": op, "path": rel}, f)
        os.replace(tmp, os.path.join(QUEUE, name + ".json"))
    except OSError as e:
        sys.stderr.write("sync queue write failed (%s %s): %r\n" % (op, rel, e))


def op_put(rel, data, if_match, if_none_match):
    full, parts = resolve(rel)
    if ext_of(parts[-1]) != ".md":
        raise ApiError(415, "only .md notes can be written")
    if len(data) > MAX_TEXT:
        raise ApiError(413, "too large")
    if not if_match and not if_none_match:
        raise ApiError(428, "If-Match or If-None-Match: * is required")
    exists = os.path.lexists(full)
    if exists and not os.path.isfile(full):
        raise ApiError(409, "not a regular file")
    if if_none_match:
        if exists:
            raise ApiError(409, "already exists", reason="exists", version=sha256_file(full))
    else:
        if not exists:
            raise ApiError(404, "not found", reason="missing")
        current = sha256_file(full)
        if current != if_match:
            raise ApiError(409, "file changed since you loaded it", reason="conflict", version=current)
    ensure_parent_dirs(full)
    if exists:
        stash(full, "/".join(parts))
    tmp = full + TMP_SUFFIX
    with open(tmp, "wb") as f:
        f.write(data)
        f.flush()
        os.fsync(f.fileno())
    os.chmod(tmp, 0o644)
    os.replace(tmp, full)
    enqueue("put", "/".join(parts))
    st = os.stat(full)
    return {"version": hashlib.sha256(data).hexdigest(), "size": st.st_size, "mtime": st.st_mtime}


def op_move(src_rel, dst_rel):
    src, sp = resolve(src_rel, must_exist=True)
    dst, dp = resolve(dst_rel)
    if not os.path.isfile(src):
        raise ApiError(404, "not a file")
    if os.path.lexists(dst):
        raise ApiError(409, "destination already exists")
    if ext_of(sp[-1]) != ".md" or ext_of(dp[-1]) != ".md":
        raise ApiError(415, "only .md notes can be moved")
    ensure_parent_dirs(dst)
    os.rename(src, dst)
    shares_repath("/".join(sp), "/".join(dp))
    enqueue("delete", "/".join(sp))
    enqueue("put", "/".join(dp))
    return {"moved": "/".join(dp)}


class Handler(http.server.BaseHTTPRequestHandler):
    server_version = "notes-api"
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):
        sys.stdout.write("%s %s\n" % (self.log_date_time_string(), fmt % args))
        sys.stdout.flush()

    # -- helpers ---------------------------------------------------------------------------------
    def send_json(self, status, obj, extra_headers=None):
        body = json.dumps(obj).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        for k, v in (extra_headers or {}).items():
            self.send_header(k, v)
        self.end_headers()
        self.wfile.write(body)

    def check_gate(self, mutating, session=True):
        if not SECRET or not hmac.compare_digest(self.headers.get("X-Notes-Secret", ""), SECRET):
            raise ApiError(403, "forbidden")
        host = (self.headers.get("Host") or "").split(":")[0].lower()
        if host not in ALLOWED_HOSTS:
            raise ApiError(403, "bad host")
        if self.headers.get("X-Requested-With") != "notes-viewer":
            raise ApiError(403, "missing X-Requested-With")
        if mutating:
            origin = self.headers.get("Origin", "")
            if urllib.parse.urlparse(origin).hostname not in ALLOWED_HOSTS or not origin.startswith("https://"):
                raise ApiError(403, "bad origin")
            if self.headers.get("Sec-Fetch-Site", "same-origin") not in ("same-origin", "none"):
                raise ApiError(403, "cross-site request")
        if session:
            self.principal = session_principal(self.headers.get("Cookie", ""))
            if not self.principal:
                raise ApiError(401, "login required")

    def need_scope(self, rel):
        """A scoped user may only touch files strictly inside its folder; the full user may touch everything."""
        if self.principal == "full":
            return
        parts = split_rel(rel)
        scope = split_rel(self.principal)
        if parts[:len(scope)] != scope or len(parts) <= len(scope):
            raise ApiError(403, "outside your folder")

    def need_writer(self, rel):
        """Changing a note: scoped users only (never the web login), inside both their folder and WRITE_DIR."""
        if self.principal == "full":
            raise ApiError(403, "the web login is read-only")
        self.need_scope(rel)
        parts, allowed = split_rel(rel), split_rel(WRITE_DIR)
        if parts[:len(allowed)] != allowed or len(parts) <= len(allowed):
            raise ApiError(403, "only %s can be changed" % WRITE_DIR)

    def need_full(self):
        if self.principal != "full":
            raise ApiError(403, "not allowed for this user")

    def client_ip(self):
        return (self.headers.get("X-Real-IP") or self.client_address[0])[:64]   # set by nginx; trusted after the secret check

    def check_public_gate(self):
        """Public share routes: still only reachable through nginx (secret) and the right host; no other checks."""
        if not SECRET or not hmac.compare_digest(self.headers.get("X-Notes-Secret", ""), SECRET):
            raise ApiError(403, "forbidden")
        if (self.headers.get("Host") or "").split(":")[0].lower() not in ALLOWED_HOSTS:
            raise ApiError(403, "bad host")

    def send_share(self, token, what, sub=None):
        """what: 'page' | 'raw' | 'list'. sub: file inside a shared folder (raw only)."""
        full, parts, kind = share_lookup(token, sub if what == "raw" else None)
        csp = "sandbox; default-src 'none'; img-src 'self' data:"
        if what == "list":
            if kind != "folder":
                raise ApiError(404, "not found")
            data, ctype = json.dumps(share_list(token)).encode(), "application/json"
        elif what == "raw":
            if kind == "folder":
                raise ApiError(404, "not found")
            if os.path.getsize(full) > 50 * 1024 * 1024:
                raise ApiError(413, "file too large")
            with open(full, "rb") as f:
                data = f.read()
            ctype = IMAGE_MIME[ext_of(parts[-1])] if kind == "image" else "text/plain; charset=utf-8"
        else:
            name = parts[-1]
            title = html.escape(name if kind in ("image", "folder") else re.sub(r"(\.excalidraw)?\.md$|\.txt$", "", name, flags=re.I))
            data = SHARE_PAGE.replace("__TITLE__", title).replace("__KIND__", kind).encode()
            ctype, csp = "text/html; charset=utf-8", DRAWING_CSP if kind in ("drawing", "folder") else PAGE_CSP
        self.send_response(200)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Content-Security-Policy", csp)
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("X-Robots-Tag", "noindex, nofollow")
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(data)

    def query_path(self):
        q = urllib.parse.parse_qs(urllib.parse.urlparse(self.path).query, keep_blank_values=True)
        vals = q.get("path", [])
        if len(vals) != 1:
            raise ApiError(400, "path required")
        return vals[0]

    def read_body(self, limit):
        try:
            n = int(self.headers.get("Content-Length", ""))
        except ValueError:
            raise ApiError(411, "Content-Length required")
        if n < 0 or n > limit:
            raise ApiError(413, "too large")
        data = self.rfile.read(n)
        if len(data) != n:
            raise ApiError(400, "short body")
        return data

    def dispatch(self, method):
        route = urllib.parse.urlparse(self.path).path
        try:
            pub = re.fullmatch(r"/s/([A-Za-z0-9_-]{43})(/raw|/list)?", route)
            if pub and method == "GET":
                self.check_public_gate()
                q = urllib.parse.parse_qs(urllib.parse.urlparse(self.path).query)
                sub = (q.get("path") or [None])[0]
                self.send_share(pub.group(1), (pub.group(2) or "page").lstrip("/"), sub)
                return
            if route == "/notes/api/auth/check" and method == "GET":          # nginx auth_request: 204 = logged in
                if not SECRET or not hmac.compare_digest(self.headers.get("X-Notes-Secret", ""), SECRET):
                    raise ApiError(403, "forbidden")
                if (self.headers.get("Host") or "").split(":")[0].lower() not in ALLOWED_HOSTS:
                    raise ApiError(403, "bad host")
                if not session_valid(self.headers.get("Cookie", "")):
                    raise ApiError(401, "login required")
                self.send_response(204)
                self.send_header("Cache-Control", "no-store")
                self.end_headers()
                return
            if route == "/notes/api/auth/login" and method == "POST":
                self.check_gate(mutating=True, session=False)
                body = json.loads(self.read_body(4096) or b"{}")
                user, password = body.get("user"), body.get("password")
                if not isinstance(user, str) or not isinstance(password, str) or len(user) > 256 or len(password) > 1024:
                    raise ApiError(400, "user and password required")
                value = login_check(self.client_ip(), user, password)
                self.send_json(200, {"ok": True}, {"Set-Cookie": cookie_header(value, SESSION_DAYS * 86400)})
                return
            if route == "/notes/api/auth/logout" and method == "POST":
                self.check_gate(mutating=True, session=False)
                self.send_json(200, {"ok": True}, {"Set-Cookie": cookie_header("", 0)})
                return
            self.check_gate(mutating=method != "GET")
            if route == "/notes/api/file" and method == "GET":
                self.need_scope(self.query_path())
                data, version = op_get(self.query_path())
                self.send_response(200)
                self.send_header("Content-Type", "application/octet-stream")
                self.send_header("Content-Length", str(len(data)))
                self.send_header("X-Version", version)
                self.send_header("Cache-Control", "no-store")
                self.end_headers()
                self.wfile.write(data)
            elif route == "/notes/api/index" and method == "GET":
                idx = op_index()
                if self.principal != "full":
                    pre = self.principal + "/"
                    idx["files"] = [f for f in idx["files"] if f["p"].startswith(pre)]
                self.send_json(200, idx)
            elif route == "/notes/api/file" and method == "PUT":
                rel = self.query_path()
                self.need_writer(rel)
                data = self.read_body(MAX_TEXT)
                with LOCK:
                    res = op_put(rel, data, self.headers.get("If-Match", "").strip('"'),
                                 self.headers.get("If-None-Match", "").strip() == "*")
                self.send_json(200, res)
            elif route == "/notes/api/shares" and method == "GET":
                self.need_full()
                self.send_json(200, op_share_list())
            elif route == "/notes/api/share" and method == "POST":
                self.need_full()
                body = json.loads(self.read_body(4096) or b"{}")
                with LOCK:
                    res = op_share_create(body.get("path"))
                self.send_json(200, res)
            elif route == "/notes/api/share" and method == "DELETE":
                self.need_full()
                q = urllib.parse.parse_qs(urllib.parse.urlparse(self.path).query)
                with LOCK:
                    res = op_share_revoke((q.get("token") or [""])[0])
                self.send_json(200, res)
            elif route == "/notes/api/move" and method == "POST":
                body = json.loads(self.read_body(4096) or b"{}")
                self.need_writer(body.get("from"))
                self.need_writer(body.get("to"))
                with LOCK:
                    res = op_move(body.get("from"), body.get("to"))
                self.send_json(200, res)
            else:
                raise ApiError(404, "no such endpoint")
        except ApiError as e:
            self.close_connection = True      # the request body may be unread; don't reuse the connection
            self.send_json(e.status, {"error": e.message, **e.extra}, {"Connection": "close"})
        except (json.JSONDecodeError, UnicodeError):
            self.send_json(400, {"error": "bad request"})
        except Exception as e:  # never leak internals
            sys.stderr.write("internal error: %r\n" % (e,))
            self.send_json(500, {"error": "internal error"})

    def do_GET(self): self.dispatch("GET")
    def do_PUT(self): self.dispatch("PUT")
    def do_DELETE(self): self.dispatch("DELETE")
    def do_POST(self): self.dispatch("POST")


def main():
    if not SECRET or len(SECRET) < 24:
        sys.exit("NOTES_API_SECRET must be set (>= 24 chars)")
    os.makedirs(TRASH, exist_ok=True)
    port = int(os.environ.get("PORT", "8091"))
    srv = http.server.ThreadingHTTPServer((os.environ.get("BIND", "0.0.0.0"), port), Handler)
    print("notes-api on :%d root=%s" % (port, ROOT), flush=True)
    srv.serve_forever()


if __name__ == "__main__":
    main()
