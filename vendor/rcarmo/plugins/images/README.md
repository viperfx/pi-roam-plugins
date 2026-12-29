# Images

Images gives session agents offline tools to inspect, edit and convert workspace images. ImageMagick WASM handles raster images, and resvg renders SVGs. Both use bundled Inter and Niphra fonts or a font explicitly supplied from the workspace.

## Choose a Code Mode tool

- **`rcarmo__images__tools__process` — one standard action.** Inspect an image, resize it, convert its format, rasterise an SVG or turn a spritesheet into a GIF. Actions have built-in defaults. For edits that write a file, omit `output` to use a filename derived from the input.
- **`rcarmo__images__tools__magick` — finer control or several steps.** Run one ImageMagick primitive or chain up to 12 in one job. For example, crop, resize and adjust colour before saving, with no intermediate image files. A pipeline that changes the image needs an explicit `output` path. Omit `output` for inspection-only pipelines.
- **`rcarmo__images__tools__help` — find the right operation.** Look up a standard action or recipe, or search for a Magick primitive and its exact arguments.

The tools accept JPEG, PNG, WebP, GIF, TIFF, AVIF and a restricted SVG subset. Output is always raster. The Magick inventory accounts for 267 binding methods, with 190 callable operations and 64 drawing members available through typed commands.

Paths are relative to the conversation’s working folder. The agent needs Work on its session machine. Replacing a regular file requires an explicit output and `overwrite: true`. Frame extraction only creates a new directory. Processing remote workspace files transfers bounded bytes to the Pi worker for local encoding. It does not install a tool on the remote machine, contact external sites or call a model.

SVG rendering accepts shapes, text, gradients and local fragment references. It refuses URLs, stylesheets, scripts, embedded images and foreign markup. Inter is the default. Choose Niphra Sans, Serif or Mono, or declare a workspace TTF or OTF for one job. This does not load system fonts or reproduce the browser’s full font fallback stack. Use `strip_metadata: true` when preparing a file to share; supported profiles can otherwise survive encoding.

The authored code is MIT. [Third-party notices](https://github.com/rcarmo/pi-roam-plugins/blob/main/plugins/images/vendor/PROVENANCE.md) document the codec, resvg and bundled font licences, exact assets and replacement instructions.

## Installation

```sh
pi-roam plugin install git:github.com/rcarmo/pi-roam-plugins --yes
pi-roam plugin on rcarmo.images
```
