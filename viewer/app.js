// Read-only viewer for the synced vault. Lists folders via nginx's JSON autoindex
// (files/ is an alias of /home/bikmetle/Notes) and renders Markdown client-side.
// Output is sanitized with DOMPurify; the page also runs under a strict CSP.
(() => {
  'use strict';
  const FILES = 'files/';
  const $ = (s) => document.querySelector(s);
  const tree = $('#tree'), doc = $('#doc'), filter = $('#filter');
  const enc = (p) => p.split('/').map(encodeURIComponent).join('/');
  const IMG = /\.(png|jpe?g|gif|svg|webp|avif|bmp)$/i;
  const dirCache = new Map();

  async function list(dir) {            // dir: '' or 'a/b/' (decoded)
    if (dirCache.has(dir)) return dirCache.get(dir);
    const r = await fetch(FILES + enc(dir), { credentials: 'same-origin' });   // dir is '' or ends with '/'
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
    } else {
      row.className = 'file';
      row.addEventListener('click', () => { location.hash = '#/' + enc(path); });
    }
    return li;
  }

  async function fill(ul, dir) {
    for (const item of await list(dir)) ul.append(node(item, dir));
  }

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

  async function open(path) {
    markActive(path);
    doc.innerHTML = '<p class="muted">Loading…</p>';
    let r = await fetch(FILES + enc(path), { credentials: 'same-origin' });
    if (r.status === 404) {
      const found = await findByName(path).catch(() => null);
      if (found && found !== path) {
        history.replaceState(null, '', '#/' + enc(found));
        path = found; markActive(path); await reveal(path);
        r = await fetch(FILES + enc(path), { credentials: 'same-origin' });
      }
    }
    if (!r.ok) { doc.innerHTML = ''; const p = document.createElement('p'); p.className = 'muted';
      p.textContent = 'Could not open ' + path + ' (' + r.status + ')'; doc.append(p); return; }
    document.title = path.split('/').pop().replace(/\.md$/i, '') + ' · Notes';
    if (IMG.test(path)) {
      doc.innerHTML = ''; const img = document.createElement('img'); img.src = FILES + enc(path); doc.append(img); return;
    }
    let text = await r.text();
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
    $('#main').scrollTop = 0;
  }

  async function route() {
    const m = location.hash.match(/^#\/(.+)$/);
    if (!m) return;
    const path = decodeURIComponent(m[1]);
    await reveal(path);
    await open(path);
  }

  filter.addEventListener('input', () => {
    const q = filter.value.toLowerCase();
    tree.querySelectorAll('li').forEach((li) => {
      li.hidden = q && !li.firstElementChild.textContent.toLowerCase().includes(q) && !li.querySelector('ul');
    });
  });

  (async () => {
    const ul = document.createElement('ul');
    tree.append(ul);
    try { await fill(ul, ''); } catch (e) { tree.textContent = String(e.message); return; }
    if (!ul.children.length) tree.innerHTML = '<p class="muted empty">No notes yet.</p>';
    window.addEventListener('hashchange', route);
    route();
  })();
})();
