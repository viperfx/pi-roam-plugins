# Images third-party notices and source materials

The Images plugin's authored source is MIT. The third-party components below keep their own terms. This notice applies to this plugin; it does not change the repository licence.

## PiClaw and ImageMagick

The codec and adapted transforms come from [PiClaw v4.1.3, commit `95f16013cdc39c86ba20a7af0ed96a3c189eaa7c`](https://github.com/rcarmo/piclaw/tree/95f16013cdc39c86ba20a7af0ed96a3c189eaa7c). See [PiClaw’s MIT notice](PICLAW-MIT.txt) and the original [codec licence](raster-codec-notices/LICENSE), [notices](raster-codec-notices/NOTICE) and [build notes](raster-codec-notices/README.md). The ImageMagick WASM bundles libraries including libde265, GLib, libheif, liblqr and LibRaw under LGPL terms. `@imagemagick/magick-wasm` 0.0.47 supplies the Apache-2.0 JavaScript bindings ([source](https://github.com/dlemstra/magick-wasm/tree/b59a18831e1a3120cbc6934820d2f65a3d55f532)); the plugin runs PiClaw’s scalar binary, not either stock WASM in the package.

The linked-source inputs include [Magick.Native `98779fb`](https://github.com/dlemstra/Magick.Native/tree/98779fb8702a8e7d34bb9da1b9c511b9b5e97166), [ImageMagick `7f2697b`](https://github.com/ImageMagick/ImageMagick/tree/7f2697b5372ddd9ee47a8ee9ddedfa996090b07f) and [ImageMagick/Dependencies `5f59e23`](https://github.com/ImageMagick/Dependencies/tree/5f59e23e0040366394e38a568be219c561e8bacf). The latter pins the dependency branches and contains the WASM build scripts. The PiClaw [scalar build and recombination script](https://github.com/rcarmo/piclaw/blob/95f16013cdc39c86ba20a7af0ed96a3c189eaa7c/scripts/qualification/compiled-core-image-recombine.sh) uses Emscripten 6.0.6, the matching [static archives](https://github.com/ImageMagick/Dependencies/releases/download/2026.12.05.2320/wasm-x86-static.zip) and [OpenJPH `6aa992b`](https://github.com/ImageMagick/openjph/tree/6aa992bce2f4fbaa16bde4e5976ff2dfd70c43c5) with SIMD disabled.

| LGPL-related source | Linked revision |
| --- | --- |
| [libde265](https://github.com/ImageMagick/de265/tree/5a0bf9f624d810de6af20e41ac3cfd92bf7de508) | `5a0bf9f624d810de6af20e41ac3cfd92bf7de508` |
| [GLib](https://github.com/ImageMagick/glib/tree/a6e49289595163c1fad25af24f58e0fd6a05cc2c) | `a6e49289595163c1fad25af24f58e0fd6a05cc2c` |
| [libheif](https://github.com/ImageMagick/heif/tree/498042a72e805c50e5e84b57e15327f3cfdf6a63) | `498042a72e805c50e5e84b57e15327f3cfdf6a63` |
| [liblqr](https://github.com/ImageMagick/lqr/tree/a2e9e8b5b41bf0569f51482707a12d354a086f3a) | `a2e9e8b5b41bf0569f51482707a12d354a086f3a` |
| [LibRaw](https://github.com/ImageMagick/raw/tree/71399d76efc3fa915bf3fb01ddede994b549a80a) | `71399d76efc3fa915bf3fb01ddede994b549a80a` |

The scalar codec includes ImageMagick, copyright ImageMagick Studio LLC. This software is based in part on the work of the Independent JPEG Group. This software is based in part on the work of the FreeType Team. See the [LibRaw copyright](component-notices/LibRaw-COPYRIGHT.txt) and [GLib-bundled PCRE notices](component-notices/GLib-PCRE-COPYING.txt), in addition to the original codec notices.

A recipient can substitute a compatible wasm32 Q8 binary in `raster-codec-scalar.wasm` and stage the modified plugin source. No runtime hash check prevents that. The asset verification test pins the upstream release bytes for this catalogue. A replacement needs the compatible JS binding ABI to run. The catalogue tests qualify the shipped version; passing them is not a condition of substituting a modified codec. This plugin's MIT licence does not restrict modification or reverse engineering of the covered components under their own licences.

See [Images codec corresponding source](corresponding-source.md) for the release archive and its SHA-256, rebuild and replacement instructions, and the x86-64 qualification report.

## resvg and bundled fonts

The installed `@resvg/resvg-wasm` 2.6.2 dependency contains `index_bg.wasm`. See [resvg source at its npm git revision](https://github.com/yisibl/resvg-js/tree/9ca058462ac529120c8cc84ddcd6fef644cc5406) and its [MPL 2.0 licence text](fonts/resvg-MPL-2.0.txt). The tag does not contain a Cargo lockfile; the package digest below identifies the published WASM, not a verified bit-for-bit Rust rebuild.

The two supplied fonts are unmodified Inter Regular and Bold from the [Inter 4.1 release](https://github.com/rsms/inter/releases/tag/v4.1), copyright 2016 The Inter Project Authors. See the [complete SIL Open Font License 1.1 and copyright notice](fonts/Inter-OFL-1.1.txt).

### Niphra static instances

Niphra Sans, Niphra Serif and Niphra Mono are static 400 and 700 instances of the upright Latin fonts in `@earendil-works/elanor-fonts` 0.3.0 ([published source](https://github.com/earendil-works/elanor/tree/ba6c0a116eaa6674791f58cd4d6ca5221377a6e3/packages/fonts)). These are modified derivatives distributed under SIL OFL 1.1. The original notices are [Niphra Sans](fonts/niphra-sans.txt), [Niphra Serif](fonts/niphra-serif.txt) and [Niphra Mono](fonts/niphra-mono.txt). The derivatives keep the character coverage of those three input files; supplemental browser font files are not included.

At authoring time, `wawoff2` 2.0.1 decompresses each pinned WOFF2 to `Niphra{Sans,Serif,Mono}-variable.ttf`. Run `python plugins/images/vendor/fonts/derive-niphra.py INPUT_DIRECTORY OUTPUT_DIRECTORY` with FontTools 4.61.1 (platform-independent wheel SHA-256 `17d2bf5d541add43822bcf0c43d7d847b160c9bb01d15d5007d84e2217aaa371`). It instantiates the chosen weights, sets the static names and style flags, preserves timestamps and checks character coverage. The plugin ships the resulting TTF files. Installation and rendering do not run the authoring tools.

| Verified input | SHA-256 |
| --- | --- |
| `NiphraSans-latin.woff2` | `e7a60ac4d4cd2132de7e1220f2f4ad7454bd0349fe8fa8deb21ab4619deffc15` |
| `NiphraSerif.woff2` | `d2d76ffdc47da34137f766172eda5c03e5c206473600ecdd0ed556020951e776` |
| `NiphraMono-latin.woff2` | `36e0565be49a059428d2c0a37708afab49e30051eaa4c7c4d71d2cd76618550a` |

| Static asset | SHA-256 |
| --- | --- |
| `NiphraSans-Regular.ttf` | `aedb233fdead9940aa5398b54a135c4f88b46f0bb43d3dafd32ec0198ffa05a6` |
| `NiphraSans-Bold.ttf` | `d410971a163bcf98a1b691b7f100584d7ed4347ea4b80714e4d2448890e25a3e` |
| `NiphraSerif-Regular.ttf` | `5335df84c003605cc21cd43fdcd6e2b87ee6e2fdd02935079fbfbc71db03feb6` |
| `NiphraSerif-Bold.ttf` | `0a68ea4dd4f64f302d34a4ef7c6076ee791dd821dbfb73985476c290888cb43c` |
| `NiphraMono-Regular.ttf` | `f800a944d5650da0ef9e79dc980eca936077bb21e87f3da385e4f34c6676289f` |
| `NiphraMono-Bold.ttf` | `2ecc24d91bf2ee7457b94d7955a41bf0727f8681f5eec7917fc445cfeee2b64d` |

## Release asset pins

| Asset | Bytes | SHA-256 |
| --- | ---: | --- |
| PiClaw scalar WASM | 15626489 | `13398230634755ad009ec79b6d3bf7ceff3bc1a836a94edf6bcd39ff020bddd2` |
| resvg 2.6.2 `index_bg.wasm` | 2478606 | `22bf6e9f9a100d972da0411a69c5ba504367fc1fa87b3b64e3f35e53926d2d70` |
| Inter Regular | 411640 | `40d692fce188e4471e2b3cba937be967878f631ad3ebbbdcd587687c7ebe0c82` |
| Inter Bold | 420428 | `288316099b1e0a47a4716d159098005eef7c0066921f34e3200393dbdb01947f` |

Normal dependency installation obtains the published npm packages. Installing or running the plugin does not fetch the scalar codec, fonts or SVG resources at runtime.
