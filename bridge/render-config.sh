#!/bin/bash
# usage: render-config.sh <env-file> > config.json
set -euo pipefail
set -a; . "$1"; set +a
python3 - <<'PY'
import json, os
cfg = {"peers": [
  {"type": "couchdb", "name": "vault-db", "group": "vault",
   "url": "http://127.0.0.1:5984", "database": os.environ["COUCHDB_DB"],
   "username": os.environ["COUCHDB_USER"], "password": os.environ["COUCHDB_PASSWORD"],
   "passphrase": os.environ.get("LIVESYNC_PASSPHRASE", ""), "obfuscatePassphrase": os.environ.get("LIVESYNC_PASSPHRASE", ""),
   "baseDir": "", "useRemoteTweaks": True,
   "includeInternal": [".*", ".*/**"]},  # hidden files (.obsidian, ...); what to skip is set by the devices' ignore rules
  {"type": "storage", "name": "vault-files", "group": "vault",
   "baseDir": "./data/vault/",
   "scanOfflineChanges": False,           # first start must only PULL; never push the (empty) folder state
   "watch": False,                        # the folder is not watched: only files saved through notes-api are pushed (queueDir)
   "queueDir": "/app/queue",              # spool written by notes-api (patches/queue-mode.patch)
   "ignore": ["**/.git/**", "**/*.websave.tmp"]},
]}
print(json.dumps(cfg, indent=2))
PY
