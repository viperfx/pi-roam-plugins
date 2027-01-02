// Scan engine for `rcarmo.daisy`. GNU du measures allocated usage where it can
// scan without touching machine-managed paths; the bounded walk measures
// apparent sizes elsewhere. All commands are argv arrays, never shell strings.
//
// Provenance: traversal and ignore ideas adapted from rcarmo/daisy (MIT,
// © Rui Carmo) at 011ae038cccc00defc0875079e435082452267f1 (`src/scanner.ts`).

import { setImmediate } from "node:timers/promises";
import { awaitWithContext, BACKGROUND_CONTEXT, type Context, withAbortSignal } from "@earendil-works/pi-roam/v1";
import { type GitignoreRule, gitignoreEntryIgnored, parseGitignore } from "./gitignore.ts";
import {
	ambiguousPath,
	type Capacity,
	capFlatNodes,
	DEFAULT_IGNORES,
	type FlatNode,
	isUnder,
	MAX_NODES,
	MAX_OUTPUT_BYTES,
	parseDfOutput,
	parseDuOutput,
	parseWindowsCapacity,
	retainFlatSubtree,
	SCAN_TIMEOUT_MS,
	SCAN_WARNINGS,
	shouldIgnore,
	windowsDriveLetter,
	withRemainders,
} from "./model.ts";

/** The slice of a machine host the engine needs (structurally `MachineHost`). */
export interface ScanHost {
	readonly env: ScanEnv;
	readonly home: string;
	readonly hidden: readonly string[];
	readonly platform: "posix" | "windows";
}

export interface ScanFileInfo {
	readonly name: string;
	readonly kind: "file" | "directory" | "symlink";
	readonly size: number;
}

export type ScanResultOrError<T> =
	| { readonly ok: true; readonly value: T }
	| { readonly ok: false; readonly error: { readonly code: string; readonly message: string } };

interface ScanDirReader {
	next(maxEntries: number, context: Context): Promise<ScanResultOrError<{ entries: ScanFileInfo[]; done: boolean }>>;
	close(context: Context): Promise<void>;
}

interface ScanBinaryReader {
	info(context: Context): Promise<ScanResultOrError<ScanFileInfo>>;
	read(offset: number, length: number, context: Context): Promise<ScanResultOrError<Uint8Array>>;
	close(context: Context): Promise<void>;
}

export interface ScanEnv {
	exec(
		argv: readonly string[],
		options: {
			timeout?: number;
			onOutput?: (text: string, context: Context, info: { stream: "stdout" | "stderr" }) => void;
		},
		context: Context,
	): Promise<ScanResultOrError<{ exitCode: number }>>;
	canonicalPath(path: string, context: Context): Promise<ScanResultOrError<string>>;
	openDirReader(path: string, context: Context): Promise<ScanResultOrError<ScanDirReader>>;
	/** Bounded `.gitignore` reads; `noFollow` so a symlinked file is never followed. */
	openBinaryReader(
		path: string,
		options: { noFollow?: boolean } | undefined,
		context: Context,
	): Promise<ScanResultOrError<ScanBinaryReader>>;
	fileInfo(path: string, context: Context): Promise<ScanResultOrError<ScanFileInfo>>;
}

export interface ScanOptions {
	readonly root: string;
	readonly depth: number;
	readonly ignoreDefaults: boolean;
	readonly extraIgnores: readonly string[];
	readonly oneFileSystem: boolean;
	/** Respect `.gitignore` files below the root; forces the walk (see `scanHost`). */
	readonly gitignore: boolean;
	/** Include Pi-managed folders instead of excluding/refusing them. Default off upstream. */
	readonly includePiFiles: boolean;
	readonly signal: AbortSignal;
	readonly onProgress?: ((phase: string, entries: number) => void) | undefined;
}

/** Internal engine limits, never supplied by a viewer or tool caller. */
interface ScanLimits {
	readonly timeoutMs: number;
	readonly capacityTimeoutMs?: number;
	readonly statTimeoutMs?: number;
	readonly walkEntries: number;
	readonly walkPages: number;
	readonly walkNodes: number;
}

const LIMITS: ScanLimits = {
	timeoutMs: SCAN_TIMEOUT_MS,
	walkEntries: MAX_NODES * 2,
	walkPages: 8_000,
	walkNodes: MAX_NODES - 1024,
};
const WALK_PAGE_SIZE = 128;
const ADDITIONAL_WALK_DEPTH = 24;
const PROGRESS_STEP = 250;
/** One `.gitignore` file is read whole or not at all; larger files are reported, not truncated. */
const MAX_GITIGNORE_BYTES = 128 * 1024;
/** Rules kept across a whole scan; matching is per entry, so this bounds the work. */
const MAX_GITIGNORE_RULES = 4096;
/** Bound retained pattern data even if each file contains a single long rule. */
const MAX_GITIGNORE_TOTAL_BYTES = 1024 * 1024;

export interface ScanOutcome {
	readonly method: "du" | "walk";
	readonly nodes: FlatNode[];
	readonly totalBytes: number;
	readonly capacity?: Capacity | undefined;
	readonly truncated: boolean;
	readonly skipped: number;
	readonly warnings: string[];
}

const isHidden = (host: ScanHost, path: string) => host.hidden.some((hidden) => isUnder(path, hidden, host.platform));

/** `containsHidden` also covers roots inside managed data. Opting into scans never opts into recursive watches. */
export async function admitScanRoot(
	host: ScanHost,
	root: string,
	ctx: Context,
	includePiFiles = false,
): Promise<{ readonly root: string; readonly containsHidden: boolean }> {
	const checkRoot = (path: string) => {
		// A POSIX realpath can decode an invalid byte sequence as U+FFFD and
		// accidentally redirect all later I/O to a literal U+FFFD sibling.
		if (ambiguousPath(path, host.platform))
			throw new Error("Daisy cannot safely identify a POSIX folder whose path contains U+FFFD.");
		const hidden = isHidden(host, path);
		if (hidden && !includePiFiles)
			throw new Error("Daisy does not scan Pi-managed folders. Turn on ‘Include Pi files’ to scan them.");
		return hidden;
	};
	ctx.abortSignal?.throwIfAborted();
	const requestedHidden = checkRoot(root);
	const placed = await host.env.canonicalPath(root, ctx);
	ctx.abortSignal?.throwIfAborted();
	if (!placed.ok) throw new Error(placed.error.message);
	const resolvedHidden = checkRoot(placed.value);
	const info = await host.env.fileInfo(placed.value, ctx);
	ctx.abortSignal?.throwIfAborted();
	if (!info.ok) throw new Error(info.error.message);
	if (info.value.kind !== "directory") throw new Error("Choose a folder to scan.");
	return {
		root: placed.value,
		containsHidden:
			requestedHidden ||
			resolvedHidden ||
			host.hidden.some((hidden) => isUnder(hidden, placed.value, host.platform)),
	};
}

interface ExecCapture {
	readonly exitCode: number;
	readonly stdout: string;
	readonly stderr: string;
	readonly outputTruncated: boolean;
}

/** Runs one argv command, retaining at most `MAX_OUTPUT_BYTES` of combined UTF-8 output. */
async function capture(
	env: ScanEnv,
	argv: readonly string[],
	timeoutMs: number,
	ctx: Context,
	onEntries?: (entries: number) => void,
): Promise<ExecCapture | { errorCode: string; message: string }> {
	let stdout = "";
	let stderr = "";
	let retained = 0;
	let outputTruncated = false;
	let entries = 0;
	let reported = 0;
	ctx.abortSignal?.throwIfAborted();
	const result = await env.exec(
		argv,
		{
			timeout: timeoutMs / 1000, // Machine exec takes seconds; scan deadlines use milliseconds.
			onOutput: (text, _context, info) => {
				if (ctx.abortSignal?.aborted || outputTruncated) return;
				const bytes = Buffer.byteLength(text);
				if (bytes > MAX_OUTPUT_BYTES - retained) {
					outputTruncated = true;
					return;
				}
				retained += bytes;
				if (info.stream === "stdout") {
					stdout += text;
					if (onEntries) {
						entries += text.split("\0").length - 1;
						if (entries - reported >= PROGRESS_STEP) {
							reported = entries;
							onEntries(entries);
						}
					}
				} else stderr += text;
			},
		},
		ctx,
	);
	ctx.abortSignal?.throwIfAborted();
	if (!result.ok) return { errorCode: result.error.code, message: result.error.message };
	return { exitCode: result.value.exitCode, stdout, stderr, outputTruncated };
}

/** Escape shell-pattern metacharacters other than the glob-lite edge wildcards. */
function duExclude(pattern: string): string {
	const first = pattern.startsWith("*") ? 1 : 0;
	const last = pattern.endsWith("*") && pattern.length > first ? pattern.length - 1 : pattern.length;
	return `${pattern.slice(0, first)}${pattern.slice(first, last).replace(/[\\*?[\]]/g, "\\$&")}${pattern.slice(last)}`;
}

/** One optional probe budget covers df or both PowerShell attempts. */
async function probeCapacity(
	host: ScanHost,
	root: string,
	timeoutMs: number,
	ctx: Context,
): Promise<Capacity | undefined> {
	if (host.platform === "posix") {
		const df = await capture(host.env, ["df", "-kP", "--", root], timeoutMs, ctx);
		return !("errorCode" in df) && df.exitCode === 0 ? parseDfOutput(df.stdout) : undefined;
	}
	// Never interpolate the path: only a validated drive letter. UNC has no drive to probe.
	const letter = windowsDriveLetter(root);
	if (!letter) return undefined;
	const script =
		`$d = Get-PSDrive -Name '${letter}' -PSProvider FileSystem -ErrorAction Stop; ` +
		"if ($null -eq $d.Used -or $null -eq $d.Free) { exit 1 }; " +
		'[Console]::Out.Write("$($d.Used) $($d.Free)")';
	for (const shell of ["powershell.exe", "pwsh.exe"]) {
		const argv = [shell, "-NoProfile", "-NonInteractive", "-Command", script];
		const run = await capture(host.env, argv, timeoutMs, ctx);
		if ("errorCode" in run) {
			if (run.errorCode === "spawn_error" || run.errorCode === "shell_unavailable") continue;
			return undefined;
		}
		return run.exitCode === 0 ? parseWindowsCapacity(run.stdout) : undefined;
	}
	return undefined;
}

/** du --all gives weights, not types. A parent is a directory; identify retained
 * leaves with GNU stat in bounded argv batches. Never dereference a link, infer a
 * type from size, or pair by position (an entry can vanish between commands). */
async function identifyDuLeaves(
	env: ScanEnv,
	nodes: FlatNode[],
	ctx: Context,
): Promise<{ nodes: FlatNode[]; hardLinks: boolean } | undefined> {
	let hardLinks = false;
	const parents = new Set(nodes.map((node) => node.parent));
	const leaves = nodes.filter((_, index) => index > 0 && !parents.has(index));
	const kinds = new Map<string, FlatNode["kind"]>();
	for (let start = 0; start < leaves.length; ) {
		const paths: string[] = [];
		let bytes = 0;
		while (start < leaves.length && paths.length < 512) {
			const path = leaves[start]!.path;
			const length = Buffer.byteLength(path) + 1;
			if (paths.length && bytes + length > 48 * 1024) break;
			paths.push(path);
			bytes += length;
			start++;
		}
		const run = await capture(env, ["stat", "--printf=%f:%h\\t%n\\0", "--", ...paths], 15_000, ctx).catch(
			() => undefined,
		);
		ctx.abortSignal?.throwIfAborted();
		if (!run || "errorCode" in run || run.outputTruncated) return undefined;
		const expected = new Set(paths);
		const records = run.stdout.split("\0");
		records.pop();
		if (!records.length) return undefined;
		for (const record of records) {
			const tab = record.indexOf("\t");
			const path = record.slice(tab + 1);
			if (tab < 1 || !expected.has(path)) continue;
			const [mode, count] = record.slice(0, tab).split(":");
			const type = Number(`0x${mode}`) & 0xf000;
			if ((type === 0x8000 || type === 0xa000) && Number(count) > 1) hardLinks = true;
			if (type === 0x4000) kinds.set(path, "dir");
			if (type === 0x8000) kinds.set(path, "file");
			if (type === 0xa000) kinds.set(path, "link");
		}
	}
	return {
		hardLinks,
		nodes: retainFlatSubtree(nodes, (node, index) => index === 0 || parents.has(index) || kinds.has(node.path)).map(
			(node) => ({ ...node, kind: kinds.get(node.path) ?? "dir" }),
		),
	};
}

interface Measurement {
	readonly outcome: () => ScanOutcome;
	readonly refine?: () => Promise<ScanOutcome | undefined>;
}

async function scanWithDu(
	host: ScanHost,
	options: ScanOptions,
	ignores: readonly string[],
	ctx: Context,
	statTimeoutMs: number,
): Promise<Measurement | undefined> {
	options.onProgress?.("Probing du", 0);
	const version = await capture(host.env, ["du", "--version"], 10_000, ctx);
	if ("errorCode" in version || version.exitCode !== 0 || !/^du \(GNU coreutils\)/.test(version.stdout)) {
		return undefined;
	}

	const flags = ["-B1", "-d", String(options.depth)];
	if (options.oneFileSystem) flags.push("-x");
	for (const pattern of ignores) {
		if (pattern) flags.push(`--exclude=${duExclude(pattern)}`);
	}
	flags.push("--", options.root);
	// Keep the directory-only result available on hosts without GNU stat or
	// when --all exhausts the output budget. Both passes keep all scan guards.
	const runDu = async (all: boolean) => {
		const run = await capture(
			host.env,
			["du", "-0", ...(all ? ["--all"] : []), ...flags],
			SCAN_TIMEOUT_MS,
			ctx,
			(entries) => options.onProgress?.("Scanning with du", entries),
		);
		if ("errorCode" in run) {
			if (run.errorCode === "aborted" || run.errorCode === "timeout") throw new Error(run.message);
			return undefined;
		}
		// GNU du ends with the root. Avoid parsing a large incomplete listing.
		const output = run.outputTruncated && !run.stdout.endsWith(`\t${options.root}\0`) ? "" : run.stdout;
		const parsed = parseDuOutput(output, options.root, { nulTerminated: true });
		return { run, parsed };
	};
	const measure = async (all: boolean): Promise<Measurement | undefined> => {
		const measurement = await runDu(all);
		if (!measurement) return undefined;
		const { run, parsed } = measurement;
		if (!parsed.nodes.length) return all && run.outputTruncated ? measure(false) : undefined;
		const raw = retainFlatSubtree(parsed.nodes, (node) => node.kind !== "other" && node.depth <= options.depth);
		const limited = capFlatNodes(raw, LIMITS.walkNodes);
		const finish = (retained: FlatNode[], foldersOnly: boolean, hardLinks = false): ScanOutcome => {
			const withOther = withRemainders(retained);
			const nodes = capFlatNodes(withOther);
			const skipped = run.stderr.split("\n").filter((line) => /permission denied|not permitted/i.test(line)).length;
			const warnings: string[] = [];
			if (run.exitCode !== 0) warnings.push(SCAN_WARNINGS.duPartial);
			if (foldersOnly) warnings.push(SCAN_WARNINGS.duFoldersOnly);
			else if (retained.length < limited.length) warnings.push(SCAN_WARNINGS.duUntyped);
			if (parsed.ambiguous) warnings.push(SCAN_WARNINGS.duAmbiguous);
			if (hardLinks) warnings.push(SCAN_WARNINGS.duHardLinks);
			const limitedOutput =
				parsed.truncated || run.outputTruncated || raw.length > limited.length || withOther.length > MAX_NODES;
			if (limitedOutput) warnings.push(SCAN_WARNINGS.duLimited);
			const truncated = limitedOutput || foldersOnly || parsed.ambiguous || retained.length < limited.length;
			return { method: "du", nodes, totalBytes: parsed.totalBytes, truncated, skipped, warnings };
		};
		if (!all || limited.length === 1) return { outcome: () => finish(limited, !all) };
		// Keep one measurement. A retry may confirm additional directory types,
		// but never take its paths, weights or total in place of the first scan.
		const foldersOnly = (confirmed?: ReadonlyMap<string, number>) => {
			const parents = new Set(limited.map((node) => node.parent));
			const folders = retainFlatSubtree(
				limited,
				(node, index) => parents.has(index) || confirmed?.get(node.path) === node.size,
			);
			return finish(folders, true);
		};
		return {
			outcome: foldersOnly,
			refine: async () => {
				const probe = withAbortSignal(AbortSignal.timeout(statTimeoutMs), ctx);
				const typed = await awaitWithContext(identifyDuLeaves(host.env, limited, probe), probe).catch(
					() => undefined,
				);
				ctx.abortSignal?.throwIfAborted();
				if (typed) return finish(typed.nodes, false, typed.hardLinks);
				const retry = await runDu(false);
				if (
					!retry ||
					retry.run.exitCode !== 0 ||
					!retry.parsed.nodes.length ||
					retry.parsed.totalBytes !== parsed.totalBytes
				) {
					const original = foldersOnly();
					original.warnings.push(SCAN_WARNINGS.duRetryIncomplete);
					return original;
				}
				return foldersOnly(
					new Map(retry.parsed.nodes.filter((node) => node.kind === "dir").map((node) => [node.path, node.size])),
				);
			},
		};
	};
	return measure(true);
}

type WalkNode = { -readonly [Key in keyof FlatNode]: FlatNode[Key] };

/**
 * Reads one folder's `.gitignore` (bounded, never through a symlink) and
 * returns its rules, or `undefined` when there is none. A file that exists
 * but cannot be read whole — too large, unreadable, not a regular file —
 * sets `unreadable` so the result can say its rules were not applied.
 */
async function readGitignore(
	host: ScanHost,
	path: string,
	rel: readonly string[],
	ctx: Context,
	state: { rules: number; bytes: number; unreadable: boolean },
): Promise<GitignoreRule[] | undefined> {
	const opened = await host.env.openBinaryReader(path, { noFollow: true }, ctx);
	if (!opened.ok) {
		ctx.abortSignal?.throwIfAborted();
		if (opened.error.code !== "not_found") state.unreadable = true;
		return undefined;
	}
	const reader = opened.value;
	try {
		// An open can succeed after cancellation. Own the reader before checking.
		ctx.abortSignal?.throwIfAborted();
		const info = await reader.info(ctx);
		ctx.abortSignal?.throwIfAborted();
		if (
			!info.ok ||
			info.value.kind !== "file" ||
			info.value.size > MAX_GITIGNORE_BYTES ||
			state.bytes + info.value.size > MAX_GITIGNORE_TOTAL_BYTES
		) {
			state.unreadable = true;
			return undefined;
		}
		const bytes = new Uint8Array(info.value.size);
		let offset = 0;
		while (offset < bytes.length) {
			const chunk = await reader.read(offset, bytes.length - offset, ctx);
			ctx.abortSignal?.throwIfAborted();
			if (!chunk.ok || chunk.value.byteLength === 0 || chunk.value.byteLength > bytes.length - offset) {
				state.unreadable = true;
				return undefined;
			}
			bytes.set(chunk.value, offset);
			offset += chunk.value.byteLength;
		}
		const parsed = parseGitignore(new TextDecoder().decode(bytes), rel, {
			caseInsensitive: host.platform === "windows",
		});
		// A later negation can undo an earlier match. Never apply or charge a prefix.
		if (state.rules + parsed.length > MAX_GITIGNORE_RULES) {
			state.unreadable = true;
			return undefined;
		}
		if (parsed.length > 0) state.bytes += bytes.length;
		state.rules += parsed.length;
		return parsed.length > 0 ? parsed : undefined;
	} finally {
		const cleanup = withAbortSignal(AbortSignal.timeout(2_000), BACKGROUND_CONTEXT);
		await reader.close(cleanup).catch(() => undefined);
	}
}

/**
 * Breadth-first apparent-size walk. One reader, one host call at a time. Both
 * visited entries and page calls (even empty pages) share scan-wide budgets.
 * Below reporting depth, aggregate into the nearest retained ancestor.
 *
 * With `gitignore` on, each folder's `.gitignore` rules join the inherited
 * set before its entries are judged, and ignored entries are neither counted
 * nor descended into — so the total excludes ignored weight outright rather
 * than filtering it out of a `du` total afterwards. Only `.gitignore` files
 * at or below the root apply; parent, global and `.git/info/exclude` rules
 * are not read.
 */
async function scanWithWalk(
	host: ScanHost,
	options: ScanOptions,
	ignores: readonly string[],
	ctx: Context,
	limits: ScanLimits,
): Promise<ScanOutcome> {
	let skipped = 0;
	let ambiguous = false;
	let seen = 0;
	let pages = 0;
	let reported = 0;
	let truncated = false;
	const windows = host.platform === "windows";
	const sep = windows ? "\\" : "/";
	const join = (dir: string, name: string) => (dir.endsWith(sep) ? `${dir}${name}` : `${dir}${sep}${name}`);
	const root: WalkNode = {
		path: options.root,
		name: options.root,
		parent: -1,
		depth: 0,
		size: 0,
		kind: "dir",
		partial: false,
	};
	const nodes: WalkNode[] = [root];
	const foldedParents = new Set<number>();
	const gitignoreState = { rules: 0, bytes: 0, unreadable: false };
	let yieldAt = performance.now() + 8;
	interface QueueEntry {
		readonly path: string;
		readonly depth: number;
		readonly report: number;
		/** Segments below the scan root, for `.gitignore` matching. */
		readonly rel: readonly string[];
		/** Rules inherited from ancestor folders, shallowest first. */
		readonly rules: readonly GitignoreRule[];
	}
	const queue: QueueEntry[] = [{ path: options.root, depth: 0, report: 0, rel: [], rules: [] }];
	const haveBudget = () => pages < limits.walkPages && seen < limits.walkEntries;
	const check = () => ctx.abortSignal?.throwIfAborted();
	options.onProgress?.("Walking folders", seen);
	for (let cursor = 0; cursor < queue.length; cursor++) {
		check();
		const directory = queue[cursor]!;
		const owner = nodes[directory.report]!;
		if (!haveBudget() || directory.depth > options.depth + ADDITIONAL_WALK_DEPTH) {
			owner.partial = truncated = true;
			continue;
		}
		// Recheck as close to opening as the host API allows. Neither this check
		// nor the reader can prevent a concurrent replacement between calls.
		const info = await host.env.fileInfo(directory.path, ctx);
		check();
		if (!info.ok || info.value.kind !== "directory") {
			if (directory.depth === 0) throw new Error("The scan root changed or cannot be read.");
			owner.partial = true;
			skipped++;
			continue;
		}
		let rules = directory.rules;
		if (options.gitignore) {
			const own = await readGitignore(host, join(directory.path, ".gitignore"), directory.rel, ctx, gitignoreState);
			check();
			if (own) rules = [...rules, ...own];
		}
		const opened = await host.env.openDirReader(directory.path, ctx);
		if (!opened.ok) {
			check();
			if (directory.depth === 0) throw new Error(opened.error.message);
			owner.partial = true;
			skipped++;
			continue;
		}
		try {
			for (;;) {
				check();
				if (!haveBudget()) {
					owner.partial = truncated = true;
					break;
				}
				pages++;
				const max = Math.min(WALK_PAGE_SIZE, limits.walkEntries - seen);
				const page = await opened.value.next(max, ctx);
				check();
				if (!page.ok) {
					if (directory.depth === 0) throw new Error(page.error.message);
					owner.partial = true;
					skipped++;
					break;
				}
				if (page.value.entries.length > max) owner.partial = truncated = true;
				for (let i = 0; i < Math.min(max, page.value.entries.length); i++) {
					seen++;
					// Matching is synchronous. Give timers and cancellation a turn
					// between bounded matches, even on an already-buffered page.
					if (rules.length > 0 && performance.now() >= yieldAt) {
						await setImmediate();
						check();
						yieldAt = performance.now() + 8;
					}
					const entry = page.value.entries[i]!;
					if (
						!entry.name ||
						entry.name === "." ||
						entry.name === ".." ||
						entry.name.includes("/") ||
						(windows && entry.name.includes("\\"))
					) {
						owner.partial = true;
						skipped++;
						continue;
					}
					if (ambiguousPath(entry.name, host.platform)) {
						// A POSIX reader may already have looked up the decoded sibling.
						owner.partial = ambiguous = true;
						skipped++;
						continue;
					}
					const path = join(directory.path, entry.name);
					if (
						(!options.includePiFiles && isHidden(host, path)) ||
						shouldIgnore(entry.name, ignores) ||
						(options.gitignore &&
							rules.length > 0 &&
							gitignoreEntryIgnored(rules, [...directory.rel, entry.name], entry.kind === "directory"))
					) {
						skipped++;
						continue;
					}
					const depth = directory.depth + 1;
					const kind = entry.kind === "directory" ? "dir" : entry.kind === "symlink" ? "link" : "file";
					const size = kind === "dir" || !Number.isFinite(entry.size) ? 0 : Math.max(0, entry.size);
					let report = directory.report;
					if (depth <= options.depth) {
						if (nodes.length < limits.walkNodes) {
							report = nodes.length;
							nodes.push({
								path,
								name: entry.name,
								parent: directory.report,
								depth,
								size,
								kind,
								partial: false,
							});
						} else {
							truncated = true;
							foldedParents.add(report);
						}
					}
					if (kind === "dir") queue.push({ path, depth, report, rel: [...directory.rel, entry.name], rules });
					else if (report === directory.report) owner.size += size;
				}
				if (seen - reported >= PROGRESS_STEP) {
					reported = seen;
					options.onProgress?.("Walking folders", seen);
				}
				if (page.value.done) break;
			}
		} finally {
			// Readers need to close even when the scan's signal is already aborted.
			const cleanup = withAbortSignal(AbortSignal.timeout(2_000), BACKGROUND_CONTEXT);
			await opened.value.close(cleanup).catch(() => undefined);
		}
	}
	check();
	for (let i = nodes.length - 1; i > 0; i--) {
		const node = nodes[i]!;
		const parent = nodes[node.parent]!;
		parent.size += node.size;
		parent.partial ||= node.partial;
	}
	const warnings: string[] = [];
	// A reader may silently drop an undecodable POSIX entry before it can
	// contribute to skipped or partial. Report that limitation separately.
	if (!windows) warnings.push(ambiguous ? SCAN_WARNINGS.walkAmbiguous : SCAN_WARNINGS.walkEncoding);
	if (gitignoreState.unreadable) warnings.push(SCAN_WARNINGS.gitignoreUnreadable);
	if (skipped > 0) warnings.push(SCAN_WARNINGS.walkSkipped);
	const withOther = withRemainders(nodes, foldedParents);
	truncated ||= withOther.length > MAX_NODES;
	if (truncated) warnings.push(SCAN_WARNINGS.walkLimited);
	return {
		method: "walk",
		nodes: capFlatNodes(withOther),
		totalBytes: root.size,
		truncated,
		skipped,
		warnings,
	};
}

/** Scans one reached host under one deadline shared by admission, commands and walk. */
export async function scanHost(
	host: ScanHost,
	options: ScanOptions,
	ctx: Context,
	limits: ScanLimits = LIMITS,
): Promise<ScanOutcome> {
	const requestCtx = withAbortSignal(options.signal, ctx);
	const scanCtx = withAbortSignal(AbortSignal.timeout(limits.timeoutMs), requestCtx);
	scanCtx.abortSignal?.throwIfAborted();
	const scan = async (): Promise<Measurement & { root: string }> => {
		const { root, containsHidden } = await admitScanRoot(host, options.root, scanCtx, options.includePiFiles);
		const excludesHidden = containsHidden && !options.includePiFiles;
		const resolved = { ...options, root };
		const ignores = [...(options.ignoreDefaults ? DEFAULT_IGNORES : []), ...options.extraIgnores];
		// `du --exclude` cannot express .gitignore semantics, and post-filtering
		// its nodes would leave ignored weight in the totals. Respecting
		// .gitignore therefore forces the walk, whose total excludes ignored
		// entries outright; the result says so.
		if (host.platform === "posix" && !excludesHidden && !options.gitignore) {
			const statTimeoutMs = limits.statTimeoutMs ?? Math.min(15_000, Math.floor(limits.timeoutMs / 2));
			const measured = await scanWithDu(host, resolved, ignores, scanCtx, statTimeoutMs);
			if (measured) return { root, ...measured };
		}
		if (options.oneFileSystem) {
			throw new Error(
				options.gitignore
					? "Daisy cannot stay on one filesystem while respecting .gitignore files, which needs the walk. Turn off one of the two options."
					: "Daisy cannot stay on one filesystem with this scan method. Turn off ‘Stay on one filesystem’ to use the walk.",
			);
		}
		const walked = await scanWithWalk(host, resolved, ignores, scanCtx, limits);
		const warnings: string[] = [];
		if (options.gitignore) warnings.push(SCAN_WARNINGS.gitignoreWalk);
		if (excludesHidden) {
			warnings.push(
				"This folder contains Pi-managed folders. The walk excluded them and measured apparent file sizes.",
			);
		} else if (host.platform === "posix" && !options.gitignore) {
			warnings.push("Compatible du was unavailable; the walk measured apparent file sizes.");
		}
		warnings.push(SCAN_WARNINGS.walkAccounting, ...walked.warnings);
		return { root, outcome: () => ({ ...walked, warnings }) };
	};
	// A transport can be slow to settle an aborted I/O. Stop awaiting it, while
	// the scan itself schedules no more work and closes any reader it holds.
	const { root, outcome: measured, refine } = await awaitWithContext(scan(), scanCtx);
	// File typing is optional. Like capacity, neither a stalled transport nor
	// the scan deadline can discard the total. Explicit cancellation still wins.
	const refined = refine && (await awaitWithContext(refine(), scanCtx).catch(() => undefined));
	const outcome = refined ?? measured();
	requestCtx.abortSignal?.throwIfAborted();
	if (scanCtx.abortSignal?.aborted) return outcome;

	// The measurement is complete. Either deadline can now end the optional
	// probe, but only cancellation by the caller or user discards the result.
	options.onProgress?.("Reading capacity", outcome.nodes.length);
	const timeoutMs = limits.capacityTimeoutMs ?? 15_000;
	const probeCtx = withAbortSignal(AbortSignal.timeout(timeoutMs), scanCtx);
	const capacity = await awaitWithContext(probeCapacity(host, root, timeoutMs, probeCtx), probeCtx).catch(
		() => undefined,
	);
	requestCtx.abortSignal?.throwIfAborted();
	if (host.platform === "windows" && !capacity) {
		outcome.warnings.unshift(
			windowsDriveLetter(root) ? SCAN_WARNINGS.windowsCapacity : SCAN_WARNINGS.windowsUncCapacity,
		);
	}
	return { ...outcome, capacity };
}
