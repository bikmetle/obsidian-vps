// Tests for the Excalidraw markdown reader (node_modules of viewer-build needed for lz-string).
// Fixtures are NOT committed (one is a private note, others are AGPL samples): point FIXTURES at a directory of
// *.excalidraw.md files, e.g.  FIXTURES=/path/to/dir node --test tests/excalidraw-md.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { parseMd } from "../viewer-build/excalidraw-md.js";

const LZString = createRequire(new URL("../viewer-build/package.json", import.meta.url))("lz-string");
const scene = { type: "excalidraw", elements: [{ id: "abcdefgh", type: "text", text: "привет" }], appState: { viewBackgroundColor: "#ffffff" } };
const file = (block, extra = "") =>
  "---\nexcalidraw-plugin: parsed\n---\n# Excalidraw Data\n\n## Text Elements\nпривет ^abcdefgh\n\n" + extra + "%%\n## Drawing\n" + block + "\n%%";

test("compressed drawing, split in chunks", () => {
  const c = LZString.compressToBase64(JSON.stringify(scene));
  const p = parseMd(file("```compressed-json\n" + c.slice(0, 40) + "\n\n" + c.slice(40) + "\n```"));
  assert.deepEqual(p.scene.elements, scene.elements);
  assert.deepEqual(p.scene.files, {});
  assert.deepEqual(p.embedded, []);
});

test("plain json drawing with embedded files", () => {
  const extra = "## Embedded Files\naaaa: [[old one.png]] {\"a\":1}\n\nbbbb: https://example.org/x.png\n\ncccc: ![[dir/two.svg|100]]\n\n";
  const p = parseMd(file("```json\n" + JSON.stringify(scene) + "\n```", extra));
  assert.equal(p.scene.elements.length, 1);
  assert.deepEqual(p.embedded, [{ key: "aaaa", vaultName: "old one.png" }, { key: "cccc", vaultName: "dir/two.svg" }]);
});

test("not a drawing", () => {
  assert.throws(() => parseMd("# just a note\n"), /Not an Excalidraw/);
  assert.throws(() => parseMd("# Excalidraw Data\n\nnothing\n"), /No '## Drawing'/);
});

const dir = process.env.FIXTURES;
if (dir && existsSync(dir)) {
  for (const name of readdirSync(dir).filter((f) => f.endsWith(".excalidraw.md") && !/Corrupt|Truncated/.test(f))) {
    test(`${name}: parses`, () => { assert.ok(Array.isArray(parseMd(readFileSync(`${dir}/${name}`, "utf8")).scene.elements)); });
  }
}
