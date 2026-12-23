import hashlib, http.client, time, importlib.util, json, os, shutil, sys, tempfile, threading, unittest, http.server

TMP = tempfile.mkdtemp()
ROOT, TRASH = os.path.join(TMP, "vault"), os.path.join(TMP, "trash")
os.makedirs(ROOT)
SHARES = os.path.join(TMP, "shares", "shares.json")
os.environ.update(NOTES_SHARES_FILE=SHARES, NOTES_ROOT=ROOT, NOTES_TRASH=TRASH, NOTES_AUTH_FILE=os.path.join(TMP, "auth", "auth.json"), NOTES_API_SECRET="s" * 32, NOTES_ALLOWED_HOSTS="example.test", NOTES_KEEP_VERSIONS="3")
spec = importlib.util.spec_from_file_location("server", os.path.join(os.path.dirname(__file__), "..", "notes-api", "server.py"))
server = importlib.util.module_from_spec(spec); spec.loader.exec_module(server)

import secrets as _secrets


def write_auth(user="me", password="correct horse"):
    os.makedirs(os.path.dirname(server.AUTH_FILE), exist_ok=True)
    salt = _secrets.token_hex(16)
    with open(server.AUTH_FILE, "w") as f:
        json.dump({"user": user, "salt": salt, "hash": server.password_hash(password, salt), "session_key": _secrets.token_hex(32)}, f)
    os.utime(server.AUTH_FILE, ns=(time.time_ns(), time.time_ns()))   # mtime is the cache key


write_auth()
SESSION = server.session_make(server.auth_config())
H = {"Host": "example.test", "X-Notes-Secret": "s" * 32, "X-Requested-With": "notes-viewer", "Origin": "https://example.test",
     "Cookie": "notes_session=" + SESSION}
NO_SESSION = {k: v for k, v in H.items() if k != "Cookie"}
sha = lambda b: hashlib.sha256(b).hexdigest()


class T(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), server.Handler)
        cls.port = cls.srv.server_address[1]
        threading.Thread(target=cls.srv.serve_forever, daemon=True).start()

    @classmethod
    def tearDownClass(cls):
        cls.srv.shutdown(); shutil.rmtree(TMP, ignore_errors=True)

    def setUp(self):
        for n in os.listdir(ROOT):
            p = os.path.join(ROOT, n)
            shutil.rmtree(p) if os.path.isdir(p) and not os.path.islink(p) else os.remove(p)
        shutil.rmtree(TRASH, ignore_errors=True)
        shutil.rmtree(os.path.dirname(SHARES), ignore_errors=True)

    def req(self, method, url, body=None, headers=None, base=H):
        c = http.client.HTTPConnection("127.0.0.1", self.port)
        h = dict(base); h.update(headers or {})
        c.request(method, url, body=body, headers=h)
        r = c.getresponse(); data = r.read(); c.close()
        try: js = json.loads(data)
        except Exception: js = None
        return r.status, js, data, r

    def put(self, path, data, **hdr):
        q = "/notes/api/file?path=" + __import__("urllib.parse").parse.quote(path)
        return self.req("PUT", q, data, hdr)

    # -- happy path ------------------------------------------------------------------------------
    def test_create_read_update_delete_with_trash(self):
        s, js, *_ = self.put("a/b/Note.md", b"hello", **{"If-None-Match": "*"})
        self.assertEqual(s, 200); self.assertEqual(js["version"], sha(b"hello"))
        self.assertEqual(open(os.path.join(ROOT, "a/b/Note.md"), "rb").read(), b"hello")
        self.assertEqual(oct(os.stat(os.path.join(ROOT, "a/b/Note.md")).st_mode & 0o777), "0o644")
        s, _, data, r = self.req("GET", "/notes/api/file?path=a/b/Note.md")
        self.assertEqual((s, data, r.getheader("X-Version")), (200, b"hello", sha(b"hello")))
        s, js, *_ = self.put("a/b/Note.md", b"v2", **{"If-Match": sha(b"hello")})
        self.assertEqual(s, 200)
        versions = os.listdir(os.path.join(TRASH, "versions", "a/b/Note.md"))
        self.assertEqual(len(versions), 1)                       # previous version kept
        self.assertEqual(open(os.path.join(TRASH, "versions", "a/b/Note.md", versions[0]), "rb").read(), b"hello")
        s, js, *_ = self.req("DELETE", "/notes/api/file?path=a/b/Note.md", headers={"If-Match": sha(b"v2")})
        self.assertEqual(s, 200); self.assertFalse(os.path.exists(os.path.join(ROOT, "a/b/Note.md")))
        found = [os.path.join(d, f) for d, _, fs in os.walk(os.path.join(TRASH, "deleted")) for f in fs]
        self.assertEqual(len(found), 1); self.assertEqual(open(found[0], "rb").read(), b"v2")
        self.assertEqual([f for d, _, fs in os.walk(ROOT) for f in fs if "websave" in f], [])   # no temp leftovers

    def test_unicode_and_spaces(self):
        s, *_ = self.put("Заметки/мой файл 1.md", "привет".encode(), **{"If-None-Match": "*"})
        self.assertEqual(s, 200); self.assertTrue(os.path.exists(os.path.join(ROOT, "Заметки", "мой файл 1.md")))

    def test_move(self):
        self.put("x.md", b"1", **{"If-None-Match": "*"})
        s, *_ = self.req("POST", "/notes/api/move", json.dumps({"from": "x.md", "to": "dir/y.md"}).encode(), {"Content-Type": "application/json"})
        self.assertEqual(s, 200); self.assertTrue(os.path.exists(os.path.join(ROOT, "dir/y.md")))
        self.put("z.md", b"2", **{"If-None-Match": "*"})
        s, *_ = self.req("POST", "/notes/api/move", json.dumps({"from": "z.md", "to": "dir/y.md"}).encode())
        self.assertEqual(s, 409)                                 # never overwrites
        s, *_ = self.req("POST", "/notes/api/move", json.dumps({"from": "z.md", "to": "z.png"}).encode())
        self.assertEqual(s, 400)                                 # extension must not change

    def test_sync_queue(self):
        q = os.path.join(TMP, "queue"); os.makedirs(q)
        old, server.QUEUE = server.QUEUE, q
        read = lambda: [json.load(open(os.path.join(q, n))) for n in sorted(os.listdir(q))]
        try:
            self.put("n.md", b"1", **{"If-None-Match": "*"})
            self.put("n.md", b"2", **{"If-Match": sha(b"1")})
            self.put("n.md", b"3", **{"If-Match": sha(b"stale")})                      # rejected: nothing queued
            self.req("POST", "/notes/api/move", json.dumps({"from": "n.md", "to": "d/m.md"}).encode())
            self.req("DELETE", "/notes/api/file?path=d/m.md", headers={"If-Match": sha(b"2")})
            self.assertEqual(read(), [{"op": "put", "path": "n.md"}, {"op": "put", "path": "n.md"},
                                      {"op": "delete", "path": "n.md"}, {"op": "put", "path": "d/m.md"},
                                      {"op": "delete", "path": "d/m.md"}])
            self.assertFalse([n for n in os.listdir(q) if not n.endswith(".json")])   # no half-written entries
        finally:
            server.QUEUE = old; shutil.rmtree(q, ignore_errors=True)

    # -- concurrency -----------------------------------------------------------------------------
    def test_conflicts(self):
        self.put("c.md", b"one", **{"If-None-Match": "*"})
        s, js, *_ = self.put("c.md", b"mine", **{"If-Match": sha(b"stale")})
        self.assertEqual(s, 409); self.assertEqual(js["version"], sha(b"one"))
        self.assertEqual(open(os.path.join(ROOT, "c.md"), "rb").read(), b"one")   # untouched
        s, js, *_ = self.put("c.md", b"again", **{"If-None-Match": "*"})
        self.assertEqual(s, 409)                                 # create refuses to clobber
        self.assertEqual(self.put("c.md", b"x")[0], 428)          # a precondition is mandatory
        s, *_ = self.req("DELETE", "/notes/api/file?path=c.md", headers={"If-Match": sha(b"stale")})
        self.assertEqual(s, 409); self.assertTrue(os.path.exists(os.path.join(ROOT, "c.md")))
        self.assertEqual(self.put("nope.md", b"x", **{"If-Match": sha(b"x")})[0], 404)

    def test_version_pruning(self):
        cur = b"0"; self.put("p.md", cur, **{"If-None-Match": "*"})
        import time
        for i in range(1, 7):
            nxt = str(i).encode(); self.put("p.md", nxt, **{"If-Match": sha(cur)}); cur = nxt
            time.sleep(1.05)
        self.assertEqual(len(os.listdir(os.path.join(TRASH, "versions", "p.md"))), 3)   # KEEP_VERSIONS=3

    # -- path safety -----------------------------------------------------------------------------
    def test_path_attacks(self):
        bad = ["../x.md", "a/../../x.md", "/etc/passwd.md", ".hidden.md", "a/.git/x.md", "a//b.md", "a/./b.md", "a\\b.md",
               "", "x.md" + server.TMP_SUFFIX, "a\x00.md", "a/" + "d/" * 40 + "x.md", "n" * 300 + ".md"]
        for p in bad:
            s, *_ = self.put(p, b"x", **{"If-None-Match": "*"})
            self.assertIn(s, (400, 404), p)
        self.assertEqual(os.listdir(ROOT), [])
        os.makedirs(os.path.join(TMP, "outside"), exist_ok=True)
        os.symlink(os.path.join(TMP, "outside"), os.path.join(ROOT, "link"))
        s, *_ = self.put("link/evil.md", b"x", **{"If-None-Match": "*"})
        self.assertEqual(s, 400); self.assertEqual(os.listdir(os.path.join(TMP, "outside")), [])
        open(os.path.join(TMP, "secret.md"), "w").write("s")
        os.symlink(os.path.join(TMP, "secret.md"), os.path.join(ROOT, "ln.md"))
        self.assertEqual(self.req("GET", "/notes/api/file?path=ln.md")[0], 400)
        self.assertEqual(self.put("ln.md", b"x", **{"If-Match": sha(b"s")})[0], 400)
        self.assertEqual(open(os.path.join(TMP, "secret.md")).read(), "s")

    def test_file_types_and_sizes(self):
        self.assertEqual(self.put("a.sh", b"x", **{"If-None-Match": "*"})[0], 415)
        self.assertEqual(self.put("a.html", b"x", **{"If-None-Match": "*"})[0], 415)
        self.assertEqual(self.put("noext", b"x", **{"If-None-Match": "*"})[0], 415)
        self.assertEqual(self.put("a.png", b"\x89PNG", **{"If-None-Match": "*"})[0], 200)
        self.assertEqual(self.put("a.png", b"other", **{"If-Match": sha(b"\x89PNG")})[0], 409)   # images are create-only
        old, server.MAX_TEXT = server.MAX_TEXT, 1000
        try:
            self.assertEqual(self.put("big.md", b"x" * 1001, **{"If-None-Match": "*"})[0], 413)
            self.assertEqual(self.put("ok.md", b"x" * 1000, **{"If-None-Match": "*"})[0], 200)
        finally:
            server.MAX_TEXT = old

    # -- gate: auth secret / csrf / host ---------------------------------------------------------
    def test_gate(self):
        q = "/notes/api/file?path=g.md"
        no_secret = {k: v for k, v in H.items() if k != "X-Notes-Secret"}
        self.assertEqual(self.req("PUT", q, b"x", {"If-None-Match": "*"}, base=no_secret)[0], 403)
        self.assertEqual(self.req("GET", q, base=no_secret)[0], 403)
        wrong = dict(H, **{"X-Notes-Secret": "w" * 32})
        self.assertEqual(self.req("GET", q, base=wrong)[0], 403)
        no_xrw = {k: v for k, v in H.items() if k != "X-Requested-With"}
        self.assertEqual(self.req("PUT", q, b"x", {"If-None-Match": "*"}, base=no_xrw)[0], 403)
        for origin in ("https://evil.test", "http://example.test", "", "null"):
            h = dict(H, Origin=origin)
            self.assertEqual(self.req("PUT", q, b"x", {"If-None-Match": "*"}, base=h)[0], 403, origin)
        self.assertEqual(self.req("PUT", q, b"x", {"If-None-Match": "*", "Sec-Fetch-Site": "cross-site"})[0], 403)
        self.assertEqual(self.req("PUT", q, b"x", {"If-None-Match": "*"}, base=dict(H, Host="evil.test"))[0], 403)
        self.assertFalse(os.path.exists(os.path.join(ROOT, "g.md")))
        self.assertEqual(self.req("GET", "/notes/api/nope")[0], 404)

    # -- index (Bases) -----------------------------------------------------------------------------
    # ---------------------------------------------------------------- login / sessions
    def test_api_needs_session(self):
        q = "/notes/api/file?path=a.md"
        for method, url in (("GET", q), ("GET", "/notes/api/index"), ("GET", "/notes/api/shares"), ("POST", "/notes/api/share"),
                            ("PUT", q), ("DELETE", q), ("POST", "/notes/api/move")):
            self.assertEqual(self.req(method, url, b"{}", {"If-None-Match": "*"}, base=NO_SESSION)[0], 401, url)
        bad = ["", "notes_session=", "notes_session=junk", "notes_session=" + SESSION[:-1] + ("0" if SESSION[-1] != "0" else "1")]
        for c in bad:
            self.assertEqual(self.req("GET", "/notes/api/index", base=dict(H, Cookie=c))[0], 401, c)
        # still fine with the cookie among others
        self.assertEqual(self.req("GET", "/notes/api/index", base=dict(H, Cookie="a=b; notes_session=" + SESSION + "; c=d"))[0], 200)

    def test_expired_and_foreign_sessions(self):
        cfg = server.auth_config()
        old = server.session_make(cfg, now=time.time() - 40 * 86400)
        self.assertEqual(self.req("GET", "/notes/api/index", base=dict(H, Cookie="notes_session=" + old))[0], 401)
        forged_payload = "0123456789abcdef.%d" % (time.time() + 86400)
        forged = forged_payload + "." + server.hmac.new(b"x" * 64, forged_payload.encode(), "sha256").hexdigest()
        self.assertEqual(self.req("GET", "/notes/api/index", base=dict(H, Cookie="notes_session=" + forged))[0], 401)

    def test_auth_check_for_nginx(self):
        self.assertEqual(self.req("GET", "/notes/api/auth/check")[0], 204)
        self.assertEqual(self.req("GET", "/notes/api/auth/check", base=NO_SESSION)[0], 401)
        no_secret = {k: v for k, v in H.items() if k != "X-Notes-Secret"}
        self.assertEqual(self.req("GET", "/notes/api/auth/check", base=no_secret)[0], 403)

    def test_login_logout(self):
        body = lambda u, p: json.dumps({"user": u, "password": p}).encode()
        server.FAIL_PER_IP, server.FAIL_TOTAL = 100, 1000
        s, js, _, r = self.req("POST", "/notes/api/auth/login", body("me", "correct horse"), base=NO_SESSION)
        self.assertEqual(s, 200, js)
        cookie = r.getheader("Set-Cookie")
        for flag in ("HttpOnly", "Secure", "SameSite=Lax", "Path=/notes"):
            self.assertIn(flag, cookie)
        value = cookie.split(";")[0]
        self.assertEqual(self.req("GET", "/notes/api/index", base=dict(NO_SESSION, Cookie=value))[0], 200)
        for u, p in (("me", "wrong"), ("other", "correct horse"), ("", ""), ("ME", "correct horse")):
            s, js, _, r = self.req("POST", "/notes/api/auth/login", body(u, p), base=NO_SESSION)
            self.assertEqual(s, 401, (u, p)); self.assertIsNone(r.getheader("Set-Cookie"))
        self.assertEqual(self.req("POST", "/notes/api/auth/login", b"{}", base=NO_SESSION)[0], 400)
        self.assertEqual(self.req("POST", "/notes/api/auth/login", b'{"user":1,"password":2}', base=NO_SESSION)[0], 400)
        # CSRF rules apply to login too
        self.assertEqual(self.req("POST", "/notes/api/auth/login", body("me", "correct horse"), base=dict(NO_SESSION, Origin="https://evil.test"))[0], 403)
        no_xrw = {k: v for k, v in NO_SESSION.items() if k != "X-Requested-With"}
        self.assertEqual(self.req("POST", "/notes/api/auth/login", body("me", "correct horse"), base=no_xrw)[0], 403)
        self.assertIn(self.req("GET", "/notes/api/auth/login")[0], (401, 403, 404))
        s, _, _, r = self.req("POST", "/notes/api/auth/logout", b"", base=NO_SESSION)
        self.assertEqual(s, 200); self.assertIn("Max-Age=0", r.getheader("Set-Cookie"))

    def test_login_throttle(self):
        server._fails.clear(); server._fails_all.clear()
        server.FAIL_PER_IP, server.FAIL_TOTAL = 3, 1000
        orig_sleep, server.time.sleep = server.time.sleep, lambda s: None
        try:
            body = json.dumps({"user": "me", "password": "nope"}).encode()
            ip = {"X-Real-IP": "203.0.113.7"}
            for _ in range(3):
                self.assertEqual(self.req("POST", "/notes/api/auth/login", body, ip, base=NO_SESSION)[0], 401)
            self.assertEqual(self.req("POST", "/notes/api/auth/login", body, ip, base=NO_SESSION)[0], 429)
            good = json.dumps({"user": "me", "password": "correct horse"}).encode()
            self.assertEqual(self.req("POST", "/notes/api/auth/login", good, ip, base=NO_SESSION)[0], 429)   # even the right password
            self.assertEqual(self.req("POST", "/notes/api/auth/login", good, {"X-Real-IP": "203.0.113.8"}, base=NO_SESSION)[0], 200)
        finally:
            server.time.sleep = orig_sleep; server._fails.clear(); server._fails_all.clear(); server.FAIL_PER_IP, server.FAIL_TOTAL = 5, 40

    def test_password_change_and_missing_auth_file(self):
        try:
            write_auth(password="another password")
            self.assertEqual(self.req("GET", "/notes/api/index")[0], 401)           # old sessions are void
            s, _, _, r = self.req("POST", "/notes/api/auth/login", json.dumps({"user": "me", "password": "another password"}).encode(), base=NO_SESSION)
            self.assertEqual(s, 200)
            os.remove(server.AUTH_FILE)
            self.assertEqual(self.req("GET", "/notes/api/index", base=dict(NO_SESSION, Cookie=r.getheader("Set-Cookie").split(";")[0]))[0], 401)
            self.assertEqual(self.req("POST", "/notes/api/auth/login", b'{"user":"me","password":"x"}', base=NO_SESSION)[0], 503)
        finally:
            write_auth()
            self.assertEqual(self.req("POST", "/notes/api/auth/login", b'{"user":"me","password":"correct horse"}', base=NO_SESSION)[0], 200)
            H["Cookie"] = "notes_session=" + server.session_make(server.auth_config())

    def test_scoped_user(self):
        server.FAIL_PER_IP, server.FAIL_TOTAL = 100, 1000
        try:
            os.environ.update(NOTES_SCOPED_USER="bot", NOTES_SCOPED_PASSWORD="bot password 123")
            import subprocess
            subprocess.run([sys.executable, os.path.join(os.path.dirname(server.__file__), "authtool.py"), server.AUTH_FILE, "--scoped", "Projects/courier"],
                           check=True, capture_output=True)
            login = lambda u, p: self.req("POST", "/notes/api/auth/login", json.dumps({"user": u, "password": p}).encode(), base=NO_SESSION)
            s, js, _, r = login("bot", "bot password 123")
            self.assertEqual(s, 200, js)
            B = dict(NO_SESSION, Cookie=r.getheader("Set-Cookie").split(";")[0])
            self.assertEqual(login("bot", "wrong")[0], 401)
            self.assertEqual(login("me", "bot password 123")[0], 401)
            self.assertEqual(login("me", "correct horse")[0], 200)            # main user still works
            # the main user puts files in and outside the folder
            for rel in ("Projects/courier/doing/a.md", "Projects/courier/todo/t.md", "Projects/other/x.md", "Projects/courier.md", "root.md"):
                self.assertEqual(self.put(rel, b"x", **{"If-None-Match": "*"})[0], 200)
            # reads / index only inside the folder
            self.assertEqual(self.req("GET", "/notes/api/file?path=Projects/courier/doing/a.md", base=B)[0], 200)
            for rel in ("Projects/other/x.md", "Projects/courier.md", "root.md", "Projects/courier", "Projects/courier/../other/x.md"):
                self.assertIn(self.req("GET", "/notes/api/file?path=" + rel, base=B)[0], (400, 403), rel)
            s, js, *_ = self.req("GET", "/notes/api/index", base=B)
            self.assertEqual(sorted(f["p"] for f in js["files"]), ["Projects/courier/doing/a.md", "Projects/courier/todo/t.md"])
            # writes: create + edit inside, nothing outside
            self.assertEqual(self.req("PUT", "/notes/api/file?path=Projects/courier/todo/new.md", b"n", {"If-None-Match": "*"}, base=B)[0], 200)
            self.assertEqual(self.req("PUT", "/notes/api/file?path=Projects/courier/todo/new.md", b"n2", {"If-Match": sha(b"n")}, base=B)[0], 200)
            for rel in ("Projects/other/y.md", "root2.md", "Projects/other/x.md"):
                self.assertEqual(self.req("PUT", "/notes/api/file?path=" + rel, b"n", {"If-None-Match": "*"}, base=B)[0], 403, rel)
            self.assertEqual(self.req("PUT", "/notes/api/file?path=Projects/other/x.md", b"n", {"If-Match": sha(b"x")}, base=B)[0], 403)
            # move: only inside
            mv = lambda a, b: self.req("POST", "/notes/api/move", json.dumps({"from": a, "to": b}).encode(), base=B)[0]
            self.assertEqual(mv("Projects/courier/doing/a.md", "Projects/courier/done/a.md"), 200)
            self.assertEqual(mv("Projects/courier/done/a.md", "Projects/other/a.md"), 403)
            self.assertEqual(mv("Projects/other/x.md", "Projects/courier/x.md"), 403)
            self.assertEqual(mv(None, "Projects/courier/x.md"), 400)
            # no delete, no shares, and not accepted by nginx's check (pages + /notes/files/)
            self.assertEqual(self.req("DELETE", "/notes/api/file?path=Projects/courier/todo/new.md", headers={"If-Match": sha(b"n2")}, base=B)[0], 403)
            self.assertTrue(os.path.exists(os.path.join(ROOT, "Projects/courier/todo/new.md")))
            self.assertEqual(self.req("GET", "/notes/api/shares", base=B)[0], 403)
            self.assertEqual(self.req("POST", "/notes/api/share", b'{"path":"Projects/courier/todo/t.md"}', base=B)[0], 403)
            self.assertEqual(self.req("GET", "/notes/api/auth/check", base=B)[0], 401)
            # a scoped cookie cannot be turned into a main-user cookie by dropping the id, or into another scope
            c = B["Cookie"].split("=")[1]
            nonce, exp, uid, mac = c.split(".")
            self.assertEqual(self.req("GET", "/notes/api/index", base=dict(NO_SESSION, Cookie="notes_session=%s.%s.%s" % (nonce, exp, mac)))[0], 401)
            self.assertEqual(self.req("GET", "/notes/api/index", base=dict(NO_SESSION, Cookie="notes_session=%s.%s.00000000.%s" % (nonce, exp, mac)))[0], 401)
            # changing the scoped password logs only that user out; the main session survives
            os.environ["NOTES_SCOPED_PASSWORD"] = "second password 456"
            subprocess.run([sys.executable, os.path.join(os.path.dirname(server.__file__), "authtool.py"), server.AUTH_FILE, "--scoped", "Projects/courier"],
                           check=True, capture_output=True)
            t = time.time_ns() + 10 ** 10; os.utime(server.AUTH_FILE, ns=(t, t))
            self.assertEqual(self.req("GET", "/notes/api/index", base=B)[0], 401)
            self.assertEqual(self.req("GET", "/notes/api/index")[0], 200)
            self.assertEqual(login("bot", "bot password 123")[0], 401)
            self.assertEqual(login("bot", "second password 456")[0], 200)
        finally:
            for k in ("NOTES_SCOPED_USER", "NOTES_SCOPED_PASSWORD"): os.environ.pop(k, None)
            server.FAIL_PER_IP, server.FAIL_TOTAL = 5, 40
            write_auth()
            H["Cookie"] = "notes_session=" + server.session_make(server.auth_config())

    def test_index(self):
        def w(rel, data):
            full = os.path.join(ROOT, rel); os.makedirs(os.path.dirname(full), exist_ok=True)
            open(full, "wb").write(data)
        w("DevMark/todo/a.md", b"---\ncrm_project: callstata\ndateCreated: 2026-12-18T16:01:28+07:00\n---\n\nbody")
        w("DevMark/todo/crlf.md", b"---\r\ntitle: x\r\n---\r\nbody")
        w("DevMark/todo/none.md", b"# no front matter\n")
        w("DevMark/todo/unclosed.md", b"---\na: 1\nbody forever")
        w("DevMark/devmark_task.py", b"print(1)")
        w("Top.md", "---\nt: \u043f\u0440\u0438\u0432\u0435\u0442\n---\n".encode())
        w(".obsidian/app.json", b"{}"); w("DevMark/.hidden.md", b"x"); w("DevMark/todo/a.md" + server.TMP_SUFFIX, b"tmp")
        os.symlink(os.path.join(ROOT, "Top.md"), os.path.join(ROOT, "link.md"))
        s, js, *_ = self.req("GET", "/notes/api/index")
        self.assertEqual(s, 200)
        by = {f["p"]: f for f in js["files"]}
        self.assertEqual(sorted(by), ["DevMark/devmark_task.py", "DevMark/todo/a.md", "DevMark/todo/crlf.md", "DevMark/todo/none.md", "DevMark/todo/unclosed.md", "Top.md"])
        self.assertEqual(by["DevMark/todo/a.md"]["fm"], "crm_project: callstata\ndateCreated: 2026-12-18T16:01:28+07:00")
        self.assertEqual(by["DevMark/todo/crlf.md"]["fm"].strip(), "title: x")
        self.assertEqual(by["DevMark/todo/none.md"]["fm"], "")
        self.assertEqual(by["DevMark/todo/unclosed.md"]["fm"], "")          # not closed within the file: no properties
        self.assertEqual(by["Top.md"]["fm"].strip(), "t: \u043f\u0440\u0438\u0432\u0435\u0442")
        self.assertNotIn("fm", by["DevMark/devmark_task.py"])                # only markdown carries front matter
        # same gate as every other call
        no_secret = {k: v for k, v in H.items() if k != "X-Notes-Secret"}
        self.assertEqual(self.req("GET", "/notes/api/index", base=no_secret)[0], 403)
        self.assertEqual(self.req("POST", "/notes/api/index")[0], 404)

    # -- share links -------------------------------------------------------------------------------
    def share(self, path):
        s, js, *_ = self.req("POST", "/notes/api/share", json.dumps({"path": path}).encode(), {"Content-Type": "application/json"})
        return s, js

    def test_share_lifecycle(self):
        self.put("Folder/My Note.md", b"# Hi\n[[secret]]", **{"If-None-Match": "*"})
        open(os.path.join(ROOT, "Other.md"), "w").write("private")
        s, js = self.share("Folder/My Note.md")
        self.assertEqual(s, 200); self.assertFalse(js["existing"])
        tok = js["token"]
        self.assertRegex(tok, r"^[A-Za-z0-9_-]{43}$")
        self.assertEqual(oct(os.stat(SHARES).st_mode & 0o777), "0o600")
        self.assertEqual(self.share("Folder/My Note.md")[1], {**js, "existing": True})       # one link per file
        # the PUBLIC side needs neither X-Requested-With nor Origin, only nginx's secret + host
        pub = {"Host": "example.test", "X-Notes-Secret": "s" * 32}
        s, _, data, r = self.req("GET", "/s/" + tok + "/raw", base=pub)
        self.assertEqual((s, data), (200, b"# Hi\n[[secret]]"))
        self.assertTrue(r.getheader("Content-Type").startswith("text/plain"))
        self.assertIn("sandbox", r.getheader("Content-Security-Policy"))
        self.assertEqual(r.getheader("Referrer-Policy"), "no-referrer")
        s, _, page, r = self.req("GET", "/s/" + tok, base=pub)
        self.assertEqual(s, 200); self.assertIn(b'data-kind="markdown"', page); self.assertIn(b"<title>My Note</title>", page)
        self.assertNotIn(b"Folder", page); self.assertNotIn(tok.encode(), page)               # no path / token echoed
        self.assertIn("script-src 'self'", r.getheader("Content-Security-Policy"))
        # the token opens that one file and nothing else
        for bad in ("/s/" + tok + "/../Other.md", "/s/" + tok + "/raw/x", "/s/" + tok[:-1], "/s/" + tok + "x", "/s/", "/s/..%2fOther.md"):
            self.assertIn(self.req("GET", bad, base=pub)[0], (403, 404), bad)
        self.assertEqual(self.req("GET", "/s/" + "A" * 43 + "/raw", base=pub)[0], 404)
        self.assertEqual(self.req("PUT", "/s/" + tok + "/raw", b"x", base=pub)[0], 403)         # read-only
        # no secret / wrong host: not reachable around nginx
        self.assertEqual(self.req("GET", "/s/" + tok + "/raw", base={"Host": "example.test"})[0], 403)
        self.assertEqual(self.req("GET", "/s/" + tok + "/raw", base=dict(pub, Host="evil.test"))[0], 403)
        # content is live; rename keeps the link; admin list
        self.put("Folder/My Note.md", b"v2", **{"If-Match": sha(b"# Hi\n[[secret]]")})
        self.assertEqual(self.req("GET", "/s/" + tok + "/raw", base=pub)[2], b"v2")
        self.assertEqual(self.req("POST", "/notes/api/move", json.dumps({"from": "Folder/My Note.md", "to": "Moved.md"}).encode())[0], 200)
        self.assertEqual(self.req("GET", "/s/" + tok + "/raw", base=pub)[2], b"v2")
        s, js, *_ = self.req("GET", "/notes/api/shares")
        self.assertEqual([(e["path"], e["exists"]) for e in js["shares"]], [("Moved.md", True)])
        # list / create / revoke are behind the full gate
        no_secret = {k: v for k, v in H.items() if k != "X-Notes-Secret"}
        self.assertEqual(self.req("GET", "/notes/api/shares", base=no_secret)[0], 403)
        self.assertEqual(self.req("POST", "/notes/api/share", b"{}", base=dict(H, Origin="https://evil.test"))[0], 403)
        self.assertEqual(self.req("DELETE", "/notes/api/share?token=" + tok, base=dict(H, Origin="https://evil.test"))[0], 403)
        # revoke
        self.assertEqual(self.req("DELETE", "/notes/api/share?token=bad")[0], 400)
        self.assertEqual(self.req("DELETE", "/notes/api/share?token=" + tok)[0], 200)
        self.assertEqual(self.req("GET", "/s/" + tok + "/raw", base=pub)[0], 404)
        self.assertEqual(self.req("GET", "/s/" + tok, base=pub)[0], 404)
        self.assertEqual(self.req("DELETE", "/notes/api/share?token=" + tok)[0], 404)

    def test_share_rules(self):
        pub = {"Host": "example.test", "X-Notes-Secret": "s" * 32}
        for name, data in (("d.excalidraw.md", b"x"), ("c.canvas", b"{}"), ("b.base", b"x"), ("s.excalidraw", b"{}")):
            self.put(name, data, **{"If-None-Match": "*"})
            self.assertEqual(self.share(name)[0], 415, name)
        self.assertEqual(self.share("missing.md")[0], 404)
        self.assertEqual(self.share("../etc/passwd")[0], 400)
        self.assertEqual(self.share(".obsidian/app.json")[0], 400)
        self.assertEqual(self.share("")[0], 400)
        self.assertEqual(self.share("a.md/..")[0], 400)
        # an image is shared as an image with its own mime type
        self.put("pic.png", b"\x89PNG fake", **{"If-None-Match": "*"})
        s, js = self.share("pic.png"); self.assertEqual(s, 200)
        s, _, data, r = self.req("GET", "/s/" + js["token"] + "/raw", base=pub)
        self.assertEqual((s, data, r.getheader("Content-Type")), (200, b"\x89PNG fake", "image/png"))
        self.assertIn(b'data-kind="image"', self.req("GET", "/s/" + js["token"], base=pub)[2])
        # a shared file that is replaced by a symlink to something private, or a type that is no longer shareable, is not served
        s, js = self.share("pic.png")
        os.remove(os.path.join(ROOT, "pic.png")); os.symlink("/etc/hostname", os.path.join(ROOT, "pic.png"))
        self.assertEqual(self.req("GET", "/s/" + js["token"] + "/raw", base=pub)[0], 404)
        # title is escaped in the page
        self.put("<script>x.md", b"hi", **{"If-None-Match": "*"})
        s, js = self.share("<script>x.md")
        page = self.req("GET", "/s/" + js["token"], base=pub)[2]
        self.assertNotIn(b"<script>x", page); self.assertIn(b"&lt;script&gt;x", page)
    def test_share_folder(self):
        pub = {"Host": "example.test", "X-Notes-Secret": "s" * 32}
        def w(rel, data=b"x"):
            full = os.path.join(ROOT, rel); os.makedirs(os.path.dirname(full), exist_ok=True); open(full, "wb").write(data)
        w("Pub/One.md", b"# one"); w("Pub/sub/Two.txt", b"two"); w("Pub/sub/deep/pic.png", b"PNG")
        w("Pub/board.canvas"); w("Pub/d.excalidraw.md"); w("Pub/x.base"); w("Pub/.secret.md"); w("Pub/.hidden/in.md")
        w("Pub/one.md" + server.TMP_SUFFIX); w("Pub2/Other.md", b"sibling with the same prefix"); w("Private.md", b"top secret")
        os.symlink(os.path.join(ROOT, "Private.md"), os.path.join(ROOT, "Pub", "link.md"))
        os.symlink(os.path.join(ROOT, "Pub2"), os.path.join(ROOT, "Pub", "linkdir"))
        s, js = self.share("Pub"); self.assertEqual(s, 200); self.assertEqual(js["type"], "folder")
        tok = js["token"]
        self.assertEqual(self.share("Pub")[1], {**js, "existing": True})
        get = lambda url: self.req("GET", url, base=pub)
        # list: recursive, shareable types only, no dot entries / symlinks / tmp files
        s, lst, _, r = get("/s/" + tok + "/list")
        self.assertEqual(s, 200); self.assertEqual(lst["name"], "Pub"); self.assertFalse(lst["truncated"])
        self.assertEqual([f["path"] for f in lst["files"]], ["One.md", "sub/deep/pic.png", "sub/Two.txt"])
        self.assertEqual([f["kind"] for f in lst["files"]], ["markdown", "image", "text"])
        self.assertNotIn(b"Pub/", get("/s/" + tok + "/list")[2])                               # vault path not leaked
        # page
        s, _, page, r = get("/s/" + tok); self.assertEqual(s, 200); self.assertIn(b'data-kind="folder"', page)
        self.assertEqual(get("/s/" + tok + "/raw")[0], 404)                                    # needs ?path=
        # files inside
        q = lambda p: "/s/" + tok + "/raw?path=" + __import__("urllib.parse").parse.quote(p)
        self.assertEqual(get(q("One.md"))[2], b"# one")
        self.assertEqual(get(q("sub/Two.txt"))[2], b"two")
        s, _, data, r = get(q("sub/deep/pic.png")); self.assertEqual((s, data, r.getheader("Content-Type")), (200, b"PNG", "image/png"))
        # everything else is a plain 404/400-as-404: escapes, siblings, dotfiles, symlinks, other types, folders
        for bad in ("../Private.md", "sub/../../Private.md", "../Pub2/Other.md", "/Private.md", "/etc/passwd", "..", "", ".secret.md",
                    ".hidden/in.md", "link.md", "linkdir/Other.md", "board.canvas", "d.excalidraw.md", "x.base", "sub", "sub/", "missing.md",
                    "one.md" + server.TMP_SUFFIX, "sub//Two.txt", "sub/./Two.txt", "sub\\Two.txt", "%2e%2e/Private.md", "Pub/One.md"):
            self.assertEqual(get(q(bad))[0], 404, bad)
        self.assertEqual(get("/s/" + tok + "/raw?path=One.md&path=../Private.md")[2], b"# one")      # first value only, still inside
        # a file share has no /list; its ?path= is ignored
        w("Solo.md", b"solo"); ft = self.share("Solo.md")[1]["token"]
        self.assertEqual(get("/s/" + ft + "/list")[0], 404)
        self.assertEqual(get("/s/" + ft + "/raw?path=../Private.md")[2], b"solo")
        # admin list shows the type; the folder going away kills the link; revoke works
        s, js2, *_ = self.req("GET", "/notes/api/shares")
        self.assertEqual({e["path"]: (e["type"], e["exists"]) for e in js2["shares"]}, {"Pub": ("folder", True), "Solo.md": ("file", True)})
        self.assertEqual(self.req("DELETE", "/notes/api/share?token=" + tok)[0], 200)
        for u in ("/list", "", "/raw?path=One.md"):
            self.assertEqual(get("/s/" + tok + u)[0], 404)
        tok2 = self.share("Pub")[1]["token"]; self.assertNotEqual(tok, tok2)
        shutil.rmtree(os.path.join(ROOT, "Pub"))
        self.assertEqual(get("/s/" + tok2 + "/list")[0], 404)
        gone = [e for e in self.req("GET", "/notes/api/shares")[1]["shares"] if e["path"] == "Pub"]
        self.assertEqual([e["exists"] for e in gone], [False])

    def test_share_folder_limits(self):
        pub = {"Host": "example.test", "X-Notes-Secret": "s" * 32}
        os.makedirs(os.path.join(ROOT, "Big"))
        for i in range(5): open(os.path.join(ROOT, "Big", "n%d.md" % i), "w").write("x")
        tok = self.share("Big")[1]["token"]
        old = server.SHARE_LIST_MAX; server.SHARE_LIST_MAX = 3
        try:
            lst = self.req("GET", "/s/" + tok + "/list", base=pub)[1]
        finally:
            server.SHARE_LIST_MAX = old
        self.assertEqual((len(lst["files"]), lst["truncated"]), (3, True))

    def test_share_removed_with_file_and_damaged_store(self):
        pub = {"Host": "example.test", "X-Notes-Secret": "s" * 32}
        self.put("gone.md", b"x", **{"If-None-Match": "*"})
        tok = self.share("gone.md")[1]["token"]
        self.assertEqual(self.req("DELETE", "/notes/api/file?path=gone.md", headers={"If-Match": sha(b"x")})[0], 200)
        self.assertEqual(self.req("GET", "/notes/api/shares")[2], b'{"shares": []}')           # link dropped with the file
        self.put("gone.md", b"new", **{"If-None-Match": "*"})
        self.assertEqual(self.req("GET", "/s/" + tok + "/raw", base=pub)[0], 404)             # re-created file is not exposed
        # a damaged store fails closed
        os.makedirs(os.path.dirname(SHARES), exist_ok=True); open(SHARES, "w").write("{broken")
        self.assertEqual(self.req("GET", "/s/" + tok + "/raw", base=pub)[0], 500)


if __name__ == "__main__":
    unittest.main(verbosity=2)
