// View-only Excalidraw canvas (pan / zoom) for Obsidian-Excalidraw-plugin notes (*.excalidraw.md).
import React from "react";
import { createRoot } from "react-dom/client";
import { Excalidraw } from "@excalidraw/excalidraw";
import { parseMd } from "./excalidraw-md.js";

async function mount(container, md, opts) {
  const parsed = parseMd(md);
  const files = { ...parsed.scene.files };
  await Promise.all(parsed.embedded.map(async (e) => {
    try {
      const img = await opts.loadImage(e.vaultName);               // -> { dataURL, mimeType } | null
      if (img) files[e.key] = { id: e.key, mimeType: img.mimeType, dataURL: img.dataURL, created: Date.now() };
    } catch { /* missing image: a placeholder is shown */ }
  }));

  const root = createRoot(container);
  root.render(React.createElement(Excalidraw, {
    initialData: {
      elements: parsed.scene.elements, files, scrollToContent: true,
      appState: { collaborators: new Map(), viewBackgroundColor: parsed.scene.appState.viewBackgroundColor || "#ffffff" },
    },
    viewModeEnabled: true,
    theme: "light",                                                // drawings stay on a white canvas whatever the browser theme
    handleKeyboardGlobally: false,
    langCode: "en",
    UIOptions: { canvasActions: { loadScene: false, saveToActiveFile: false, export: false, toggleTheme: false } },
  }));

  return {
    count: parsed.scene.elements.filter((e) => !e.isDeleted).length,
    unmount() { root.unmount(); },
  };
}

window.ExcalidrawViewer = { mount };
