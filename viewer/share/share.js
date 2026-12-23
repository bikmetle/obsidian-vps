// Public, read-only page for one shared file or one shared folder (/s/<token>). No editing, no vault access: it only
// fetches <this url>/raw (file share), or <this url>/list and <this url>/raw?path=<file in the folder> (folder share).
// Markdown is sanitized with DOMPurify and the page runs under a strict CSP (no inline script, no remote images).
// Drawings (*.excalidraw.md) use the viewer's view-only Excalidraw bundle, served from /s-assets/excalidraw/.
(() => {
  'use strict';
  const doc = document.getElementById('doc');
  const kind = document.body.dataset.kind;
  const base = location.pathname.replace(/\/$/, '');
  const encPart = (s) => encodeURIComponent(s).replace(/[()'!*~]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());   // safe inside markdown (...)
  const enc = (p) => p.split('/').map(encPart).join('/');
  const rawUrl = (path) => base + '/raw' + (path == null ? '' : '?path=' + encPart(path));
  const safeDecode = (s) => { try { return decodeURIComponent(s); } catch { return s; } };

  let files = [];                     // folder share: [{path, kind}]
  let byPath = new Map();
  const baseName = (p) => p.slice(p.lastIndexOf('/') + 1);
  const dirOf = (p) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/') + 1) : '');

  function fail(msg) { const p = document.createElement('p'); p.className = 'muted'; p.textContent = msg; doc.replaceChildren(p); }

  // 'a/b/' + '../c.md' -> 'a/c.md'; null when it would leave the shared folder
  function resolveRel(dir, rel) {
    const out = dir.split('/').filter(Boolean);
    for (const seg of rel.split('/')) {
      if (seg === '' || seg === '.') continue;
      if (seg === '..') { if (!out.length) return null; out.pop(); } else out.push(seg);
    }
    return out.join('/');
  }

  // [[Note]] / ![[image.png]] in a folder share: find the file by name, same folder first (Obsidian's "shortest path" style).
  function findByName(name, fromDir, wantImage) {
    const n = name.trim().toLowerCase();
    const cands = files.filter((f) => {
      const b = baseName(f.path).toLowerCase();
      return wantImage ? b === n : (b === n || b === n + '.md' || b === n + '.txt' || f.path.toLowerCase() === n || f.path.toLowerCase() === n + '.md');
    });
    return cands.find((f) => dirOf(f.path) === fromDir) || cands[0] || null;
  }

  function obsidianToMd(text, notePath) {
    const dir = notePath ? dirOf(notePath) : '';
    const inFolder = kind === 'folder';
    return text
      .replace(/!\[\[([^\]|#]+)(?:\|[^\]]*)?\]\]/g, (_, t) => {
        const f = inFolder ? findByName(t, dir, true) || findByName(t, dir, false) : null;
        if (f && f.kind === 'image') return '![' + t.trim() + '](' + rawUrl(f.path) + ')';
        if (f) return '[' + t.trim() + '](#/' + enc(f.path) + ')';
        return '*[' + t.trim() + ']*';
      })
      .replace(/\[\[([^\]|#]+)(?:#[^\]|]*)?(?:\|([^\]]+))?\]\]/g, (_, t, alias) => {
        const label = (alias || t).trim();
        const f = inFolder ? findByName(t, dir, false) : null;
        return f ? '[' + label + '](#/' + enc(f.path) + ')' : label;
      });
  }

  function renderMarkdown(text, notePath) {
    text = text.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, '');           // strip YAML front matter
    const html = marked.parse(obsidianToMd(text, notePath), { gfm: true, breaks: true });
    const clean = DOMPurify.sanitize(html, { USE_PROFILES: { html: true }, FORBID_TAGS: ['style', 'form', 'input'], FORBID_ATTR: ['style'] });
    const tpl = document.createElement('template');
    tpl.innerHTML = clean;
    const dir = notePath ? dirOf(notePath) : '';
    for (const img of tpl.content.querySelectorAll('img')) {
      const src = img.getAttribute('src') || '';
      let ok = /^data:image\//i.test(src) || src.startsWith(base + '/raw?path=');          // data: images and ones we generated
      if (!ok && kind === 'folder' && !/^([a-z][a-z0-9+.-]*:|\/|#)/i.test(src)) {          // relative image next to the note
        const p = resolveRel(dir, safeDecode(src.split(/[?#]/)[0]));
        if (p && byPath.has(p) && byPath.get(p).kind === 'image') { img.setAttribute('src', rawUrl(p)); ok = true; }
      }
      if (!ok) {
        const em = document.createElement('em'); em.className = 'muted';
        em.textContent = '[image' + (img.alt ? ': ' + img.alt : '') + ']';
        img.replaceWith(em);
      }
    }
    for (const a of tpl.content.querySelectorAll('a[href]')) {
      const h = a.getAttribute('href');
      if (/^(https?:|mailto:)/i.test(h)) { a.target = '_blank'; a.rel = 'noopener noreferrer'; continue; }
      if (kind === 'folder') {
        if (h.startsWith('#/') && byPath.has(safeDecode(h.slice(2)))) continue;                // generated from a [[wikilink]]
        if (!/^([a-z][a-z0-9+.-]*:|\/|#)/i.test(h)) {                                         // relative link to another file in the folder
          const p = resolveRel(dir, safeDecode(h.split('#')[0]));
          if (p && byPath.has(p)) { a.setAttribute('href', '#/' + enc(p)); continue; }
        }
      }
      a.replaceWith(...a.childNodes);                                    // anything else points into the private vault
    }
    doc.replaceChildren(tpl.content);
  }

  // ---------------------------------------------------------------- drawings
  const ASSETS = '/s-assets/excalidraw/';
  let excaliLoaded;
  let drawing = null;                  // the mounted canvas
  let seq = 0;                         // bumped on every show(): a slow load must not overwrite a newer one

  function loadExcalidraw() {          // ~8 MB bundle: only fetched when a drawing is opened
    if (!excaliLoaded) {
      window.EXCALIDRAW_ASSET_PATH = new URL(ASSETS, location.href).href;           // local fonts, no CDN
      for (const file of ['excalidraw.css', 'fonts.css']) {
        const css = document.createElement('link'); css.rel = 'stylesheet'; css.href = ASSETS + file;
        document.head.append(css);
      }
      excaliLoaded = new Promise((resolve, reject) => {
        const el = document.createElement('script'); el.src = ASSETS + 'excalidraw-render.js';
        el.onload = resolve;
        el.onerror = () => { excaliLoaded = null; reject(new Error('load')); };
        document.head.append(el);
      });
    }
    return excaliLoaded;
  }

  // Images embedded in a drawing. Folder share: only from inside the shared folder. Drawing share: the server hands out
  // exactly the images the drawing embeds, by the name written in the drawing.
  async function drawingImage(name, drawingPath) {
    let path = name;
    if (kind === 'folder') {
      const dir = dirOf(drawingPath);
      const exact = resolveRel(dir, name);
      const f = (exact && byPath.get(exact)) || findByName(baseName(name), dir, true);
      if (!f || f.kind !== 'image') return null;
      path = f.path;
    }
    const r = await fetch(rawUrl(path), { credentials: 'omit', referrerPolicy: 'no-referrer' });
    if (!r.ok) return null;
    const blob = await r.blob();
    const dataURL = await new Promise((res, rej) => {
      const fr = new FileReader(); fr.onload = () => res(fr.result); fr.onerror = rej; fr.readAsDataURL(blob);
    });
    return { dataURL, mimeType: blob.type };
  }

  async function renderDrawing(md, path, mine) {
    await loadExcalidraw();
    if (mine !== seq) return;
    const host = document.createElement('div'); host.className = 'drawing';
    doc.replaceChildren(host);
    const mounted = await window.ExcalidrawViewer.mount(host, md, { loadImage: (n) => drawingImage(n, path || '') });
    if (mine !== seq) mounted.unmount(); else drawing = mounted;
  }

  async function show(k, url, notePath) {
    const mine = ++seq;
    if (drawing) { drawing.unmount(); drawing = null; }
    document.body.classList.toggle('wide', k === 'drawing');
    if (k === 'image') {
      const img = document.createElement('img'); img.src = url; img.alt = '';
      doc.replaceChildren(img);
      return;
    }
    try {
      const r = await fetch(url, { credentials: 'omit', referrerPolicy: 'no-referrer' });
      if (!r.ok) return fail(r.status === 404 ? 'This link is no longer available.' : 'Could not load this file.');
      const text = await r.text();
      if (mine !== seq) return;
      if (k === 'drawing') await renderDrawing(text, notePath, mine);
      else if (k === 'markdown') renderMarkdown(text, notePath);
      else { const pre = document.createElement('pre'); pre.className = 'plain'; pre.textContent = text; doc.replaceChildren(pre); }
    } catch { fail('Could not load this page.'); }
  }

  // ---------------------------------------------------------------- folder share
  const nav = document.getElementById('files');
  const crumb = document.getElementById('crumb');

  function buildNav() {
    const search = document.createElement('input');
    search.type = 'search'; search.placeholder = 'Filter…'; search.autocomplete = 'off';
    const root = document.createElement('ul');
    const dirs = new Map([['', root]]);
    const ensureDir = (path) => {                                // path '' | 'a/' | 'a/b/'
      if (dirs.has(path)) return dirs.get(path);
      const parent = ensureDir(dirOf(path.slice(0, -1)));
      const li = document.createElement('li');
      const det = document.createElement('details');
      const sum = document.createElement('summary'); sum.textContent = baseName(path.slice(0, -1));
      const ul = document.createElement('ul');
      det.append(sum, ul); li.append(det); parent.append(li);
      if (path.split('/').length <= 2) det.open = true;
      dirs.set(path, ul);
      return ul;
    };
    for (const f of files) {
      const li = document.createElement('li'); li.dataset.path = f.path;
      const a = document.createElement('a'); a.href = '#/' + enc(f.path);
      a.textContent = baseName(f.path).replace(/(\.excalidraw)?\.md$/i, '');
      li.append(a);
      ensureDir(dirOf(f.path)).append(li);
    }
    search.addEventListener('input', () => {
      const q = search.value.trim().toLowerCase();
      nav.querySelectorAll('li[data-path]').forEach((li) => { li.hidden = !!q && !li.dataset.path.toLowerCase().includes(q); });
      nav.querySelectorAll('details').forEach((d) => { if (q) d.open = true; d.parentElement.hidden = !!q && !d.querySelector('li[data-path]:not([hidden])'); });
    });
    nav.replaceChildren(search, root);
    nav.hidden = false;
  }

  function markActive(path) {
    nav.querySelectorAll('li.active').forEach((li) => li.classList.remove('active'));
    const li = [...nav.querySelectorAll('li[data-path]')].find((x) => x.dataset.path === path);
    if (!li) return;
    li.classList.add('active');
    for (let d = li.closest('details'); d; d = d.parentElement.closest('details')) d.open = true;
  }

  async function route() {
    const m = location.hash.match(/^#\/(.+)$/);
    const path = m ? safeDecode(m[1]) : null;
    const f = path && byPath.get(path);
    markActive(f ? path : null);
    if (!f) {
      seq++; if (drawing) { drawing.unmount(); drawing = null; }
      document.body.classList.remove('wide');
      crumb.hidden = true; document.title = document.getElementById('t').textContent;
      return fail(path ? 'That file is not part of this share.' : files.length ? 'Choose a file from the list.' : 'There is nothing to show in this folder.');
    }
    crumb.textContent = f.path.split('/').join('  /  '); crumb.hidden = false;
    document.title = baseName(f.path).replace(/(\.excalidraw)?\.md$|\.txt$/i, '');
    window.scrollTo(0, 0);
    await show(f.kind, rawUrl(f.path), f.path);
  }

  async function startFolder() {
    document.body.classList.add('folder');
    let list;
    try {
      const r = await fetch(base + '/list', { credentials: 'omit', referrerPolicy: 'no-referrer' });
      if (!r.ok) return fail('This link is no longer available.');
      list = await r.json();
    } catch { return fail('Could not load this page.'); }
    files = list.files; byPath = new Map(files.map((f) => [f.path, f]));
    buildNav();
    if (list.truncated) { const p = document.createElement('p'); p.className = 'muted'; p.textContent = 'Only the first ' + files.length + ' files are listed.'; nav.append(p); }
    window.addEventListener('hashchange', route);
    route();
  }

  if (kind === 'folder') startFolder();
  else show(kind, rawUrl(null), null);
})();
