# Images codec corresponding source

Images ships the original 15,626,489-byte PiClaw scalar ImageMagick WASM, SHA-256 `13398230634755ad009ec79b6d3bf7ceff3bc1a836a94edf6bcd39ff020bddd2`. The [corresponding-source release](https://github.com/rcarmo/pi-roam-plugins/releases/tag/pi-roam-images-codec-13398230634755ad-v1) supplies editable source, linkable inputs, build scripts and licence notices for that codec. See [third-party notices](PROVENANCE.md) for the upstream revisions and the separate resvg and Inter terms.

## Download and verify

Download [`images-codec-13398230634755ad-corresponding-source-v1.tar.gz`](https://github.com/rcarmo/pi-roam-plugins/releases/download/pi-roam-images-codec-13398230634755ad-v1/images-codec-13398230634755ad-corresponding-source-v1.tar.gz). The archive SHA-256 is `5a5c88816565899584093461c368f97c593ff953df98e3ae5761deab60d79408`.

Run these commands from the download directory:

```sh
archive=images-codec-13398230634755ad-corresponding-source-v1.tar.gz
printf '%s  %s\n' '5a5c88816565899584093461c368f97c593ff953df98e3ae5761deab60d79408' "$archive" |
  sha256sum --strict -c - &&
  scratch=$(mktemp -d) &&
  tar -xzf "$archive" -C "$scratch" &&
  pack="$scratch/images-codec-13398230634755ad" &&
  (cd "$pack" && sha256sum --strict -c SHA256SUMS)
```

The archive contains pinned native source trees, the static SDK inputs, editable binding source, the public 0.0.47 ESM bindings, and the scripts and locks under `build/`. The plugin checkout provides the original WASM. The README and manifest inside the archive record its pre-qualification assembly; the [qualification report](https://github.com/rcarmo/pi-roam-plugins/releases/download/pi-roam-images-codec-13398230634755ad-v1/images-codec-13398230634755ad-qualification.json) records the subsequent checks.

## Build and substitute a compatible codec

Use native Linux x86-64, Docker and Node.js 26.15.1. The scripts use Emscripten 6.0.6 from the image pinned in `build/toolchain.lock`. Preparation fetches the pinned build dependencies. Rebuilds run offline with the verified cache. Keep that cache, builds and edited source trees outside the plugin checkout.

Set `checkout` to a local copy of this plugin repository that still contains the original codec:

```sh
checkout=/absolute/path/to/pi-roam-plugins
reference="$checkout/plugins/images/vendor/raster-codec-scalar.wasm"
wrapper="$pack/objects/magick-wasm-0.0.47/dist/index.js"
mkdir "$scratch/bootstrap" "$scratch/baseline"
"$pack/build/pack.py" reference "$reference"
"$pack/build/container.sh" prepare "$scratch/bootstrap"
"$pack/build/container.sh" run "$scratch/bootstrap" "$pack" "$scratch/baseline" baseline
node "$pack/build/smoke.mjs" "$wrapper" "$scratch/baseline/magick.wasm" "$reference"
```

To rebuild with an edited libheif, copy `source/heif` from the pack into a separate edit directory, edit that copy and pass its parent to the build:

```sh
mkdir "$scratch/edits" "$scratch/replacement"
cp -a "$pack/source/heif" "$scratch/edits/heif"
# Edit "$scratch/edits/heif" before running the build.
"$pack/build/container.sh" run "$scratch/bootstrap" "$pack" "$scratch/replacement" heif "$scratch/edits"
node "$pack/build/smoke.mjs" "$wrapper" "$scratch/replacement/magick.wasm" "$reference"
```

The other modes are `de265`, `glib`, `lqr`, `raw` and `all`. The archive README describes the libraries each mode rebuilds and the script for generating fresh binding glue if an edit changes the ABI.

For a local test, retain a copy of the original WASM and replace `plugins/images/vendor/raster-codec-scalar.wasm` in the checkout with your `magick.wasm`. Install the checkout folder as a local plugin source on a test Pi, enable `rcarmo.images` and run an Images recipe. Keep the licence notices with the plugin. The runtime has no checksum requirement for replacements. The catalogue's shipped-asset verification test expects the original digest and will report a mismatch after substitution.

## Qualification results

[Qualification run 52085575162](https://github.com/rcarmo/pi-roam-plugins/actions/runs/52085575162) compared the original codec with a rebuilt baseline and five independently modified builds: libde265, GLib, libheif, liblqr and LibRaw. For each edit, the archive digest changed, the linker selected members of the replacement archive, and the resulting WASM differed from the rebuilt baseline and contained the probe marker.

The baseline and all five replacements matched the original WASM import and export descriptors and reported ImageMagick `7.1.2-37 Q8 wasm32 20261206` through `@imagemagick/magick-wasm` 0.0.47. All passed PNG, JPEG, WebP and AVIF round trips and liquid rescaling. The job exited unsuccessfully because the rebuilt baseline differed byte-for-byte from the original codec. The cause was not established. Images distributes the original PiClaw bytes.
