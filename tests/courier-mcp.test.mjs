// End-to-end: real notes-api (server.py, temp vault) behind a tiny proxy that plays nginx's part, real MCP process on stdio.
// Run: node --test tests/courier-mcp.test.mjs
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "courier-mcp-"));
const vault = path.join(tmp, "vault");
const SECRET = "s".repeat(32);
const API_PORT = 18000 + Math.floor(Math.random() * 1000);
let api, proxy, mcp, nextId = 1;
const pending = new Map();

const note = (rel) => path.join(vault, rel);
const call = (name, args = {}) => rpc("tools/call", { name, arguments: args });
function rpc(method, params) {
  const id = nextId++;
  return new Promise((resolve) => { pending.set(id, resolve); mcp.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n"); });
}

before(async () => {
  fs.mkdirSync(path.join(vault, "Projects/courier/doing"), { recursive: true });
  fs.writeFileSync(note("Projects/courier/doing/Fix login.md"), "# Fix login\nsteps");
  fs.writeFileSync(note("Projects/courier/doing/Other.md"), "other");
  fs.writeFileSync(note("Projects/courier/courier-notes.md"), "keep out");
  fs.mkdirSync(path.join(tmp, "auth"));
  execFileSync("python3", [path.join(root, "notes-api/authtool.py"), path.join(tmp, "auth/auth.json")],
    { env: { ...process.env, NOTES_WEB_USER: "me", NOTES_WEB_PASSWORD: "pw-test-1234" } });
  execFileSync("python3", [path.join(root, "notes-api/authtool.py"), path.join(tmp, "auth/auth.json"), "--scoped", "Projects/courier"],
    { env: { ...process.env, NOTES_SCOPED_USER: "bot", NOTES_SCOPED_PASSWORD: "bot-pw-test-1234" } });
  api = spawn("python3", [path.join(root, "notes-api/server.py")], {
    env: { ...process.env, PORT: String(API_PORT), BIND: "127.0.0.1", NOTES_ROOT: vault, NOTES_TRASH: path.join(tmp, "trash"),
      NOTES_AUTH_FILE: path.join(tmp, "auth/auth.json"), NOTES_SHARES_FILE: path.join(tmp, "shares/shares.json"),
      NOTES_API_SECRET: SECRET, NOTES_ALLOWED_HOSTS: "example.test" },
  });
  // plays nginx: adds the secret, real host, https origin
  proxy = http.createServer((req, res) => {
    const headers = { ...req.headers, host: "example.test", "x-notes-secret": SECRET, "x-real-ip": "127.0.0.1" };
    if (headers.origin) headers.origin = "https://example.test";
    const up = http.request({ host: "127.0.0.1", port: API_PORT, path: req.url, method: req.method, headers }, (r) => { res.writeHead(r.statusCode, r.headers); r.pipe(res); });
    req.pipe(up);
  });
  await new Promise((r) => proxy.listen(0, "127.0.0.1", r));
  for (let i = 0; i < 50; i++) { try { await fetch(`http://127.0.0.1:${API_PORT}/`); break; } catch { await new Promise((r) => setTimeout(r, 100)); } }
  mcp = spawn("node", [path.join(root, "mcp/courier-mcp.mjs")], {
    env: { ...process.env, NOTES_URL: `http://127.0.0.1:${proxy.address().port}`, NOTES_WEB_USER: "bot", NOTES_WEB_PASSWORD: "bot-pw-test-1234", COURIER_DIR: "Projects/courier" },
  });
  let buf = "";
  mcp.stdout.on("data", (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) { const m = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1); pending.get(m.id)?.(m); pending.delete(m.id); }
  });
  await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } });
});

after(() => { mcp?.kill(); api?.kill(); proxy?.close(); fs.rmSync(tmp, { recursive: true, force: true }); });

const out = (r) => r.result.content[0].text;

test("lists exactly the eleven tools", async () => {
  const r = await rpc("tools/list", {});
  assert.deepEqual(r.result.tools.map((t) => t.name).sort(), ["add_todo", "list_blocked", "list_docs", "list_doing", "list_done", "list_todo", "move_doing", "read_doc", "read_doing", "set_risk", "start_todo"]);
});

test("add_todo creates a note, sanitises the title, refuses duplicates", async () => {
  const r = await call("add_todo", { title: 'Add: "retry" / backoff?', body: "do it" });
  assert.ok(!r.result.isError, out(r));
  assert.equal(fs.readFileSync(note("Projects/courier/todo/Add- -retry- - backoff-.md"), "utf8"), "do it");
  const dup = await call("add_todo", { title: 'Add: "retry" / backoff?' });
  assert.ok(dup.result.isError); assert.match(out(dup), /already exists/);
  assert.ok((await call("add_todo", { title: "///" })).result.content[0].text.length > 0);
});

test("list_blocked / list_done name the cards, without their text", async () => {
  assert.equal(out(await call("list_blocked")), "No notes in blocked.");
  assert.equal(out(await call("list_done")), "No notes in done.");
  for (const column of ["blocked", "done"]) {
    fs.mkdirSync(note(`Projects/courier/${column}`), { recursive: true });
    fs.writeFileSync(note(`Projects/courier/${column}/In ${column}.md`), "secret text");
    const r = await call(`list_${column}`);
    assert.deepEqual(JSON.parse(out(r)).map((x) => x.name), [`In ${column}.md`]);
    assert.doesNotMatch(out(r), /secret text/);
    fs.rmSync(note(`Projects/courier/${column}/In ${column}.md`));
  }
});

test("add_todo refuses a title that another column has", async () => {
  for (const column of ["todo", "doing", "blocked", "done"]) {
    fs.mkdirSync(note(`Projects/courier/${column}`), { recursive: true });
    const file = note(`Projects/courier/${column}/Fix - Login in ${column}.md`);
    fs.writeFileSync(file, "old");
    // The same title, and one that differs only in case and punctuation: both give one branch name.
    for (const title of [`Fix - Login in ${column}`, `fix: login, in ${column}!`]) {
      const r = await call("add_todo", { title, body: "new" });
      assert.ok(r.result.isError, `${column}: ${title}`);
      assert.match(out(r), new RegExp(`already exists in ${column}: "Fix - Login in ${column}.md"`));
    }
    assert.equal(fs.readFileSync(file, "utf8"), "old");
    fs.rmSync(file);
  }
  fs.writeFileSync(note("Projects/courier/done/Ошибка входа.md"), "old");
  assert.ok((await call("add_todo", { title: "ошибка  входа" })).result.isError);
  const other = await call("add_todo", { title: "Вход" });
  assert.ok(!other.result.isError, out(other));
  fs.rmSync(note("Projects/courier/done/Ошибка входа.md"));
  fs.rmSync(note("Projects/courier/todo/Вход.md"));
});

test("list_doing / read_doing see only doing", async () => {
  const names = JSON.parse(out(await call("list_doing"))).map((x) => x.name).sort();
  assert.deepEqual(names, ["Fix login.md", "Other.md"]);
  assert.equal(out(await call("read_doing", { name: "Fix login" })), "# Fix login\nsteps");
  for (const bad of ["../courier-notes.md", "../todo/x", "/etc/passwd", ".hidden"]) {
    const r = await call("read_doing", { name: bad });
    assert.ok(r.result.isError, bad);
  }
  assert.ok((await call("read_doing", { name: "nope.md" })).result.isError);
});

test("list_docs / read_doc see only docs, subfolders included", async () => {
  assert.equal(out(await call("list_docs")), "No notes in docs.");
  fs.mkdirSync(note("Projects/courier/docs/api"), { recursive: true });
  fs.writeFileSync(note("Projects/courier/docs/Deploy.md"), "how to deploy");
  fs.writeFileSync(note("Projects/courier/docs/api/Auth.md"), "how to log in");
  fs.writeFileSync(note("Projects/courier/docs/picture.png"), "not a note");
  const names = JSON.parse(out(await call("list_docs"))).map((x) => x.name).sort();
  assert.deepEqual(names, ["Deploy.md", "api/Auth.md"]);
  assert.equal(out(await call("read_doc", { name: "Deploy" })), "how to deploy");
  assert.equal(out(await call("read_doc", { name: "api/Auth.md" })), "how to log in");
  for (const bad of ["../courier-notes.md", "api/../../courier-notes.md", "/etc/passwd", "api//Auth", ".hidden", "..\\x", ""]) {
    const r = await call("read_doc", { name: bad });
    assert.ok(r.result.isError, bad);
    assert.doesNotMatch(out(r), /keep out/);
  }
  assert.ok((await call("read_doc", { name: "nope.md" })).result.isError);
});

test("list_todo / start_todo move a card from todo to doing only", async () => {
  fs.mkdirSync(note("Projects/courier/todo"), { recursive: true });
  fs.writeFileSync(note("Projects/courier/todo/Start me.md"), "go");
  const names = JSON.parse(out(await call("list_todo"))).map((x) => x.name);
  assert.ok(names.includes("Start me.md"));

  assert.match(out(await call("start_todo", { name: "Start me" })), /todo -> doing/);
  assert.equal(fs.readFileSync(note("Projects/courier/doing/Start me.md"), "utf8"), "go");
  assert.ok(!fs.existsSync(note("Projects/courier/todo/Start me.md")));

  const gone = await call("start_todo", { name: "Start me" });
  assert.ok(gone.result.isError); assert.match(out(gone), /no such note in todo/);
  fs.writeFileSync(note("Projects/courier/todo/Start me.md"), "second");
  const clash = await call("start_todo", { name: "Start me" });
  assert.ok(clash.result.isError); assert.match(out(clash), /already exists in doing/);
  assert.equal(fs.readFileSync(note("Projects/courier/doing/Start me.md"), "utf8"), "go");
  for (const bad of ["../courier-notes.md", "../done/x", "/etc/passwd", ".hidden"]) {
    assert.ok((await call("start_todo", { name: bad })).result.isError, bad);
  }
  assert.ok(fs.existsSync(note("Projects/courier/courier-notes.md")));
  fs.rmSync(note("Projects/courier/doing/Start me.md"));
  fs.rmSync(note("Projects/courier/todo/Start me.md"));
});

test("start_todo refuses a card whose title blocked or done has", async () => {
  for (const column of ["blocked", "done"]) {
    fs.mkdirSync(note(`Projects/courier/${column}`), { recursive: true });
    fs.writeFileSync(note(`Projects/courier/${column}/Old work in ${column}.md`), "old");
    // An empty copy of a card can be left in todo after the card moved on.
    const copy = note(`Projects/courier/todo/Old Work in ${column}.md`);
    fs.writeFileSync(copy, "");
    const r = await call("start_todo", { name: `Old Work in ${column}` });
    assert.ok(r.result.isError, column);
    assert.match(out(r), new RegExp(`already exists in ${column}: "Old work in ${column}.md"`));
    assert.ok(fs.existsSync(copy) && !fs.existsSync(note(`Projects/courier/doing/Old Work in ${column}.md`)));
    fs.rmSync(copy);
    fs.rmSync(note(`Projects/courier/${column}/Old work in ${column}.md`));
  }
});

test("set_risk: changes only the risk property of a card in doing", async () => {
  const card = note("Projects/courier/doing/Risky.md");
  const read = () => fs.readFileSync(card, "utf8");
  const body = "Text\nrisk: in the body\n\n---\nrule\n";
  fs.writeFileSync(card, `---\ntype: fix\nrisk:\n---\n\n${body}`);
  const r = await call("set_risk", { name: "Risky", risk: "low" });
  assert.ok(!r.result.isError, out(r));
  assert.equal(read(), `---\ntype: fix\nrisk: low\n---\n\n${body}`);
  await call("set_risk", { name: "Risky", risk: "high" });
  assert.equal(read(), `---\ntype: fix\nrisk: high\n---\n\n${body}`);
  fs.writeFileSync(card, "---\ntype: fix\n---\nText");
  await call("set_risk", { name: "Risky", risk: "medium" });
  assert.equal(read(), "---\ntype: fix\nrisk: medium\n---\nText");
  fs.writeFileSync(card, "Text");
  await call("set_risk", { name: "Risky", risk: "low" });
  assert.equal(read(), "---\nrisk: low\n---\n\nText");
  assert.ok((await call("set_risk", { name: "Risky", risk: "none" })).result.isError);
  assert.ok((await call("set_risk", { name: "nope", risk: "low" })).result.isError);
  fs.rmSync(card);
});

test("move_doing: to done, to blocked with comment, bad target, collision, missing", async () => {
  assert.match(out(await call("move_doing", { name: "Other.md", to: "done" })), /doing -> done/);
  assert.ok(fs.existsSync(note("Projects/courier/done/Other.md")) && !fs.existsSync(note("Projects/courier/doing/Other.md")));

  const r = await call("move_doing", { name: "Fix login", to: "blocked", comment: "waiting for API key" });
  assert.ok(!r.result.isError, out(r)); assert.match(out(r), /comment added/);
  const body = fs.readFileSync(note("Projects/courier/blocked/Fix login.md"), "utf8");
  assert.match(body, /^# Fix login\nsteps\n\n## Blocked \(\d{4}-\d\d-\d\d\)\n\nwaiting for API key\n$/);

  assert.ok((await call("move_doing", { name: "Fix login.md", to: "todo" })).result.isError);   // not an allowed target
  assert.ok((await call("move_doing", { name: "Fix login.md", to: "done" })).result.isError);   // no longer in doing
  fs.writeFileSync(note("Projects/courier/doing/Dup.md"), "x");
  fs.writeFileSync(note("Projects/courier/done/Dup.md"), "y");
  const c = await call("move_doing", { name: "Dup.md", to: "done" });
  assert.ok(c.result.isError); assert.match(out(c), /already exists/);
  assert.equal(fs.readFileSync(note("Projects/courier/done/Dup.md"), "utf8"), "y");
});

test("logs in again when the session is no longer valid", async () => {
  // rotate session_key on the server: every old cookie becomes invalid, the MCP must re-login transparently
  const f = path.join(tmp, "auth/auth.json");
  const cfg = JSON.parse(fs.readFileSync(f, "utf8"));
  cfg.session_key = "ab".repeat(32);
  fs.writeFileSync(f, JSON.stringify(cfg));
  const t = new Date(Date.now() + 5000); fs.utimesSync(f, t, t);   // mtime is the server's cache key
  const r = await call("list_doing");
  assert.ok(!r.result.isError, out(r));
});
