#!/bin/bash
# Builds ../viewer/vendor/excalidraw/{excalidraw-render.js,fonts/}. Run from anywhere: bash viewer-build/build.sh
set -euo pipefail
cd "$(dirname "$0")"
npm install --ignore-scripts --no-audit --no-fund
OUT=../viewer/vendor/excalidraw
rm -rf "$OUT" && mkdir -p "$OUT/fonts"
node_modules/.bin/esbuild entry.js --bundle --minify --format=iife --platform=browser \
  --conditions=production --define:process.env.NODE_ENV='"production"' --define:import.meta.env='{}' \
  --loader:.css=empty --loader:.woff2=empty --loader:.svg=dataurl --loader:.png=dataurl \
  --outfile="$OUT/excalidraw-render.js" --log-level=warning
cp node_modules/@excalidraw/excalidraw/dist/prod/index.css "$OUT/excalidraw.css"
# Fonts: everything except Xiaolai (large CJK fallback), so no CDN/third-party font fetches are needed.
for d in node_modules/@excalidraw/excalidraw/dist/prod/fonts/*/; do
  n=$(basename "$d"); [ "$n" = Xiaolai ] && continue
  cp -r "$d" "$OUT/fonts/$n"
done
node gen-fonts-css.mjs "$OUT/fonts.css"
du -sh "$OUT"
