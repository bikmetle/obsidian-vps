#!/bin/bash
# Run on the VPS as root: installs the /notes location into the labhealth.pro site.
# usage: sudo bash install.sh   (re-run to update the location block; login is handled by notes-api, no htpasswd needed)
set -euo pipefail
SITE=/etc/nginx/sites-available/labhealth.pro
SNIPPET=/home/bikmetle/obsidian-sync/nginx/notes.conf

[ -s /home/bikmetle/obsidian-sync/auth/auth.json ] || { echo "missing auth/auth.json (run notes-api/authtool.py first)" >&2; exit 1; }

cp -a "$SITE" "$SITE.bak.$(date +%Y%m%d%H%M%S)"
SECRET_FILE=/home/bikmetle/obsidian-sync/.api-secret
[ -s "$SECRET_FILE" ] || { echo "missing $SECRET_FILE" >&2; exit 1; }
python3 - "$SITE" "$SNIPPET" "$SECRET_FILE" <<'PY'
import sys
site, snip, secret_file = sys.argv[1], sys.argv[2], sys.argv[3]
secret = open(secret_file).read().strip()
assert len(secret) >= 24 and all(c.isalnum() for c in secret), "bad secret"
s = open(site).read(); add = open(snip).read().replace("__NOTES_API_SECRET__", secret)
start_marker = "    # --- Notes web view"
end_marker = "    location = /webapp {"
assert s.count(end_marker) == 1, "end marker not unique"
if start_marker in s:                      # update: replace the existing block
    a = s.index(start_marker); b = s.index(end_marker)
    s = s[:a] + add + s[b:]
else:                                      # first install
    s = s.replace(end_marker, add + end_marker)
open(site, "w").write(s)
PY

if nginx -t; then
  systemctl reload nginx && echo "nginx reloaded"
else
  echo "nginx -t FAILED; restoring backup" >&2
  cp -a "$(ls -t $SITE.bak.* | head -1)" "$SITE"
  nginx -t && systemctl reload nginx
  exit 1
fi
