// Notes viewer/editor for the synced vault.
//  * Reads: nginx JSON autoindex + static files under files/ (read-only, session cookie from the /notes/login page).
//  * Writes: the notes-api service under api/ (same session, optimistic concurrency, server-side trash).
//  * Markdown is sanitized with DOMPurify and the page runs under a strict CSP (no inline script).
(() => {
  'use strict';
  const FILES = 'files/';
  const $ = (s) => document.querySelector(s);
  const tree = $('#tree'), doc = $('#doc'), filter = $('#filter'), main = $('#main');
  const sideKey = 'notes.sideHidden';
  const setSide = (hidden) => {
    document.body.classList.toggle('side-hidden', hidden);
    $('#side-show').hidden = !hidden;
    try { localStorage.setItem(sideKey, hidden ? '1' : ''); } catch {}
    window.dispatchEvent(new Event('resize'));
  };
  $('#side-hide').addEventListener('click', () => setSide(true));
  $('#side-show').addEventListener('click', () => setSide(false));
  document.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === '\\') { e.preventDefault(); setSide(!document.body.classList.contains('side-hidden')); }
  });
  try { if (localStorage.getItem(sideKey)) setSide(true); } catch {}
  const bar = { root: $('#bar'), title: $('#bar-title'), status: $('#bar-status'),
    edit: $('#b-edit'), save: $('#b-save'), close: $('#b-close'), rename: $('#b-rename'), del: $('#b-delete'), share: $('#b-share') };
  const enc = (p) => p.split('/').map(encodeURIComponent).join('/');
  const IMG = /\.(png|jpe?g|gif|svg|webp|avif|bmp)$/i;
  const EXCALI = /\.excalidraw\.md$/i;
  const EDITABLE = /\.(md|txt|canvas|base)$/i;                  // keep in sync with TEXT_EXT in notes-api/server.py
  const SHAREABLE = /\.(md|txt|png|jpe?g|gif|webp|avif|bmp)$/i;   // keep in sync with share_kind() in notes-api/server.py
  const BINARY = /\.(pdf|docx?|xlsx?|ods|odt|odp|pptx?|zip|7z|rar|gz|mp3|m4a|wav|ogg|mp4|mov|mkv|webm|epub|sqlite|bin)$/i;
  const dirCache = new Map();

  // ---------------------------------------------------------------- state
  const state = { path: null, kind: null, version: null, dirty: false, editing: false, handle: null, area: null, status: '', statusKind: '' };
  const isDirty = () => state.dirty;

  // ---------------------------------------------------------------- session
  // A 401 from any request means the login session is gone: go to the sign-in page and come back to this note afterwards.
  // Not while there are unsaved edits (they'd be lost): errText() then tells the user to sign in from another tab.
  let leaving = false;
  const loginUrl = () => '/notes/login?next=' + encodeURIComponent(location.pathname + location.search) + location.hash;
  const realFetch = window.fetch.bind(window);
  window.fetch = async (...args) => {
    const r = await realFetch(...args);
    if (r.status === 401 && !leaving && !state.dirty) { leaving = true; location.assign(loginUrl()); }
    return r;
  };
  $('#logout').addEventListener('click', async () => {
    if (state.dirty && !confirm('You have unsaved changes. Log out anyway?')) return;
    leaving = true;
    try { await realFetch('api/auth/logout', { method: 'POST', credentials: 'same-origin', headers: { 'X-Requested-With': 'notes-viewer' } }); } catch { /* cookie expires anyway */ }
    location.assign('/notes/login');
  });

  function setStatus(text, kind) { state.status = text || ''; state.statusKind = kind || ''; renderBar(); }
  function setDirty(d) { state.dirty = d; if (d) { state.status = 'Unsaved changes'; state.statusKind = 'dirty'; } renderBar(); }

  function renderBar() {
    const k = state.kind;
    bar.root.hidden = !state.path;
    bar.title.textContent = state.path ? state.path.split('/').pop() : '';
    bar.title.title = state.path || '';
    bar.status.textContent = state.status;
    bar.status.className = 'muted ' + state.statusKind;
    const drawing = k === 'drawing';
    bar.edit.hidden = !(k === 'text' && !state.editing && EDITABLE.test(state.path || ''));
    bar.save.hidden = !(state.editing || drawing);
    bar.save.disabled = drawing ? false : !state.dirty;
    bar.close.hidden = !state.editing;
    bar.share.hidden = !(state.path && SHAREABLE.test(state.path) && !EXCALI.test(state.path));
    main.classList.toggle('drawing', drawing);
  }

  // ---------------------------------------------------------------- api client
  class ApiError extends Error { constructor(status, body) { super((body && body.error) || ('HTTP ' + status)); this.status = status; this.body = body || {}; } }

  async function api(method, url, { body, headers } = {}) {
    const r = await fetch(url, { method, body, credentials: 'same-origin',
      headers: { 'X-Requested-With': 'notes-viewer', ...(headers || {}) } });
    if (!r.ok) { let j = null; try { j = await r.json(); } catch { /* not json */ } throw new ApiError(r.status, j); }
    return r;
  }
  const fileUrl = (p) => 'api/file?path=' + encodeURIComponent(p);
  async function apiGet(path) {
    const r = await api('GET', fileUrl(path));
    return { bytes: await r.arrayBuffer(), version: r.headers.get('X-Version') };
  }
  async function apiGetText(path) {
    const { bytes, version } = await apiGet(path);
    return { text: new TextDecoder('utf-8').decode(bytes), version };
  }
  async function apiPut(path, body, cond) {     // cond: { ifMatch } | { create: true }
    const headers = cond.create ? { 'If-None-Match': '*' } : { 'If-Match': cond.ifMatch };
    return (await api('PUT', fileUrl(path), { body, headers })).json();
  }
  async function apiDelete(path, version) { return (await api('DELETE', fileUrl(path), { headers: { 'If-Match': version } })).json(); }
  async function apiMove(from, to) {
    return (await api('POST', 'api/move', { body: JSON.stringify({ from, to }), headers: { 'Content-Type': 'application/json' } })).json();
  }
  // Save with conflict handling: if the file changed on the server since we loaded it, ask before overwriting.
  async function putWithConflict(path, body, version) {
    try { return await apiPut(path, body, { ifMatch: version }); }
    catch (e) {
      if (e.status === 409 && e.body.reason === 'conflict') {
        if (!confirm('"' + path.split('/').pop() + '" was changed somewhere else (e.g. synced from another device) since you opened it.\n\n' +
                     'OK = overwrite it with your version (the other version is kept in the server trash)\nCancel = keep editing')) return null;
        return await apiPut(path, body, { ifMatch: e.body.version });
      }
      throw e;
    }
  }
  const errText = (e) => e instanceof ApiError ? (e.status === 401 ? 'Session expired: sign in again in another tab, then retry' : e.message) : String(e.message || e);

  // ---------------------------------------------------------------- tree
  async function list(dir) {            // dir: '' or 'a/b/' (decoded)
    if (dirCache.has(dir)) return dirCache.get(dir);
    const r = await fetch(FILES + enc(dir), { credentials: 'same-origin' });
    if (!r.ok) throw new Error('list ' + dir + ': ' + r.status);
    const items = (await r.json()).filter((i) => !i.name.startsWith('.'));
    items.sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name, undefined, { numeric: true })
                                            : a.type === 'directory' ? -1 : 1));
    dirCache.set(dir, items);
    return items;
  }

  function node(item, parent) {
    const path = parent + item.name;
    const li = document.createElement('li');
    const row = document.createElement('div');
    row.textContent = item.name.replace(/\.md$/i, '');
    row.title = path;
    row.dataset.path = path;
    li.append(row);
    if (item.type === 'directory') {
      row.className = 'dir';
      row.addEventListener('click', () => toggle(li, row, path + '/'));
      const sh = document.createElement('button');
      sh.type = 'button'; sh.className = 'row-share'; sh.textContent = '🔗'; sh.title = 'Share this folder read-only';
      sh.addEventListener('click', (e) => { e.stopPropagation(); openShare({ path, dir: true }); });
      row.append(sh);
    } else {
      row.className = 'file';
      row.addEventListener('click', () => { location.hash = '#/' + enc(path); });
    }
    return li;
  }

  async function fill(ul, dir) { for (const item of await list(dir)) ul.append(node(item, dir)); }

  async function toggle(li, row, dir, forceOpen) {
    let sub = li.querySelector(':scope > ul');
    if (sub && !forceOpen) { sub.remove(); row.classList.remove('open'); return; }
    if (sub) return;
    sub = document.createElement('ul');
    li.append(sub);
    row.classList.add('open');
    await fill(sub, dir);
  }

  async function reveal(path) {         // expand parent folders for a deep link
    const parts = path.split('/'); parts.pop();
    let ul = tree.firstElementChild, dir = '';
    for (const part of parts) {
      dir += part + '/';
      const row = [...ul.children].map((li) => li.firstElementChild).find((d) => d.dataset.path === dir.slice(0, -1));
      if (!row) return;
      await toggle(row.parentElement, row, dir, true);
      ul = row.parentElement.querySelector(':scope > ul');
    }
  }

  async function refreshTree() {        // after create / rename / delete: re-read folders, keep the open ones open
    const open = [...tree.querySelectorAll('div.dir.open')].map((d) => d.dataset.path);
    dirCache.clear();
    const ul = document.createElement('ul');
    tree.replaceChildren(ul);
    await fill(ul, '');
    for (const d of open.sort((a, b) => a.length - b.length)) await reveal(d + '/x');
    if (state.path) markActive(state.path);
  }

  function markActive(path) {
    tree.querySelectorAll('.active').forEach((e) => e.classList.remove('active'));
    const row = [...tree.querySelectorAll('div.file')].find((d) => d.dataset.path === path);
    if (row) { row.classList.add('active'); row.scrollIntoView({ block: 'nearest' }); }
  }

  // ---------------------------------------------------------------- markdown rendering
  const resolveRel = (base, rel) => {
    const out = base.split('/').slice(0, -1);
    for (const seg of rel.split('/')) {
      if (seg === '..') out.pop(); else if (seg && seg !== '.') out.push(seg);
    }
    return out.join('/');
  };

  // Obsidian syntax: ![[img]] embeds and [[Note|alias]] links (resolved relative to the note, then root).
  function obsidianToMd(text, path) {
    const base = path.includes('/') ? path.slice(0, path.lastIndexOf('/') + 1) : '';
    const target = (t) => (t.includes('/') ? t : base + t);
    return text
      .replace(/!\[\[([^\]|#]+)(?:\|[^\]]*)?\]\]/g, (_, t) => {
        const p = target(t.trim());
        return IMG.test(p) ? `![${t}](${FILES}${enc(p)})` : `[${t}](#/${enc(p.endsWith('.md') ? p : p + '.md')})`;
      })
      .replace(/\[\[([^\]|#]+)(?:#[^\]|]*)?(?:\|([^\]]+))?\]\]/g, (_, t, alias) => {
        const p = target(t.trim());
        return `[${(alias || t).trim()}](#/${enc(p.endsWith('.md') ? p : p + '.md')})`;
      });
  }

  function renderMarkdown(path, text) {
    text = text.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, '');           // strip YAML front matter
    if (!/\.md$/i.test(path)) text = '```\n' + text.replace(/```/g, '\\`\\`\\`') + '\n```';
    const html = marked.parse(obsidianToMd(text, path), { gfm: true, breaks: true });
    const clean = DOMPurify.sanitize(html, { USE_PROFILES: { html: true }, FORBID_TAGS: ['style', 'form', 'input'] });
    const tpl = document.createElement('template');
    tpl.innerHTML = clean;
    for (const img of tpl.content.querySelectorAll('img')) {            // relative images -> files/ (same folder as note)
      const src = img.getAttribute('src') || '';
      if (!/^([a-z]+:|\/|data:)/i.test(src) && !src.startsWith(FILES)) {
        img.setAttribute('src', FILES + enc(resolveRel(path, decodeURIComponent(src))));
      }
    }
    for (const a of tpl.content.querySelectorAll('a[href]')) {
      const h = a.getAttribute('href');
      if (/^https?:/i.test(h)) { a.target = '_blank'; a.rel = 'noopener noreferrer'; }
      else if (!h.startsWith('#') && !/^[a-z]+:/i.test(h)) {           // relative link to another note
        a.setAttribute('href', '#/' + enc(resolveRel(path, decodeURIComponent(h.split('#')[0]))));
      }
    }
    doc.replaceChildren(tpl.content);
  }

  // ---------------------------------------------------------------- vault helpers
  async function findByName(path) {      // BFS over folders for a file with the same name
    const want = path.split('/').pop().toLowerCase();
    const queue = [''];
    while (queue.length) {
      const dir = queue.shift();
      for (const it of await list(dir)) {
        if (it.type === 'directory') queue.push(dir + it.name + '/');
        else if (it.name.toLowerCase() === want) return dir + it.name;
      }
    }
    return null;
  }

  const MIME = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif',
                 svg: 'image/svg+xml', webp: 'image/webp', avif: 'image/avif', bmp: 'image/bmp' };
  const EXT = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp', 'image/avif': 'avif', 'image/bmp': 'bmp' };

  async function loadVaultImage(name, notePath) {   // [[wikilink]] -> data URL (same folder, vault root, then by name)
    const base = notePath.includes('/') ? notePath.slice(0, notePath.lastIndexOf('/') + 1) : '';
    const tryPaths = name.includes('/') ? [name] : [base + name, name];
    let resp = null;
    for (const p of tryPaths) {
      const r = await fetch(FILES + enc(p), { credentials: 'same-origin' });
      if (r.ok) { resp = r; break; }
    }
    if (!resp) {
      const found = await findByName(name);
      if (found) resp = await fetch(FILES + enc(found), { credentials: 'same-origin' });
    }
    if (!resp || !resp.ok) return null;
    const mimeType = MIME[name.split('.').pop().toLowerCase()] || 'application/octet-stream';
    const blob = new Blob([await resp.arrayBuffer()], { type: mimeType });
    const dataURL = await new Promise((res, rej) => {
      const fr = new FileReader(); fr.onload = () => res(fr.result); fr.onerror = rej; fr.readAsDataURL(blob);
    });
    return { dataURL, mimeType };
  }

  function dataUrlBytes(dataURL) {         // (fetch() of data: URLs is blocked by our CSP)
    const b64 = dataURL.slice(dataURL.indexOf(',') + 1);
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  const stamp = () => { const d = new Date(), p = (n) => String(n).padStart(2, '0');
    return d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds()); };
  const rnd = () => Math.random().toString(36).slice(2, 5);

  async function attachmentDir(notePath) {  // where pasted images go: an existing attachment folder next to the note, else the note's folder
    const dir = notePath.includes('/') ? notePath.slice(0, notePath.lastIndexOf('/') + 1) : '';
    const sub = (await list(dir)).find((i) => i.type === 'directory' && /^(attachements|attachments|assets|files)$/i.test(i.name));
    return sub ? dir + sub.name + '/' : dir;
  }

  // ---------------------------------------------------------------- Excalidraw
  let excaliLoaded;
  function loadExcalidraw() {            // ~8 MB bundle: only fetched when a drawing is opened
    if (!excaliLoaded) {
      window.EXCALIDRAW_ASSET_PATH = new URL('vendor/excalidraw/', location.href).href;   // local fonts, no CDN
      const css = document.createElement('link');
      css.rel = 'stylesheet'; css.href = 'vendor/excalidraw/excalidraw.css';
      document.head.append(css);
      excaliLoaded = new Promise((resolve, reject) => {
        const el = document.createElement('script');
        el.src = 'vendor/excalidraw/excalidraw-render.js';
        el.onload = resolve;
        el.onerror = () => { excaliLoaded = null; reject(new Error('Could not load the Excalidraw editor')); };
        document.head.append(el);
      });
    }
    return excaliLoaded;
  }

  // The plugin keeps the shape library in a *.excalidrawlib file; load it into the editor and write changes back.
  async function loadLibrary() {
    try {
      const found = await findByName('local-library.excalidrawlib');
      if (!found) return null;
      const { text, version } = await apiGetText(found);
      const j = JSON.parse(text);
      const items = j.libraryItems || j.library;
      if (!Array.isArray(items)) return null;
      return { path: found, json: j, version, ids: libSig(items) };
    } catch { return null; }
  }
  const libSig = (items) => items.map((i) => (i.id || '') + (i.status || '') + (i.elements ? i.elements.length : 0)).join('|');

  function libraryWriter(lib) {
    let timer = null, busy = false;
    return (items) => {
      if (!lib || libSig(items) === lib.ids) return;                  // the editor reports the initial load too: ignore
      clearTimeout(timer);
      timer = setTimeout(async () => {
        if (busy) return; busy = true;
        try {
          const body = JSON.stringify({ ...lib.json, libraryItems: items }, null, '\t');
          const res = await apiPut(lib.path, body, { ifMatch: lib.version });
          lib.version = res.version; lib.ids = libSig(items); lib.json = { ...lib.json, libraryItems: items };
          if (state.kind === 'drawing') setStatus('Library saved', '');
        } catch (e) { if (state.kind === 'drawing') setStatus('Library not saved: ' + errText(e), 'error'); }
        finally { busy = false; }
      }, 1500);
    };
  }

  async function openDrawing(path) {
    doc.innerHTML = '<p class="muted">Loading drawing…</p>';
    await loadExcalidraw();
    const { text, version } = await apiGetText(path);
    const lib = await loadLibrary();
    const dark = false;   // drawings stay on a white canvas whatever the browser theme
    const host = document.createElement('div');
    host.className = 'excalidraw-live';
    doc.replaceChildren(host);
    doc.classList.add('wide');
    state.kind = 'drawing'; state.version = version;
    const attach = await attachmentDir(path);
    state.handle = await window.ExcalidrawEditor.mount(host, text, {
      dark,
      loadImage: (n) => loadVaultImage(n, path),
      libraryItems: lib ? (lib.json.libraryItems || lib.json.library) : undefined,
      onLibraryChange: libraryWriter(lib),
      onDirty: (d) => setDirty(d),
      newImageName: (mime) => 'Pasted image ' + stamp() + rnd() + '.' + (EXT[mime] || 'png'),
    });
    state.attach = attach;
    host.addEventListener('keydown', (e) => { if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') { e.preventDefault(); saveCurrent(); } });
    setStatus(state.handle.count + ' elements', '');
  }

  async function saveDrawing() {
    const out = state.handle.save();
    for (const u of out.uploads) {                                     // pasted images go into the vault first
      await apiPut(state.attach + u.name, dataUrlBytes(u.dataURL), { create: true });
    }
    const res = await putWithConflict(state.path, out.md, state.version);
    if (!res) return false;
    state.version = res.version;
    state.handle.commit(out);
    if (out.uploads.length) dirCache.clear();
    setStatus('Saved ' + new Date().toLocaleTimeString(), '');
    return true;
  }

  // ---------------------------------------------------------------- text editing
  async function startEdit() {
    try {
      const { text, version } = await apiGetText(state.path);
      state.version = version; state.editing = true;
      const ta = document.createElement('textarea');
      ta.className = 'md-editor'; ta.spellcheck = false; ta.value = text;
      ta.addEventListener('input', () => setDirty(true));
      ta.addEventListener('keydown', (e) => {
        if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') { e.preventDefault(); saveCurrent(); }
        if (e.key === 'Tab' && !e.shiftKey && !e.ctrlKey && !e.altKey) {            // tab inserts a tab, it does not leave the field
          e.preventDefault(); const s = ta.selectionStart; ta.setRangeText('\t', s, ta.selectionEnd, 'end'); setDirty(true);
        }
      });
      state.area = ta; doc.classList.add('wide');
      doc.replaceChildren(ta); ta.focus();
      state.dirty = false; setStatus('Editing', '');
    } catch (e) { setStatus('Could not load for editing: ' + errText(e), 'error'); }
  }

  async function saveText() {
    const res = await putWithConflict(state.path, state.area.value, state.version);
    if (!res) return false;
    state.version = res.version; state.dirty = false;
    setStatus('Saved ' + new Date().toLocaleTimeString(), '');
    return true;
  }

  async function saveCurrent() {
    if (!state.path || (!state.editing && state.kind !== 'drawing')) return;
    setStatus('Saving…', '');
    try {
      const ok = state.kind === 'drawing' ? await saveDrawing() : await saveText();
      if (!ok) setStatus(state.dirty ? 'Unsaved changes' : '', state.dirty ? 'dirty' : '');
      else renderBar();
    } catch (e) { setStatus('Save failed: ' + errText(e), 'error'); }
  }

  async function closeEditor() {
    if (isDirty() && !confirm('Discard your unsaved changes?')) return;
    state.dirty = false;
    await open(state.path, true);
  }

  // ---------------------------------------------------------------- file operations
  function guardUnsaved() { return !isDirty() || confirm('You have unsaved changes. Discard them?'); }

  function currentFolder() {
    return state.path && state.path.includes('/') ? state.path.slice(0, state.path.lastIndexOf('/') + 1) : '';
  }

  async function createFile(kind) {
    if (!guardUnsaved()) return;
    const suggestion = currentFolder() + (kind === 'drawing' ? 'New drawing' : 'Untitled');
    let name = prompt((kind === 'drawing' ? 'New drawing' : 'New note') + ' — path inside the vault (folders are created if needed):', suggestion);
    if (!name) return;
    name = name.trim().replace(/^\/+/, '');
    if (kind === 'drawing') { if (!EXCALI.test(name)) name = name.replace(/\.md$/i, '').replace(/\.excalidraw$/i, '') + '.excalidraw.md'; }
    else if (!/\.[A-Za-z0-9]+$/.test(name.split('/').pop())) name += '.md';
    try {
      let body = '';
      if (kind === 'drawing') { await loadExcalidraw(); body = window.ExcalidrawEditor.emptyDrawingMd(); }
      await apiPut(name, body, { create: true });
      state.dirty = false;
      await refreshTree();
      await reveal(name);
      state.path = null;                                              // force reopen even if the hash is unchanged
      const hash = '#/' + enc(name);
      if (location.hash === hash) await route(); else location.hash = hash;
    } catch (e) { alert('Could not create "' + name + '": ' + errText(e)); }
  }

  async function renameCurrent() {
    if (!state.path || !guardUnsaved()) return;
    const to = (prompt('Rename / move to (path inside the vault):', state.path) || '').trim().replace(/^\/+/, '');
    if (!to || to === state.path) return;
    try {
      await apiMove(state.path, to);
      state.dirty = false;
      await refreshTree(); await reveal(to);
      state.path = null;
      location.hash = '#/' + enc(to);
    } catch (e) { alert('Could not rename: ' + errText(e)); }
  }

  async function deleteCurrent() {
    if (!state.path) return;
    const path = state.path;
    if (!confirm('Delete "' + path + '"?\n\nIt is removed from every synced device. A copy is kept in the server trash.')) return;
    try {
      const { version } = await apiGet(path);                         // delete exactly what exists now
      await apiDelete(path, version);
      state.dirty = false; teardown(); state.path = null; state.kind = null;
      const p = document.createElement('p'); p.className = 'muted'; p.textContent = 'Deleted "' + path + '".';
      doc.replaceChildren(p);
      history.replaceState(null, '', location.pathname);
      renderBar();
      await refreshTree();
    } catch (e) { alert('Could not delete: ' + errText(e)); }
  }

  // ---------------------------------------------------------------- share links (public, read-only, one file per random URL)
  const dlg = $('#share-dlg');
  let shareTarget = null;               // { path, dir } the dialog is about: the open file, or a folder from the tree
  const shareUrl = (token) => location.origin + '/s/' + token;
  const mk = (tag, props, ...kids) => { const e = Object.assign(document.createElement(tag), props || {}); e.append(...kids); return e; };

  async function shareApi(method, url, body) {
    return (await api(method, url, body === undefined ? {} : { body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } })).json();
  }

  function linkRow(share, withPath) {
    const input = mk('input', { type: 'text', readOnly: true, value: shareUrl(share.token) });
    input.addEventListener('focus', () => input.select());
    const copy = mk('button', { type: 'button', textContent: 'Copy' });
    copy.addEventListener('click', async () => {
      try { await navigator.clipboard.writeText(input.value); copy.textContent = 'Copied'; }
      catch { input.select(); copy.textContent = 'Press Ctrl+C'; }
      setTimeout(() => { copy.textContent = 'Copy'; }, 2000);
    });
    const stop = mk('button', { type: 'button', textContent: 'Stop sharing', className: 'danger' });
    stop.addEventListener('click', async () => {
      if (!confirm('Stop sharing "' + share.path + '"?\n\nThe link stops working immediately for everyone who has it.')) return;
      try { await shareApi('DELETE', 'api/share?token=' + encodeURIComponent(share.token)); await renderShare(); }
      catch (e) { alert('Could not stop sharing: ' + errText(e)); }
    });
    const row = mk('div', { className: 'share-row' });
    if (withPath) row.append(mk('div', { className: 'share-path' + (share.exists ? '' : ' muted'), textContent: (share.type === 'folder' ? 'Folder: ' : '') + share.path + (share.exists ? '' : share.type === 'folder' ? ' (folder is gone)' : ' (file is gone)') }));
    row.append(mk('div', { className: 'share-ctl' }, input, copy, stop));
    return row;
  }

  async function renderShare() {
    const cur = $('#share-cur'), all = $('#share-all');
    let shares;
    try { shares = (await shareApi('GET', 'api/shares')).shares; }
    catch (e) { cur.replaceChildren(mk('p', { className: 'muted', textContent: 'Could not load: ' + errText(e) })); all.replaceChildren(); return; }
    const t = shareTarget, mine = t && shares.find((s) => s.path === t.path);
    const name = t && t.path.split('/').pop();
    if (t) {
      if (mine) cur.replaceChildren(mk('p', { textContent: t.dir
          ? 'Anyone with this link can read every note, text file and image in "' + name + '", including its subfolders (not edit, not see anything outside it):'
          : 'Anyone with this link can read the saved version of "' + name + '" (not edit, not browse other files):' }), linkRow(mine, false));
      else {
        const make = mk('button', { type: 'button', className: 'primary', textContent: t.dir ? 'Create read-only folder link' : 'Create read-only link' });
        make.addEventListener('click', async () => {
          make.disabled = true;
          try { await shareApi('POST', 'api/share', { path: t.path }); await renderShare(); }
          catch (e) { make.disabled = false; alert('Could not create link: ' + errText(e)); }
        });
        cur.replaceChildren(mk('p', { textContent: (t.dir ? 'Folder "' : '"') + name + '" is not shared yet.' + (t.dir ? ' The link will show all notes, .txt files and images inside it, including subfolders, as they are saved.' : '') }), make);
      }
    } else cur.replaceChildren();
    all.className = shares.length ? '' : 'muted';
    all.replaceChildren(...(shares.length ? shares.map((s) => linkRow(s, true)) : [document.createTextNode('Nothing is shared.')]));
  }

  async function openShare(target) {            // target: { path, dir }; default = the open file
    shareTarget = target && target.path ? target
      : state.path && SHAREABLE.test(state.path) && !EXCALI.test(state.path) ? { path: state.path, dir: false } : null;
    if (!shareTarget) return;
    $('#share-cur').replaceChildren(); $('#share-all').textContent = 'Loading…';
    dlg.showModal();
    await renderShare();
  }
  $('#share-close').addEventListener('click', () => dlg.close());
  dlg.addEventListener('click', (e) => { if (e.target === dlg) dlg.close(); });     // click on the backdrop

  // ---------------------------------------------------------------- Bases (*.base) -> kanban / table
  const propsCache = new Map();            // path -> { m: mtime string, props }   (survives until Refresh)

  const recFrom = (path, size, mtimeMs) => {
    const slash = path.lastIndexOf('/'), file = path.slice(slash + 1), dot = file.lastIndexOf('.');
    return { path, name: dot > 0 ? file.slice(0, dot) : file, ext: dot > 0 ? file.slice(dot + 1).toLowerCase() : '',
      folder: slash < 0 ? '' : path.slice(0, slash), size: size || 0, mtime: new Date(mtimeMs), props: null, mtimeRaw: String(mtimeMs) };
  };

  // Fast path: one request returns every file with its front matter (notes-api /index).
  async function listViaIndex() {
    const { files } = await (await api('GET', 'api/index')).json();
    return files.map((f) => {
      const rec = recFrom(f.p, f.s, f.m);
      if (f.fm === null) return rec;                                  // very long front matter: loaded on demand
      if (rec.ext !== 'md') rec.props = {};
      else rec.props = f.fm === '' ? {} : (window.Bases.parseFrontMatter('---\n' + f.fm + '\n---\n').props || {});
      return rec;
    });
  }

  // Fallback: walk the folder listings (one request per folder); front matter is fetched per note afterwards.
  async function listViaWalk() {
    const out = [], queue = [''];
    while (queue.length) {
      const dir = queue.shift();
      for (const it of await list(dir)) {
        if (it.type === 'directory') { queue.push(dir + it.name + '/'); continue; }
        const rec = recFrom(dir + it.name, it.size, new Date(it.mtime).getTime());
        const c = propsCache.get(rec.path);
        if (c && c.m === rec.mtimeRaw) rec.props = c.props;
        out.push(rec);
      }
    }
    return out;
  }

  async function listAllFiles() {
    try { return await listViaIndex(); } catch { return listViaWalk(); }
  }

  async function loadFrontMatter(rec) {    // only the first KB of a note is needed for its properties
    if (rec.ext !== 'md') { rec.props = {}; return; }
    const url = FILES + enc(rec.path);
    let r = await fetch(url, { credentials: 'same-origin', headers: { Range: 'bytes=0-8191' } });
    if (!r.ok) { rec.props = {}; return; }
    let fm = window.Bases.parseFrontMatter(await r.text());
    if (!fm.complete && r.status === 206) {                          // long front matter: fetch the whole file
      r = await fetch(url, { credentials: 'same-origin' });
      fm = window.Bases.parseFrontMatter(await r.text());
    }
    rec.props = fm.props || {};
    propsCache.set(rec.path, { m: rec.mtimeRaw, props: rec.props });
  }

  async function renderBase(path, text) {
    const host = document.createElement('div');
    doc.replaceChildren(host);
    doc.classList.add('wide');
    await window.Bases.render(host, text, {
      listFiles: listAllFiles,
      loadProps: loadFrontMatter,
      href: (p) => '#/' + enc(p),
      refresh: () => { propsCache.clear(); dirCache.clear(); open(path, true); },
      notify: (text, kind) => setStatus(text, kind),
      // Drag & drop on a kanban board. Folder grouping moves the file; property grouping rewrites that one front-matter line.
      // A stale version (someone edited the note meanwhile) is refused, never overwritten.
      async moveCard({ rec, kind, key, toKey, none }) {
        if (kind === 'folder') {
          const to = (toKey ? toKey + '/' : '') + rec.path.split('/').pop();
          await apiMove(rec.path, to);
          propsCache.delete(rec.path); dirCache.clear(); refreshTree();
          return { path: to };
        }
        const { text, version } = await apiGetText(rec.path);
        const next = window.Bases.setFrontMatterValue(text, key, none ? null : toKey);
        if (next !== text) await apiPut(rec.path, next, { ifMatch: version });
        propsCache.delete(rec.path);
        return { props: Object.assign({}, rec.props, { [key]: none ? null : toKey }) };
      },
    });
  }

  // ---------------------------------------------------------------- opening files
  function teardown() {
    if (state.handle) { try { state.handle.unmount(); } catch { /* already gone */ } state.handle = null; }
    state.area = null; state.editing = false;
    doc.classList.remove('wide');
  }

  async function open(path, force) {
    teardown();
    state.path = path; state.version = null; state.dirty = false; state.status = ''; state.statusKind = '';
    state.kind = 'text'; renderBar();
    markActive(path);
    doc.innerHTML = '<p class="muted">Loading…</p>';
    try {
      if (EXCALI.test(path)) { await openDrawing(path); renderBar(); return; }
      if (IMG.test(path)) {
        state.kind = 'binary';
        doc.innerHTML = ''; const img = document.createElement('img'); img.src = FILES + enc(path); doc.append(img); renderBar(); return;
      }
      if (BINARY.test(path)) {
        state.kind = 'binary';
        const p = document.createElement('p'); p.className = 'muted binary-note';
        const a = document.createElement('a'); a.href = FILES + enc(path); a.textContent = 'Download ' + path.split('/').pop(); a.setAttribute('download', '');
        p.append('This file type can not be shown here. ', a, '.');
        doc.replaceChildren(p); renderBar(); return;
      }
      const r = await fetch(FILES + enc(path), { credentials: 'same-origin' });
      if (r.ok && /\.base$/i.test(path)) {
        document.title = path.split('/').pop() + ' · Notes';
        await renderBase(path, await r.text());
        renderBar();
        return;
      }
      if (r.status === 404 && !force) {                                // [[wikilink]]: find the note by name anywhere in the vault
        const found = await findByName(path).catch(() => null);
        if (found && found !== path) { history.replaceState(null, '', '#/' + enc(found)); await reveal(found); return open(found, true); }
      }
      if (!r.ok) { state.kind = null; doc.innerHTML = ''; const p = document.createElement('p'); p.className = 'muted';
        p.textContent = 'Could not open ' + path + ' (' + r.status + ')'; doc.append(p); renderBar(); return; }
      document.title = path.split('/').pop().replace(/\.md$/i, '') + ' · Notes';
      renderMarkdown(path, await r.text());
      renderBar();
    } catch (e) {
      doc.innerHTML = ''; const p = document.createElement('p'); p.className = 'muted';
      p.textContent = 'Could not open: ' + errText(e); doc.append(p); state.kind = null; renderBar();
    }
    main.scrollTop = 0;
  }

  let shownHash = location.hash;
  async function route() {
    const m = location.hash.match(/^#\/(.+)$/);
    if (!m) return;
    const path = decodeURIComponent(m[1]);
    if (path !== state.path && !guardUnsaved()) { history.replaceState(null, '', shownHash); return; }   // stay where we are
    shownHash = location.hash;
    await reveal(path);
    await open(path);
  }

  // ---------------------------------------------------------------- wiring
  bar.edit.addEventListener('click', startEdit);
  bar.save.addEventListener('click', saveCurrent);
  bar.close.addEventListener('click', closeEditor);
  bar.share.addEventListener('click', () => openShare());
  bar.rename.addEventListener('click', renameCurrent);
  bar.del.addEventListener('click', deleteCurrent);
  $('#new-note').addEventListener('click', () => createFile('note'));
  $('#new-drawing').addEventListener('click', () => createFile('drawing'));
  window.addEventListener('beforeunload', (e) => { if (isDirty()) { e.preventDefault(); e.returnValue = ''; } });

  filter.addEventListener('input', () => {
    const q = filter.value.toLowerCase();
    tree.querySelectorAll('li').forEach((li) => {
      li.hidden = q && !li.firstElementChild.dataset.path.toLowerCase().split('/').pop().includes(q) && !li.querySelector('ul');
    });
  });

  (async () => {
    const ul = document.createElement('ul');
    tree.append(ul);
    try { await fill(ul, ''); } catch (e) { tree.textContent = String(e.message); return; }
    if (!ul.children.length) tree.innerHTML = '<p class="muted empty">No notes yet.</p>';
    window.addEventListener('hashchange', route);
    renderBar();
    route();
  })();
})();
