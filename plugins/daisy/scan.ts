// Scan engine for `rcarmo.daisy`. GNU du measures allocated usage where it can
// scan without touching machine-managed paths; the bounded walk measures
// apparent sizes elsewhere. All commands are argv arrays, never shell strings.
//
// Provenance: traversal and ignore ideas adapted from rcarmo/daisy (MIT,
// © Rui Carmo) at 011ae038cccc00defc0875079e435082452267f1 (`src/scanner.ts`).

import { awaitWithContext, BACKGROUND_CONTEXT, type Context, withAbortSignal } from "@earendil-works/pi-roam/v1";
import {
	type Capacity,
	capFlatNodes,
	DEFAULT_IGNORES,
	type FlatNode,
	isUnder,
	MAX_NODES,
	MAX_OUTPUT_BYTES,
	parseDfOutput,
	parseDuOutput,
	retainFlatSubtree,
	SCAN_TIMEOUT_MS,
	SCAN_WARNINGS,
	shouldIgnore,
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
	fileInfo(path: string, context: Context): Promise<ScanResultOrError<ScanFileInfo>>;
}

export interface ScanOptions {
	readonly root: string;
	readonly depth: number;
	readonly ignoreDefaults: boolean;
	readonly extraIgnores: readonly string[];
	readonly oneFileSystem: boolean;
	readonly signal: AbortSignal;
	readonly onProgress?: ((phase: string, entries: number) => void) | undefined;
}

/** Internal engine limits, never supplied by a viewer or tool caller. */
interface ScanLimits {
	readonly timeoutMs: number;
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

/** Checks an expanded root on its machine. Watchers must also refuse `containsHidden` roots. */
export async function admitScanRoot(
	host: ScanHost,
	root: string,
	ctx: Context,
): Promise<{ readonly root: string; readonly containsHidden: boolean }> {
	const refuseHidden = (path: string) => {
		if (isHidden(host, path)) throw new Error("Daisy does not scan Pi-managed folders.");
	};
	ctx.abortSignal?.throwIfAborted();
	refuseHidden(root);
	const placed = await host.env.canonicalPath(root, ctx);
	ctx.abortSignal?.throwIfAborted();
	if (!placed.ok) throw new Error(placed.error.message);
	refuseHidden(placed.value);
	const info = await host.env.fileInfo(placed.value, ctx);
	ctx.abortSignal?.throwIfAborted();
	if (!info.ok) throw new Error(info.error.message);
	if (info.value.kind !== "directory") throw new Error("Choose a folder to scan.");
	return {
		root: placed.value,
		containsHidden: host.hidden.some((hidden) => isUnder(hidden, placed.value, host.platform)),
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
			timeout: timeoutMs,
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

async function scanWithDu(
	host: ScanHost,
	options: ScanOptions,
	ignores: readonly string[],
	ctx: Context,
): Promise<ScanOutcome | undefined> {
	options.onProgress?.("Probing du", 0);
	const version = await capture(host.env, ["du", "--version"], 10_000, ctx);
	if ("errorCode" in version || version.exitCode !== 0 || !/^du \(GNU coreutils\)/.test(version.stdout)) {
		return undefined;
	}

	const argv = ["du", "-0", "-k", "-d", String(options.depth)];
	if (options.oneFileSystem) argv.push("-x");
	for (const pattern of ignores) {
		if (pattern) argv.push(`--exclude=${duExclude(pattern)}`);
	}
	argv.push("--", options.root);
	const run = await capture(host.env, argv, SCAN_TIMEOUT_MS, ctx, (entries) =>
		options.onProgress?.("Scanning with du", entries),
	);
	if ("errorCode" in run) {
		if (run.errorCode === "aborted" || run.errorCode === "timeout") throw new Error(run.message);
		return undefined;
	}

	const parsed = parseDuOutput(run.stdout, options.root, { nulTerminated: true });
	if (parsed.nodes.length === 0) return undefined; // Never retry du without its guards.
	const raw = retainFlatSubtree(parsed.nodes, (node) => node.kind !== "other" && node.depth <= options.depth);
	const withOther = withRemainders(capFlatNodes(raw, LIMITS.walkNodes));
	const nodes = capFlatNodes(withOther);
	const skipped = run.stderr.split("\n").filter((line) => /permission denied|not permitted/i.test(line)).length;
	const warnings: string[] = [];
	if (run.exitCode !== 0) warnings.push(SCAN_WARNINGS.duPartial);
	const truncated =
		parsed.truncated || run.outputTruncated || raw.length > LIMITS.walkNodes || withOther.length > MAX_NODES;
	if (truncated) warnings.push(SCAN_WARNINGS.duLimited);

	options.onProgress?.("Reading capacity", raw.length);
	const df = await capture(host.env, ["df", "-kP", "--", options.root], 15_000, ctx).catch(() => undefined);
	ctx.abortSignal?.throwIfAborted();
	const capacity = df && !("errorCode" in df) && df.exitCode === 0 ? parseDfOutput(df.stdout) : undefined;
	return { method: "du", nodes, totalBytes: parsed.totalBytes, capacity, truncated, skipped, warnings };
}

type WalkNode = { -readonly [Key in keyof FlatNode]: FlatNode[Key] };

/**
 * Breadth-first apparent-size walk. One reader, one host call at a time. Both
 * visited entries and page calls (even empty pages) share scan-wide budgets.
 * Below reporting depth, aggregate into the nearest retained ancestor.
 */
async function scanWithWalk(
	host: ScanHost,
	options: ScanOptions,
	ignores: readonly string[],
	ctx: Context,
	limits: ScanLimits,
): Promise<ScanOutcome> {
	let skipped = 0;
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
	const queue = [{ path: options.root, depth: 0, report: 0 }];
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
					const path = join(directory.path, entry.name);
					if (isHidden(host, path) || shouldIgnore(entry.name, ignores)) {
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
					if (kind === "dir") queue.push({ path, depth, report });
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
	const scanCtx = withAbortSignal(AbortSignal.any([options.signal, AbortSignal.timeout(limits.timeoutMs)]), ctx);
	scanCtx.abortSignal?.throwIfAborted();
	const scan = async () => {
		const { root, containsHidden } = await admitScanRoot(host, options.root, scanCtx);
		const resolved = { ...options, root };
		const ignores = [...(options.ignoreDefaults ? DEFAULT_IGNORES : []), ...options.extraIgnores];
		if (host.platform === "posix" && !containsHidden) {
			const outcome = await scanWithDu(host, resolved, ignores, scanCtx);
			if (outcome) return outcome;
		}
		if (options.oneFileSystem) {
			throw new Error(
				"Daisy cannot stay on one filesystem with this scan method. Turn off ‘Stay on one filesystem’ to use the walk.",
			);
		}
		const walked = await scanWithWalk(host, resolved, ignores, scanCtx, limits);
		if (host.platform === "windows") return walked;
		const warning = containsHidden
			? "This folder contains Pi-managed folders. The walk excluded them and measured apparent file sizes."
			: "Compatible du was unavailable; the walk measured apparent file sizes.";
		return { ...walked, warnings: [warning, ...walked.warnings] };
	};
	// A transport can be slow to settle an aborted I/O. Stop awaiting it, while
	// the scan itself schedules no more work and closes any reader it holds.
	return awaitWithContext(scan(), scanCtx);
}
