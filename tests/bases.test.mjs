import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
const B = createRequire(import.meta.url)("../viewer/bases.js");

const REAL_BASE = `filters:
  and:
    - file.inFolder("DevMark")
    - file.ext == "md"
views:
  - type: kanban
    name: Kanban
    groupBy:
      property: file.folder
      direction: ASC
    groupOrder:
      - DevMark/todo
      - DevMark/doing
      - DevMark/blocked
      - DevMark/done
    order:
      - file.name
      - crm_project
    columnWidth: 280
    hideEmptyColumns: false
    columnOrder: '{"note.status":["todo","doing","blocked","done"]}'
    collapsedColumns: '{"note.status":["in-progress","open","none"]}'
`;

const rec = (path, props, extra = {}) => {
  const parts = path.split("/"), file = parts.pop(), dot = file.lastIndexOf(".");
  return { path, name: file.slice(0, dot), ext: file.slice(dot + 1), folder: parts.join("/"), size: 10, mtime: new Date("2026-12-20T10:00:00Z"), props: props ?? null, _props: props, ...extra };
};
const vault = () => [
  rec("DevMark/todo/b task.md", { crm_project: "callstata", dateCreated: new Date("2026-12-18T09:00:00Z") }),
  rec("DevMark/todo/a task.md", { crm_project: "mobile" }),
  rec("DevMark/todo/a10 task.md", {}),
  rec("DevMark/todo/a2 task.md", { crm_project: null }),
  rec("DevMark/doing/work.md", { crm_project: "callstata" }),
  rec("DevMark/done/old.md", { crm_project: "x" }),
  rec("DevMark/devmark_task.py", null),
  rec("DevMark/__pycache__/x.pyc", null),
  rec("DevMarkOther/todo/no.md", { crm_project: "no" }),
  rec("Other/DevMark/nested.md", { crm_project: "no" }),
  rec("Notes/note.md", { tags: ["project/alpha", "x"], status: "open" }),
];
const loader = (calls) => async (r) => { calls.push(r.path); r.props = r._props ?? {}; };
const run = async (baseText, files = vault(), viewIndex = 0, calls = []) => {
  const base = B.parseBase(baseText);
  const sel = await B.selectRows(base, base.views[viewIndex], files, { loadProps: loader(calls), now: new Date("2026-12-24T00:00:00Z") });
  return { base, sel, calls };
};

test("the real kanban base: picks DevMark/*.md only, never prefixes, never other extensions", async () => {
  const { sel } = await run(REAL_BASE);
  assert.deepEqual(sel.rows.map((r) => r.path).sort(), [
    "DevMark/doing/work.md", "DevMark/done/old.md", "DevMark/todo/a task.md", "DevMark/todo/a10 task.md", "DevMark/todo/a2 task.md", "DevMark/todo/b task.md"]);
  assert.deepEqual(sel.warnings, []);
});

test("the real kanban base: columns follow groupOrder, empty columns stay, cards sorted naturally", async () => {
  const { base, sel } = await run(REAL_BASE);
  const g = B.groupKanban(base, base.views[0], sel.rows, sel.now, () => {});
  assert.deepEqual(g.columns.map((c) => c.key), ["DevMark/todo", "DevMark/doing", "DevMark/blocked", "DevMark/done"]);
  assert.deepEqual(g.columns.map((c) => c.rows.length), [4, 1, 0, 1]);          // "blocked" is empty but still shown
  assert.deepEqual(g.columns[0].rows.map((r) => r.name), ["a task", "a2 task", "a10 task", "b task"]);   // natural order: a2 before a10
  assert.equal(B.display(B.getProp(base, g.columns[0].rows[0], "crm_project")), "mobile");
});

test("file-level filters short-circuit: front matter is only loaded for notes that pass them", async () => {
  const text = `filters:\n  and:\n    - file.inFolder("DevMark/todo")\n    - crm_project == "callstata"\nviews:\n  - type: table\n    name: T\n`;
  const calls = [];
  const { sel } = await run(text, vault(), 0, calls);
  assert.deepEqual(sel.rows.map((r) => r.path), ["DevMark/todo/b task.md"]);
  assert.ok(calls.every((p) => p.startsWith("DevMark/todo/")), "properties were only loaded for notes in the folder: " + calls.join(", "));
});

test("hideEmptyColumns hides them; unknown group values are appended; empty value groups last", async () => {
  const text = REAL_BASE.replace("hideEmptyColumns: false", "hideEmptyColumns: true");
  const { base, sel } = await run(text);
  assert.deepEqual(B.groupKanban(base, base.views[0], sel.rows, sel.now, () => {}).columns.map((c) => c.key), ["DevMark/todo", "DevMark/doing", "DevMark/done"]);
  const byProject = JSON.parse(JSON.stringify({ views: [{ type: "kanban", groupBy: { property: "crm_project" } }] }));
  const files = vault().filter((r) => r.path.startsWith("DevMark/") && r.ext === "md");
  files.forEach((r) => { r.props = r._props; });
  const g = B.groupKanban({ formulas: {}, properties: {} }, byProject.views[0], files, new Date(), () => {});
  assert.deepEqual(g.columns.map((c) => c.key), ["callstata", "mobile", "x", ""]);           // '' = no value, always last
  assert.equal(g.columns.at(-1).none, true);
});

test("expression language", async () => {
  const f = rec("Notes/note.md", { tags: ["project/alpha", "x"], status: "open", n: 3, due: new Date("2026-12-25T00:00:00Z"), title: "Hello World", arr: [1, 2] });
  const now = new Date("2026-12-24T00:00:00Z");
  const t = (src, formulas = {}) => B.evaluate(B.compile(src), { file: f, formulas, now, warn() {} });
  assert.equal(t('status == "open"'), true);
  assert.equal(t('status != "open"'), false);
  assert.equal(t('n > 2 && n < 5'), true);
  assert.equal(t('!(n > 2) || status == "open"'), true);
  assert.equal(t('file.hasTag("project")'), true);              // nested tags match their parent
  assert.equal(t('file.hasTag("other")'), false);
  assert.equal(t('title.contains("World")'), true);
  assert.equal(t('title.lower().startsWith("hello")'), true);
  assert.equal(t('arr.contains(2)'), true);
  assert.equal(t('arr.length'), 2);
  assert.equal(t('missing.isEmpty()'), true);
  assert.equal(t('due > now()'), true);
  assert.equal(t('due < now() + "7d"'), true);
  assert.equal(t('due < now() + "12h"'), false);
  assert.equal(t('file.ext == "md" && file.name == "note"'), true);
  assert.equal(t('file.folder == "Notes"'), true);
  assert.equal(t('if(n > 1, "big", "small")'), "big");
  assert.equal(t('formula.double', { double: "n * 2" }), 6);
  assert.equal(t('note.status'), "open");
  assert.equal(t('note["status"]'), "open");
  assert.equal(t('"a" + "b"'), "ab");
  assert.throws(() => t('nope()'), /unknown function/);
  assert.throws(() => t('status =='), /unexpected/);
});

test("a broken expression becomes a warning, not a crash, and excludes the note", async () => {
  const text = `filters: 'doesNotExist(1)'\nviews:\n  - type: table\n    name: T\n`;
  const { sel } = await run(text);
  assert.equal(sel.rows.length, 0);
  assert.match(sel.warnings.join(" "), /unknown function/);
});

test("front matter parsing", () => {
  const ok = B.parseFrontMatter("---\ncrm_project: callstata\ndateCreated: 2026-12-18T16:01:28+07:00\ncrm_task_id:\n---\n\n## Work log\n");
  assert.equal(ok.complete, true);
  assert.equal(ok.props.crm_project, "callstata");
  assert.ok(ok.props.dateCreated instanceof Date);
  assert.equal(ok.props.dateCreated.toISOString(), "2026-12-18T09:01:28.000Z");   // +07:00 handled
  assert.equal(ok.props.crm_task_id, null);
  assert.deepEqual(B.parseFrontMatter("# no front matter\n").props, {});
  assert.equal(B.parseFrontMatter("---\na: 1\nb: 2").complete, false);         // chunk ended before the closing ---
  assert.deepEqual(B.parseFrontMatter("---\n: : bad yaml [\n---\nbody").props, {});   // bad YAML never throws
  assert.deepEqual(B.parseFrontMatter("---\r\ntitle: x\r\n---\r\nbody").props, { title: "x" });
});

test("other view types and filters on views", async () => {
  const text = `filters:\n  and:\n    - file.ext == "md"\nviews:\n  - type: table\n    name: T\n    filters:\n      and:\n        - file.inFolder("DevMark/todo")\n    order: [file.name, crm_project]\n    sort:\n      - property: file.name\n        direction: DESC\n`;
  const { base, sel } = await run(text);
  assert.deepEqual(B.sortRows(sel.rows, base.views[0], base, sel.now, () => {}).map((r) => r.name), ["b task", "a10 task", "a2 task", "a task"]);
});

test("display values", () => {
  assert.equal(B.display(new Date("2026-12-18T00:00:00")), "2026-12-18");
  assert.equal(B.display(["a", "b"]), "a, b");
  assert.equal(B.display("[[Note|alias]] and [[Other]]"), "alias and Other");
  assert.equal(B.display(null), "");
  assert.equal(B.display(false), "false");
});

test("this.file is the .base file itself", async () => {
  const text = `filters:\n  and:\n    - file.inFolder(this.file.folder)\n    - file.ext == "md"\nviews:\n  - type: kanban\n`;
  const base = B.parseBase(text);
  base.self = rec("DevMark/tasks.base", {});
  const sel = await B.selectRows(base, base.views[0], vault(), { loadProps: loader([]) });
  assert.equal(sel.rows.length, 6);
  assert.ok(sel.rows.every((r) => r.path.startsWith("DevMark/")));
  assert.deepEqual(sel.warnings, []);
});

test("an unsupported use of this is reported, not silently empty", async () => {
  const { sel } = await run(`filters:\n  and:\n    - file.inFolder(this.file.folder)\nviews:\n  - type: table\n`);
  assert.equal(sel.rows.length, 0);
  assert.match(sel.warnings.join(), /this\.file is not supported/);
});
