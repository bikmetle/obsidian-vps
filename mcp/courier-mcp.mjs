#!/usr/bin/env node
// MCP server (stdio) that lets an agent work a kanban folder in the notes vault and read its docs:
//   <DIR>/todo   - agent may ADD and LIST notes, and MOVE them to doing
//   <DIR>/doing  - agent may LIST and READ notes, SET their risk property, and MOVE them to done / blocked
//   <DIR>/done, <DIR>/blocked - move targets; agent may LIST notes, not read them
//   <DIR>/docs   - agent may LIST and READ notes, subfolders included
// It talks to the notes-api over HTTPS with the scoped courier login (the normal web login is read-only), so every guard (session, vault-confined paths,
// trash copies of old versions, sync queue to the Obsidian devices) applies. The server only lets this login change notes in Projects/courier.
// No dependencies: needs Node >= 18.
//
// Env: NOTES_WEB_USER, NOTES_WEB_PASSWORD (required)
//      NOTES_URL    default https://labhealth.pro
//      COURIER_DIR  default Projects/courier   (vault-relative folder that holds todo/ doing/ done/ blocked/ docs/)

const BASE = (process.env.NOTES_URL || "https://labhealth.pro").replace(/\/+$/, "");
const DIR = (process.env.COURIER_DIR || "Projects/courier").replace(/^\/+|\/+$/g, "");
const USER = process.env.NOTES_WEB_USER || "";
const PASSWORD = process.env.NOTES_WEB_PASSWORD || "";
const ORIGIN = new URL(BASE).origin;
const TARGETS = ["done", "blocked"];
const BOARD = ["todo", "doing", ...TARGETS];
const RISKS = ["low", "medium", "high"];

// ---- notes-api client ------------------------------------------------------------------------------------------
let cookie = "";

async function login() {
  if (!USER || !PASSWORD) throw new Error("NOTES_WEB_USER / NOTES_WEB_PASSWORD are not set for this MCP server");
  const res = await fetch(BASE + "/notes/api/auth/login", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Requested-With": "notes-viewer", Origin: ORIGIN },
    body: JSON.stringify({ user: USER, password: PASSWORD }),
  });
  if (!res.ok) throw new Error(`login failed (${res.status})`);
  const set = res.headers.getSetCookie().find((c) => c.startsWith("notes_session="));
  if (!set) throw new Error("login gave no session cookie");
  cookie = set.split(";")[0];
}

async function api(method, path, { body, headers } = {}, retried = false) {
  if (!cookie) await login();
  const res = await fetch(BASE + path, {
    method,
    headers: { "X-Requested-With": "notes-viewer", Origin: ORIGIN, Cookie: cookie, ...headers },
    body,
  });
  if (res.status === 401 && !retried) {
    cookie = "";
    return api(method, path, { body, headers }, true);
  }
  return res;
}

async function fail(res, what) {
  let msg = "";
  try { msg = (await res.json()).error || ""; } catch {}
  throw new Error(`${what}: ${msg || "HTTP " + res.status} (${res.status})`);
}

const q = (p) => "path=" + encodeURIComponent(p);

async function getText(path) {
  const res = await api("GET", "/notes/api/file?" + q(path));
  if (res.status === 404) throw new Error(`no such note: ${path}`);
  if (!res.ok) await fail(res, "read failed");
  return { text: await res.text(), version: res.headers.get("X-Version") };
}

// Markdown notes under a folder, named relative to it.
async function listNotes(folder, { recursive = false } = {}) {
  const res = await api("GET", "/notes/api/index");
  if (!res.ok) await fail(res, "index failed");
  const prefix = `${folder}/`;
  return (await res.json()).files
    .filter((f) => f.p.startsWith(prefix) && /\.md$/i.test(f.p))
    .map((f) => ({ name: f.p.slice(prefix.length), bytes: f.s, modified: new Date(f.m).toISOString() }))
    .filter((n) => recursive || !n.name.includes("/"));
}

const listing = (rows, empty) => text(rows.length ? JSON.stringify(rows, null, 2) : empty);

// ---- names -----------------------------------------------------------------------------------------------------
// Free text -> a safe file name (for new notes).
function fileNameFromTitle(title) {
  let n = String(title || "")
    .replace(/[\\/:*?"<>|#^\[\]\x00-\x1f]/g, "-")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^\.+/, "")
    .replace(/[. ]+$/, "")
    .replace(/\.md$/i, "")
    .slice(0, 120)
    .trim();
  if (!n) throw new Error("title is empty after removing characters that are not allowed in file names");
  return n + ".md";
}

// Titles that differ only in case and punctuation count as the same: agents name git branches after them.
const titleKey = (name) => name.replace(/\.md$/i, "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-|-$/g, "") || name;

// Fails if one of the board folders already has a note with this title.
async function refuseSameTitle(file, columns, outcome) {
  for (const column of columns) {
    const same = (await listNotes(`${DIR}/${column}`)).find((n) => titleKey(n.name) === titleKey(file));
    if (same) throw new Error(`a note with this title already exists in ${column}: "${same.name}"; ${outcome}`);
  }
}

// A name given by the agent for an EXISTING note: must be a bare file name, no path tricks.
function existingName(name) {
  let n = String(name || "").trim();
  if (!n) throw new Error("name is required");
  if (/[\\/\x00]/.test(n) || n.startsWith(".") || n.includes("..")) throw new Error("name must be a plain file name from list_todo or list_doing");
  if (!/\.md$/i.test(n)) n += ".md";
  return n;
}

// A path given by the agent for a doc: relative to docs/, may name subfolders, must stay inside it.
function docPath(name) {
  let n = String(name || "").trim();
  if (!n) throw new Error("name is required");
  if (/[\\\x00]/.test(n) || n.split("/").some((part) => !part || part.startsWith("."))) {
    throw new Error("name must be a path from list_docs");
  }
  if (!/\.md$/i.test(n)) n += ".md";
  return n;
}

// Set one front matter property, adding the front matter if the note has none. The rest of the note is kept as it is.
function setProperty(note, key, value) {
  const eol = note.includes("\r\n") ? "\r\n" : "\n";
  const front = note.match(/^---\r?\n(?:(?!---\r?$).*\n)*?---(?=\r?\n|$)/m);
  if (!front || front.index !== 0) return `---${eol}${key}: ${value}${eol}---${eol}${eol}${note}`;
  const lines = front[0].split(eol);
  const at = lines.findIndex((l) => l.startsWith(`${key}:`));
  if (at < 0) lines.splice(-1, 0, `${key}: ${value}`);
  else lines[at] = `${key}: ${value}`;
  return lines.join(eol) + note.slice(front[0].length);
}

// Move a note between two board folders.
async function moveNote(file, from, to) {
  const res = await api("POST", "/notes/api/move", {
    body: JSON.stringify({ from: `${DIR}/${from}/${file}`, to: `${DIR}/${to}/${file}` }),
    headers: { "Content-Type": "application/json" },
  });
  if (res.status === 404) throw new Error(`no such note in ${from}: ${file}`);
  if (res.status === 409) throw new Error(`"${file}" already exists in ${to}; nothing moved`);
  if (!res.ok) await fail(res, "move failed");
}

// ---- tools -----------------------------------------------------------------------------------------------------
const text = (s) => ({ content: [{ type: "text", text: s }] });

const tools = {
  add_todo: {
    description: `Create a new note in ${DIR}/todo. Fails if todo, doing, blocked or done already has a note with the same title, ignoring case and punctuation.`,
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string", description: "Note title; becomes the file name (<title>.md)." },
        body: { type: "string", description: "Markdown content of the note (what needs to be done, context, acceptance criteria)." },
      },
      required: ["title"],
      additionalProperties: false,
    },
    async run({ title, body }) {
      const name = fileNameFromTitle(title);
      const path = `${DIR}/todo/${name}`;
      await refuseSameTitle(name, BOARD, "nothing created");
      const res = await api("PUT", "/notes/api/file?" + q(path), {
        body: Buffer.from(typeof body === "string" ? body : "", "utf8"),
        headers: { "If-None-Match": "*", "Content-Type": "text/markdown; charset=utf-8" },
      });
      if (res.status === 409) throw new Error(`a todo note named "${name}" already exists`);
      if (!res.ok) await fail(res, "create failed");
      return text(`Created todo/${name}`);
    },
  },

  list_todo: {
    description: `List the notes waiting in ${DIR}/todo (file name, size, last modified).`,
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    async run() {
      return listing(await listNotes(`${DIR}/todo`), "No notes in todo.");
    },
  },

  list_blocked: {
    description: `List the notes in ${DIR}/blocked, work that cannot continue (file name, size, last modified).`,
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    async run() {
      return listing(await listNotes(`${DIR}/blocked`), "No notes in blocked.");
    },
  },

  list_done: {
    description: `List the notes in ${DIR}/done, finished work (file name, size, last modified).`,
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    async run() {
      return listing(await listNotes(`${DIR}/done`), "No notes in done.");
    },
  },

  start_todo: {
    description: `Move a note from ${DIR}/todo to ${DIR}/doing, i.e. start work on it. Use only when the user asks for that task. Fails if a note with that name is already in doing, or blocked or done has one with the same title.`,
    inputSchema: {
      type: "object",
      properties: { name: { type: "string", description: "File name from list_todo." } },
      required: ["name"],
      additionalProperties: false,
    },
    async run({ name }) {
      const file = existingName(name);
      await refuseSameTitle(file, TARGETS, "nothing moved");
      await moveNote(file, "todo", "doing");
      return text(`Moved ${file}: todo -> doing`);
    },
  },

  list_doing: {
    description: `List the notes currently in ${DIR}/doing (file name, size, last modified).`,
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    async run() {
      return listing(await listNotes(`${DIR}/doing`), "No notes in doing.");
    },
  },

  read_doing: {
    description: `Read the full text of one note in ${DIR}/doing. Use a name returned by list_doing.`,
    inputSchema: {
      type: "object",
      properties: { name: { type: "string", description: "File name, e.g. 'Fix login.md'." } },
      required: ["name"],
      additionalProperties: false,
    },
    async run({ name }) {
      const { text: t } = await getText(`${DIR}/doing/${existingName(name)}`);
      return text(t);
    },
  },

  list_docs: {
    description: `List the project documentation notes in ${DIR}/docs, subfolders included (path inside docs, size, last modified).`,
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    async run() {
      return listing(await listNotes(`${DIR}/docs`, { recursive: true }), "No notes in docs.");
    },
  },

  read_doc: {
    description: `Read the full text of one documentation note in ${DIR}/docs. Use a name returned by list_docs.`,
    inputSchema: {
      type: "object",
      properties: { name: { type: "string", description: "Path inside docs, e.g. 'Deploy.md' or 'api/Auth.md'." } },
      required: ["name"],
      additionalProperties: false,
    },
    async run({ name }) {
      const { text: t } = await getText(`${DIR}/docs/${docPath(name)}`);
      return text(t);
    },
  },

  set_risk: {
    description: `Set the "risk" property of a note in ${DIR}/doing. The rest of the note is not changed.`,
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "File name from list_doing." },
        risk: { type: "string", enum: RISKS },
      },
      required: ["name", "risk"],
      additionalProperties: false,
    },
    async run({ name, risk }) {
      if (!RISKS.includes(risk)) throw new Error(`"risk" must be one of: ${RISKS.join(", ")}`);
      const file = existingName(name);
      const path = `${DIR}/doing/${file}`;
      const { text: cur, version } = await getText(path);
      const res = await api("PUT", "/notes/api/file?" + q(path), {
        body: Buffer.from(setProperty(cur, "risk", risk), "utf8"),
        headers: { "If-Match": version, "Content-Type": "text/markdown; charset=utf-8" },
      });
      if (!res.ok) await fail(res, "update failed");
      return text(`Set risk of ${file} to ${risk}`);
    },
  },

  move_doing: {
    description: `Move a note from ${DIR}/doing to ${DIR}/done or ${DIR}/blocked. Optionally append a short comment to the note (e.g. the reason it is blocked, or a summary of what was done). Fails if a note with that name already exists in the target.`,
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "File name from list_doing." },
        to: { type: "string", enum: TARGETS },
        comment: { type: "string", description: "Optional. Appended to the end of the note under a dated heading." },
      },
      required: ["name", "to"],
      additionalProperties: false,
    },
    async run({ name, to, comment }) {
      if (!TARGETS.includes(to)) throw new Error(`"to" must be one of: ${TARGETS.join(", ")}`);
      const file = existingName(name);
      const dest = `${DIR}/${to}/${file}`;
      await moveNote(file, "doing", to);
      let msg = `Moved ${file}: doing -> ${to}`;
      if (typeof comment === "string" && comment.trim()) {
        try {
          const { text: cur, version } = await getText(dest);
          const stamp = new Date().toLocaleDateString("sv-SE"); // local date as YYYY-MM-DD
          const next = cur.replace(/\s*$/, "") + `\n\n## ${to === "done" ? "Done" : "Blocked"} (${stamp})\n\n${comment.trim()}\n`;
          const put = await api("PUT", "/notes/api/file?" + q(dest), {
            body: Buffer.from(next, "utf8"),
            headers: { "If-Match": version, "Content-Type": "text/markdown; charset=utf-8" },
          });
          if (!put.ok) await fail(put, "comment failed");
          msg += " (comment added)";
        } catch (e) {
          msg += ` -- but the comment was NOT added: ${e.message}`;
        }
      }
      return text(msg);
    },
  },
};

// ---- MCP over stdio (newline-delimited JSON-RPC 2.0) ------------------------------------------------------------
const send = (m) => process.stdout.write(JSON.stringify(m) + "\n");

async function handle(msg) {
  const { id, method, params } = msg;
  const isRequest = id !== undefined && id !== null;
  try {
    if (method === "initialize") {
      return send({
        jsonrpc: "2.0", id,
        result: {
          protocolVersion: params?.protocolVersion || "2025-06-18",
          capabilities: { tools: {} },
          serverInfo: { name: "courier-notes", version: "1.0.0" },
        },
      });
    }
    if (method === "ping") return send({ jsonrpc: "2.0", id, result: {} });
    if (method === "tools/list") {
      return send({
        jsonrpc: "2.0", id,
        result: { tools: Object.entries(tools).map(([name, t]) => ({ name, description: t.description, inputSchema: t.inputSchema })) },
      });
    }
    if (method === "tools/call") {
      const tool = tools[params?.name];
      if (!tool) return send({ jsonrpc: "2.0", id, error: { code: -32602, message: `unknown tool: ${params?.name}` } });
      try {
        return send({ jsonrpc: "2.0", id, result: await tool.run(params.arguments || {}) });
      } catch (e) {
        return send({ jsonrpc: "2.0", id, result: { isError: true, content: [{ type: "text", text: String(e.message || e) }] } });
      }
    }
    if (isRequest) send({ jsonrpc: "2.0", id, error: { code: -32601, message: `method not found: ${method}` } });
  } catch (e) {
    if (isRequest) send({ jsonrpc: "2.0", id, error: { code: -32603, message: String(e.message || e) } });
  }
}

let buf = "";
const inflight = new Set();
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  let i;
  while ((i = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    try { const p = handle(JSON.parse(line)); inflight.add(p); p.finally(() => inflight.delete(p)); } catch { send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } }); }
  }
});
process.stdin.on("end", () => Promise.allSettled([...inflight]).then(() => process.exit(0)));
