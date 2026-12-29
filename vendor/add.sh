#!/usr/bin/env bash
# Vendor a whole upstream repo under vendor/<name>/ with git subtree, then
# enable specific plugins by symlinking them into plugins/ (the symlink is the
# switch: only linked plugins are discovered; the rest sit inert in vendor/).
#
#   vendor/add.sh  add  <name> <git-url> <ref>   first time (squashed import)
#   vendor/add.sh  pull <name> <git-url> <ref>   bring upstream changes in
#   vendor/add.sh  link <name> <plugin> [plugin ...]   enable plugin folders
#
# <plugin> is the path of the plugin inside the vendored repo, e.g. plugins/office.
# The symlink name under plugins/ is the plugin folder's basename.
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
cd "$root"

cmd="${1:-}"; shift || true
case "$cmd" in
  add|pull)
    name="${1:?name}"; url="${2:?git-url}"; ref="${3:-main}"
    git subtree "$cmd" --prefix="vendor/$name" "$url" "$ref" --squash
    ;;
  link)
    name="${1:?name}"; shift
    for p in "$@"; do
      src="vendor/$name/$p"
      [ -d "$src" ] || { echo "no such folder: $src" >&2; exit 1; }
      base="$(basename "$p")"
      rel="$(python3 -c 'import os,sys;print(os.path.relpath(sys.argv[1],"plugins"))' "$src")"
      ln -sfn "$rel" "plugins/$base"
      echo "linked plugins/$base -> $rel"
    done
    ;;
  *)
    echo "usage: vendor/add.sh {add|pull|link} ..."; exit 1 ;;
esac
