import hashlib, http.client, importlib.util, json, os, shutil, sys, tempfile, threading, unittest, http.server

TMP = tempfile.mkdtemp()
ROOT, TRASH = os.path.join(TMP, "vault"), os.path.join(TMP, "trash")
os.makedirs(ROOT)
os.environ.update(NOTES_ROOT=ROOT, NOTES_TRASH=TRASH, NOTES_API_SECRET="s" * 32, NOTES_ALLOWED_HOSTS="example.test", NOTES_KEEP_VERSIONS="3")
spec = importlib.util.spec_from_file_location("server", os.path.join(os.path.dirname(__file__), "..", "notes-api", "server.py"))
server = importlib.util.module_from_spec(spec); spec.loader.exec_module(server)

H = {"Host": "example.test", "X-Notes-Secret": "s" * 32, "X-Requested-With": "notes-viewer", "Origin": "https://example.test"}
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


if __name__ == "__main__":
    unittest.main(verbosity=2)
