# Project notes

## Host access

- Connect to the host with `ssh hostkey`.
- The sudo password is stored in `.env` (git-ignored). Read it from there; never copy it into other files, commits or logs.

## Notes sync layout (on the host)

- Sync backend: pre-existing CouchDB 3.5 on `127.0.0.1:5984` (port closed by ufw), exposed to the Obsidian
  Self-hosted LiveSync plugin at `https://labhealth.pro/obsidian/` (nginx, CORS in `/opt/couchdb/etc/local.d/99-obsidian-cors.ini`).
- Files on disk: `/home/bikmetle/Notes` (group `www-data`, mode 2750) — filled by livesync-bridge (CouchDB <-> files).
- Web view: `https://labhealth.pro/notes/`, nginx basic auth (`/etc/nginx/.htpasswd-notes`, credentials in `.env`:
  `NOTES_WEB_USER` / `NOTES_WEB_PASSWORD`). Static viewer in `viewer/` is deployed to `/home/bikmetle/obsidian-sync/viewer/`;
  nginx location block is `nginx/notes.conf` (inserted into `/etc/nginx/sites-available/labhealth.pro` by `nginx/install.sh`).
- The nginx site file holds the main app too; `nginx/install.sh` backs it up and runs `nginx -t` before reload.
- Bridge: `livesync-bridge` (Docker, `/home/bikmetle/obsidian-sync/`, compose in `bridge/compose.yaml`, source cloned at commit
  `fafcac2`, config `dat/config.json` is rendered from `.env` by `bridge/render-config.sh` — contains DB creds, mode 600).
  Peers: CouchDB db `obsidian` (user `dbreader`, which has read+write) <-> `/home/bikmetle/Notes`. Sync is two-way, but the folder is NOT watched
  (`watch: false`, patch `bridge/patches/queue-mode.patch` applied to the clone with `patch -p1` from `~/obsidian-sync`): CouchDB -> files
  is live, files -> CouchDB happens only for paths notes-api drops as jobs into `~/obsidian-sync/sync-queue/` (bridge reads it every 500 ms)
  when something is saved / created / renamed / deleted in the web UI. Manual edits of files in Notes (ssh, scripts) never reach the devices. `scanOfflineChanges` is false so a restart never pushes folder state to the DB.
  Logs: `ssh hostkey 'cd ~/obsidian-sync && docker compose logs -f bridge'`.
- No E2EE / path obfuscation is configured in the LiveSync plugin; if that is ever enabled, set `LIVESYNC_PASSPHRASE` in `.env` and re-render the config.
- A full DB backup from before the first bridge start is at `/home/bikmetle/backups/` on the host.
- `.env` also holds `COUCHDB_USER` / `COUCHDB_PASSWORD` / `COUCHDB_DB`. Never print them; pass over ssh stdin, not argv.
- Excalidraw: `*.excalidraw.md` / `*.excalidraw` notes are rendered to SVG in the viewer (lazy-loaded ~8 MB bundle + fonts, served gzip).
  The bundle is built, not committed: `bash viewer-build/build.sh` writes `viewer/vendor/excalidraw/` (git-ignored); then
  `scp -r viewer/. hostkey:/home/bikmetle/obsidian-sync/viewer/`. After editing `nginx/notes.conf`, scp it and re-run
  `sudo bash ~/obsidian-sync/nginx/install.sh` on the host (replaces the block, backs up the site file, `nginx -t` before reload).

## Editing from the web (notes-api + editors)

- After the nginx login the viewer can edit: markdown/text notes (textarea + Save, Ctrl+S), create/rename/delete files, and open
  `*.excalidraw.md` in the full Excalidraw editor (toolbar, properties panel, library from `local-library.excalidrawlib`, paste images).
- Writes go through `notes-api/server.py` (stdlib Python, container `notes-api` in `bridge/compose.yaml`, `127.0.0.1:8091`,
  reached at `/notes/api/` via nginx). Guards: nginx basic auth + shared secret header (`~/obsidian-sync/.api-secret`, `.api.env`,
  substituted into nginx by `nginx/install.sh`; never in git), `X-Requested-With` + same-origin `Origin` check, vault-confined paths
  (no `..`, dotfiles or symlinks), allowed types only (md txt canvas base excalidraw excalidrawlib + images create-only), size limits.
- Optimistic concurrency: PUT/DELETE need `If-Match: <sha256 loaded>`; a stale version gets 409 and the UI asks before overwriting.
- Nothing is destroyed: previous versions (30 per file) and deleted files are copied to `/home/bikmetle/notes-trash/` on the host (outside the vault).
- The API writes `<name>.websave.tmp` then renames; the bridge ignores `**/*.websave.tmp` (`bridge/render-config.sh`). Changes reach
  CouchDB (and the Obsidian devices) through the bridge within a few seconds. CouchDB ids starting with `_` are stored with a leading `/`.
- Excalidraw files are written in the Obsidian plugin's format (`viewer-build/excalidraw-md.js`): header kept verbatim, text/links/embedded
  sections regenerated, 256-char compressed chunks, new text/linked elements get 8-char ids (the plugin's text-section regex needs 8).
  An unchanged save reproduces the file byte-for-byte.
- Tests: `python3 tests/test_notes_api.py` and `FIXTURES=<dir with *.excalidraw.md> node --test tests/excalidraw-md.test.mjs`
  (fixtures are not committed: one is a private note, the plugin's samples are AGPL).
- Deploy: `scp notes-api/server.py` and `bridge/compose.yaml` (-> `compose.yaml`) to `~/obsidian-sync/`, `docker compose up -d notes-api`;
  viewer: `bash viewer-build/build.sh` then `scp -r viewer/. hostkey:/home/bikmetle/obsidian-sync/viewer/`.
- Known: note `TaskNotes/Tasks/look for a job.md` (rev 36 in CouchDB) references a missing chunk `h:m4e31mevog4u`, so the bridge logs
  "Corrupted document" for it and the file on disk stays at its older version until the device re-uploads / "Verify and repair" is run in the plugin.

## Bases (*.base) view

- `viewer/bases.js` renders Obsidian Bases files read-only: `kanban` views (community Bases-Kanban plugin: `groupBy`, `groupOrder`, `order`,
  `columnWidth`, `hideEmptyColumns`, collapsed columns) and a table fallback for `table`/`list`/`cards`. Click a column header to collapse it;
  card titles open the note. The raw YAML is still editable with the Edit button.
- Data comes from one request, `GET /notes/api/index` (notes-api: every visible file with size, mtime and each note's front matter);
  if that fails it falls back to folder listings + Range requests (~30 s for 300 notes, vs ~4 s). The `↻ Refresh` button re-reads.
- Drag & drop: on a `kanban` view, cards can be dragged to another column (desktop only; HTML5 DnD has no touch support). `groupBy file.folder`
  moves the file (`POST /notes/api/move`, refused if the target name exists; "No value" is not a drop target). Grouping by a plain note
  property rewrites just that one front-matter line (`Bases.setFrontMatterValue`: read, edit, `PUT` with `If-Match`; a stale version is refused;
  list/multi-line values are refused; front matter is created if missing). Other groupings (`file.*`, `formula.*`) stay read-only.
  Both go through the same API guards, so old versions land in `notes-trash` and the change syncs to Obsidian devices.
- Engine: expression subset (file.inFolder/hasTag/ext/name/folder/mtime, note properties, formula.x, == != < > && || !, contains/startsWith/
  isEmpty/lower, now()/today()/date(), "7d" date maths, if()). Only front matter is read: inline `#tags`, links and backlinks are not available.
  A filter/formula that cannot be evaluated shows a warning banner and excludes the note.
- Tests: `node --test tests/bases.test.mjs`.

## Share links (public, read-only, one file or one folder per URL)

- In the viewer, **Share** (bar above a note/.txt/image) creates `https://labhealth.pro/s/<43-char token>`; anyone with the link sees that one
  file, rendered read-only (`viewer/share/share.js`, markdown via marked + DOMPurify). No login. A 🔗 button on a folder row in the sidebar
  (shown on hover) shares the **folder**: the page lists its notes / `.txt` / images recursively (dot entries and symlinks skipped), notes link to
  each other (`[[wikilinks]]`, relative links) and embedded images load, all confined to that folder. Vault root can't be shared.
  The dialog also lists all links with **Stop sharing** (revokes immediately). Drawings (`*.excalidraw*`), `.canvas` and `.base` are never served.
  In a *file* share, wiki links and images that are not `data:` are dropped.
- Backend: `notes-api` (`/notes/api/share` POST/DELETE, `/notes/api/shares` GET behind basic auth; public `GET /s/<token>` page, `/s/<token>/raw`,
  and for folders `/s/<token>/list` + `/s/<token>/raw?path=<file in folder>`, the path validated like any vault path: no `..`, dotfiles, symlinks).
  Tokens live in `~/obsidian-sync/shares/shares.json` (mode 600, mounted at `/shares`, git-ignored, outside the vault; folder records have
  `"type": "folder"`). One link per file/folder; it serves the *current saved* content, follows file renames done in the web UI, and is dropped
  when the file is deleted in the web UI (folders can't be renamed/deleted there; a vanished folder just 404s until revoked).
  A damaged `shares.json` fails closed (500). Public routes still require nginx's secret header + host.
- nginx (`nginx/notes.conf`): `location ^~ /s/` (GET only, no basic auth) and `/s-assets/` (share.js/css + the two vendor libs only).
  Deploy: scp `server.py`, `compose.yaml`, `nginx/notes.conf`, `viewer/{index.html,app.js,app.css}`, `viewer/share/*`; `mkdir -p ~/obsidian-sync/shares`;
  `docker compose up -d notes-api`; `sudo bash ~/obsidian-sync/nginx/install.sh` (only when nginx/notes.conf changed).
- No rate limit on `/s/` (would need an http-level `limit_req_zone`); the 256-bit token is the protection.
