# obsidian-vps

Self-hosted web access to an Obsidian vault that is synced with the **Self-hosted LiveSync** plugin.

- Read your notes in a browser (`https://<your-domain>/notes/`; read-only): markdown, Excalidraw drawings, Bases (kanban/table), images.
- Public read-only **share links** for single files (`https://<your-domain>/s/<token>`).
- An MCP server (`mcp/courier-mcp.mjs`) lets an agent create, update and move notes in `Projects/courier`; nothing else can change notes.
- Changes made on your Obsidian devices show up on the web through CouchDB.

```
Obsidian devices ──LiveSync plugin──► nginx (/obsidian/) ──► CouchDB :5984
                                                                  ▲
                                                     livesync-bridge (Docker)
                                                                  ▼
                              ~/Notes (plain files) ──── notes-api (Docker, :8091)           ◄── nginx (/notes/api/, /s/)
                                      ▲                                                               ▲
                                      └──── nginx (/notes/files/)                static viewer (/notes/) ┘
```

| Part | Dir | What it does |
|---|---|---|
| CouchDB | not in this repo | Database the Obsidian plugin syncs with |
| livesync-bridge | `bridge/` | Mirrors CouchDB ⇄ the `~/Notes` folder. Patched so the folder is **not** watched: CouchDB → files is live, files → CouchDB only for courier MCP changes |
| notes-api | `notes-api/` | Small stdlib-Python API (login, Bases index, share links, courier writes). Read-only for the web login |
| mcp | `mcp/` | Stdio MCP server for the `Projects/courier` kanban folder, using a folder-scoped login |
| viewer | `viewer/`, `viewer-build/` | Static web UI (vanilla JS). The Excalidraw bundle is built locally, not committed |
| nginx | `nginx/` | `/notes/` (login page + session cookie), `/notes/api/`, `/notes/files/`, public `/s/` |

## Requirements

**VPS** (Linux, root/sudo access, a domain with HTTPS):

- nginx with a working TLS `server` block for your domain (e.g. via certbot)
- Docker with the compose plugin
- CouchDB 3.x running on `127.0.0.1:5984`
- `python3`, `patch`, `git`, `openssl`
- ufw/firewall: keep port 5984 closed to the outside; only nginx talks to it

**Your machine**: `ssh`/`scp`/`rsync` access to the VPS, Node.js 20+ and npm (to build the viewer bundle).

## Values to adapt first

The repo was written for one concrete server. Before installing, search-and-replace these in the files shown:

| Value | Default in repo | Where |
|---|---|---|
| Linux user & home | `bikmetle`, `/home/bikmetle` | `bridge/compose.yaml`, `nginx/notes.conf`, `nginx/install.sh` |
| uid:gid of that user | `1003:1003` (`id -u`, `id -g` on the VPS) | `bridge/compose.yaml` (`user:` ×2) |
| Domain | `labhealth.pro` | `bridge/compose.yaml` (`NOTES_ALLOWED_HOSTS`), `nginx/install.sh` (`SITE=`) |
| nginx insertion point | `    location = /webapp {` | `nginx/install.sh` (`end_marker`) |

`install.sh` inserts the Notes `location` blocks into your site file **right before** the line given as `end_marker`. Set it to any
line that appears exactly once in your `server { }` block, for example `    location / {` (keep the indentation exactly as in the file).

```bash
# example, run in the repo
sed -i 's#/home/bikmetle#/home/alice#g; s#labhealth\.pro#notes.example.com#g' \
    bridge/compose.yaml nginx/notes.conf nginx/install.sh
sed -i 's#1003:1003#1001:1001#' bridge/compose.yaml
```

## Install

Below, `~/obsidian-sync` is the install dir on the VPS. Run VPS commands over `ssh <your-host>`.

### 1. CouchDB + LiveSync endpoint

If CouchDB is not set up yet, install it and enable single-node mode, then create the database and a user for the vault
(`obsidian` and `<db-user>` below are your choice). Put this in `/opt/couchdb/etc/local.d/99-obsidian-cors.ini` (path depends on how CouchDB is installed) and restart CouchDB:

```ini
[chttpd]
require_valid_user = true
max_http_request_size = 4294967296

[chttpd_auth]
require_valid_user = true
authentication_redirect = /_utils/session.html

[httpd]
enable_cors = true
WWW-Authenticate = Basic realm="couchdb"

[couchdb]
single_node = true
max_document_size = 50000000

[cors]
credentials = true
origins = app://obsidian.md,capacitor://localhost,http://localhost
```

```bash
# create the vault database (use an admin account; avoid typing the password into shell history)
curl -u admin -X PUT http://127.0.0.1:5984/obsidian
```

Expose CouchDB to the plugin through nginx, inside your `server { }` block:

```nginx
location /obsidian/ {
    proxy_pass http://127.0.0.1:5984/;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header Connection "";
    proxy_buffering off;
    client_max_body_size 0;
}
```

In Obsidian, install **Self-hosted LiveSync**, set the remote to `https://<your-domain>/obsidian/`, the database name, username and password, and
let it do its first sync. (Optional end-to-end encryption: if you enable it in the plugin, also set `LIVESYNC_PASSPHRASE` in the VPS `.env` below.)

> Take a CouchDB backup before starting the bridge for the first time.

### 2. Folders and secrets on the VPS

```bash
ssh <your-host>
mkdir -p ~/obsidian-sync/{dat,location_data,sync-queue,shares,nginx,notes-api,viewer} ~/notes-trash
mkdir -p ~/Notes && sudo chgrp www-data ~/Notes && chmod 2750 ~/Notes   # nginx serves raw files from here

cd ~/obsidian-sync
# 48 random alphanumeric chars; nginx adds this header and notes-api refuses requests without it
openssl rand -hex 24 > .api-secret
printf 'NOTES_API_SECRET=%s\n' "$(cat .api-secret)" > .api.env
chmod 600 .api-secret .api.env

# CouchDB credentials for the bridge
cat > .env <<'EOF'
COUCHDB_USER=<db-user>
COUCHDB_PASSWORD=<db-password>
COUCHDB_DB=obsidian
# LIVESYNC_PASSPHRASE=<only if E2EE is enabled in the plugin>
EOF
chmod 600 .env

# login for the web UI: ~/obsidian-sync/auth/auth.json is created from your machine in step 3
mkdir -p auth && chmod 700 auth
```

The nginx worker (`www-data`) must be able to traverse your home directory and read `~/obsidian-sync/viewer` and `~/Notes`
(e.g. `sudo setfacl -m u:www-data:x ~`, or `chmod o+x ~`).

### 3. Build the viewer and copy the repo to the VPS

On your machine, in the repo:

```bash
bash viewer-build/build.sh        # builds viewer/vendor/excalidraw/ (~8 MB, git-ignored)

HOST=<your-host>

# web login: stores user + scrypt hash of the password (never the password) + a random session key
python3 notes-api/authtool.py /tmp/auth.json          # asks for username / password (or set NOTES_WEB_USER / NOTES_WEB_PASSWORD)
scp /tmp/auth.json $HOST:obsidian-sync/auth/auth.json && shred -u /tmp/auth.json
ssh $HOST chmod 600 obsidian-sync/auth/auth.json

scp bridge/compose.yaml          $HOST:obsidian-sync/compose.yaml
scp bridge/render-config.sh      $HOST:obsidian-sync/
scp -r bridge/patches            $HOST:obsidian-sync/
scp nginx/notes.conf nginx/install.sh $HOST:obsidian-sync/nginx/
scp notes-api/server.py          $HOST:obsidian-sync/notes-api/
scp -r viewer/.                  $HOST:obsidian-sync/viewer/
```

Do **not** copy your local `.env` (it can hold unrelated secrets); the VPS has its own from step 2.

### 4. Bridge

```bash
ssh <your-host>
cd ~/obsidian-sync
git clone https://github.com/vrtmrz/livesync-bridge
git -C livesync-bridge checkout fafcac2        # the commit the patch was written against
patch -p1 < patches/queue-mode.patch           # run from ~/obsidian-sync, not from inside the clone

bash render-config.sh .env > dat/config.json   # contains DB credentials
chmod 600 dat/config.json

docker compose build bridge
docker compose up -d bridge
docker compose logs -f bridge                  # first start pulls everything from CouchDB into ~/Notes
```

Wait until the log settles and `~/Notes` contains your vault. `scanOfflineChanges` is off, so a restart never pushes the folder state
to the database.

### 5. notes-api

```bash
docker compose up -d notes-api
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:8091/   # any HTTP answer (403 without the secret header) means it is up
```

### 6. nginx

```bash
sudo bash ~/obsidian-sync/nginx/install.sh
```

This backs up your site file (`<site>.bak.<timestamp>`), inserts the Notes blocks with the API secret substituted, runs `nginx -t` and
reloads. If the test fails it restores the backup. Re-run it after changing `nginx/notes.conf`. It refuses to run without `auth/auth.json`.

### 7. Check

- Open `https://<your-domain>/notes/`, you are sent to the sign-in page; log in with the web user and see your notes.
- Edit a note in Obsidian: it appears in the web view (reload).
- **Share** on a note or drawing creates a public link; **Stop sharing** revokes it. A shared drawing also shows the images embedded in it.

## Day-to-day

| Task | Command |
|---|---|
| Bridge logs | `cd ~/obsidian-sync && docker compose logs -f bridge` |
| notes-api logs | `docker compose logs -f notes-api` |
| Deploy a changed `server.py` / `compose.yaml` | `scp` them (see step 3), then `docker compose up -d notes-api` |
| Deploy viewer changes | `bash viewer-build/build.sh` (only if the Excalidraw build is needed), then `scp -r viewer/. <host>:obsidian-sync/viewer/` |
| Deploy `nginx/notes.conf` changes | `scp` it, then `sudo bash ~/obsidian-sync/nginx/install.sh` |
| Restore an overwritten version | copy it back from `~/notes-trash/versions/` (30 versions per file are kept) |

## Behaviour worth knowing

- **Writes.** The web UI is read-only. Only a folder-scoped user (the MCP) can create, update and move `.md` notes, only in `Projects/courier`
  (`WRITE_DIR` in `server.py`); there is no delete. Overwritten versions go to `~/notes-trash/`. Files edited by hand over ssh never reach your devices.
- **Excalidraw.** `*.excalidraw.md` notes open in a view-only canvas (pan / zoom).
- **Bases.** `*.base` files render as kanban/table.
- **Share links.** One link per file or folder, serves the current synced version. Links follow MCP moves; a target renamed or deleted on a device
  404s until you revoke the link, and a new file at the same path is served by the old link again. Tokens live in `~/obsidian-sync/shares/shares.json` (outside the vault, mode 600).
  There is no rate limit on `/s/`; the 256-bit token is the protection.
- A note whose chunks are missing in CouchDB makes the bridge log `Corrupted document`; run "Verify and repair" in the plugin on a device that has it.

## Upgrading an install that had web editing

Only the API and the viewer changed; the bridge, `compose.yaml` and nginx need no action.

```bash
bash viewer-build/build.sh
scp notes-api/server.py <host>:obsidian-sync/notes-api/
scp -r viewer/.         <host>:obsidian-sync/viewer/
ssh <host> 'cd ~/obsidian-sync && docker compose restart notes-api'
```

## The courier MCP

```bash
# on your machine: add the folder-scoped user to a copy of the host's auth.json, then copy it back
NOTES_SCOPED_USER=... NOTES_SCOPED_PASSWORD=... python3 notes-api/authtool.py <auth.json copy> --scoped Projects/courier
claude mcp add courier -s user -e NOTES_URL=https://<your-domain> -e NOTES_WEB_USER=<scoped user> -e NOTES_WEB_PASSWORD=... \
    -- node <repo>/mcp/courier-mcp.mjs
```

## Tests

```bash
python3 tests/test_notes_api.py
node --test tests/bases.test.mjs
node --test tests/courier-mcp.test.mjs
node --test tests/excalidraw-md.test.mjs      # run viewer-build/build.sh first; FIXTURES=<dir> adds real drawings
```

## Security notes

- Never commit `.env`, `.api.env`, `.api-secret`, `dat/config.json`, `auth/` or `shares/` (all git-ignored).
- Use strong passwords for the web user and CouchDB; the web UI is exposed to the internet behind a login page (failed logins are rate-limited; changing the password logs every browser out).
- Keep port 5984 and 8091 closed in the firewall; both are bound to localhost only.
