#!/usr/bin/env bash
# Takes the README's pictures again. See demo/README.md.
set -euo pipefail
cd "$(dirname "$0")/.."

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

# Widgets lie in frames of their own process, which a doubled page scale lays out at half their width: keep them in the page's.
real=${CHROMIUM_BIN:-$(command -v google-chrome || command -v chromium)}
printf '#!/bin/sh\nexec "%s" "$@" --disable-site-isolation-trials --disable-features=IsolateOrigins,site-per-process,IsolateSandboxedIframes\n' "$real" >"$work/chromium"
chmod +x "$work/chromium"
export CHROMIUM_BIN="$work/chromium"

# With libfaketime an hour passes in the story while minutes pass here. Without it, all is "now".
for lib in /usr/lib/*/faketime/libfaketime.so.1; do
	[ -e "$lib" ] || continue
	export DEMO_CLOCK="$work/clock" FAKETIME_TIMESTAMP_FILE="$work/clock" FAKETIME_CACHE_DURATION=1 FAKETIME_DONT_FAKE_MONOTONIC=1
	echo +0m >"$DEMO_CLOCK"
	preload=$lib
done

LD_PRELOAD=${preload:-} node --disable-warning=ExperimentalWarning --import @earendil-works/pi-roam/v1/testing/register \
	--test demo/shoot.test.ts

if command -v pngquant >/dev/null; then
	pngquant --force --ext .png --quality 80-98 --strip docs/images/*.png
fi
ls -l docs/images
