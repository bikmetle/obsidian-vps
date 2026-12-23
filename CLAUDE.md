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
  Peers: CouchDB db `obsidian` (user `dbreader`, which has read+write) <-> `/home/bikmetle/Notes`. Sync is two-way: edits to files in
  Notes propagate to Obsidian devices. `scanOfflineChanges` is false so a restart never pushes folder state to the DB.
  Logs: `ssh hostkey 'cd ~/obsidian-sync && docker compose logs -f bridge'`.
- No E2EE / path obfuscation is configured in the LiveSync plugin; if that is ever enabled, set `LIVESYNC_PASSPHRASE` in `.env` and re-render the config.
- A full DB backup from before the first bridge start is at `/home/bikmetle/backups/` on the host.
- `.env` also holds `COUCHDB_USER` / `COUCHDB_PASSWORD` / `COUCHDB_DB`. Never print them; pass over ssh stdin, not argv.
