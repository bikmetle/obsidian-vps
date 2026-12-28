# Project notes

The web UI is **read-only**. The only thing that may change notes is the courier MCP: create / update / move of `.md` notes inside
`Projects/courier`. Keep it that way (no web editors, no delete, no other writable folder).

## Host access

- Connect to the host with `ssh hostkey`.
- The sudo password is stored in `.env` (git-ignored). Read it from there; never copy it into other files, commits or logs.

## Notes sync layout (on the host)

- Sync backend: pre-existing CouchDB 3.5 on `127.0.0.1:5984` (port closed by ufw), exposed to the Obsidian
  Self-hosted LiveSync plugin at `https://labhealth.pro/obsidian/` (nginx, CORS in `/opt/couchdb/etc/local.d/99-obsidian-cors.ini`).
- Files on disk: `/home/bikmetle/Notes` (group `www-data`, mode 2750) — filled by livesync-bridge (CouchDB <-> files).
- Web view: `https://labhealth.pro/notes/`, protected by a normal login page (`/notes/login`, session cookie; no browser basic-auth popup).
  Credentials in `.env`: `NOTES_WEB_USER` / `NOTES_WEB_PASSWORD`; see "Login" below. Static viewer in `viewer/` is deployed to `/home/bikmetle/obsidian-sync/viewer/`;
  nginx location block is `nginx/notes.conf` (inserted into `/etc/nginx/sites-available/labhealth.pro` by `nginx/install.sh`).
- The nginx site file holds the main app too; `nginx/install.sh` backs it up and runs `nginx -t` before reload.
- Bridge: `livesync-bridge` (Docker, `/home/bikmetle/obsidian-sync/`, compose in `bridge/compose.yaml`, source cloned at commit
  `fafcac2`, config `dat/config.json` is rendered from `.env` by `bridge/render-config.sh` — contains DB creds, mode 600).
  Peers: CouchDB db `obsidian` (user `dbreader`, which has read+write) <-> `/home/bikmetle/Notes`. The folder is NOT watched
  (`watch: false`, patch `bridge/patches/queue-mode.patch` applied to the clone with `patch -p1` from `~/obsidian-sync`): CouchDB -> files
  is live, files -> CouchDB happens only for paths notes-api drops as jobs into `~/obsidian-sync/sync-queue/` (bridge reads it every 500 ms)
  when the courier MCP creates / updates / moves a note. Manual edits of files in Notes (ssh, scripts) never reach the devices.
  `scanOfflineChanges` is false so a restart never pushes folder state to the DB.
  Hidden files (Hidden File Sync, enabled per device) are written to Notes too: `includeInternal: [".*", ".*/**"]` on the CouchDB peer;
  what gets uploaded is decided by each device's ignore rules (`.gitignore` + hidden-file ignore patterns). The web view and notes-api
  skip dot paths. These files include plugin settings with secrets (e.g. the Telegram bot token), unencrypted. The bridge checkpoint means
  hidden docs uploaded while `includeInternal` is off are not fetched later without resetting it.
  Logs: `ssh hostkey 'cd ~/obsidian-sync && docker compose logs -f bridge'`.
- No E2EE / path obfuscation is configured in the LiveSync plugin; if that is ever enabled, set `LIVESYNC_PASSPHRASE` in `.env` and re-render the config.
- A full DB backup from before the first bridge start is at `/home/bikmetle/backups/` on the host.
- `.env` also holds `COUCHDB_USER` / `COUCHDB_PASSWORD` / `COUCHDB_DB`. Never print them; pass over ssh stdin, not argv.
- Excalidraw: `*.excalidraw.md` notes open in a view-only canvas (pan / zoom) (lazy-loaded ~8 MB bundle + fonts, served gzip).
  The bundle is built, not committed: `bash viewer-build/build.sh` writes `viewer/vendor/excalidraw/` (git-ignored); then
  `scp -r viewer/. hostkey:/home/bikmetle/obsidian-sync/viewer/`. After editing `nginx/notes.conf`, scp it and re-run
  `sudo bash ~/obsidian-sync/nginx/install.sh` on the host (replaces the block, backs up the site file, `nginx -t` before reload).

## Login (session cookie, replaces nginx basic auth)

- `viewer/login/` is the public sign-in page (`/notes/login`, assets at `/notes/login-assets/`); it POSTs JSON to `/notes/api/auth/login`.
  notes-api checks user + password (scrypt hash) and sets `notes_session` (HMAC-signed, HttpOnly, Secure, SameSite=Lax, Path=/notes, 30 days;
  `NOTES_SESSION_DAYS`). `POST /notes/api/auth/logout` clears it (sidebar **Log out** button).
- nginx (`nginx/notes.conf`): `/notes/` and `/notes/files/` use `auth_request /notes/_auth` (internal -> notes-api `/notes/api/auth/check`);
  no session = 302 to `/notes/login` for pages, plain 401 for files. `/notes/api/` is checked by notes-api itself (401 JSON). No
  `WWW-Authenticate` header is sent anywhere. The viewer (`app.js`) wraps `fetch` so any 401 redirects to the login page. `login.js` only
  follows `next` paths under `/notes/`.
- Credentials file: `~/obsidian-sync/auth/auth.json` (mode 600, git-ignored, mounted read-only at `/auth`): `{user, salt, hash, session_key}`.
  Create / change it with `NOTES_WEB_USER=... NOTES_WEB_PASSWORD=... python3 notes-api/authtool.py <out>` (e.g. source `.env`, write locally,
  `scp` to `hostkey:obsidian-sync/auth/auth.json`; never print the password). Changing the password, or replacing `session_key`, logs every
  browser out (sessions are signed with both). Sessions are stateless: logout only drops the cookie of that browser.
- Scoped users: `auth.json` may also hold `"scoped": [{id, user, salt, hash, scope}]`. Add / change one with
  `NOTES_SCOPED_USER=... NOTES_SCOPED_PASSWORD=... python3 notes-api/authtool.py <auth.json copy> --scoped Projects/courier` (then scp it back, `mv` into place;
  needs notes-api >= the scoped-user version, no restart needed for the file itself). A scoped user can read files strictly inside its folder (and create / update / move `.md` notes if that folder is inside
  `Projects/courier`), sees only those in `/notes/api/index`, and cannot delete, share or pass nginx's `auth_request` (so no viewer pages and no `/notes/files/`).
  Its cookie carries its id and is keyed with its own password hash: changing its password logs out only that user. Re-creating the main user keeps scoped users.
  Current one: `courier-mcp` -> `Projects/courier` (credentials in `.env` as `COURIER_MCP_USER` / `COURIER_MCP_PASSWORD`).
- Brute force: 5 failed logins / 15 min per client IP (`X-Real-IP` from nginx) and 40 / 15 min overall, then 429; a failed login also sleeps 0.5 s.
- Deploy: `mkdir -p ~/obsidian-sync/auth`, scp `auth.json`, `server.py`, `compose.yaml`, `nginx/notes.conf`, `nginx/install.sh`,
  `viewer/.` (new `login/`, `index.html`, `app.js`, `app.css`); `docker compose up -d notes-api`; `sudo bash ~/obsidian-sync/nginx/install.sh`
  (no htpasswd argument any more; `/etc/nginx/.htpasswd-notes` is unused and can be deleted).
- Tests: `python3 tests/test_notes_api.py` covers login, throttling, expiry, tampering, password change.

## API (notes-api)

- `notes-api/server.py` (stdlib Python, container `notes-api` in `bridge/compose.yaml`, `127.0.0.1:8091`, reached at `/notes/api/` via nginx)
  does login, the Bases index, share links and the courier writes.
- Writes (`PUT /notes/api/file`, `POST /notes/api/move`): scoped user only (the main web login gets 403), inside `WRITE_DIR` = `Projects/courier`,
  `.md` only, no delete. PUT needs `If-Match` / `If-None-Match: *`; previous versions go to `/home/bikmetle/notes-trash/`; changes reach the
  devices through the sync queue. The vault is mounted read-write for this; the limit is enforced in `server.py`.
- Guards: login session + shared secret header (`~/obsidian-sync/.api-secret`, `.api.env`, substituted into nginx by `nginx/install.sh`;
  never in git), `X-Requested-With` + same-origin `Origin` check on mutations, vault-confined paths (no `..`, dotfiles or symlinks).
- Drawings are parsed by `viewer-build/excalidraw-md.js` (read-only) and shown with Excalidraw's `viewModeEnabled`.
- Tests: `python3 tests/test_notes_api.py` and `node --test tests/excalidraw-md.test.mjs` (`FIXTURES=<dir with *.excalidraw.md>` adds real
  files; fixtures are not committed: one is a private note, the plugin's samples are AGPL).
- Deploy: `scp notes-api/server.py` and `bridge/compose.yaml` (-> `compose.yaml`) to `~/obsidian-sync/`, `docker compose up -d notes-api`
  (restart it if only `server.py` changed); viewer: `bash viewer-build/build.sh` then `scp -r viewer/. hostkey:/home/bikmetle/obsidian-sync/viewer/`.
- Known: note `TaskNotes/Tasks/look for a job.md` (rev 36 in CouchDB) references a missing chunk `h:m4e31mevog4u`, so the bridge logs
  "Corrupted document" for it and the file on disk stays at its older version until the device re-uploads / "Verify and repair" is run in the plugin.

## Bases (*.base) view

- `viewer/bases.js` renders Obsidian Bases files read-only: `kanban` views (community Bases-Kanban plugin: `groupBy`, `groupOrder`, `order`,
  `columnWidth`, `hideEmptyColumns`, collapsed columns) and a table fallback for `table`/`list`/`cards`. Click a column header to collapse it;
  card titles open the note.
- Data comes from one request, `GET /notes/api/index` (notes-api: every visible file with size, mtime and each note's front matter);
  if that fails it falls back to folder listings + Range requests (~30 s for 300 notes, vs ~4 s). The `↻ Refresh` button re-reads.
- Engine: expression subset (file.inFolder/hasTag/ext/name/folder/mtime, note properties, formula.x, == != < > && || !, contains/startsWith/
  isEmpty/lower, now()/today()/date(), "7d" date maths, if()). Only front matter is read: inline `#tags`, links and backlinks are not available.
  A filter/formula that cannot be evaluated shows a warning banner and excludes the note.
- Tests: `node --test tests/bases.test.mjs`.

## Share links (public, read-only, one file or one folder per URL)

- In the viewer, **Share** (bar above a note/drawing/.txt/image) creates `https://labhealth.pro/s/<43-char token>`; anyone with the link sees that one
  file, rendered read-only (`viewer/share/share.js`, markdown via marked + DOMPurify). No login. A 🔗 button on a folder row in the sidebar
  (shown on hover) shares the **folder**: the page lists its notes / drawings / `.txt` / images recursively (dot entries and symlinks skipped), notes link to
  each other (`[[wikilinks]]`, relative links) and embedded images load, all confined to that folder. Vault root can't be shared.
  The dialog also lists all links with **Stop sharing** (revokes immediately). `.canvas` and `.base` are never served.
  In a *file* share of a note, wiki links and images that are not `data:` are dropped.
- Drawings (`*.excalidraw.md`) are shown view-only with the viewer's Excalidraw bundle (public at `/s-assets/excalidraw/`; ~3 MB gzip on
  a first visit). A drawing *file* share also opens exactly the images listed in that drawing's `## Embedded Files`
  (`/s/<token>/raw?path=<name as written>`), wherever they are in the vault; in a folder share, images outside the folder stay hidden.
  Visitors get the whole `.md` file. Drawing and folder pages run a looser CSP (`DRAWING_CSP`: inline styles, data/blob images); note pages
  keep the strict one. Excalidraw's CDN font fallback is blocked by the CSP (console noise; the local fonts are used).
- Backend: `notes-api` (`/notes/api/share` POST/DELETE, `/notes/api/shares` GET need a session; public `GET /s/<token>` page, `/s/<token>/raw`,
  and for folders `/s/<token>/list` + `/s/<token>/raw?path=<file in folder>`, the path validated like any vault path: no `..`, dotfiles, symlinks).
  Tokens live in `~/obsidian-sync/shares/shares.json` (mode 600, mounted at `/shares`, git-ignored, outside the vault; folder records have
  `"type": "folder"`). One link per file/folder; it serves the *current synced* content. Links follow MCP moves; a target renamed or deleted on a device
  404s until revoked, and a new file at the same path is served by the old link again.
  A damaged `shares.json` fails closed (500). Public routes still require nginx's secret header + host.
- nginx (`nginx/notes.conf`): `location ^~ /s/` (GET only, no login) and `/s-assets/` (share.js/css + the two vendor libs only).
  Deploy: scp `server.py`, `compose.yaml`, `nginx/notes.conf`, `viewer/{index.html,app.js,app.css}`, `viewer/share/*` (+ the built `viewer/vendor/excalidraw/`); `mkdir -p ~/obsidian-sync/shares`;
  `docker compose up -d notes-api`; `sudo bash ~/obsidian-sync/nginx/install.sh` (only when nginx/notes.conf changed).
- No rate limit on `/s/` (would need an http-level `limit_req_zone`); the 256-bit token is the protection.

## MCP for a kanban folder (`mcp/courier-mcp.mjs`)

- Local stdio MCP server (Node, no dependencies) for an agent working `Projects/courier` (`COURIER_DIR`; board = subfolders `todo/ doing/ blocked/ done/`, documentation in `docs/`,
  see `courier_tasks.base`). Tools: `add_todo(title, body)` -> `todo/`, refused when any of the four folders has that title (case and punctuation aside); `list_blocked`, `list_done` (names only); `list_todo`, `start_todo(name)` -> `doing/` (refused when `blocked/` or `done/` has that title); `list_doing`, `read_doing(name)`, `set_risk(name, risk: low|medium|high)` (the `risk` property only); `move_doing(name, to: done|blocked, comment?)`; `list_docs`, `read_doc(name)` (subfolders of `docs/` included).
  Nothing else is exposed (no reading of note text in todo/done, no delete, no edit of existing notes except the appended comment and `risk`).
- It logs in to the public notes-api with `NOTES_WEB_USER` / `NOTES_WEB_PASSWORD` (+ `NOTES_URL`, default `https://labhealth.pro`), so it gets the server's guards:
  trash copies, sync queue to the devices, 409 on collisions. It does NOT touch files on the host.
- It must use the scoped login (`COURIER_MCP_USER` / `COURIER_MCP_PASSWORD` from `.env`, passed as `NOTES_WEB_USER` / `NOTES_WEB_PASSWORD`): the main user is read-only.
- Register: `claude mcp add courier -s user -e NOTES_WEB_USER=... -e NOTES_WEB_PASSWORD=... -- node /home/bikmetle/projects/obsidian-vps/mcp/courier-mcp.mjs`
  (the password then lives in `~/.claude.json`, not in the repo). Tests: `node --test tests/courier-mcp.test.mjs` (spawns server.py on a temp vault).
