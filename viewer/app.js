// Read-only notes viewer for the synced vault.
//  * Reads: nginx JSON autoindex + static files under files/ (session cookie from the /notes/login page).
//  * api/ is used only for login/logout, the Bases index and share links; nothing here changes a note.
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
  const bar = { root: $('#bar'), title: $('#bar-title'), status: $('#bar-status'), share: $('#b-share') };
  const enc = (p) => p.split('/').map(encodeURIComponent).join('/');
  const IMG = /\.(png|jpe?g|gif|svg|webp|avif|bmp)$/i;
  const EXCALI = /\.excalidraw\.md$/i;
  const SHAREABLE = /\.(md|txt|png|jpe?g|gif|webp|avif|bmp)$/i;   // keep in sync with share_kind() in notes-api/server.py
  const BINARY = /\.(pdf|docx?|xlsx?|ods|odt|odp|pptx?|zip|7z|rar|gz|mp3|m4a|wav|ogg|mp4|mov|mkv|webm|epub|sqlite|bin)$/i;
  const dirCache = new Map();

  // ---------------------------------------------------------------- state
  const state = { path: null, kind: null, handle: null, status: '', statusKind: '' };

  // ---------------------------------------------------------------- session
  // A 401 from any request means the login session is gone: go to the sign-in page and come back to this note afterwards.
  let leaving = false;
  const loginUrl = () => '/notes/login?next=' + encodeURIComponent(location.pathname + location.search) + location.hash;
  const realFetch = window.fetch.bind(window);
  window.fetch = async (...args) => {
    const r = await realFetch(...args);
    if (r.status === 401 && !leaving) { leaving = true; location.assign(loginUrl()); }
    return r;
  };
  $('#logout').addEventListener('click', async () => {
    leaving = true;
    try { await realFetch('api/auth/logout', { method: 'POST', credentials: 'same-origin', headers: { 'X-Requested-With': 'notes-viewer' } }); } catch { /* cookie expires anyway */ }
    location.assign('/notes/login');
  });

  function setStatus(text, kind) { state.status = text || ''; state.statusKind = kind || ''; renderBar(); }

  function renderBar() {
    bar.root.hidden = !state.path;
    bar.title.textContent = state.path ? state.path.split('/').pop() : '';
    bar.title.title = state.path || '';
    bar.status.textContent = state.status;
    bar.status.className = 'muted ' + state.statusKind;
    bar.share.hidden = !(state.path && SHAREABLE.test(state.path));
    main.classList.toggle('drawing', state.kind === 'drawing');
  }

  // ---------------------------------------------------------------- api client
  class ApiError extends Error { constructor(status, body) { super((body && body.error) || ('HTTP ' + status)); this.status = status; this.body = body || {}; } }

  async function api(method, url, { body, headers } = {}) {
    const r = await fetch(url, { method, body, credentials: 'same-origin',
      headers: { 'X-Requested-With': 'notes-viewer', ...(headers || {}) } });
    if (!r.ok) { let j = null; try { j = await r.json(); } catch { /* not json */ } throw new ApiError(r.status, j); }
    return r;
  }
  const errText = (e) => String(e.message || e);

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
        el.onerror = () => { excaliLoaded = null; reject(new Error('Could not load the Excalidraw viewer')); };
        document.head.append(el);
      });
    }
    return excaliLoaded;
  }

  async function openDrawing(path, md) {
    doc.innerHTML = '<p class="muted">Loading drawing…</p>';
    await loadExcalidraw();
    const host = document.createElement('div');
    host.className = 'excalidraw-view';
    doc.replaceChildren(host);
    doc.classList.add('wide');
    state.kind = 'drawing';
    state.handle = await window.ExcalidrawViewer.mount(host, md, { loadImage: (n) => loadVaultImage(n, path) });
    setStatus(state.handle.count + ' elements', '');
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
          ? 'Anyone with this link can read every note, drawing, text file and image in "' + name + '", including its subfolders (not edit, not see anything outside it):'
          : 'Anyone with this link can read the saved version of "' + name + '" (not edit, not browse other files)' + (EXCALI.test(t.path) ? ' and the images embedded in it:' : ':') }), linkRow(mine, false));
      else {
        const make = mk('button', { type: 'button', className: 'primary', textContent: t.dir ? 'Create read-only folder link' : 'Create read-only link' });
        make.addEventListener('click', async () => {
          make.disabled = true;
          try { await shareApi('POST', 'api/share', { path: t.path }); await renderShare(); }
          catch (e) { make.disabled = false; alert('Could not create link: ' + errText(e)); }
        });
        cur.replaceChildren(mk('p', { textContent: (t.dir ? 'Folder "' : '"') + name + '" is not shared yet.' + (t.dir ? ' The link will show all notes, drawings, .txt files and images inside it, including subfolders, as they are saved.' : '') }), make);
      }
    } else cur.replaceChildren();
    all.className = shares.length ? '' : 'muted';
    all.replaceChildren(...(shares.length ? shares.map((s) => linkRow(s, true)) : [document.createTextNode('Nothing is shared.')]));
  }

  async function openShare(target) {            // target: { path, dir }; default = the open file
    shareTarget = target && target.path ? target
      : state.path && SHAREABLE.test(state.path) ? { path: state.path, dir: false } : null;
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
      path,
      listFiles: listAllFiles,
      loadProps: loadFrontMatter,
      href: (p) => '#/' + enc(p),
      refresh: () => { propsCache.clear(); dirCache.clear(); open(path, true); },
    });
  }

  // ---------------------------------------------------------------- opening files
  function teardown() {
    if (state.handle) { try { state.handle.unmount(); } catch { /* already gone */ } state.handle = null; }
    doc.classList.remove('wide');
  }

  async function open(path, force) {
    teardown();
    state.path = path; state.status = ''; state.statusKind = '';
    state.kind = 'text'; renderBar();
    markActive(path);
    doc.innerHTML = '<p class="muted">Loading…</p>';
    try {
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
      if (EXCALI.test(path)) {
        document.title = path.split('/').pop().replace(EXCALI, '') + ' · Notes';
        await openDrawing(path, await r.text());
        renderBar();
        return;
      }
      document.title = path.split('/').pop().replace(/\.md$/i, '') + ' · Notes';
      renderMarkdown(path, await r.text());
      renderBar();
    } catch (e) {
      doc.innerHTML = ''; const p = document.createElement('p'); p.className = 'muted';
      p.textContent = 'Could not open: ' + errText(e); doc.append(p); state.kind = null; renderBar();
    }
    main.scrollTop = 0;
  }

  async function route() {
    const m = location.hash.match(/^#\/(.+)$/);
    if (!m) return;
    const path = decodeURIComponent(m[1]);
    await reveal(path);
    await open(path);
  }

  // ---------------------------------------------------------------- wiring
  bar.share.addEventListener('click', () => openShare());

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
