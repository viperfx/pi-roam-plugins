#!/usr/bin/env bash
# Install this repo on the local machine as ONE dir source: Pi reads the folder
# in place and loads every plugin that plugins/* resolves to (real folders and
# symlinks into vendor/). Vendored suites are npm workspaces, so their external
# deps are installed first (node_modules is gitignored, so this runs per machine).
#
#   ./install.sh
#
# Enable/disable a vendored plugin by adding/removing its symlink in plugins/:
#   ln -s ../vendor/rcarmo/plugins/usage plugins/usage   # enable
#   rm plugins/usage                                     # disable
# then re-run `pi-roam plugin apply` (or ./install.sh).
set -euo pipefail
cd "$(dirname "$0")"
root="$PWD"

# 1) Install vendored workspace deps (any vendor/<suite> with a package.json).
for pkg in vendor/*/package.json; do
  [ -f "$pkg" ] || continue
  dir="$(dirname "$pkg")"
  echo "deps: npm install in $dir"
  (cd "$dir" && npm install --omit=dev --ignore-scripts)
done

# 2) Add the whole repo as a single local dir source, then apply.
echo "source: pi-roam plugin install $root"
pi-roam plugin install "$root"
pi-roam plugin apply
echo "done. Enable/disable plugins by editing symlinks in plugins/, then re-run."
