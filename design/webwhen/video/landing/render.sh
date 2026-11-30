#!/bin/sh
# Re-render the landing demo videos into frontend/public/video/.
# Needs node (npx), ffmpeg. Each variant renders as its own Hyperframes project.
set -e
HERE="$(cd "$(dirname "$0")" && pwd)"
REPO="$(cd "$HERE/../../../.." && pwd)"
OUT="$REPO/frontend/public/video"
WORK="$(mktemp -d)"
for v in full-wide full-tall short-wide short-tall; do
  mkdir -p "$WORK/$v/fonts"
  cp "$HERE/shared.css" "$HERE/scene.js" "$WORK/$v/"
  cp "$HERE/$v.html" "$WORK/$v/index.html"
  cp "$REPO"/frontend/public/fonts/instrument-*.woff2 "$REPO"/frontend/public/fonts/jetbrains-mono-latin.woff2 "$WORK/$v/fonts/"
  case $v in *tall) RES="--resolution=portrait-1440p" ;; *) RES="" ;; esac
  (cd "$WORK/$v" && npx -y hyperframes@0.9.107 render $RES -q delivery -o "$WORK/$v.mp4")
done
enc() { ffmpeg -v error -y -i "$1" -an -vf "$3" -c:v libx264 -preset slow -crf 26 -pix_fmt yuv420p -movflags +faststart "$2"; }
enc "$WORK/full-wide.mp4" "$OUT/landing-full-16x9.mp4" scale=1920:1080
enc "$WORK/short-wide.mp4" "$OUT/landing-short-16x9.mp4" scale=1920:1080
enc "$WORK/full-tall.mp4" "$OUT/landing-full-9x16.mp4" scale=1080:1920:flags=lanczos
enc "$WORK/short-tall.mp4" "$OUT/landing-short-9x16.mp4" scale=1080:1920:flags=lanczos
ffmpeg -v error -y -ss 31 -i "$WORK/full-wide.mp4" -frames:v 1 -vf scale=1600:900 -q:v 4 "$OUT/landing-poster-16x9.jpg"
ffmpeg -v error -y -ss 31 -i "$WORK/full-tall.mp4" -frames:v 1 -vf scale=720:1280:flags=lanczos -q:v 4 "$OUT/landing-poster-9x16.jpg"
echo "wrote $OUT"
