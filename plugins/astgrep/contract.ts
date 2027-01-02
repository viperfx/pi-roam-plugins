import { arr, bool, described, int, obj, oneOf, opt, type Static, str } from "@earendil-works/pi-roam/v1";

export const SEARCH_TOOL = "rcarmo__astgrep__code__search";
export const SCAN_TOOL = "rcarmo__astgrep__code__scan";
export const REWRITE_TOOL = "rcarmo__astgrep__code__rewrite";

/** Hard bounds for every tool. Callers can narrow them, never widen them. */
export const LIMITS = {
	maxPatternChars: 4_096,
	maxRewriteChars: 4_096,
	maxRuleChars: 16_384,
	maxPaths: 16,
	maxPathChars: 1_024,
	maxGlobs: 16,
	maxGlobChars: 256,
	defaultLimit: 100,
	maxLimit: 500,
	/** Retained stdout from one ast-grep run; more output truncates (and blocks apply). */
	maxOutputBytes: 1_048_576,
	maxRewriteOutputBytes: 2_097_152,
	maxStderrBytes: 8_192,
	timeoutSeconds: 30,
	probeTimeoutSeconds: 5,
	/** Apply bounds: a rewrite touching more than this is refused before any write. */
	maxApplyFiles: 64,
	maxApplyReplacements: 512,
	maxApplyFileBytes: 1_048_576,
	maxApplyTotalBytes: 8_388_608,
	maxPreviewChars: 1_024,
	maxTextChars: 512,
} as const;

/**
 * Language ids and aliases accepted for `lang` and in scan rules. Anything else is
 * refused before ast-grep runs, so a typo fails with the list of what works
 * instead of a raw CLI error. Ids follow ast-grep's `--lang` values.
 */
export const LANGUAGES = [
	"bash",
	"c",
	"cpp",
	"csharp",
	"css",
	"dart",
	"elixir",
	"go",
	"haskell",
	"hcl",
	"html",
	"java",
	"javascript",
	"jsx",
	"json",
	"kotlin",
	"lua",
	"nix",
	"php",
	"python",
	"ruby",
	"rust",
	"scala",
	"solidity",
	"swift",
	"tsx",
	"typescript",
	"yaml",
	"zig",
	// Aliases ast-grep itself accepts.
	"sh",
	"cs",
	"ex",
	"hs",
	"js",
	"kt",
	"py",
	"rb",
	"rs",
	"ts",
	"yml",
] as const;
export type Language = (typeof LANGUAGES)[number];

export const STRICTNESS = ["cst", "smart", "ast", "relaxed", "signature", "template"] as const;

const paths = described(
	arr(str({ min: 1, max: LIMITS.maxPathChars }), { min: 1, max: LIMITS.maxPaths }),
	'Workspace-relative files or folders to search, such as ["src"] or ["src/app.ts"]. Defaults to the whole working folder. Absolute paths and ".." are refused.',
);
const globs = described(
	arr(str({ min: 1, max: LIMITS.maxGlobChars }), { min: 1, max: LIMITS.maxGlobs }),
	'Optional include/exclude globs in .gitignore syntax; prefix with "!" to exclude, such as ["*.ts", "!**/*.test.ts"].',
);
const limit = described(
	int({ min: 1, max: LIMITS.maxLimit }),
	`Most matches to return (default ${LIMITS.defaultLimit}). The result says when more were found.`,
);
const lang = described(
	oneOf(...LANGUAGES),
	"Language of the pattern, such as typescript, python or rust. Omit to let ast-grep infer it per file.",
);
const pattern = described(
	str({ min: 1, max: LIMITS.maxPatternChars }),
	'ast-grep pattern with meta-variables, such as "foo($A)" or "console.log($$$ARGS)".',
);
const strictness = described(
	oneOf(...STRICTNESS),
	"Pattern strictness: cst, smart (default), ast, relaxed, signature or template.",
);

export const SearchInput = obj({
	pattern,
	lang: opt(lang),
	paths: opt(paths),
	globs: opt(globs),
	limit: opt(limit),
	strictness: opt(strictness),
});
export type SearchParams = Static<typeof SearchInput>;

export const ScanInput = obj({
	rule: described(
		str({ min: 1, max: LIMITS.maxRuleChars }),
		"One or more ast-grep YAML rules separated by ---, each with id, language and rule. A fix is previewed, never applied by scan.",
	),
	paths: opt(paths),
	globs: opt(globs),
	limit: opt(limit),
});
export type ScanParams = Static<typeof ScanInput>;

export const RewriteInput = obj({
	pattern,
	rewrite: described(
		str({ max: LIMITS.maxRewriteChars }),
		'Replacement using the pattern meta-variables, such as "bar($A)". May be empty to delete the matched node.',
	),
	lang: opt(lang),
	paths: opt(paths),
	globs: opt(globs),
	strictness: opt(strictness),
	dryRun: opt(described(bool(), "Defaults to true: preview replacements without writing. Pass false to apply them.")),
});
export type RewriteParams = Static<typeof RewriteInput>;

const metaVar = obj({
	name: str({ max: 64 }),
	text: str({ max: LIMITS.maxTextChars }),
});

const matchFields = {
	file: str({ max: LIMITS.maxPathChars }),
	/** 1-based line and column of the match start. */
	line: int({ min: 1 }),
	column: int({ min: 1 }),
	endLine: int({ min: 1 }),
	endColumn: int({ min: 1 }),
	text: str({ max: LIMITS.maxTextChars }),
	lineText: str({ max: LIMITS.maxTextChars }),
	language: str({ max: 64 }),
	meta: arr(metaVar, { max: 16 }),
	/** Present when the pattern or rule produced a replacement (rewrite preview, scan fix). */
	replacement: opt(str({ max: LIMITS.maxTextChars })),
};
const match = obj(matchFields);

const runInfo = {
	/** Binary that ran on the session machine: "ast-grep" or "sg". */
	binary: str({ max: 16 }),
	version: str({ max: 64 }),
	/** True when the match or output budget cut the result short. */
	truncated: bool(),
	warnings: arr(str({ max: 512 }), { max: 8 }),
};

export const SearchResult = obj({
	...runInfo,
	matches: arr(match, { max: LIMITS.maxLimit }),
	count: int({ min: 0 }),
});
export type SearchResultValue = Static<typeof SearchResult>;

export const ScanResult = obj({
	...runInfo,
	matches: arr(
		obj({
			...matchFields,
			ruleId: str({ max: 256 }),
			severity: str({ max: 32 }),
			message: str({ max: 512 }),
		}),
		{ max: LIMITS.maxLimit },
	),
	count: int({ min: 0 }),
});
export type ScanResultValue = Static<typeof ScanResult>;

export const RewriteResult = obj({
	...runInfo,
	dryRun: bool(),
	files: arr(
		obj({
			file: str({ max: LIMITS.maxPathChars }),
			replacements: int({ min: 1 }),
			/** Bounded before/after preview of the first replacements in this file. */
			preview: str({ max: LIMITS.maxPreviewChars }),
		}),
		{ max: LIMITS.maxApplyFiles },
	),
	totalReplacements: int({ min: 0 }),
	/** Files actually written; empty for a dry run. */
	changedFiles: arr(str({ max: LIMITS.maxPathChars }), { max: LIMITS.maxApplyFiles }),
});
export type RewriteResultValue = Static<typeof RewriteResult>;
