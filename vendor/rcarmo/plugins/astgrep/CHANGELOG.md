# Changelog

## [0.1.0] - 2026-12-30

- Add `rcarmo__astgrep__code__search`, `scan` and `rewrite` Code Mode tools. They run the ast-grep binary already installed on the session machine, confined to the working folder with bounded matches, output and time.
- Rewrite defaults to a dry run with a per-file preview. Applying is bounded to 64 files and 512 replacements, checks every file against its current bytes first, and refuses truncated match sets, symbolic links and paths outside the folder.
