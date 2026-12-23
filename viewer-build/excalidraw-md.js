// Reader for the Obsidian Excalidraw plugin's "*.excalidraw.md" format.
// Written from the format as it appears in files (and the plugin's loader regexes); no plugin code is copied.
//
// Layout consumed:
//   <header: front matter + banner>
//   # Excalidraw Data
//
//   ## Text Elements / ## Element Links   (not needed: the drawing holds them too)
//   ## Embedded Files           (optional)   <fileId>: [[<vault file>]]
//   %%
//   ## Drawing
//   ```compressed-json | json
//   ...
//   ```
//   %%
import LZString from "lz-string";

const HEAD_RE = /^(%%\n)?# Excalidraw Data[ \t]*\n/m;
const DRAWING_RE = /\n##? Drawing\n[^`]*```(compressed-json|json)\n([\s\S]*?)```/;
function section(body, name) {            // content of "## <name>\n" up to the next "## " heading (or end)
  const m = new RegExp(`(?:^|\\n)## ${name}[ \\t]*\\n`).exec(body);
  if (!m) return null;
  const start = m.index + m[0].length;
  const next = /\n## [A-Za-z ]+\n/.exec(body.slice(start));
  return body.slice(start, next ? start + next.index + 1 : undefined);
}

export function parseMd(md) {
  const h = HEAD_RE.exec(md);
  if (!h) throw new Error("Not an Excalidraw plugin file (no '# Excalidraw Data' section)");
  const rest = md.slice(h.index + h[0].length);
  const d = DRAWING_RE.exec(rest);
  if (!d) throw new Error("No '## Drawing' block found");
  const raw = d[1] === "compressed-json" ? LZString.decompressFromBase64(d[2].replace(/\s+/g, "")) : d[2];
  if (!raw) throw new Error("Could not decompress drawing data");
  const scene = JSON.parse(raw.slice(0, raw.lastIndexOf("}") + 1));
  scene.elements = scene.elements || [];
  scene.appState = scene.appState || {};
  scene.files = scene.files || {};

  const before = rest.slice(0, d.index).replace(/\n?%%\s*$/, "");      // sections above the drawing
  const fileSec = section(before, "Embedded Files") ?? "";
  const embedded = [...fileSec.matchAll(/(?:^|\n\n)([\w\d]+):[ \t]*!?\[\[([^\]|#]*)/g)]
    .map((m) => ({ key: m[1], vaultName: m[2].trim() }));
  return { scene, embedded };
}
