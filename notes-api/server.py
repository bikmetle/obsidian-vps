#!/usr/bin/env python3
"""Tiny write API for the notes vault (stdlib only).

Sits behind nginx basic auth on https://<host>/notes/api/ and is the ONLY thing that writes to the vault
from the web. Design rules:
  * Never reachable without nginx: binds to localhost and requires the shared secret header nginx adds.
  * CSRF: mutations need a same-site Origin + a custom header (forces a CORS preflight cross-origin).
  * Optimistic concurrency: PUT/DELETE need If-Match: <sha256 of what the client loaded>
    (or If-None-Match: * to create). A stale version gets 409 and nothing is written.
  * Nothing is destroyed: overwritten/deleted files are first copied to the trash dir (outside the vault).
  * Paths are confined to the vault root: no '..', no dotfiles, no symlinks.
"""
import hashlib, hmac, http.server, json, os, re, shutil, stat, sys, threading, time, urllib.parse

ROOT = os.path.realpath(os.environ.get("NOTES_ROOT", "/notes"))
TRASH = os.environ.get("NOTES_TRASH", "/trash")
SECRET = os.environ.get("NOTES_API_SECRET", "")
ALLOWED_HOSTS = {h.strip().lower() for h in os.environ.get("NOTES_ALLOWED_HOSTS", "labhealth.pro").split(",") if h.strip()}
KEEP_VERSIONS = int(os.environ.get("NOTES_KEEP_VERSIONS", "30"))
MAX_TEXT = 20 * 1024 * 1024
MAX_IMAGE = 15 * 1024 * 1024
QUEUE = os.environ.get("NOTES_SYNC_QUEUE", "")  # spool dir read by the bridge; empty = bridge watches the folder itself
TMP_SUFFIX = ".websave.tmp"  # the sync bridge ignores this pattern

TEXT_EXT = {".md", ".txt", ".canvas", ".base", ".excalidraw", ".excalidrawlib"}
IMAGE_EXT = {".png", ".jpg", ".jpeg", ".gif", ".webp", ".avif", ".bmp"}

LOCK = threading.Lock()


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


def stash(full, rel, kind):
    """Copy a file into the trash (outside the vault) before it is changed or removed."""
    ts = time.strftime("%Y%m%d-%H%M%S")
    if kind == "prev":
        dest_dir = os.path.join(TRASH, "versions", rel)
        dest = os.path.join(dest_dir, ts)
    else:
        dest_dir = os.path.join(TRASH, "deleted", ts, os.path.dirname(rel))
        dest = os.path.join(dest_dir, os.path.basename(rel))
    os.makedirs(dest_dir, exist_ok=True)
    shutil.copy2(full, dest)
    if kind == "prev":                       # keep only the newest N versions per file
        olds = sorted(os.listdir(dest_dir))
        for name in olds[:-KEEP_VERSIONS]:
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
    ext = ext_of(parts[-1])
    is_image = ext in IMAGE_EXT
    if ext not in TEXT_EXT and not is_image:
        raise ApiError(415, "file type not allowed: " + (ext or "(none)"))
    if len(data) > (MAX_IMAGE if is_image else MAX_TEXT):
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
    if is_image and exists:
        raise ApiError(409, "images are never overwritten")
    ensure_parent_dirs(full)
    if exists:
        stash(full, "/".join(parts), "prev")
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


def op_delete(rel, if_match):
    full, parts = resolve(rel, must_exist=True)
    if not os.path.isfile(full):
        raise ApiError(404, "not a file")
    if not if_match:
        raise ApiError(428, "If-Match is required")
    current = sha256_file(full)
    if current != if_match:
        raise ApiError(409, "file changed since you loaded it", reason="conflict", version=current)
    stash(full, "/".join(parts), "deleted")
    os.remove(full)
    enqueue("delete", "/".join(parts))
    return {"deleted": "/".join(parts)}


def op_move(src_rel, dst_rel):
    src, sp = resolve(src_rel, must_exist=True)
    dst, dp = resolve(dst_rel)
    if not os.path.isfile(src):
        raise ApiError(404, "not a file")
    if os.path.lexists(dst):
        raise ApiError(409, "destination already exists")
    if ext_of(sp[-1]) != ext_of(dp[-1]) and not dp[-1].lower().endswith(".excalidraw.md"):
        raise ApiError(400, "keep the same file extension")
    ensure_parent_dirs(dst)
    os.rename(src, dst)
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

    def check_gate(self, mutating):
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
            self.check_gate(mutating=method != "GET")
            if route == "/notes/api/file" and method == "GET":
                data, version = op_get(self.query_path())
                self.send_response(200)
                self.send_header("Content-Type", "application/octet-stream")
                self.send_header("Content-Length", str(len(data)))
                self.send_header("X-Version", version)
                self.send_header("Cache-Control", "no-store")
                self.end_headers()
                self.wfile.write(data)
            elif route == "/notes/api/index" and method == "GET":
                self.send_json(200, op_index())
            elif route == "/notes/api/file" and method == "PUT":
                rel = self.query_path()
                data = self.read_body(MAX_TEXT)
                with LOCK:
                    res = op_put(rel, data, self.headers.get("If-Match", "").strip('"'),
                                 self.headers.get("If-None-Match", "").strip() == "*")
                self.send_json(200, res)
            elif route == "/notes/api/file" and method == "DELETE":
                rel = self.query_path()
                with LOCK:
                    res = op_delete(rel, self.headers.get("If-Match", "").strip('"'))
                self.send_json(200, res)
            elif route == "/notes/api/move" and method == "POST":
                body = json.loads(self.read_body(4096) or b"{}")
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
