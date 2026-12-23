#!/bin/bash
# Run on the VPS as root: installs the /notes location into the labhealth.pro site.
# usage: sudo bash install.sh <htpasswd-file>
set -euo pipefail
SITE=/etc/nginx/sites-available/labhealth.pro
SNIPPET=/home/bikmetle/obsidian-sync/nginx/notes.conf
HTPASS_SRC=$1

install -m 640 -o root -g www-data "$HTPASS_SRC" /etc/nginx/.htpasswd-notes

if grep -q 'Notes web view' "$SITE"; then
  echo "snippet already present, not re-inserting"
else
  cp -a "$SITE" "$SITE.bak.$(date +%Y%m%d%H%M%S)"
  python3 - "$SITE" "$SNIPPET" <<'PY'
import sys
site, snip = sys.argv[1], sys.argv[2]
s = open(site).read(); add = open(snip).read()
marker = "    location = /webapp {"
assert s.count(marker) == 1, "marker not unique"
open(site, "w").write(s.replace(marker, add + marker))
PY
fi

if nginx -t; then
  systemctl reload nginx && echo "nginx reloaded"
else
  echo "nginx -t FAILED; restoring backup" >&2
  cp -a "$(ls -t $SITE.bak.* | head -1)" "$SITE"
  nginx -t && systemctl reload nginx
  exit 1
fi
