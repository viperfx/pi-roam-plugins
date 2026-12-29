#!/usr/bin/env bash
# Install specific plugins from a local checkout, one dir source each.
# Use this only when the one-shot git install doesn't fit (e.g. hacking on a
# plugin locally). Normally, prefer:
#   pi-roam plugin install git:github.com/viperfx/pi-roam-plugins
# and enable the plugins you want from the Plugins page.
#
# Usage: ./install.sh quote-actions [other-plugin ...]
set -euo pipefail
cd "$(dirname "$0")"
if [ "$#" -eq 0 ]; then
	echo "usage: ./install.sh <plugin> [plugin ...]"
	echo "available:"; ls plugins
	exit 1
fi
for p in "$@"; do
	dir="$PWD/plugins/$p"
	[ -d "$dir" ] || { echo "no such plugin: $p" >&2; exit 1; }
	echo "installing $p ..."
	pi-roam plugin install "$dir"
done
