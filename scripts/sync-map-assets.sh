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
#
# Only the icons the page draws (the names in scripts/map-icons.txt), into a staging folder with a SHA256SUMS list,
# ready to copy to the service's assets folder:
#
#   scripts/sync-map-assets.sh --icons <console-images-dir> <stage-dir> [<extra-dir>]
#
# The optional extra folder holds game map-marker textures converted to the same size (see docs/map.md); a name not found
# in the Console folder is taken from there.
set -euo pipefail

mode=all
if [[ "${1:-}" == "--icons" ]]; then
  mode=icons
  shift
fi
src="${1:-}"
extra=""
dst="${2:-}"
if [[ "$mode" == "icons" ]]; then extra="${3:-}"; fi
if [[ -z "$src" || -z "$dst" ]]; then
  echo "usage: $0 [--icons] <console-images-dir> <target-dir> [<extra-dir> with --icons]" >&2
  exit 2
fi
if [[ ! -d "$src" ]]; then
  echo "source folder not found: $src" >&2
  exit 1
fi

mkdir -p "$dst"
count=0
shopt -s nullglob

if [[ "$mode" == "icons" ]]; then
  list="$(dirname "${BASH_SOURCE[0]}")/map-icons.txt"
  missing=0
  while IFS= read -r name || [[ -n "$name" ]]; do
    [[ -z "$name" || "$name" == \#* ]] && continue
    # Only plain file names; nothing else is copied.
    [[ "$name" =~ ^[A-Za-z0-9._-]+$ ]] || { echo "skipped an unsafe name in $list" >&2; continue; }
    if [[ -f "$src/$name" ]]; then
      install -m 0644 "$src/$name" "$dst/$name"
      count=$((count + 1))
    elif [[ -n "$extra" && -f "$extra/$name" ]]; then
      install -m 0644 "$extra/$name" "$dst/$name"
      count=$((count + 1))
    else
      echo "warning: $name is not in $src or the extra folder; the page will draw a dot for it" >&2
      missing=$((missing + 1))
    fi
  done < "$list"
  # A checksum list of exactly what was copied, so the folder can be checked after it is moved.
  (cd "$dst" && LC_ALL=C ls -1 | grep -v '^SHA256SUMS$' | xargs -r sha256sum > SHA256SUMS)
  echo "staged $count icons in $dst ($missing missing); checksums in $dst/SHA256SUMS"
  exit 0
fi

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
