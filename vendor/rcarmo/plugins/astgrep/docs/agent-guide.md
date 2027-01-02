# Use ast-grep code tools

Search, scan and rewrite code by syntax tree with ast-grep on the session machine, confined to the working folder. Use these instead of text search when the shape of the code matters, such as finding every call to a function regardless of its arguments.

## Choose a tool

Use `rcarmo__astgrep__code__search` for a pattern with meta-variables:

```js
return await tools.rcarmo__astgrep__code__search({
  pattern: "foo($A)", lang: "typescript", paths: ["src"], limit: 50,
});
```

`$A` captures one node, `$$$ARGS` captures many. Set `lang` when you know it; omit it to let ast-grep infer per file. `paths` are workspace-relative files or folders and default to the whole folder. `globs` use .gitignore syntax, with `!` to exclude. `strictness` is one of `cst`, `smart` (default), `ast`, `relaxed`, `signature` or `template`. Each match gives file, 1-based line and column, matched text, the source line and up to 16 meta-variable values, including single, multi and transformed values. Multi-captures preserve the source text between the first and last nodes when the offsets are usable. Otherwise, node texts are joined with spaces. An empty capture returns an empty string. `count` is the number found within the output budget; `truncated: true` means there may be more, so narrow `paths` or `globs` rather than raising `limit` past 500.

Use `rcarmo__astgrep__code__scan` for rules that need more than a pattern, such as relations or constraints:

```js
return await tools.rcarmo__astgrep__code__scan({
  rule: [
    "id: no-console-log",
    "language: TypeScript",
    "severity: warning",
    "message: Avoid console.log",
    "rule:",
    "  pattern: console.log($$$ARGS)",
  ].join("\n"),
  paths: ["src"],
});
```

Separate several rules with `---`. Every rule needs `id`, `language` and `rule`. Scan is read-only: a rule `fix` comes back as a previewed `replacement` and is never applied by scan.

Use `rcarmo__astgrep__code__rewrite` to change code:

```js
const preview = await tools.rcarmo__astgrep__code__rewrite({
  pattern: "foo($A)", rewrite: "bar($A)", lang: "typescript", paths: ["src"],
});
```

Rewrite defaults to `dryRun: true`: inspect `files[].preview` and `totalReplacements` first. A preview uses the matched node’s source excerpt and may omit other lines in a wider replacement span. Only pass `dryRun: false` when the person asked for the change or the preview is exactly what the task needs. Applying is bounded to 64 files, 512 replacements and 8 MiB of matched files, and is refused if the match set was truncated, so narrow the paths and preview again instead of forcing a wider apply.

## Workflow

Sample before you sweep: search with a narrow path and a small `limit` first, check the pattern catches what you mean, then widen. Preview every rewrite with the dry run, review the preview, apply, then read the changed files and run the project's formatting and tests before moving on. Scope paths to avoid vendored or generated code.

Useful patterns: `console.log($MSG)` for logging calls, `catch ($ERR) { }` for empty catch blocks, `import $X from "lodash"` for imports from one module, and `var $NAME = $VAL` rewritten to `const $NAME = $VAL` to modernise declarations. Patterns must be valid syntax in the target language; simplify when ast-grep reports a pattern error. `typescript` is not `tsx` and `javascript` is not `jsx` — run separate passes when a folder mixes them.

Prefer plain text search for comments, strings and prose. Prefer symbol-aware tools when they are available — an LSP, or a code-graph tool such as Gortex over MCP — for definitions, callers and blast radius; ast-grep matches syntax shape, not resolved symbols, and the two complement each other. Neither is required for the other to work.

## Boundaries and side effects

The tools run the `ast-grep` (or verified `sg`) binary already installed on the session machine. They never download or install it. If the result says ast-grep is not available, tell the person to install it on that machine; do not install it yourself unless asked. An unrelated system `sg` command is detected and ignored.

Paths must stay inside the working folder: absolute paths, `..` and symbolic links are refused, as are results outside the folder. Search and scan never write. Applying a rewrite checks each file against its current bytes before writing anything, publishes through a staged file and rename, and stops with the names of any files already written if a later file changed. It may reset a rewritten file's permissions to the machine defaults, so mention executable files you rewrote. A workspace `sgconfig.yml` is honoured for language mapping but cannot load native custom-language libraries.

One ast-grep job runs at a time per session. Search and scan are replay-safe; rewrite is not automatically replayed, so after an interruption check the preview or the files before applying again. A person must enable the plugin and grant Work on the session machine; there is no pane or UI step.
