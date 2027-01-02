// Pure scan model for `rcarmo.daisy`: ignore matching, root validation, `du`/`df`
// output parsing, and flat-node aggregation. No host imports, so server, pane and
// tests share it.
//
// Provenance: ignore defaults and matching adapted from rcarmo/daisy (MIT,
// © Rui Carmo) at 011ae038cccc00defc0875079e435082452267f1 (`src/utils.ts`
// `DEFAULT_IGNORE`/`shouldIgnore`, `docs/IGNORE.md`), plus `.svn`.

// Result diagnostics shared with the pane so each condition is shown only once.
export const SCAN_WARNINGS = {
	duPartial: "du reported errors; unreadable folders are missing or partial.",
	duLimited: "The scan hit its entry or output limit; some segments were omitted.",
	duFoldersOnly:
		"Only folders are shown. File output exceeded 8 MiB or file types could not be read. Try a smaller scan or check GNU stat.",
	duRetryIncomplete:
		"The folder-only retry was incomplete or changed. Daisy kept the original total and confirmed folders.",
	duAmbiguous:
		"Names containing U+FFFD may refer to different files. They are omitted, but their space remains in the folder totals.",
	walkAmbiguous:
		"The walk skipped ambiguous names containing U+FFFD and their sizes. The machine may omit other undecodable names without reporting them.",
	walkEncoding:
		"The machine may silently omit names that are not valid UTF-8. Their sizes and skipped counts can be missing.",
	duHardLinks:
		"Hard links detected. GNU du reports only one name per file, including empty files. Other names may be missing from this scan.",
	duUntyped:
		"Some entries could not be identified. Their space is included in folder totals, but their names are omitted.",
	walkSkipped: "Some entries were skipped (ignored, hidden or unreadable).",
	walkLimited: "The walk hit its scan limits; some entries or sizes may be missing.",
	// The machine env reports no inode, link-count or allocated-block data, so a
	// walk cannot deduplicate hard links or see sparseness; say so on the result
	// instead of presenting the apparent total as allocated usage.
	walkAccounting:
		"Apparent sizes count every hard link and the full length of sparse files; clones, reflinks and snapshots are not distinguished, so this total can exceed the space actually allocated.",
	gitignoreWalk:
		"Respecting .gitignore files uses the walk, so sizes are apparent and ignored entries are excluded from the total.",
	gitignoreUnreadable:
		"Daisy skipped whole .gitignore files that it could not read or that exceeded the size or rule limits.",
	windowsCapacity: "Capacity and free space could not be read on this Windows machine.",
	windowsUncCapacity: "Capacity and free space are not reported for network (UNC) paths.",
} as const;

export const DEFAULT_IGNORES: readonly string[] = [
	"node_modules",
	".git",
	".svn",
	".DS_Store",
	"*.swp",
	"*.swo",
	".Trash",
	"__pycache__",
	".pytest_cache",
	".mypy_cache",
	"coverage",
	"dist",
	".next",
	".turbo",
];

export const DEFAULT_DEPTH = 6;
export const MAX_DEPTH = 12;
export const MAX_NODES = 20_000;
export const MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
export const SCAN_TIMEOUT_MS = 10 * 60_000;
export const REACH_TIMEOUT_MS = 15_000;

/** Daisy's glob-lite: `*suffix`, `prefix*`, or an exact name. Matches the basename. */
export function shouldIgnore(name: string, patterns: readonly string[]): boolean {
	const base = name.split(/[\\/]/).pop() ?? "";
	for (const pattern of patterns) {
		if (!pattern) continue;
		if (pattern.startsWith("*") && pattern.endsWith("*") && pattern.length > 2) {
			if (base.includes(pattern.slice(1, -1))) return true;
		} else if (pattern.startsWith("*")) {
			if (base.endsWith(pattern.slice(1))) return true;
		} else if (pattern.endsWith("*")) {
			if (base.startsWith(pattern.slice(0, -1))) return true;
		} else if (base === pattern) {
			return true;
		}
	}
	return false;
}

export type RootPlatform = "posix" | "windows";

/** POSIX decoding can map invalid bytes to a different, literal U+FFFD sibling. */
export function ambiguousPath(path: string, platform: RootPlatform): boolean {
	return platform === "posix" && path.includes("\uFFFD");
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are refused, not trimmed out.
const ROOT_CONTROL = /[\u0000-\u001f\u007f]/;

/** A picked path may end in literal spaces. Trim the home alias, not a path component. */
export function scanRootInput(root: string): string {
	if (ROOT_CONTROL.test(root)) return root;
	const path = root.trimStart();
	return path.startsWith("/") || path.startsWith("\\\\") || /^[A-Za-z]:[\\/]/.test(path) || /^~[\\/]/.test(path)
		? path
		: path.trimEnd();
}

/**
 * Validates a scan root for the target platform. `~` and `~/…` (or `~\…`) are
 * accepted and expanded by the server against the machine's home; anything else must
 * be absolute. Control characters are refused so a root can never smuggle a second
 * command or line into `du` output parsing.
 */
export function validateRoot(root: string, platform: RootPlatform): string | undefined {
	const trimmed = scanRootInput(root);
	if (!trimmed) return "Enter a folder to scan.";
	if (trimmed.length > 1024) return "That path is too long.";
	if (ROOT_CONTROL.test(trimmed)) return "That path contains control characters.";
	if (trimmed === "~" || trimmed.startsWith("~/") || trimmed.startsWith("~\\")) return undefined;
	if (platform === "windows") {
		if (/^[A-Za-z]:[\\/]/.test(trimmed) || trimmed.startsWith("\\\\")) return undefined;
		return "Enter an absolute Windows path such as C:\\Users, or ~ for home.";
	}
	if (trimmed.startsWith("/")) return undefined;
	return "Enter an absolute path such as /home, or ~ for home.";
}

/** Expands a leading `~` against the machine's home folder. */
export function expandRoot(root: string, home: string, platform: RootPlatform): string {
	const trimmed = scanRootInput(root);
	if (trimmed === "~") return home;
	if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
		const sep = platform === "windows" ? "\\" : "/";
		const base = home.replace(/[\\/]+$/, "");
		return `${base}${sep}${trimmed.slice(2).replace(/[\\/]/g, sep)}`;
	}
	return trimmed;
}

/** Compares resolved machine paths on component boundaries. POSIX backslashes are literal. */
export function isUnder(path: string, prefix: string, platform: RootPlatform): boolean {
	const norm = (value: string) =>
		(platform === "windows"
			? value
					.replace(/\\/g, "/")
					.toLowerCase()
					.replace(/^\/\/\?\/unc\//, "//")
					.replace(/^\/\/\?\/([a-z]:\/)/, "$1")
			: value
		).replace(/\/+$/, "");
	const p = norm(path);
	const base = norm(prefix);
	return p === base || p.startsWith(`${base}/`);
}

export type NodeKind = "dir" | "file" | "link" | "other";

/** One flat scan node on the wire. `parent` is an index into the same array, -1 at the root. */
export interface FlatNode {
	readonly path: string;
	readonly name: string;
	readonly parent: number;
	readonly size: number;
	readonly kind: NodeKind;
	readonly depth: number;
	readonly partial: boolean;
}

export interface DuParse {
	readonly ambiguous: boolean;
	readonly nodes: FlatNode[];
	readonly totalBytes: number;
	readonly truncated: boolean;
}

/**
 * Parses GNU `du -B1` output (`<bytes>\t<path>` per record, root last).
 * For --all scans the caller must identify leaf types before publishing the nodes.
 * A missing root means no usable total (for example when the stream hit its cap first).
 * GNU `du -0` permits newline characters in paths without ambiguity.
 */
export function parseDuOutput(
	text: string,
	root: string,
	options: { maxNodes?: number; nulTerminated?: boolean } = {},
): DuParse {
	const maxNodes = options.maxNodes ?? MAX_NODES;
	const normalizedRoot = root.replace(/\/+$/, "") || "/";
	const prefix = normalizedRoot === "/" ? "/" : `${normalizedRoot}/`;
	const records = text.split(options.nulTerminated ? "\0" : "\n");
	if (options.nulTerminated) records.pop(); // Ignore an unterminated (potentially truncated) record.
	const entries: { path: string; bytes: number; depth: number }[] = [];
	let ambiguous = false;
	const seen = new Set<string>();
	for (const record of records) {
		const tab = record.indexOf("\t");
		if (tab <= 0) continue;
		const count = record.slice(0, tab).trim();
		if (!/^\d+$/.test(count)) continue;
		const bytes = Number(count);
		const rawPath = options.nulTerminated ? record.slice(tab + 1) : record.slice(tab + 1).replace(/\r$/, "");
		if (!rawPath) continue;
		const path = rawPath.replace(/\/+$/, "") || "/";
		if (path !== normalizedRoot && !path.startsWith(prefix)) continue;
		const relative = path === normalizedRoot ? "" : path.slice(prefix.length);
		// The host supplies decoded strings, not the original bytes. Even one
		// replacement character could target a *different* path on a later stat.
		if (ambiguousPath(relative, "posix")) {
			ambiguous = true;
			continue;
		}
		const parts = relative ? relative.split("/") : [];
		if (parts.some((part) => !part || part === "." || part === "..")) continue;
		const depth = parts.length;
		if (!Number.isFinite(bytes) || seen.has(path)) continue;
		seen.add(path);
		entries.push({ path, bytes, depth });
	}
	const rootEntry = entries.find((entry) => entry.depth === 0);
	if (!rootEntry) return { nodes: [], totalBytes: 0, truncated: entries.length > 0, ambiguous };

	entries.sort((a, b) => a.depth - b.depth || b.bytes - a.bytes);
	const indexByPath = new Map<string, number>();
	const nodes: FlatNode[] = [];
	let truncated = false;
	for (const entry of entries) {
		if (nodes.length >= maxNodes) {
			truncated = true;
			break;
		}
		const { path, bytes, depth } = entry;
		const split = path.lastIndexOf("/");
		const parent = depth === 0 ? -1 : indexByPath.get(path.slice(0, split) || "/");
		if (parent === undefined || (depth > 0 && nodes[parent]?.depth !== depth - 1)) {
			truncated = true;
			continue;
		}
		indexByPath.set(path, nodes.length);
		nodes.push({
			path,
			name: depth === 0 ? path : path.slice(split + 1),
			parent,
			size: bytes,
			kind: "dir",
			depth,
			partial: false,
		});
	}
	return { nodes: withRemainders(nodes), totalBytes: rootEntry.bytes, truncated, ambiguous };
}

/**
 * Adds a "(other)" child wherever listed children sum to less than the parent, so
 * partition shares are honest. The remainder includes directory overhead and any
 * unlisted entries; it is not an extra charge against the total.
 */
export function withRemainders(nodes: readonly FlatNode[], foldedParents?: ReadonlySet<number>): FlatNode[] {
	const childSum = new Map<number, number>();
	for (const node of nodes) {
		if (node.parent >= 0) childSum.set(node.parent, (childSum.get(node.parent) ?? 0) + node.size);
	}
	const out = [...nodes];
	const paths = new Set(nodes.map((node) => node.path));
	nodes.forEach((node, index) => {
		const listed = childSum.get(index);
		if (listed === undefined && !foldedParents?.has(index)) return;
		const remainder = node.size - (listed ?? 0);
		if (remainder > 0) {
			const base = `${node.path.replace(/\/+$/, "")}/(other)`;
			let path = base;
			for (let suffix = 2; paths.has(path); suffix++) path = `${base} ${suffix}`;
			paths.add(path);
			out.push({
				path,
				name: "(other)",
				parent: index,
				size: remainder,
				kind: "other",
				depth: node.depth + 1,
				partial: false,
			});
		}
	});
	return out;
}

export interface Capacity {
	readonly totalBytes: number;
	readonly freeBytes: number;
	readonly usedBytes: number;
}

/** Parses `df -kP <root>` defensively: last data line, KiB columns. */
export function parseDfOutput(text: string): Capacity | undefined {
	const lines = text.trim().split("\n").filter(Boolean);
	for (let i = lines.length - 1; i >= 0; i--) {
		const fields = lines[i]!.trim().split(/\s+/);
		// Filesystem 1024-blocks Used Available Capacity Mounted-on
		if (fields.length < 6) continue;
		const total = Number(fields[1]);
		const used = Number(fields[2]);
		const free = Number(fields[3]);
		if ([total, used, free].every((n) => Number.isFinite(n) && n >= 0) && total > 0) {
			return { totalBytes: total * 1024, usedBytes: used * 1024, freeBytes: free * 1024 };
		}
	}
	return undefined;
}

/**
 * Parses the Windows capacity probe's `<usedBytes> <freeBytes>` reply
 * (PowerShell `Get-PSDrive`). Total is used + free; on a quota-limited drive
 * that is the quota the account sees, not necessarily the volume size.
 */
export function parseWindowsCapacity(text: string): Capacity | undefined {
	const match = /^\s*(\d+)\s+(\d+)\s*$/.exec(text);
	if (!match) return undefined;
	const usedBytes = Number(match[1]);
	const freeBytes = Number(match[2]);
	if (!Number.isSafeInteger(usedBytes) || !Number.isSafeInteger(freeBytes)) return undefined;
	const totalBytes = usedBytes + freeBytes;
	if (!Number.isSafeInteger(totalBytes) || totalBytes <= 0) return undefined;
	return { totalBytes, usedBytes, freeBytes };
}

/**
 * The drive letter of a Windows path (`C:\…`, `C:/…`, `\\?\C:\…`), upper-cased,
 * or `undefined` for UNC and other paths a drive probe cannot answer for.
 * Only this single validated letter is ever interpolated into the probe.
 */
export function windowsDriveLetter(path: string): string | undefined {
	const match = /^(?:\\\\\?\\)?([A-Za-z]):[\\/]/.exec(path);
	return match ? match[1]!.toUpperCase() : undefined;
}

export { type GitignoreRule, gitignoreIgnored, parseGitignore } from "./gitignore.ts";

/** A tree node rebuilt from flat wire nodes, for the sunburst and lists. */
export interface TreeNode {
	readonly name: string;
	readonly path: string;
	readonly size: number;
	readonly kind: NodeKind;
	readonly depth: number;
	readonly partial: boolean;
	readonly children: TreeNode[];
}

export function flatToTree(nodes: readonly FlatNode[]): TreeNode | undefined {
	if (nodes.length === 0) return undefined;
	const built: TreeNode[] = nodes.map((node) => ({
		name: node.name,
		path: node.path,
		size: node.size,
		kind: node.kind,
		depth: node.depth,
		partial: node.partial,
		children: [],
	}));
	const retained = new Set([0]);
	for (let index = 1; index < nodes.length; index++) {
		const node = nodes[index]!;
		if (retained.has(node.parent) && nodes[node.parent]!.depth + 1 === node.depth) {
			built[node.parent]!.children.push(built[index]!);
			retained.add(index);
		}
	}
	for (const node of built) node.children.sort((a, b) => b.size - a.size);
	return built[0];
}

/** Largest entries below the root, for lists and agent summaries. */
export function largestEntries(nodes: readonly FlatNode[], limit = 15): FlatNode[] {
	return nodes
		.filter((node) => node.depth > 0 && node.kind !== "other")
		.sort((a, b) => b.size - a.size)
		.slice(0, limit);
}

/** Human-readable bytes (daisy's `formatBytes`, binary units). */
export function formatBytes(bytes: number): string {
	if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
	const units = ["B", "KiB", "MiB", "GiB", "TiB", "PiB"];
	const i = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
	const value = bytes / 1024 ** i;
	return `${value >= 100 ? Math.round(value) : value.toFixed(1)} ${units[i]}`;
}

/** Clamps a requested depth to the supported range. */
export function clampDepth(depth: number | undefined): number {
	if (depth === undefined || !Number.isFinite(depth)) return DEFAULT_DEPTH;
	return Math.min(MAX_DEPTH, Math.max(1, Math.floor(depth)));
}

/** Retains matching nodes of a parent-first tree, dropping a subtree with its parent. */
export function retainFlatSubtree(
	nodes: readonly FlatNode[],
	keep: (node: FlatNode, index: number) => boolean,
): FlatNode[] {
	const remap = new Map<number, number>();
	const out: FlatNode[] = [];
	nodes.forEach((node, index) => {
		if (!keep(node, index)) return;
		const root = index === 0 && node.depth === 0 && node.parent === -1;
		const parent = root ? -1 : remap.get(node.parent);
		if (parent === undefined || (!root && nodes[node.parent]!.depth + 1 !== node.depth)) return;
		remap.set(index, out.length);
		out.push({ ...node, parent });
	});
	return out;
}

/** Caps retained nodes, keeping the largest without orphaning descendants. */
export function capFlatNodes(nodes: readonly FlatNode[], limit = MAX_NODES): FlatNode[] {
	if (limit <= 0) return [];
	if (nodes.length <= limit) return retainFlatSubtree(nodes, () => true);
	const ranked = nodes
		.map((node, index) => ({ node, index }))
		.slice(1)
		.sort((a, b) => b.node.size - a.node.size || a.node.depth - b.node.depth)
		.slice(0, limit - 1);
	const keep = new Set(ranked.map((entry) => entry.index));
	return retainFlatSubtree(nodes, (_node, index) => index === 0 || keep.has(index));
}

/**
 * One segment as the pane and the agent tools both describe it. The segment id is
 * the node's path within its scan snapshot, so a person and an agent referring to
 * the same snapshot (`scanId`) always mean the same segment by the same id.
 */
export interface SegmentInfo {
	readonly id: string;
	readonly path: string;
	readonly name: string;
	readonly kind: NodeKind;
	readonly depth: number;
	readonly sizeBytes: number;
	readonly sizeLabel: string;
	/** Share of the scanned root, 0–100, one decimal. */
	readonly shareRootPercent: number;
	/** Share of the parent segment, 0–100, one decimal (100 at the root). */
	readonly shareParentPercent: number;
	readonly childrenCount: number;
	readonly partial: boolean;
	/** Size change against the previous snapshot of the same root, when known. */
	readonly deltaBytes?: number | undefined;
}

const percent = (part: number, whole: number) =>
	whole > 0 ? Math.round(Math.min(1, Math.max(0, part / whole)) * 1000) / 10 : 0;

/** Builds segment descriptions for every node, keyed by path. */
export function segmentInfos(
	nodes: readonly FlatNode[],
	previous?: ReadonlyMap<string, number> | undefined,
): Map<string, SegmentInfo> {
	const root = nodes.find((node) => node.depth === 0);
	const total = root?.size ?? 0;
	const childrenCount = new Map<number, number>();
	for (const node of nodes) {
		if (node.parent >= 0) childrenCount.set(node.parent, (childrenCount.get(node.parent) ?? 0) + 1);
	}
	const out = new Map<string, SegmentInfo>();
	nodes.forEach((node, index) => {
		const parent = node.parent >= 0 ? nodes[node.parent] : undefined;
		const before = previous?.get(node.path);
		out.set(node.path, {
			id: node.path,
			path: node.path,
			name: node.name,
			kind: node.kind,
			depth: node.depth,
			sizeBytes: node.size,
			sizeLabel: formatBytes(node.size),
			shareRootPercent: percent(node.size, total),
			shareParentPercent: parent ? percent(node.size, parent.size) : 100,
			childrenCount: childrenCount.get(index) ?? 0,
			partial: node.partial,
			...(before !== undefined && before !== node.size ? { deltaBytes: node.size - before } : {}),
		});
	});
	return out;
}

export type SegmentSort = "size" | "name" | "path" | "delta";

export interface SegmentQuery {
	/** Only direct children of this segment path. */
	readonly parentPath?: string | undefined;
	/** Case-insensitive substring match on path or name. */
	readonly query?: string | undefined;
	readonly sort?: SegmentSort | undefined;
	readonly offset?: number | undefined;
	readonly limit?: number | undefined;
	/** Include the root segment itself (default false: segments below the root). */
	readonly includeRoot?: boolean | undefined;
}

export interface SegmentPage {
	readonly total: number;
	readonly offset: number;
	readonly segments: SegmentInfo[];
}

export const MAX_SEGMENT_PAGE = 200;

/** Lists segments of a snapshot with the same ids/sizes the pane draws. */
export function listSegments(
	nodes: readonly FlatNode[],
	query: SegmentQuery = {},
	previous?: ReadonlyMap<string, number> | undefined,
): SegmentPage {
	const infos = segmentInfos(nodes, previous);
	const parentIndex =
		query.parentPath === undefined ? undefined : nodes.findIndex((node) => node.path === query.parentPath);
	const needle = query.query?.trim().toLowerCase();
	let rows = nodes
		.map((node, index) => ({ node, index, info: infos.get(node.path)! }))
		.filter(({ node }) => query.includeRoot || node.depth > 0)
		.filter(({ node }) => parentIndex === undefined || node.parent === parentIndex)
		.filter(
			({ node }) => !needle || node.path.toLowerCase().includes(needle) || node.name.toLowerCase().includes(needle),
		);
	const sort = query.sort ?? "size";
	rows = rows.sort((a, b) => {
		if (sort === "name") return a.node.name.localeCompare(b.node.name) || b.node.size - a.node.size;
		if (sort === "path") return a.node.path.localeCompare(b.node.path);
		if (sort === "delta")
			return Math.abs(b.info.deltaBytes ?? 0) - Math.abs(a.info.deltaBytes ?? 0) || b.node.size - a.node.size;
		return b.node.size - a.node.size || a.node.path.localeCompare(b.node.path);
	});
	const offset = Math.max(0, Math.floor(query.offset ?? 0));
	const limit = Math.min(MAX_SEGMENT_PAGE, Math.max(1, Math.floor(query.limit ?? 50)));
	return {
		total: rows.length,
		offset,
		segments: rows.slice(offset, offset + limit).map((row) => row.info),
	};
}

export interface SegmentDetail {
	readonly segment: SegmentInfo;
	readonly parent?: SegmentInfo | undefined;
	/** Direct children, largest first (bounded). */
	readonly children: SegmentInfo[];
	/** Largest descendants at any depth, excluding the segment itself (bounded). */
	readonly largestDescendants: SegmentInfo[];
}

/** Describes one segment by id/path, with children and largest descendants. */
export function segmentDetail(
	nodes: readonly FlatNode[],
	idOrPath: string,
	previous?: ReadonlyMap<string, number> | undefined,
	limit = 25,
): SegmentDetail | undefined {
	const index = nodes.findIndex((node) => node.path === idOrPath);
	if (index < 0) return undefined;
	const infos = segmentInfos(nodes, previous);
	const node = nodes[index]!;
	const bounded = Math.min(MAX_SEGMENT_PAGE, Math.max(1, Math.floor(limit)));
	const children = nodes
		.filter((child) => child.parent === index)
		.sort((a, b) => b.size - a.size)
		.slice(0, bounded)
		.map((child) => infos.get(child.path)!);
	const largestDescendants = nodes
		.filter((_child, childIndex) => isDescendant(nodes, childIndex, index))
		.sort((a, b) => b.size - a.size)
		.slice(0, bounded)
		.map((child) => infos.get(child.path)!);
	const parentPath = node.parent >= 0 && node.parent < index ? nodes[node.parent]?.path : undefined;
	const parent = parentPath === undefined ? undefined : infos.get(parentPath);
	return {
		segment: infos.get(node.path)!,
		...(parent ? { parent } : {}),
		children,
		largestDescendants,
	};
}

function isDescendant(nodes: readonly FlatNode[], index: number, ancestorIndex: number): boolean {
	while (index > ancestorIndex) {
		const parent = nodes[index]!.parent;
		if (parent < 0 || parent >= index) return false;
		if (parent === ancestorIndex) return true;
		index = parent;
	}
	return false;
}

export interface SnapshotDiff {
	/** Paths whose size changed, appeared or vanished, largest change first (bounded). */
	readonly changed: { readonly path: string; readonly deltaBytes: number }[];
	readonly changedCount: number;
	readonly totalDeltaBytes: number;
}

/** Compares two snapshots of the same root by segment path. */
export function diffSnapshots(previous: readonly FlatNode[], next: readonly FlatNode[], limit = 200): SnapshotDiff {
	const before = new Map(previous.map((node) => [node.path, node.size]));
	const after = new Map(next.map((node) => [node.path, node.size]));
	const changed: { path: string; deltaBytes: number }[] = [];
	for (const [path, size] of after) {
		const delta = size - (before.get(path) ?? 0);
		if (delta !== 0) changed.push({ path, deltaBytes: delta });
	}
	for (const [path, size] of before) {
		if (!after.has(path) && size !== 0) changed.push({ path, deltaBytes: -size });
	}
	changed.sort((a, b) => Math.abs(b.deltaBytes) - Math.abs(a.deltaBytes));
	const prevTotal = previous.find((node) => node.depth === 0)?.size ?? 0;
	const nextTotal = next.find((node) => node.depth === 0)?.size ?? 0;
	return {
		changed: changed.slice(0, Math.max(0, Math.floor(limit))),
		changedCount: changed.length,
		totalDeltaBytes: nextTotal - prevTotal,
	};
}

/** Previous sizes by path, for delta annotation of the next snapshot. */
export function sizesByPath(nodes: readonly FlatNode[]): Map<string, number> {
	return new Map(nodes.map((node) => [node.path, node.size]));
}
