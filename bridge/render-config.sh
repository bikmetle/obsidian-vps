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
   "baseDir": "", "useRemoteTweaks": True},
  {"type": "storage", "name": "vault-files", "group": "vault",
   "baseDir": "./data/vault/",
   "scanOfflineChanges": False,           # first start must only PULL; never push the (empty) folder state
   "ignore": ["**/.git/**", "**/*.websave.tmp"]},
]}
print(json.dumps(cfg, indent=2))
PY
