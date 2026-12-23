// Public, read-only page for one shared file (/s/<token>). No editing, no vault access: it only fetches <this url>/raw.
// Markdown is sanitized with DOMPurify and the page runs under a strict CSP (no inline script, no remote images).
(() => {
  'use strict';
  const doc = document.getElementById('doc');
  const kind = document.body.dataset.kind;
  const rawUrl = location.pathname.replace(/\/$/, '') + '/raw';

  function fail(msg) { const p = document.createElement('p'); p.className = 'muted'; p.textContent = msg; doc.replaceChildren(p); }

  // Obsidian syntax has no meaning outside the vault: embeds become a note, [[links]] their label.
  function plainObsidian(text) {
    return text
      .replace(/!\[\[([^\]|#]+)[^\]]*\]\]/g, (_, t) => '*[' + t.trim() + ']*')
      .replace(/\[\[([^\]|#]+)(?:#[^\]|]*)?(?:\|([^\]]+))?\]\]/g, (_, t, alias) => (alias || t).trim());
  }

  function renderMarkdown(text) {
    text = text.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, '');           // strip YAML front matter
    const html = marked.parse(plainObsidian(text), { gfm: true, breaks: true });
    const clean = DOMPurify.sanitize(html, { USE_PROFILES: { html: true }, FORBID_TAGS: ['style', 'form', 'input'] });
    const tpl = document.createElement('template');
    tpl.innerHTML = clean;
    for (const img of tpl.content.querySelectorAll('img')) {            // only the note's own data: images can be shown
      const src = img.getAttribute('src') || '';
      if (!/^data:image\//i.test(src)) {
        const em = document.createElement('em'); em.className = 'muted';
        em.textContent = '[image' + (img.alt ? ': ' + img.alt : '') + ']';
        img.replaceWith(em);
      }
    }
    for (const a of tpl.content.querySelectorAll('a[href]')) {
      const h = a.getAttribute('href');
      if (/^(https?:|mailto:)/i.test(h)) { a.target = '_blank'; a.rel = 'noopener noreferrer'; }
      else a.replaceWith(...a.childNodes);                              // relative / wiki links point into the private vault
    }
    doc.replaceChildren(tpl.content);
  }

  (async () => {
    if (kind === 'image') {
      const img = document.createElement('img'); img.src = rawUrl; img.alt = '';
      doc.replaceChildren(img);
      return;
    }
    try {
      const r = await fetch(rawUrl, { credentials: 'omit', referrerPolicy: 'no-referrer' });
      if (!r.ok) return fail('This link is no longer available.');
      const text = await r.text();
      if (kind === 'markdown') renderMarkdown(text);
      else { const pre = document.createElement('pre'); pre.className = 'plain'; pre.textContent = text; doc.replaceChildren(pre); }
    } catch { fail('Could not load this page.'); }
  })();
})();
