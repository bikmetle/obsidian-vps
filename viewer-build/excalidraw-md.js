// Reader/writer for the Obsidian Excalidraw plugin's "*.excalidraw.md" format.
// Written from the format as it appears in files (and the plugin's loader regexes); no plugin code is copied.
//
// Layout produced/consumed:
//   <header: front matter + banner, kept verbatim>
//   # Excalidraw Data
//
//   ## Text Elements
//   <raw text> ^<8-char id>
//   ## Element Links            (optional)   <8-char id>: <link>
//   ## Embedded Files           (optional)   <fileId>: [[<vault file>]]   (or hyperlink / $$latex$$ entries, kept verbatim)
//   %%
//   ## Drawing
//   ```compressed-json | json
//   ...
//   ```
//   %%
import LZString from "lz-string";

const HEAD_RE = /^(%%\n)?# Excalidraw Data[ \t]*\n/m;
const DRAWING_RE = /\n##? Drawing\n[^`]*```(compressed-json|json)\n([\s\S]*?)```/;
const ID_ALPHABET = "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ";

export const DEFAULT_HEADER =
  "---\n\nexcalidraw-plugin: parsed\ntags: [excalidraw]\n\n---\n" +
  "==\u26A0  Switch to EXCALIDRAW VIEW in the MORE OPTIONS menu of this document. \u26A0== " +
  "You can decompress Drawing data with the command palette: 'Decompress current Excalidraw file'. " +
  "For more info check in plugin settings under 'Saving'\n\n\n";

export function randomId8(taken = new Set()) {
  for (;;) {
    let s = "";
    const buf = new Uint8Array(8);
    crypto.getRandomValues(buf);
    for (const b of buf) s += ID_ALPHABET[b % ID_ALPHABET.length];
    if (!taken.has(s)) return s;
  }
}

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
  const header = md.slice(0, h.index);
  const commentedOut = !!h[1];
  const rest = md.slice(h.index + h[0].length);
  const d = DRAWING_RE.exec(rest);
  if (!d) throw new Error("No '## Drawing' block found");
  const compressed = d[1] === "compressed-json";
  const raw = compressed ? LZString.decompressFromBase64(d[2].replace(/\s+/g, "")) : d[2];
  if (!raw) throw new Error("Could not decompress drawing data");
  const scene = JSON.parse(raw.slice(0, raw.lastIndexOf("}") + 1));
  scene.elements = scene.elements || [];
  scene.appState = scene.appState || {};
  scene.files = scene.files || {};

  const before = rest.slice(0, d.index).replace(/\n?%%\s*$/, "");      // sections above the drawing
  const textSec = section(before, "Text Elements") ?? "";
  const linkSec = section(before, "Element Links") ?? "";
  const fileSec = section(before, "Embedded Files") ?? "";

  const dummy = textSec.startsWith("\n^_dummy!_\n");                   // plugin option "add dummy text element"
  const textRaw = new Map();
  let pos = 0;
  for (const m of textSec.matchAll(/\s\^(.{8})[\n]+/g)) {              // same rule the plugin's loader uses
    textRaw.set(m[1], textSec.slice(pos, m.index));
    pos = m.index + m[0].length;
  }
  const links = new Map();
  for (const m of linkSec.matchAll(/^(.{8}):\s*(.*)$/gm)) links.set(m[1], m[2]);

  const embedded = [];                                                 // verbatim entries keyed by fileId
  const bounds = [...fileSec.matchAll(/(?:^|\n\n)([\w\d]+):[ \t]*/g)];
  bounds.forEach((m, i) => {
    const start = m.index + (m[0].startsWith("\n\n") ? 2 : 0);
    const end = i + 1 < bounds.length ? bounds[i + 1].index : fileSec.length;
    const text = fileSec.slice(start, end).replace(/\n*$/, "\n\n");
    const v = /^[\w\d]+:\s*!?\[\[([^\]|#]*)/.exec(text);
    embedded.push({ key: m[1], text, vaultName: v ? v[1].trim() : null });
  });
  return { header, commentedOut, compressed, dummy, scene, textRaw, links, embedded };
}

// ---- id handling (the plugin matches "^<8 chars>" in the text section, and renames longer ids on load) ----
function renameRefs(elements, map) {      // apply an id -> id map to ids and to every reference between elements
  if (!map.size) return elements;
  const re = (id) => (map.has(id) ? map.get(id) : id);
  return elements.map((e) => {
    const n = { ...e, id: re(e.id) };
    if (n.containerId) n.containerId = re(n.containerId);
    if (n.frameId) n.frameId = re(n.frameId);
    if (Array.isArray(n.boundElements)) n.boundElements = n.boundElements.map((b) => ({ ...b, id: re(b.id) }));
    for (const k of ["startBinding", "endBinding"]) if (n[k] && n[k].elementId) n[k] = { ...n[k], elementId: re(n[k].elementId) };
    return n;
  });
}

function remapIds(elements, shouldRemap) {
  const taken = new Set(elements.map((e) => e.id));
  const map = new Map();
  for (const e of elements) if (e.id.length !== 8 && shouldRemap(e)) { const id = randomId8(taken); map.set(e.id, id); taken.add(id); }
  return { elements: renameRefs(elements, map), map };
}

const APPSTATE_KEYS = ["viewBackgroundColor", "gridSize", "gridStep", "gridModeEnabled", "scrollX", "scrollY", "zoom"];
const jsonSafe = (v) => JSON.parse(JSON.stringify(v));

/**
 * @param parsed   result of parseMd() for the file as it was loaded
 * @param edited   { elements, appState } from the editor (elements INCLUDING deleted ones), files: { fileId: {dataURL,mimeType} }
 * @param newImageName (mimeType, fileId) => file name to use in the vault for a pasted image
 * @returns { md, uploads: [{ name, mimeType, dataURL, fileId }] }
 */
export function serializeMd(parsed, edited, newImageName, idMap = new Map()) {
  const orig = new Map(parsed.scene.elements.map((e) => [e.id, e]));
  const seen = new Set();
  // ids the editor still uses for elements we renamed in an earlier save -> the ids stored in the file
  const incoming = renameRefs(edited.elements, idMap);
  let elements = incoming.map((el) => {
    seen.add(el.id);
    const o = orig.get(el.id);
    const merged = o ? { ...o, ...jsonSafe(el) } : jsonSafe(el);      // keep plugin-only fields the editor doesn't know
    if (merged.type === "text") {
      const unchanged = o && o.text === merged.text;
      const raw = unchanged ? (parsed.textRaw.get(el.id) ?? o.rawText ?? merged.text) : (merged.originalText ?? merged.text);
      merged.rawText = raw;
      if (!unchanged || merged.originalText == null) merged.originalText = o && unchanged ? (o.originalText ?? raw) : raw;
    }
    return merged;
  });
  for (const o of parsed.scene.elements) if (!seen.has(o.id)) elements.push(o);   // never lose what the editor couldn't load

  const isLive = (e) => !e.isDeleted;
  const remapped = remapIds(elements, (e) => !orig.has(e.id) && (e.type === "text" || !!e.link));   // only ids new in this save
  elements = remapped.elements;
  const idMapOut = new Map(idMap);
  for (const [from, to] of remapped.map) idMapOut.set(from, to);

  // text section
  let text = parsed.dummy ? "\n^_dummy!_\n\n" : "";
  for (const e of elements) if (e.type === "text" && isLive(e) && e.text !== "" && e.id.length === 8) text += `${e.rawText} ^${e.id}\n\n`;
  // links section
  let links = "";
  for (const e of elements) if (isLive(e) && e.link && e.id.length === 8) links += `${e.id}: ${e.link}\n\n`;
  // embedded files
  const refs = new Set(elements.filter((e) => e.fileId).map((e) => e.fileId));
  let embedded = "";
  const kept = new Set();
  for (const f of parsed.embedded) if (refs.has(f.key) && !kept.has(f.key)) { embedded += f.text; kept.add(f.key); }
  const uploads = [];
  for (const id of refs) {
    if (kept.has(id)) continue;
    const f = edited.files && edited.files[id];
    if (!f || !f.dataURL) continue;                                    // nothing we can store: leave as is
    const name = newImageName(f.mimeType, id);
    uploads.push({ name, mimeType: f.mimeType, dataURL: f.dataURL, fileId: id });
    embedded += `${id}: [[${name}]]\n\n`;
  }
  const files = {};
  for (const id of refs) if (parsed.scene.files[id]) files[id] = parsed.scene.files[id];   // legacy inline images stay inline

  const base = parsed.scene.appState;
  const appState = { ...base };
  const ed = edited.appState || {};
  for (const k of Object.keys(ed)) {
    if ((k in base && APPSTATE_KEYS.includes(k)) || k.startsWith("currentItem") && k in base || (APPSTATE_KEYS.includes(k) && ed[k] != null)) {
      appState[k] = jsonSafe(ed[k]);
    }
  }
  const sceneJson = JSON.stringify({
    type: parsed.scene.type || "excalidraw",
    version: parsed.scene.version ?? 2,
    source: parsed.scene.source || "https://excalidraw.com",
    elements, appState, files,
  }, null, "\t");

  let drawing;
  if (parsed.compressed) {
    const c = LZString.compressToBase64(sceneJson);
    const chunks = [];
    for (let i = 0; i < c.length; i += 256) chunks.push(c.slice(i, i + 256));
    drawing = `## Drawing\n\`\`\`compressed-json\n${chunks.join("\n\n")}\n\`\`\`\n%%`;
  } else {
    drawing = `## Drawing\n\`\`\`json\n${sceneJson}\n\`\`\`\n%%`;
  }
  const md =
    parsed.header + (parsed.commentedOut ? "%%\n" : "") + "# Excalidraw Data\n\n## Text Elements\n" + text +
    (links ? "## Element Links\n" + links : "") +
    (embedded ? "## Embedded Files\n" + embedded : "") +
    (parsed.commentedOut ? "" : "%%\n") + drawing;
  return { md, uploads, idMap: idMapOut };
}

export function emptyDrawingMd() {
  const scene = {
    type: "excalidraw", version: 2, source: "https://excalidraw.com", elements: [],
    appState: { theme: "light", viewBackgroundColor: "#ffffff", currentItemStrokeColor: "#1e1e1e", currentItemBackgroundColor: "transparent",
      currentItemFillStyle: "solid", currentItemStrokeWidth: 2, currentItemStrokeStyle: "solid", currentItemRoughness: 1, currentItemOpacity: 100,
      currentItemFontFamily: 5, currentItemFontSize: 20, currentItemTextAlign: "left", currentItemStartArrowhead: null, currentItemEndArrowhead: "arrow",
      scrollX: 0, scrollY: 0, zoom: { value: 1 }, gridSize: 20, gridStep: 5, gridModeEnabled: false },
    files: {},
  };
  const parsed = { header: DEFAULT_HEADER, commentedOut: false, compressed: true, dummy: false, scene, textRaw: new Map(), links: new Map(), embedded: [] };
  return serializeMd(parsed, { elements: [], appState: {}, files: {} }, () => "").md;
}
