#!/usr/bin/env bash
# Copies the map and icon pictures from a Dune Docker Console install into the
# folder the map service serves (MENTAT_MAP_ASSETS_DIR).
#
# The pictures are the game's art. They are NOT stored in this repository: each
# operator copies them from their own Console install, so nothing is
# redistributed from here.
#
#   scripts/sync-map-assets.sh <console-images-dir> <assets-dir>
#   e.g. scripts/sync-map-assets.sh ~/dune-awakening-selfhost-docker/console/web/public/images/maps /var/lib/mentat-map/assets
set -euo pipefail

src="${1:-}"
dst="${2:-}"
if [[ -z "$src" || -z "$dst" ]]; then
  echo "usage: $0 <console-images-dir> <assets-dir>" >&2
  exit 2
fi
if [[ ! -d "$src" ]]; then
  echo "source folder not found: $src" >&2
  exit 1
fi

mkdir -p "$dst"
count=0
shopt -s nullglob
for f in "$src"/*.webp "$src"/*.png; do
  name="$(basename "$f")"
  # Only plain file names the service will serve; nothing else is copied.
  [[ "$name" =~ ^[A-Za-z0-9._-]+$ ]] || continue
  install -m 0644 "$f" "$dst/$name"
  count=$((count + 1))
done
echo "copied $count pictures to $dst"
for need in hagga-basin deep-desert; do
  ls "$dst"/"$need".* >/dev/null 2>&1 || echo "warning: no $need picture found; that map will show without art" >&2
done
