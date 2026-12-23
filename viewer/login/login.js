(() => {
  'use strict';
  const f = document.getElementById('f'), err = document.getElementById('err'), go = document.getElementById('go');
  const pw = document.getElementById('pw');
  // Only ever go back to a page of the viewer (never an external URL): "/notes/..." and not "//host".
  const q = new URLSearchParams(location.search).get('next') || '/notes/';
  const next = /^\/notes\/(?!\/)[^\\\r\n]*$/.test(q) ? q : '/notes/';
  const hash = location.hash && !next.includes('#') ? location.hash : '';    // the viewer keeps the open note in the #fragment

  f.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    err.hidden = true; go.disabled = true; go.textContent = 'Signing in…';
    try {
      const r = await fetch('/notes/api/auth/login', {
        method: 'POST', credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'notes-viewer' },
        body: JSON.stringify({ user: document.getElementById('user').value, password: pw.value }),
      });
      if (r.ok) { location.replace(next + hash); return; }
      let msg = 'Sign in failed (' + r.status + ')';
      try { msg = (await r.json()).error || msg; } catch { /* not json */ }
      err.textContent = msg; err.hidden = false;
      pw.value = ''; pw.focus();
    } catch (e) {
      err.textContent = 'Could not reach the server'; err.hidden = false;
    }
    go.disabled = false; go.textContent = 'Sign in';
  });
})();
