// Full Excalidraw editor for Obsidian-Excalidraw-plugin notes (*.excalidraw.md), mounted into a container element.
import React from "react";
import { createRoot } from "react-dom/client";
import { Excalidraw, MainMenu } from "@excalidraw/excalidraw";
import { parseMd, serializeMd, emptyDrawingMd } from "./excalidraw-md.js";

const KEEP_APPSTATE = /^(viewBackgroundColor|gridSize|gridStep|gridModeEnabled|currentItem.*)$/;

// Changes that matter to the file. Ignores version counters and text metrics, which the editor refreshes by itself
// (e.g. once fonts finish loading) and would otherwise look like edits.
function signature(elements, appState) {
  return JSON.stringify(elements.map((e) => {
    const { version, versionNonce, updated, index, ...rest } = e;
    if (e.type === "text") { delete rest.width; delete rest.height; }
    return rest;
  })) + "#" + (appState && appState.viewBackgroundColor);
}

async function mount(container, md, opts) {
  let parsed = parseMd(md);
  let idMap = new Map();
  const files = { ...parsed.scene.files };
  await Promise.all(parsed.embedded.filter((e) => e.vaultName).map(async (e) => {
    try {
      const img = await opts.loadImage(e.vaultName);               // -> { dataURL, mimeType } | null
      if (img) files[e.key] = { id: e.key, mimeType: img.mimeType, dataURL: img.dataURL, created: Date.now() };
    } catch { /* missing image: the editor shows a placeholder */ }
  }));

  const saved = parsed.scene.appState || {};
  const appState = { collaborators: new Map(), theme: opts.dark ? "dark" : "light" };
  for (const [k, v] of Object.entries(saved)) if (KEEP_APPSTATE.test(k)) appState[k] = v;

  let api = null, baseline = null, dirty = false, timer = null;
  const current = () => signature(api.getSceneElementsIncludingDeleted(), api.getAppState());
  const check = () => {
    if (!api) return;
    if (baseline === null) { baseline = current(); return; }
    const d = current() !== baseline;
    if (d !== dirty) { dirty = d; opts.onDirty && opts.onDirty(d); }
  };
  const onChange = () => { clearTimeout(timer); timer = setTimeout(check, 250); };

  const root = createRoot(container);
  root.render(React.createElement(Excalidraw, {
    excalidrawAPI: (a) => { api = a; setTimeout(() => { if (baseline === null) baseline = current(); }, 1500); },
    initialData: { elements: parsed.scene.elements, appState, files, scrollToContent: true, libraryItems: opts.libraryItems },
    onChange,
    onLibraryChange: opts.onLibraryChange,
    theme: opts.dark ? "dark" : "light",
    handleKeyboardGlobally: false,
    autoFocus: true,
    langCode: "en",
    UIOptions: { canvasActions: { loadScene: false, saveToActiveFile: false, export: { saveFileToDisk: false }, toggleTheme: false } },
  }, React.createElement(MainMenu, null,
      React.createElement(MainMenu.DefaultItems.SaveAsImage),
      React.createElement(MainMenu.DefaultItems.ChangeCanvasBackground),
      React.createElement(MainMenu.DefaultItems.Help))));

  return {
    count: parsed.scene.elements.filter((e) => !e.isDeleted).length,
    isDirty: () => dirty,
    // Build the new file content from what is on the canvas right now. Nothing is committed until commit().
    save() {
      return serializeMd(parsed, {
        elements: api.getSceneElementsIncludingDeleted(), appState: api.getAppState(), files: api.getFiles(),
      }, opts.newImageName, idMap);
    },
    // Call after the server accepted the save.
    commit(out) {
      parsed = parseMd(out.md); idMap = out.idMap; baseline = current();
      if (dirty) { dirty = false; opts.onDirty && opts.onDirty(false); }
    },
    unmount() { clearTimeout(timer); root.unmount(); },
  };
}

window.ExcalidrawEditor = { mount, emptyDrawingMd };
