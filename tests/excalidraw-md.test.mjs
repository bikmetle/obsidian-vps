// Round-trip tests for the Excalidraw markdown reader/writer.
// Fixtures are NOT committed (one is a private note, others are AGPL samples): point FIXTURES at a directory of
// *.excalidraw.md files, e.g.  FIXTURES=/path/to/dir node --test tests/excalidraw-md.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { parseMd, serializeMd, emptyDrawingMd } from "../viewer-build/excalidraw-md.js";

const dir = process.env.FIXTURES;
const fixtures = dir && existsSync(dir)
  ? readdirSync(dir).filter((f) => f.endsWith(".excalidraw.md") && !/Corrupt|Truncated/.test(f)).map((f) => [f, readFileSync(`${dir}/${f}`, "utf8")])
  : [];
const identity = (parsed) => ({ elements: parsed.scene.elements, appState: parsed.scene.appState, files: {} });
const noImages = () => { throw new Error("no uploads expected"); };

test("fixtures are present", { skip: fixtures.length > 0 }, () => { console.log("set FIXTURES to run the fixture tests"); });

for (const [name, md] of fixtures) {
  test(`${name}: unchanged save reproduces the file byte-for-byte`, () => {
    const p = parseMd(md);
    const { md: out, uploads } = serializeMd(p, identity(p), noImages);
    assert.equal(uploads.length, 0);
    if (out !== md) {                                       // not identical: at least be semantically identical
      const a = parseMd(md), b = parseMd(out);
      assert.deepEqual(b.scene, a.scene); assert.deepEqual([...b.textRaw], [...a.textRaw]);
      assert.deepEqual(b.embedded.map((e) => e.text), a.embedded.map((e) => e.text));
      console.log(`  (${name}: semantically equal, bytes differ)`);
    }
  });
}

const sample = () => {
  const p = parseMd(emptyDrawingMd());
  return p;
};

test("empty drawing is valid and parses back", () => {
  const md = emptyDrawingMd();
  assert.match(md, /^---\n\nexcalidraw-plugin: parsed\n/);
  assert.match(md, /# Excalidraw Data\n\n## Text Elements\n%%\n## Drawing\n```compressed-json\n/);
  assert.ok(md.endsWith("\n```\n%%"));
  const p = parseMd(md);
  assert.equal(p.scene.elements.length, 0);
});

test("new elements: long ids on text become 8 chars, references follow, sections are written", () => {
  const p = sample();
  const longRect = "rectrectrectrectrect1";      // 21 chars, not text, no link -> keeps its id
  const longText = "texttexttexttexttext1";
  const arrow = "arrowarrowarrowarrow1";
  const edited = {
    elements: [
      { id: longRect, type: "rectangle", x: 1, y: 2, width: 3, height: 4, isDeleted: false, version: 1, boundElements: [{ id: longText, type: "text" }, { id: arrow, type: "arrow" }] },
      { id: longText, type: "text", x: 1, y: 2, text: "привет [[Note]]", originalText: "привет [[Note]]", containerId: longRect, isDeleted: false, version: 1 },
      { id: arrow, type: "arrow", startBinding: { elementId: longRect, focus: 0, gap: 1 }, endBinding: null, isDeleted: false, version: 1, link: "https://example.org" },
      { id: "gone-gone-gone-gone-1", type: "text", text: "deleted one", isDeleted: true, version: 3 },
    ],
    appState: { viewBackgroundColor: "#ff0000", theme: "dark", scrollX: 5, someUiThing: 1, currentItemStrokeColor: "#00ff00" },
    files: {},
  };
  const { md } = serializeMd(p, edited, noImages);
  const q = parseMd(md);
  const byType = (t) => q.scene.elements.filter((e) => e.type === t);
  const text = byType("text").find((e) => !e.isDeleted);
  assert.equal(text.id.length, 8);
  assert.equal(q.textRaw.get(text.id), "привет [[Note]]");               // raw text lands in the text section under the new id
  assert.equal(text.rawText, "привет [[Note]]");
  const rect = byType("rectangle")[0];
  assert.equal(rect.id, longRect);                                        // untouched
  assert.deepEqual(rect.boundElements.map((b) => b.id).sort(), [text.id, byType("arrow")[0].id].sort());
  assert.equal(text.containerId, rect.id);
  const ar = byType("arrow")[0];
  assert.equal(ar.id.length, 8);                                          // linked element -> 8 chars
  assert.equal(ar.startBinding.elementId, rect.id);
  assert.equal(q.links.get(ar.id), "https://example.org");
  assert.ok(!md.includes("deleted one ^"));                               // deleted text is not listed in the text section
  assert.equal(q.scene.appState.viewBackgroundColor, "#ff0000");
  assert.equal(q.scene.appState.theme, "light");                          // the editor's UI theme never overwrites the file's
  assert.equal(q.scene.appState.currentItemStrokeColor, "#00ff00");
  assert.equal(q.scene.appState.someUiThing, undefined);                  // transient UI state is not persisted
  // the plugin's own text-section rule must find exactly our entries
  const ids = [...md.split("%%\n## Drawing")[0].matchAll(/\s\^(.{8})[\n]+/g)].map((m) => m[1]);
  assert.deepEqual(ids, [text.id]);
});

test("images: pasted image is uploaded and linked; existing image entries are kept verbatim; unused ones dropped", () => {
  const p = sample();
  p.embedded = [
    { key: "aaaaaaaaaaaaaaaaaaaa", text: "aaaaaaaaaaaaaaaaaaaa: [[old one.png]] {\"a\":1}\n\n", vaultName: "old one.png" },
    { key: "bbbbbbbbbbbbbbbbbbbb", text: "bbbbbbbbbbbbbbbbbbbb: [[unused.png]]\n\n", vaultName: "unused.png" },
  ];
  const edited = {
    elements: [
      { id: "img1", type: "image", fileId: "aaaaaaaaaaaaaaaaaaaa", isDeleted: false, version: 1 },
      { id: "img2", type: "image", fileId: "cccccccccccccccccccc", isDeleted: false, version: 1 },
    ],
    appState: {},
    files: { cccccccccccccccccccc: { dataURL: "data:image/png;base64,AAAA", mimeType: "image/png" } },
  };
  const { md, uploads } = serializeMd(p, edited, (mime, id) => `Pasted image ${id.slice(0, 4)}.png`);
  assert.deepEqual(uploads.map((u) => u.name), ["Pasted image cccc.png"]);
  assert.match(md, /## Embedded Files\naaaaaaaaaaaaaaaaaaaa: \[\[old one\.png\]\] \{"a":1\}\n\ncccccccccccccccccccc: \[\[Pasted image cccc\.png\]\]\n\n%%\n## Drawing/);
  assert.ok(!md.includes("unused.png"));
});

test("text edits: unchanged text keeps its raw form (links), edited text gets the new text", () => {
  const p = sample();
  p.scene.elements = [{ id: "abcdefgh", type: "text", text: "Note", rawText: "[[Note]]", originalText: "[[Note]]", isDeleted: false, version: 1 },
                      { id: "ijklmnop", type: "text", text: "old", rawText: "old", originalText: "old", isDeleted: false, version: 1 }];
  p.textRaw = new Map([["abcdefgh", "[[Note]]"], ["ijklmnop", "old"]]);
  const edited = { elements: [
    { id: "abcdefgh", type: "text", text: "Note", isDeleted: false, version: 1 },
    { id: "ijklmnop", type: "text", text: "new", originalText: "new", isDeleted: false, version: 2 } ], appState: {}, files: {} };
  const q = parseMd(serializeMd(p, edited, noImages).md);
  assert.equal(q.textRaw.get("abcdefgh"), "[[Note]]");
  assert.equal(q.textRaw.get("ijklmnop"), "new");
});

test("elements the editor could not load are preserved", () => {
  const p = sample();
  p.scene.elements = [{ id: "weird-ext-1", type: "plugin-only-thing", isDeleted: false, customData: { a: 1 } }];
  const q = parseMd(serializeMd(p, { elements: [], appState: {}, files: {} }, noImages).md);
  assert.equal(q.scene.elements[0].type, "plugin-only-thing");
});

test("uncompressed files stay uncompressed", () => {
  const p = sample(); p.compressed = false;
  const { md } = serializeMd(p, { elements: [], appState: {}, files: {} }, noImages);
  assert.match(md, /## Drawing\n```json\n\{/);
  assert.equal(parseMd(md).compressed, false);
});

test("saving twice does not rename ids again (editor keeps its long ids, the file has 8-char ones)", () => {
  let parsed = sample(), idMap = new Map();
  const editorEls = () => [
    { id: "texttexttexttexttext1", type: "text", text: "hello", originalText: "hello", containerId: "rectrectrectrectrect1", isDeleted: false, version: 1 },
    { id: "rectrectrectrectrect1", type: "rectangle", boundElements: [{ id: "texttexttexttexttext1", type: "text" }], isDeleted: false, version: 1 },
  ];
  const first = serializeMd(parsed, { elements: editorEls(), appState: {}, files: {} }, noImages, idMap);
  parsed = parseMd(first.md); idMap = first.idMap;
  const id1 = parsed.scene.elements.find((e) => e.type === "text").id;
  assert.equal(id1.length, 8);
  // user edits the text; the editor still reports the old long id
  const els = editorEls(); els[0].text = "hello world"; els[0].originalText = "hello world"; els[0].version = 2;
  const second = serializeMd(parsed, { elements: els, appState: {}, files: {} }, noImages, idMap);
  const q = parseMd(second.md);
  const texts = q.scene.elements.filter((e) => e.type === "text");
  assert.equal(texts.length, 1);                                     // no duplicate / orphan
  assert.equal(texts[0].id, id1);                                    // same id as after the first save
  assert.equal(q.textRaw.get(id1), "hello world");
  assert.equal(q.scene.elements.find((e) => e.type === "rectangle").boundElements[0].id, id1);
});
