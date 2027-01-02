// ast-grep engine for `rcarmo.astgrep`.
//
// Tool shapes and the dry-run-first rewrite workflow are adapted from
// rcarmo/piclaw-addons `addons/ast-grep-tool` (MIT, © Rui Carmo), whose
// `code_search`/`code_rewrite` tools run the same CLI with a 100-result
// default limit. This engine deliberately differs where Pi Roam needs more:
// scan rules, workspace confinement, and a bounded apply instead of
// ast-grep's unbounded `--update-all`.
//
// Runs the `ast-grep` (or verified `sg`) binary already installed on the
// session's active machine, through the execution environment's argv exec:
// never a shell string, never a download or install. Search and scan are
// read-only. Rewrite always runs ast-grep as a dry run (no `--update-all`);
// applying is done here, file by file, inside the working folder, after every
// replacement has been checked against the current file bytes.

import { randomUUID } from "node:crypto";
import {
	BACKGROUND_CONTEXT,
	type Context,
	parentPath,
	pathBelow,
	pathParts,
	reportError,
	withCancel,
} from "@earendil-works/pi-roam/v1";
import {
	LANGUAGES,
	LIMITS,
	type RewriteParams,
	type RewriteResultValue,
	type ScanParams,
	type ScanResultValue,
	type SearchParams,
	type SearchResultValue,
	STRICTNESS,
} from "./contract.ts";

type Result<T> =
	| { readonly ok: true; readonly value: T }
	| { readonly ok: false; readonly error: { readonly code: string; readonly message: string } };

export interface AstFileInfo {
	readonly name: string;
	readonly path: string;
	readonly kind: "file" | "directory" | "symlink";
	readonly size: number;
	readonly mtimeMs: number;
}

interface AstBinaryReader {
	info(context: Context): Promise<Result<AstFileInfo>>;
	read(offset: number, length: number, context: Context): Promise<Result<Uint8Array>>;
	close(context: Context): Promise<void>;
}

/** The slice of a session `ExecutionEnv` the engine needs; structural so tests can stand it in. */
export interface AstEnv {
	readonly cwd: string;
	exec(
		argv: readonly string[],
		options: {
			cwd?: string;
			timeout?: number;
			env?: Record<string, string>;
			onOutput?: (text: string, context: Context, info: { stream: "stdout" | "stderr" }) => void;
		},
		context: Context,
	): Promise<Result<{ exitCode: number }>>;
	canonicalPath(path: string, context: Context): Promise<Result<string>>;
	joinPath(parts: string[], context: Context): Promise<Result<string>>;
	fileInfo(path: string, context: Context): Promise<Result<AstFileInfo>>;
	openBinaryReader(
		path: string,
		options: { noFollow?: boolean } | undefined,
		context: Context,
	): Promise<Result<AstBinaryReader>>;
	writeFile(path: string, content: string | Uint8Array, context: Context): Promise<Result<void>>;
	renameFile(sourcePath: string, destinationPath: string, context: Context): Promise<Result<void>>;
	remove(
		path: string,
		options: { recursive?: boolean; force?: boolean } | undefined,
		context: Context,
	): Promise<Result<void>>;
	flushFile(path: string, context: Context): Promise<Result<void>>;
	flushDir(path: string, context: Context): Promise<Result<void>>;
}

interface RawMatch {
	file: string;
	text: string;
	lines: string;
	language: string;
	startLine: number;
	startColumn: number;
	endLine: number;
	endColumn: number;
	byteStart: number;
	byteEnd: number;
	replaceStart?: number;
	replaceEnd?: number;
	replacement?: string;
	meta: { name: string; text: string }[];
	ruleId?: string;
	severity?: string;
	message?: string;
}

const UNAVAILABLE =
	"ast-grep is not available on the session machine (tried ast-grep and sg, and neither reported an ast-grep version). " +
	"Install ast-grep on that machine (https://ast-grep.github.io) and retry. Nothing was downloaded or installed.";

function samePath(a: string, b: string): boolean {
	return pathBelow(a, b)?.length === 0;
}

function truncate(text: string, max: number): string {
	return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

/** Workspace-relative path parts, or [] for the folder itself. Throws on anything else. */
export function relativeParts(raw: string): string[] {
	if (raw === "." || raw === "./") return [];
	const trimmed = raw.replace(/[/\\]+$/, "");
	const path = trimmed.startsWith("./") || trimmed.startsWith(".\\") ? trimmed.slice(2) : trimmed;
	const parts = path.split(/[/\\]/);
	if (
		path.startsWith("~") ||
		parts.some(
			(name) =>
				!name ||
				name === "." ||
				name === ".." ||
				name.startsWith("-") ||
				/[:<>"|?*]|[. ]$/.test(name) ||
				Array.from(name).some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127) ||
				/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\..*)?$/i.test(name),
		)
	) {
		throw Error(
			`Path "${truncate(raw, 128)}" is not a regular workspace-relative path (no absolute paths, traversal, device names or leading "-")`,
		);
	}
	return parts;
}

function checkText(value: string, label: string, max: number, allowEmpty = false): void {
	if ((!allowEmpty && !value.trim()) || value.length > max) {
		throw Error(`${label} must be ${allowEmpty ? "" : "non-empty and "}at most ${max} characters`);
	}
	if (Array.from(value).some((char) => char.charCodeAt(0) < 32 && !" \n\t\r".includes(char))) {
		throw Error(`${label} contains control characters`);
	}
}

export function validateLanguage(lang: string | undefined): string | undefined {
	if (lang === undefined) return undefined;
	const found = LANGUAGES.find((known) => known === lang.toLowerCase());
	if (!found) throw Error(`Unsupported language "${truncate(lang, 64)}". Use one of: ${LANGUAGES.join(", ")}`);
	return found;
}

export function validateGlobs(globs: readonly string[] | undefined): string[] {
	if (!globs) return [];
	if (globs.length > LIMITS.maxGlobs) throw Error(`At most ${LIMITS.maxGlobs} globs`);
	for (const glob of globs) {
		checkText(glob, "Glob", LIMITS.maxGlobChars);
		const body = glob.startsWith("!") ? glob.slice(1) : glob;
		if (!body || /^[\\/]/.test(body) || /^[A-Za-z]:/.test(body) || body.split(/[/\\]/).includes("..")) {
			throw Error(`Glob "${truncate(glob, 128)}" must stay inside the working folder`);
		}
	}
	return [...globs];
}

/** Validates inline scan rules before ast-grep sees them: shape, languages, severities, count. */
export function validateRule(rule: string): void {
	checkText(rule, "Rule", LIMITS.maxRuleChars);
	const docs = rule
		.split(/^---[ \t]*$/m)
		.map((doc) => doc.trim())
		.filter(Boolean);
	if (!docs.length || docs.length > 16) throw Error("Rule must contain between 1 and 16 YAML rules separated by ---");
	for (const doc of docs) {
		const unquote = (value: string | undefined) => value?.replace(/^["']|["']$/g, "");
		const id = unquote(/^id:[ \t]*(\S+)[ \t]*$/m.exec(doc)?.[1]);
		const language = unquote(/^language:[ \t]*(\S+)[ \t]*$/m.exec(doc)?.[1]);
		if (!id) throw Error("Each scan rule needs an id");
		if (!language) throw Error(`Scan rule ${truncate(id, 64)} needs a language`);
		validateLanguage(language);
		if (!/^rule:(?:[ \t]*$|[ \t]+\S)/m.test(doc)) throw Error(`Scan rule ${truncate(id, 64)} needs a rule`);
		const severity = unquote(/^severity:[ \t]*(\S+)[ \t]*$/m.exec(doc)?.[1]);
		if (severity && !["hint", "info", "warning", "error", "off"].includes(severity)) {
			throw Error(`Scan rule ${truncate(id, 64)} has unsupported severity "${truncate(severity, 32)}"`);
		}
	}
}

function record(value: unknown): Record<string, unknown> | undefined {
	return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function isOffset(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function byteRange(value: unknown): { start: number; end: number } | undefined {
	const { start, end } = record(value) ?? {};
	return isOffset(start) && isOffset(end) && end >= start ? { start, end } : undefined;
}

function matchMeta(value: unknown, text: string, byteStart: number, byteEnd: number): RawMatch["meta"] {
	const groups = record(value);
	const meta: RawMatch["meta"] = [];
	let source: Buffer | undefined;
	const multiText = (nodes: unknown): string | undefined => {
		if (!Array.isArray(nodes)) return undefined;
		const texts = nodes.map((node) => record(node)?.text);
		if (!texts.every((text) => typeof text === "string")) return undefined;
		const first = byteRange(record(record(nodes[0])?.range)?.byteOffset);
		const last = byteRange(record(record(nodes.at(-1))?.range)?.byteOffset);
		if (
			first &&
			last &&
			first.start >= byteStart &&
			first.start <= last.start &&
			first.end <= last.end &&
			last.end <= byteEnd
		) {
			source ??= Buffer.from(text);
			if (source.length === byteEnd - byteStart) {
				return source.toString("utf8", first.start - byteStart, last.end - byteStart);
			}
		}
		return texts.join(" ");
	};
	for (const kind of ["single", "multi", "transformed"] as const) {
		for (const [name, entry] of Object.entries(record(groups?.[kind]) ?? {})) {
			const captured = kind === "single" ? record(entry)?.text : kind === "multi" ? multiText(entry) : entry;
			if (typeof captured !== "string") continue;
			meta.push({ name: truncate(name, 64), text: truncate(captured, LIMITS.maxTextChars) });
			if (meta.length === 16) return meta;
		}
	}
	return meta;
}

function parseMatch(line: string): RawMatch | undefined {
	let value: unknown;
	try {
		value = JSON.parse(line);
	} catch {
		return undefined;
	}
	const row = record(value);
	if (!row || typeof row.file !== "string" || typeof row.text !== "string") return undefined;
	const range = record(row.range);
	const { line: startLine, column: startColumn } = record(range?.start) ?? {};
	const { line: endLine, column: endColumn } = record(range?.end) ?? {};
	const bytes = byteRange(range?.byteOffset);
	if (!bytes || !isOffset(startLine) || !isOffset(startColumn) || !isOffset(endLine) || !isOffset(endColumn)) {
		return undefined;
	}
	const replacementOffsets = byteRange(row.replacementOffsets);
	if (row.replacementOffsets !== undefined && !replacementOffsets) return undefined;
	return {
		file: row.file,
		text: row.text,
		lines: typeof row.lines === "string" ? row.lines : row.text,
		language: typeof row.language === "string" ? row.language : "unknown",
		startLine,
		startColumn,
		endLine,
		endColumn,
		byteStart: bytes.start,
		byteEnd: bytes.end,
		...(replacementOffsets ? { replaceStart: replacementOffsets.start, replaceEnd: replacementOffsets.end } : {}),
		...(typeof row.replacement === "string" ? { replacement: row.replacement } : {}),
		meta: matchMeta(row.metaVariables, row.text, bytes.start, bytes.end),
		...(typeof row.ruleId === "string" ? { ruleId: row.ruleId } : {}),
		...(typeof row.severity === "string" ? { severity: row.severity } : {}),
		...(typeof row.message === "string" ? { message: row.message } : {}),
	};
}

interface ExecOutcome {
	exitCode: number;
	stdout: string;
	stderr: string;
	truncated: boolean;
}

export class AstGrep {
	readonly env: AstEnv;
	readonly root: string;
	readonly ctx: Context;
	readonly assertCurrent: () => Promise<void>;

	constructor(env: AstEnv, root: string, ctx: Context, assertCurrent: () => Promise<void>) {
		this.env = env;
		this.root = root;
		this.ctx = ctx;
		this.assertCurrent = assertCurrent;
	}

	static async open(env: AstEnv, ctx: Context, assertCurrent: () => Promise<void>): Promise<AstGrep> {
		const root = await env.canonicalPath(env.cwd, ctx);
		if (!root.ok || !pathParts(root.value)) throw Error("Cannot resolve the session working folder");
		return new AstGrep(env, root.value, ctx, assertCurrent);
	}

	async #join(parts: string[]): Promise<string> {
		const joined = await this.env.joinPath([this.root, ...parts], this.ctx);
		if (!joined.ok || pathBelow(this.root, joined.value) === undefined) {
			throw Error("Path is outside the working folder");
		}
		return joined.value;
	}

	/** Admits caller paths: inside the folder, existing, and not through a symbolic link. */
	async #admitPaths(paths: readonly string[] | undefined): Promise<string[]> {
		const requested = paths?.length ? paths : ["."];
		if (requested.length > LIMITS.maxPaths) throw Error(`At most ${LIMITS.maxPaths} paths`);
		const admitted: string[] = [];
		for (const raw of requested) {
			const parts = relativeParts(raw);
			if (!parts.length) {
				admitted.push(".");
				continue;
			}
			const joined = await this.#join(parts);
			const info = await this.env.fileInfo(joined, this.ctx);
			if (!info.ok) throw Error(`Path "${truncate(raw, 128)}" does not exist in the working folder`);
			if (info.value.kind === "symlink") throw Error(`Path "${truncate(raw, 128)}" is a symbolic link; refusing it`);
			const canonical = await this.env.canonicalPath(joined, this.ctx);
			if (!canonical.ok || !samePath(canonical.value, joined)) {
				throw Error(`Path "${truncate(raw, 128)}" resolves through a symbolic link or outside the working folder`);
			}
			admitted.push(parts.join("/"));
		}
		return admitted;
	}

	/** One bounded argv run in the working folder. Output past the cap aborts the run and truncates. */
	async #exec(argv: readonly string[], maxStdout: number, timeoutSeconds: number): Promise<ExecOutcome> {
		this.ctx.abortSignal?.throwIfAborted();
		let stdout = "";
		let stderr = "";
		let retained = 0;
		let truncated = false;
		const child = withCancel(this.ctx);
		const result = await this.env.exec(
			argv,
			{
				cwd: this.root,
				timeout: timeoutSeconds,
				env: { NO_COLOR: "1", TERM: "dumb" },
				onOutput: (text, _context, info) => {
					if (truncated) return;
					if (info.stream === "stderr") {
						if (stderr.length < LIMITS.maxStderrBytes) {
							stderr += text.slice(0, LIMITS.maxStderrBytes - stderr.length);
						}
						return;
					}
					const bytes = Buffer.byteLength(text);
					if (bytes > maxStdout - retained) {
						// Keep whole lines only: the partial tail is dropped by the parser.
						const room = maxStdout - retained;
						if (room > 0) stdout += Buffer.from(text).subarray(0, room).toString("utf8");
						truncated = true;
						child.cancel();
						return;
					}
					retained += bytes;
					stdout += text;
				},
			},
			child.context,
		);
		this.ctx.abortSignal?.throwIfAborted();
		if (!result.ok) {
			if (truncated && result.error.code === "aborted") return { exitCode: 0, stdout, stderr, truncated };
			if (result.error.code === "timeout") {
				throw Error(`ast-grep timed out after ${timeoutSeconds}s; narrow the paths or globs and retry`);
			}
			if (result.error.code === "spawn_error" || result.error.code === "shell_unavailable") {
				throw Error(UNAVAILABLE);
			}
			throw Error(`ast-grep could not run on the session machine (${result.error.code})`);
		}
		return { exitCode: result.value.exitCode, stdout, stderr, truncated };
	}

	/** Finds a real ast-grep: `sg` alone proves nothing, other tools own that name. */
	async #probe(): Promise<{ binary: string; version: string }> {
		for (const binary of ["ast-grep", "sg"]) {
			let outcome: ExecOutcome;
			try {
				outcome = await this.#exec([binary, "--version"], 4_096, LIMITS.probeTimeoutSeconds);
			} catch (error) {
				this.ctx.abortSignal?.throwIfAborted();
				if (error instanceof Error && error.message === UNAVAILABLE) continue;
				throw error;
			}
			const version = /ast-grep\s+(\d+\.\d+\.\d+[^\s]*)/.exec(outcome.stdout)?.[1];
			if (outcome.exitCode === 0 && version) return { binary, version: truncate(version, 64) };
		}
		throw Error(UNAVAILABLE);
	}

	#stderrExcerpt(stderr: string): string {
		const cleaned = stderr
			.split(this.root)
			.join(".")
			.replace(/[^\P{C}\n\t]/gu, "")
			.trim();
		return truncate(cleaned, 512);
	}

	/** Runs ast-grep and parses its streamed JSON matches, dropping anything outside the folder. */
	async #run(
		args: readonly string[],
		paths: readonly string[] | undefined,
		globs: readonly string[] | undefined,
		maxStdout: number,
	): Promise<{ rows: RawMatch[]; truncated: boolean; warnings: string[]; binary: string; version: string }> {
		await this.assertCurrent();
		const admitted = await this.#admitPaths(paths);
		const { binary, version } = await this.#probe();
		const argv = [
			binary,
			...args,
			"--json=stream",
			"--color=never",
			// A workspace sgconfig.yml must never load native custom-language libraries.
			"--custom-languages=ignore",
			"--threads=4",
			...validateGlobs(globs).map((glob) => `--globs=${glob}`),
			...admitted,
		];
		const outcome = await this.#exec(argv, maxStdout, LIMITS.timeoutSeconds);
		const rows: RawMatch[] = [];
		let dropped = 0;
		let unparseable = 0;
		for (const line of outcome.stdout.split("\n")) {
			if (!line.trim()) continue;
			const row = parseMatch(line);
			if (!row) {
				unparseable++;
				continue;
			}
			let file: string;
			try {
				file = relativeParts(row.file).join("/");
			} catch {
				dropped++;
				continue;
			}
			if (!file || file.length > LIMITS.maxPathChars) {
				dropped++;
				continue;
			}
			rows.push({ ...row, file });
		}
		// Exit 1 is ast-grep's "no matches" (and error-severity scan findings, which still print JSON).
		if (outcome.exitCode !== 0 && outcome.exitCode !== 1) {
			const excerpt = this.#stderrExcerpt(outcome.stderr);
			throw Error(`ast-grep failed (exit ${outcome.exitCode})${excerpt ? `: ${excerpt}` : ""}`);
		}
		if (unparseable && !outcome.truncated) {
			const excerpt = this.#stderrExcerpt(outcome.stderr);
			throw Error(`ast-grep returned output that could not be parsed${excerpt ? `: ${excerpt}` : ""}`);
		}
		const warnings: string[] = [];
		if (/ERROR node/.test(outcome.stderr)) {
			warnings.push("The pattern contains an ERROR node and may match unexpectedly; refine it and retry.");
		}
		if (dropped) warnings.push(`Dropped ${dropped} result(s) outside the working folder.`);
		if (outcome.truncated) warnings.push("Output budget reached; results are incomplete. Narrow the paths or globs.");
		return { rows, truncated: outcome.truncated, warnings, binary, version };
	}

	#present(row: RawMatch) {
		return {
			file: truncate(row.file, LIMITS.maxPathChars),
			line: row.startLine + 1,
			column: row.startColumn + 1,
			endLine: row.endLine + 1,
			endColumn: row.endColumn + 1,
			text: truncate(row.text, LIMITS.maxTextChars),
			lineText: truncate(row.lines, LIMITS.maxTextChars),
			language: truncate(row.language, 64),
			meta: row.meta,
			...(row.replacement !== undefined ? { replacement: truncate(row.replacement, LIMITS.maxTextChars) } : {}),
		};
	}

	#patternArgs(pattern: string, lang: string | undefined, strictness: string | undefined): string[] {
		checkText(pattern, "Pattern", LIMITS.maxPatternChars);
		if (strictness !== undefined && !(STRICTNESS as readonly string[]).includes(strictness)) {
			throw Error(`Unsupported strictness "${truncate(strictness, 32)}"`);
		}
		const language = validateLanguage(lang);
		return [
			"run",
			`--pattern=${pattern}`,
			...(language ? [`--lang=${language}`] : []),
			...(strictness ? [`--strictness=${strictness}`] : []),
		];
	}

	async search(params: SearchParams): Promise<SearchResultValue> {
		const limit = params.limit ?? LIMITS.defaultLimit;
		const run = await this.#run(
			this.#patternArgs(params.pattern, params.lang, params.strictness),
			params.paths,
			params.globs,
			LIMITS.maxOutputBytes,
		);
		return {
			binary: run.binary,
			version: run.version,
			truncated: run.truncated || run.rows.length > limit,
			warnings: run.warnings,
			matches: run.rows.slice(0, limit).map((row) => this.#present(row)),
			count: run.rows.length,
		};
	}

	async scan(params: ScanParams): Promise<ScanResultValue> {
		validateRule(params.rule);
		const limit = params.limit ?? LIMITS.defaultLimit;
		const run = await this.#run(
			["scan", `--inline-rules=${params.rule}`],
			params.paths,
			params.globs,
			LIMITS.maxOutputBytes,
		);
		return {
			binary: run.binary,
			version: run.version,
			truncated: run.truncated || run.rows.length > limit,
			warnings: run.warnings,
			matches: run.rows.slice(0, limit).map((row) => ({
				...this.#present(row),
				ruleId: truncate(row.ruleId ?? "", 256),
				severity: truncate(row.severity ?? "hint", 32),
				message: truncate(row.message ?? "", 512),
			})),
			count: run.rows.length,
		};
	}

	async #readFile(parts: string[], label: string): Promise<Buffer> {
		const joined = await this.#join(parts);
		const canonical = await this.env.canonicalPath(joined, this.ctx);
		if (!canonical.ok || !samePath(canonical.value, joined)) {
			throw Error(`Refusing to rewrite "${label}": it resolves through a symbolic link or outside the folder`);
		}
		const opened = await this.env.openBinaryReader(joined, { noFollow: true }, this.ctx);
		if (!opened.ok) throw Error(`Refusing to rewrite "${label}": not a regular file`);
		const reader = opened.value;
		try {
			const before = await reader.info(this.ctx);
			if (!before.ok || before.value.kind !== "file" || before.value.size > LIMITS.maxApplyFileBytes) {
				throw Error(
					`Refusing to rewrite "${label}": files over ${LIMITS.maxApplyFileBytes} bytes are not rewritten`,
				);
			}
			const data = await reader.read(0, before.value.size + 1, this.ctx);
			const after = await reader.info(this.ctx);
			if (
				!data.ok ||
				!after.ok ||
				data.value.byteLength !== before.value.size ||
				after.value.size !== before.value.size ||
				after.value.mtimeMs !== before.value.mtimeMs
			) {
				throw Error(`Refusing to rewrite "${label}": it changed while being read`);
			}
			return Buffer.from(data.value.buffer, data.value.byteOffset, data.value.byteLength);
		} finally {
			await reader.close(BACKGROUND_CONTEXT);
		}
	}

	#preview(rows: readonly RawMatch[]): string {
		const lines: string[] = [];
		for (const row of rows.slice(0, 3)) {
			const before = truncate(row.lines.replace(/\s+$/, ""), 200);
			const after = truncate(row.lines.replace(row.text, () => row.replacement ?? "").replace(/\s+$/, ""), 200);
			lines.push(`- ${before}`, `+ ${after}`);
		}
		if (rows.length > 3) lines.push(`… and ${rows.length - 3} more replacement(s) in this file`);
		return truncate(lines.join("\n"), LIMITS.maxPreviewChars);
	}

	/** Publishes one rewritten file via a staged sibling and rename, rechecking the original first. */
	async #publish(parts: string[], label: string, original: Buffer, updated: Buffer): Promise<void> {
		const joined = await this.#join(parts);
		const parent = parentPath(joined);
		if (!parent) throw Error(`Refusing to rewrite "${label}": invalid path`);
		const scratchParts = [...parts.slice(0, -1), `.pi-astgrep-${randomUUID()}`];
		const scratch = await this.#join(scratchParts);
		const existing = await this.env.fileInfo(scratch, this.ctx);
		if (existing.ok || existing.error.code !== "not_found") {
			throw Error(`Refusing to rewrite "${label}": staging path is unavailable`);
		}
		const canonicalParent = await this.env.canonicalPath(parent, this.ctx);
		if (!canonicalParent.ok || canonicalParent.value !== parent) {
			throw Error(`Refusing to rewrite "${label}": staging folder changed`);
		}
		let published = false;
		try {
			const written = await this.env.writeFile(scratch, updated, this.ctx);
			if (!written.ok) throw Error(`Could not stage the rewrite of "${label}"`);
			await this.env.flushFile(scratch, this.ctx);
			if (!original.equals(await this.#readFile(parts, label))) {
				throw Error(`"${label}" changed during the rewrite; it was not written`);
			}
			await this.assertCurrent();
			const canonicalScratch = await this.env.canonicalPath(scratch, this.ctx);
			if (!canonicalScratch.ok || canonicalScratch.value !== scratch) {
				throw Error(`Refusing to rewrite "${label}": staging path changed`);
			}
			this.ctx.abortSignal?.throwIfAborted();
			const moved = await this.env.renameFile(scratch, joined, this.ctx);
			if (!moved.ok) throw Error(`Could not publish the rewrite of "${label}"`);
			published = true;
			await this.env.flushDir(parent, this.ctx);
		} finally {
			if (!published) await this.#cleanup(scratch);
		}
	}

	async #cleanup(scratch: string): Promise<void> {
		try {
			const canonical = await this.env.canonicalPath(scratch, BACKGROUND_CONTEXT);
			if (!canonical.ok && canonical.error.code === "not_found") return;
			if (!canonical.ok || canonical.value !== scratch) throw Error("Could not verify the staged rewrite path");
			const removed = await this.env.remove(scratch, { recursive: false, force: true }, BACKGROUND_CONTEXT);
			if (!removed.ok && removed.error.code !== "not_found") {
				throw Error("Could not remove a staged rewrite file");
			}
		} catch (error) {
			reportError("ast-grep staging cleanup", error, this.ctx);
		}
	}

	async rewrite(params: RewriteParams): Promise<RewriteResultValue> {
		checkText(params.rewrite, "Rewrite", LIMITS.maxRewriteChars, true);
		const dryRun = params.dryRun ?? true;
		const run = await this.#run(
			[...this.#patternArgs(params.pattern, params.lang, params.strictness), `--rewrite=${params.rewrite}`],
			params.paths,
			params.globs,
			LIMITS.maxRewriteOutputBytes,
		);
		const byFile = new Map<string, RawMatch[]>();
		for (const row of run.rows) {
			const group = byFile.get(row.file) ?? [];
			group.push(row);
			byFile.set(row.file, group);
		}
		const files = [...byFile.entries()].map(([file, rows]) => ({
			file: truncate(file, LIMITS.maxPathChars),
			replacements: rows.length,
			preview: this.#preview(rows),
		}));
		const base = {
			binary: run.binary,
			version: run.version,
			warnings: run.warnings,
			dryRun,
			totalReplacements: run.rows.length,
		};
		if (dryRun) {
			return {
				...base,
				truncated: run.truncated || files.length > LIMITS.maxApplyFiles,
				files: files.slice(0, LIMITS.maxApplyFiles),
				changedFiles: [],
			};
		}
		if (run.truncated) {
			throw Error("Refusing to apply: the match set was truncated by the output budget. Narrow the paths or globs.");
		}
		if (byFile.size > LIMITS.maxApplyFiles || run.rows.length > LIMITS.maxApplyReplacements) {
			throw Error(
				`Refusing to apply: ${run.rows.length} replacement(s) in ${byFile.size} file(s) exceeds the apply budget ` +
					`(${LIMITS.maxApplyReplacements} replacements, ${LIMITS.maxApplyFiles} files). Narrow the paths or globs.`,
			);
		}
		if (run.rows.some((row) => row.replacement === undefined)) {
			throw Error("Refusing to apply: ast-grep did not return a replacement for every match");
		}
		// Validate every file against its current bytes before writing anything.
		const planned: { parts: string[]; label: string; original: Buffer; updated: Buffer }[] = [];
		let totalBytes = 0;
		for (const [file, rows] of byFile) {
			const parts = relativeParts(file);
			const original = await this.#readFile(parts, file);
			totalBytes += original.byteLength;
			if (totalBytes > LIMITS.maxApplyTotalBytes) {
				throw Error(`Refusing to apply: matched files exceed ${LIMITS.maxApplyTotalBytes} bytes in total`);
			}
			const sorted = rows
				.map((row) => ({
					row,
					replaceStart: row.replaceStart ?? row.byteStart,
					replaceEnd: row.replaceEnd ?? row.byteEnd,
				}))
				.sort((a, b) => a.replaceStart - b.replaceStart);
			const chunks: Buffer[] = [];
			let cursor = 0;
			for (const { row, replaceStart, replaceEnd } of sorted) {
				if (
					replaceStart < cursor ||
					replaceEnd > original.byteLength ||
					row.byteStart < replaceStart ||
					row.byteEnd > replaceEnd
				) {
					throw Error(`Refusing to apply: overlapping or out-of-range matches in "${file}"`);
				}
				if (!original.subarray(row.byteStart, row.byteEnd).equals(Buffer.from(row.text))) {
					throw Error(`Refusing to apply: "${file}" changed since ast-grep scanned it; run the dry run again`);
				}
				chunks.push(original.subarray(cursor, replaceStart), Buffer.from(row.replacement!));
				cursor = replaceEnd;
			}
			chunks.push(original.subarray(cursor));
			planned.push({ parts, label: file, original, updated: Buffer.concat(chunks) });
		}
		const changedFiles: string[] = [];
		for (const plan of planned) {
			try {
				await this.#publish(plan.parts, plan.label, plan.original, plan.updated);
			} catch (error) {
				const done = changedFiles.length ? ` Already written: ${changedFiles.join(", ")}.` : "";
				throw Error(`${error instanceof Error ? error.message : "Rewrite failed"}${done}`);
			}
			changedFiles.push(plan.label);
		}
		return { ...base, truncated: false, files, changedFiles };
	}
}
