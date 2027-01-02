import {
	Document,
	isAlias,
	isMap,
	isPair,
	isScalar,
	isSeq,
	LineCounter,
	parseAllDocuments,
	Scalar,
	type YAMLMap,
} from "yaml";

export const MINDMAP_LAYOUTS = ["horizontal-tree", "vertical-tree", "radial", "force-directed"] as const;
export type MindmapLayout = (typeof MINDMAP_LAYOUTS)[number];

export type MindmapSide = "left" | "right";

export interface MindmapPosition {
	readonly x: number;
	readonly y: number;
}

type SourceQuote = "QUOTE_SINGLE" | "QUOTE_DOUBLE";

function sourceQuote(node: unknown): SourceQuote | undefined {
	return isScalar(node) && (node.type === "QUOTE_SINGLE" || node.type === "QUOTE_DOUBLE") ? node.type : undefined;
}

function quoted(value: string, style?: SourceQuote): string | Scalar<string> {
	if (!style) return value;
	const scalar = new Scalar(value);
	scalar.type = style;
	return scalar;
}

export interface MindmapNode {
	readonly textQuote?: SourceQuote | undefined;
	readonly id: string;
	readonly text: string;
	readonly children: readonly MindmapNode[];
	readonly side?: MindmapSide | undefined;
	readonly collapsed?: boolean | undefined;
	readonly image?: string | undefined;
	readonly position?: MindmapPosition | undefined;
	readonly textKey?: "text" | "title" | undefined;
	readonly explicitEmptyChildren?: boolean | undefined;
	/** ID declared in source or explicitly assigned to this node. */
	readonly sourceExplicitId?: true | undefined;
	readonly instanceToken?: symbol | undefined;
}

export interface MindmapLink {
	readonly labelQuote?: SourceQuote | undefined;
	readonly from: string;
	readonly to: string;
	readonly label?: string | undefined;
}

export interface MindmapSourceFormat {
	readonly dialect: "document" | "shorthand";
	readonly textKey: "text" | "title";
	readonly bom: boolean;
	readonly lineEnding: "\n" | "\r\n";
	readonly explicitIds: boolean;
	/** At least one node lacked an explicit source ID. */
	readonly hasImplicitIds?: boolean | undefined;
	readonly hasVersion?: boolean | undefined;
	readonly hasLayout?: boolean | undefined;
	readonly hasEmptyLinks?: boolean | undefined;
	readonly docStart?: boolean | undefined;
	readonly docEnd?: boolean | undefined;
}

export interface MindmapDocument {
	readonly version: 1;
	readonly layout: MindmapLayout;
	readonly root: MindmapNode;
	readonly links: readonly MindmapLink[];
	readonly format?: MindmapSourceFormat | undefined;
	readonly reservedIds?: ReadonlySet<string> | undefined;
}

export interface MindmapDiagnostic {
	readonly severity: "error";
	readonly message: string;
	readonly line?: number | undefined;
	readonly column?: number | undefined;
	readonly path?: string | undefined;
}

export type MindmapParseResult =
	| {
			readonly ok: true;
			readonly document: MindmapDocument;
	  }
	| {
			readonly ok: false;
			readonly diagnostics: readonly MindmapDiagnostic[];
	  };

export const MINDMAP_MAX_BYTES = 2 * 1024 * 1024;
export const MINDMAP_MAX_NODES = 2000;
export const MINDMAP_MAX_LINKS = 2000;
export const MINDMAP_MAX_DEPTH = 64;
export const MINDMAP_MAX_ID_LENGTH = 256;
export const MINDMAP_MAX_COORD = 100_000;
const MAX_AST_VISITS = 500_000;

const DOCUMENT_KEYS = new Set(["version", "layout", "root", "links"]);
const SHORTHAND_ROOT_KEYS = new Set([
	"version",
	"layout",
	"links",
	"id",
	"text",
	"title",
	"children",
	"position",
	"image",
	"collapsed",
	"side",
]);
const NODE_KEYS = new Set(["id", "text", "title", "children", "position", "image", "collapsed", "side"]);
const POSITION_KEYS = new Set(["x", "y"]);
const LINK_KEYS = new Set(["from", "to", "label"]);

/** True when `nameOrPath` ends with `.myaml`, `.mindmap.yaml` or `.mindmap.yml` (case-insensitive) with a non-empty stem. */
export function isMindmapPath(nameOrPath: string): boolean {
	const trimmed = nameOrPath.trim();
	if (!trimmed) return false;
	const slash = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
	const base = slash >= 0 ? trimmed.slice(slash + 1) : trimmed;
	const lower = base.toLowerCase();
	if (lower.endsWith(".myaml")) return base.length > ".myaml".length;
	if (lower.endsWith(".mindmap.yaml")) {
		return base.length > ".mindmap.yaml".length;
	}
	if (lower.endsWith(".mindmap.yml")) {
		return base.length > ".mindmap.yml".length;
	}
	return false;
}

function posOf(
	lineCounter: LineCounter,
	offset: number | undefined,
): { readonly line?: number; readonly column?: number } {
	if (offset === undefined || offset < 0) return {};
	try {
		const pos = lineCounter.linePos(offset);
		return { line: pos.line, column: pos.col };
	} catch {
		return {};
	}
}

function nodeOffset(astNode: unknown): number | undefined {
	if (astNode && typeof astNode === "object" && "range" in astNode) {
		const range = (astNode as { range?: readonly [number, number, number?] | null }).range;
		if (Array.isArray(range) && typeof range[0] === "number") {
			return range[0];
		}
	}
	return undefined;
}

function mapEntryAst(map: YAMLMap, key: string): { keyNode: unknown; valueNode: unknown } | undefined {
	for (const pair of map.items) {
		if (isScalar(pair.key) && String(pair.key.value) === key) {
			return { keyNode: pair.key, valueNode: pair.value };
		}
	}
	return undefined;
}

function isLayout(value: unknown): value is MindmapLayout {
	return typeof value === "string" && (MINDMAP_LAYOUTS as readonly string[]).includes(value);
}

/**
 * Iteratively collect all explicitly declared node IDs across the entire node tree
 * without a recursion depth cutoff.
 */
function collectExplicitIds(rootAst: unknown, out: Set<string>): void {
	const stack: unknown[] = [rootAst];
	const visited = new Set<object>();
	let visits = 0;

	while (stack.length > 0 && visits < MAX_AST_VISITS) {
		const current = stack.pop();
		if (!current || typeof current !== "object" || !isMap(current)) continue;
		if (visited.has(current)) continue;
		visited.add(current);
		visits += 1;

		const idEntry = mapEntryAst(current, "id");
		if (idEntry && isScalar(idEntry.valueNode) && typeof idEntry.valueNode.value === "string") {
			if (idEntry.valueNode.value.length > 0) {
				out.add(idEntry.valueNode.value);
			}
		}
		const childrenEntry = mapEntryAst(current, "children");
		if (childrenEntry && isSeq(childrenEntry.valueNode)) {
			for (let i = childrenEntry.valueNode.items.length - 1; i >= 0; i -= 1) {
				stack.push(childrenEntry.valueNode.items[i]);
			}
		}
	}
}

/**
 * Iteratively inspect EVERY reachable YAML AST structure (`#` comments, `&` anchors,
 * `*` aliases, explicit `!tags`) regardless of nesting depth. Surfacing diagnostics keeps
 * those files safely read-only with raw source access instead of silently stripping metadata.
 */
function collectLossyYamlAstDiagnostics(
	rootAst: unknown,
	lineCounter: LineCounter,
	diagnostics: MindmapDiagnostic[],
): void {
	const stack: unknown[] = [rootAst];
	const visited = new Set<object>();
	let visits = 0;

	while (stack.length > 0) {
		const astNode = stack.pop();
		if (!astNode || typeof astNode !== "object") continue;
		if (visited.has(astNode)) continue;
		visited.add(astNode);

		visits += 1;
		if (visits > MAX_AST_VISITS) {
			diagnostics.push({
				severity: "error",
				message: `YAML document exceeds the ${MAX_AST_VISITS}-node AST complexity limit; edit in Files.`,
				...posOf(lineCounter, nodeOffset(astNode)),
			});
			return;
		}

		const meta = astNode as {
			commentBefore?: string | null;
			comment?: string | null;
			anchor?: string | null;
			tag?: string | null;
		};
		const offset = nodeOffset(astNode);

		if (meta.commentBefore != null || meta.comment != null) {
			diagnostics.push({
				severity: "error",
				message: "YAML comments cannot be preserved when saving a mind map; edit in Files.",
				...posOf(lineCounter, offset),
			});
		}
		if (typeof meta.anchor === "string" && meta.anchor.length > 0) {
			diagnostics.push({
				severity: "error",
				message: `YAML anchor "&${meta.anchor}" cannot be preserved when saving a mind map; edit in Files.`,
				...posOf(lineCounter, offset),
			});
		}
		if (isAlias(astNode)) {
			diagnostics.push({
				severity: "error",
				message: `YAML alias "*${astNode.source}" cannot be preserved when saving a mind map; edit in Files.`,
				...posOf(lineCounter, offset),
			});
			continue;
		}
		if (typeof meta.tag === "string" && meta.tag.length > 0) {
			diagnostics.push({
				severity: "error",
				message: `Explicit YAML tag "${meta.tag}" cannot be preserved when saving a mind map; edit in Files.`,
				...posOf(lineCounter, offset),
			});
		}

		if (isPair(astNode)) {
			stack.push(astNode.value);
			stack.push(astNode.key);
			continue;
		}
		if (isMap(astNode) || isSeq(astNode)) {
			for (let i = astNode.items.length - 1; i >= 0; i -= 1) {
				stack.push(astNode.items[i]);
			}
		}
	}
}

function hasOuterWhitespace(value: string): boolean {
	return value.trim() !== value;
}

/**
 * Normalize any finite decimal or scientific-notation literal (`1`, `.5`, `1e3`, `0.0000001`, `-24.50`)
 * into canonical `sign + significantDigits + "e" + exponent` without floating-point rounding.
 */
function canonicalDecimalValue(raw: string): string | null {
	const trimmed = raw.trim();
	const m = /^([+-])?(?:(\d+)(?:\.(\d*))?|\.(\d+))(?:[eE]([+-]?\d+))?$/.exec(trimmed);
	if (!m) return null;
	const sign = m[1] === "-" ? "-" : "+";
	const intPart = m[2] ?? "";
	const fracPart = m[3] ?? m[4] ?? "";
	const expOffset = m[5] !== undefined ? Number.parseInt(m[5], 10) : 0;
	if (!Number.isSafeInteger(expOffset)) return null;

	const combined = `${intPart}${fracPart}`;
	const firstNonZero = combined.search(/[1-9]/);
	if (firstNonZero < 0) return "0";

	let lastNonZero = combined.length - 1;
	while (lastNonZero > firstNonZero && combined[lastNonZero] === "0") {
		lastNonZero -= 1;
	}
	const sigDigits = combined.slice(firstNonZero, lastNonZero + 1);
	const normalizedExp = intPart.length - firstNonZero - 1 + expOffset;
	return `${sign}${sigDigits}e${normalizedExp}`;
}

function hasNumericPrecisionLoss(astScalar: unknown, value: number): boolean {
	if (!Number.isFinite(value)) return true;
	if (!astScalar || typeof astScalar !== "object" || !("source" in astScalar)) {
		return Number.isInteger(value) && !Number.isSafeInteger(value);
	}
	const rawSource = (astScalar as { source?: unknown }).source;
	if (typeof rawSource !== "string" || !rawSource.trim()) return false;
	const normSource = canonicalDecimalValue(rawSource);
	const normValue = canonicalDecimalValue(String(value));
	if (!normSource || !normValue) {
		return true;
	}
	return normSource !== normValue;
}

/**
 * Parse a `.mindmap.yaml` / `.mindmap.yml` document.
 *
 * Accepts both:
 * 1. Canonical document envelopes (`version: 1`, `layout`, `root`, `links`) with `root.id: "root"` and `text`
 * 2. Shorthand root-node files (`title`/`text`, `children`, optional `version`, `layout` & `links`)
 *
 * Malformed YAML, non-mindmap mappings, lossy YAML features (comments, directives, anchors/aliases,
 * explicit tags, warnings), padded IDs, root ID collisions, undeclared or self-referential cross-links,
 * and inputs whose serialized YAML exceeds 2 MiB produce structured diagnostics instead of crashing or
 * silently altering source properties.
 */
export function parseMindmapYaml(rawText: string): MindmapParseResult {
	const bom = rawText.startsWith("\uFEFF");
	const lineEnding: "\n" | "\r\n" = rawText.includes("\r\n") ? "\r\n" : "\n";
	const source = bom ? rawText.slice(1) : rawText;

	const byteLength = new TextEncoder().encode(rawText).byteLength;
	if (byteLength > MINDMAP_MAX_BYTES) {
		return {
			ok: false,
			diagnostics: [
				{
					severity: "error",
					message: `Mind map exceeds the 2 MiB size limit (${byteLength} bytes).`,
				},
			],
		};
	}

	if (!source.trim()) {
		return {
			ok: false,
			diagnostics: [
				{
					severity: "error",
					message: "Mind map YAML file is empty.",
					line: 1,
					column: 1,
				},
			],
		};
	}

	const lineCounter = new LineCounter();
	const allDocs = parseAllDocuments(source, {
		lineCounter,
		uniqueKeys: true,
		prettyErrors: false,
	});

	if (allDocs.length !== 1) {
		return {
			ok: false,
			diagnostics: [
				{
					severity: "error",
					message: "Multiple YAML documents in a single mind map file are not supported.",
					line: 1,
					column: 1,
				},
			],
		};
	}

	const yamlDoc = allDocs[0]!;
	const diagnostics: MindmapDiagnostic[] = [];

	for (const err of yamlDoc.errors) {
		const firstPos = err.linePos?.[0] ?? (Array.isArray(err.pos) ? posOf(lineCounter, err.pos[0]) : undefined);
		const line = firstPos && "line" in firstPos ? firstPos.line : undefined;
		const column =
			firstPos && "col" in firstPos ? firstPos.col : firstPos && "column" in firstPos ? firstPos.column : undefined;
		diagnostics.push({
			severity: "error",
			message: err.message.split("\n")[0]?.trim() || "YAML syntax error.",
			...(line !== undefined ? { line } : {}),
			...(column !== undefined ? { column } : {}),
		});
	}

	for (const warn of yamlDoc.warnings) {
		const firstPos = warn.linePos?.[0] ?? (Array.isArray(warn.pos) ? posOf(lineCounter, warn.pos[0]) : undefined);
		const line = firstPos && "line" in firstPos ? firstPos.line : undefined;
		const column =
			firstPos && "col" in firstPos ? firstPos.col : firstPos && "column" in firstPos ? firstPos.column : undefined;
		diagnostics.push({
			severity: "error",
			message: warn.message.split("\n")[0]?.trim() || "YAML warning.",
			...(line !== undefined ? { line } : {}),
			...(column !== undefined ? { column } : {}),
		});
	}

	if (diagnostics.length > 0) {
		return { ok: false, diagnostics };
	}

	const contentStart = nodeOffset(yamlDoc.contents) ?? source.length;
	const preContentHeader = source.slice(0, contentStart);
	const hasExplicitDirectiveLine = /^[ \t]*%(?:YAML|TAG)\b/m.test(preContentHeader);
	const hasCustomTagDirective = Object.entries(yamlDoc.directives.tags).some(([handle, prefix]) =>
		handle === "!" ? prefix !== "!" : handle === "!!" ? prefix !== "tag:yaml.org,2002:" : true,
	);
	if (hasExplicitDirectiveLine || yamlDoc.directives.yaml.explicit === true || hasCustomTagDirective) {
		diagnostics.push({
			severity: "error",
			message: "YAML directives (%YAML / %TAG) cannot be preserved when saving a mind map; edit in Files.",
			line: 1,
			column: 1,
		});
	}
	if (yamlDoc.commentBefore != null || yamlDoc.comment != null) {
		diagnostics.push({
			severity: "error",
			message: "YAML comments cannot be preserved when saving a mind map; edit in Files.",
			line: 1,
			column: 1,
		});
	}

	collectLossyYamlAstDiagnostics(yamlDoc.contents, lineCounter, diagnostics);
	if (diagnostics.length > 0) {
		return { ok: false, diagnostics };
	}

	const contents = yamlDoc.contents;
	if (!isMap(contents)) {
		return {
			ok: false,
			diagnostics: [
				{
					severity: "error",
					message: "Unsupported YAML root: expected a mapping with 'root' or 'title'/'text'.",
					...posOf(lineCounter, nodeOffset(contents) ?? 0),
				},
			],
		};
	}

	const hasRootKey = mapEntryAst(contents, "root") !== undefined;
	const hasTitleOrText = mapEntryAst(contents, "text") !== undefined || mapEntryAst(contents, "title") !== undefined;

	if (!hasRootKey && !hasTitleOrText) {
		return {
			ok: false,
			diagnostics: [
				{
					severity: "error",
					message: "Unsupported YAML structure: expected a mind map 'root' node or top-level 'title'/'text'.",
					...posOf(lineCounter, nodeOffset(contents) ?? 0),
				},
			],
		};
	}

	const dialect: "document" | "shorthand" = hasRootKey ? "document" : "shorthand";
	const allowedRootKeys = dialect === "document" ? DOCUMENT_KEYS : SHORTHAND_ROOT_KEYS;

	for (const pair of contents.items) {
		const keyStr = isScalar(pair.key) ? String(pair.key.value) : "";
		if (!keyStr || !allowedRootKeys.has(keyStr)) {
			diagnostics.push({
				severity: "error",
				message: `Unsupported top-level property "${keyStr || String(pair.key)}".`,
				path: keyStr || undefined,
				...posOf(lineCounter, nodeOffset(pair.key)),
			});
		}
	}

	let layout: MindmapLayout = "horizontal-tree";
	const versionEntry = mapEntryAst(contents, "version");
	const hasVersion = versionEntry !== undefined;
	if (versionEntry !== undefined) {
		const rawVersion = isScalar(versionEntry.valueNode) ? versionEntry.valueNode.value : undefined;
		const rawVersionSource =
			versionEntry.valueNode && typeof versionEntry.valueNode === "object" && "source" in versionEntry.valueNode
				? String((versionEntry.valueNode as { source?: unknown }).source ?? "").trim()
				: "1";
		if (
			rawVersion !== 1 ||
			hasNumericPrecisionLoss(versionEntry.valueNode, 1) ||
			!/^[+-]?0*1$/.test(rawVersionSource)
		) {
			diagnostics.push({
				severity: "error",
				message: `Unsupported mind map version "${rawVersionSource || String(rawVersion)}": expected integer 1.`,
				path: "version",
				...posOf(lineCounter, nodeOffset(versionEntry.valueNode)),
			});
		}
	}

	const layoutEntry = mapEntryAst(contents, "layout");
	const hasLayout = layoutEntry !== undefined;
	if (layoutEntry !== undefined) {
		const rawLayout = isScalar(layoutEntry.valueNode) ? layoutEntry.valueNode.value : undefined;
		if (!isLayout(rawLayout)) {
			diagnostics.push({
				severity: "error",
				message: `Unsupported layout "${String(rawLayout)}": expected one of ${MINDMAP_LAYOUTS.join(", ")}.`,
				path: "layout",
				...posOf(lineCounter, nodeOffset(layoutEntry.valueNode)),
			});
		} else {
			layout = rawLayout;
		}
	}

	const rootAst = dialect === "document" ? mapEntryAst(contents, "root")?.valueNode : contents;
	if (!isMap(rootAst)) {
		diagnostics.push({
			severity: "error",
			message: "Property 'root' must be a YAML mapping.",
			path: "root",
			...posOf(lineCounter, nodeOffset(rootAst)),
		});
		return { ok: false, diagnostics };
	}

	const reservedIds = new Set<string>();
	collectExplicitIds(rootAst, reservedIds);

	const seenIds = new Set<string>();
	// Cross-references may target only explicitly declared node IDs (plus implicit `root` on the root node).
	const declaredLinkableIds = new Set<string>();
	let nodeCount = 0;
	let rootUsedTitle = false;
	let explicitIdCount = 0;

	function allocateFallbackId(preferred: string): string {
		if (!reservedIds.has(preferred) && !seenIds.has(preferred)) {
			seenIds.add(preferred);
			return preferred;
		}
		let suffix = 2;
		while (reservedIds.has(`${preferred}-${suffix}`) || seenIds.has(`${preferred}-${suffix}`)) {
			suffix += 1;
		}
		const chosen = `${preferred}-${suffix}`;
		seenIds.add(chosen);
		return chosen;
	}

	function parseNode(
		nodeMap: YAMLMap,
		pathLabel: string,
		idHint: string,
		depth: number,
		isRoot: boolean,
	): MindmapNode {
		nodeCount += 1;
		if (nodeCount > MINDMAP_MAX_NODES) {
			diagnostics.push({
				severity: "error",
				message: `Mind map exceeds the ${MINDMAP_MAX_NODES}-node limit.`,
				path: pathLabel,
				...posOf(lineCounter, nodeOffset(nodeMap)),
			});
			return { id: allocateFallbackId(idHint), text: "", children: [] };
		}
		if (depth > MINDMAP_MAX_DEPTH) {
			diagnostics.push({
				severity: "error",
				message: `Mind map exceeds the maximum nesting depth (${MINDMAP_MAX_DEPTH}).`,
				path: pathLabel,
				...posOf(lineCounter, nodeOffset(nodeMap)),
			});
			return { id: allocateFallbackId(idHint), text: "", children: [] };
		}

		if (!(isRoot && dialect === "shorthand")) {
			for (const pair of nodeMap.items) {
				const keyStr = isScalar(pair.key) ? String(pair.key.value) : "";
				if (!keyStr || !NODE_KEYS.has(keyStr)) {
					diagnostics.push({
						severity: "error",
						message: `Unsupported node property "${keyStr || String(pair.key)}" at ${pathLabel}.`,
						path: `${pathLabel}.${keyStr}`,
						...posOf(lineCounter, nodeOffset(pair.key)),
					});
				}
			}
		}

		let id: string;
		const idEntry = mapEntryAst(nodeMap, "id");
		if (idEntry !== undefined) {
			const rawId = isScalar(idEntry.valueNode) ? idEntry.valueNode.value : undefined;
			if (typeof rawId !== "string" || rawId.length === 0 || !rawId.trim()) {
				diagnostics.push({
					severity: "error",
					message: `Node id at ${pathLabel} must be a non-empty string.`,
					path: `${pathLabel}.id`,
					...posOf(lineCounter, nodeOffset(idEntry.valueNode)),
				});
				id = allocateFallbackId(idHint);
			} else if (hasOuterWhitespace(rawId)) {
				diagnostics.push({
					severity: "error",
					message: `Node id "${rawId}" at ${pathLabel} must not have leading or trailing whitespace.`,
					path: `${pathLabel}.id`,
					...posOf(lineCounter, nodeOffset(idEntry.valueNode)),
				});
				id = allocateFallbackId(idHint);
			} else if (rawId.length > MINDMAP_MAX_ID_LENGTH) {
				diagnostics.push({
					severity: "error",
					message: `Node id at ${pathLabel} exceeds ${MINDMAP_MAX_ID_LENGTH} characters.`,
					path: `${pathLabel}.id`,
					...posOf(lineCounter, nodeOffset(idEntry.valueNode)),
				});
				id = allocateFallbackId(idHint);
			} else {
				if (isRoot && dialect === "document" && rawId !== "root") {
					diagnostics.push({
						severity: "error",
						message: `Canonical mind map root id must be "root" (got "${rawId}").`,
						path: `${pathLabel}.id`,
						...posOf(lineCounter, nodeOffset(idEntry.valueNode)),
					});
				}
				if (seenIds.has(rawId)) {
					diagnostics.push({
						severity: "error",
						message: `Duplicate node id "${rawId}" at ${pathLabel}.`,
						path: `${pathLabel}.id`,
						...posOf(lineCounter, nodeOffset(idEntry.valueNode)),
					});
					id = allocateFallbackId(idHint);
				} else {
					seenIds.add(rawId);
					declaredLinkableIds.add(rawId);
					explicitIdCount += 1;
					id = rawId;
				}
			}
		} else if (isRoot) {
			// Always reserve `"root"` for an undeclared root node so no child can claim `"root"` and collide.
			seenIds.add("root");
			declaredLinkableIds.add("root");
			id = "root";
		} else {
			id = allocateFallbackId(idHint);
		}

		const textEntry = mapEntryAst(nodeMap, "text");
		const titleEntry = mapEntryAst(nodeMap, "title");
		let text = "";
		let nodeTextKey: "text" | "title" | undefined;
		if (textEntry !== undefined && titleEntry !== undefined) {
			diagnostics.push({
				severity: "error",
				message: `Node at ${pathLabel} cannot define both 'text' and 'title'; keep one field or edit in Files.`,
				path: pathLabel,
				...posOf(lineCounter, nodeOffset(titleEntry.keyNode)),
			});
		} else if (textEntry !== undefined) {
			const raw = isScalar(textEntry.valueNode) ? textEntry.valueNode.value : undefined;
			if (typeof raw !== "string") {
				diagnostics.push({
					severity: "error",
					message: `Node 'text' at ${pathLabel} must be a string.`,
					path: `${pathLabel}.text`,
					...posOf(lineCounter, nodeOffset(textEntry.valueNode)),
				});
			} else {
				text = raw;
				nodeTextKey = "text";
			}
		} else if (titleEntry !== undefined) {
			const raw = isScalar(titleEntry.valueNode) ? titleEntry.valueNode.value : undefined;
			if (typeof raw !== "string") {
				diagnostics.push({
					severity: "error",
					message: `Node 'title' at ${pathLabel} must be a string.`,
					path: `${pathLabel}.title`,
					...posOf(lineCounter, nodeOffset(titleEntry.valueNode)),
				});
			} else {
				text = raw;
				nodeTextKey = "title";
				if (isRoot) rootUsedTitle = true;
			}
		} else {
			diagnostics.push({
				severity: "error",
				message: `Node at ${pathLabel} must include a 'text' or 'title' string.`,
				path: pathLabel,
				...posOf(lineCounter, nodeOffset(nodeMap)),
			});
		}

		let side: MindmapSide | undefined;
		const sideEntry = mapEntryAst(nodeMap, "side");
		if (sideEntry !== undefined) {
			const rawSide = isScalar(sideEntry.valueNode) ? sideEntry.valueNode.value : undefined;
			if (rawSide !== "left" && rawSide !== "right") {
				diagnostics.push({
					severity: "error",
					message: `Node 'side' at ${pathLabel} must be 'left' or 'right'.`,
					path: `${pathLabel}.side`,
					...posOf(lineCounter, nodeOffset(sideEntry.valueNode)),
				});
			} else {
				side = rawSide;
			}
		}

		let collapsed: boolean | undefined;
		const collapsedEntry = mapEntryAst(nodeMap, "collapsed");
		if (collapsedEntry !== undefined) {
			const rawCollapsed = isScalar(collapsedEntry.valueNode) ? collapsedEntry.valueNode.value : undefined;
			if (typeof rawCollapsed !== "boolean") {
				diagnostics.push({
					severity: "error",
					message: `Node 'collapsed' at ${pathLabel} must be a boolean.`,
					path: `${pathLabel}.collapsed`,
					...posOf(lineCounter, nodeOffset(collapsedEntry.valueNode)),
				});
			} else {
				collapsed = rawCollapsed;
			}
		}

		let image: string | undefined;
		const imageEntry = mapEntryAst(nodeMap, "image");
		if (imageEntry !== undefined) {
			const rawImage = isScalar(imageEntry.valueNode) ? imageEntry.valueNode.value : undefined;
			if (typeof rawImage !== "string") {
				diagnostics.push({
					severity: "error",
					message: `Node 'image' at ${pathLabel} must be a string.`,
					path: `${pathLabel}.image`,
					...posOf(lineCounter, nodeOffset(imageEntry.valueNode)),
				});
			} else {
				image = rawImage;
			}
		}

		let position: MindmapPosition | undefined;
		const positionEntry = mapEntryAst(nodeMap, "position");
		if (positionEntry !== undefined) {
			if (!isMap(positionEntry.valueNode)) {
				diagnostics.push({
					severity: "error",
					message: `Node 'position' at ${pathLabel} must be a mapping with numeric x and y.`,
					path: `${pathLabel}.position`,
					...posOf(lineCounter, nodeOffset(positionEntry.valueNode)),
				});
			} else {
				for (const pair of positionEntry.valueNode.items) {
					const k = isScalar(pair.key) ? String(pair.key.value) : "";
					if (!POSITION_KEYS.has(k)) {
						diagnostics.push({
							severity: "error",
							message: `Unsupported position property "${k}" at ${pathLabel}.position.`,
							path: `${pathLabel}.position.${k}`,
							...posOf(lineCounter, nodeOffset(pair.key)),
						});
					}
				}
				const xNode = mapEntryAst(positionEntry.valueNode, "x")?.valueNode;
				const yNode = mapEntryAst(positionEntry.valueNode, "y")?.valueNode;
				const xVal = isScalar(xNode) ? xNode.value : undefined;
				const yVal = isScalar(yNode) ? yNode.value : undefined;
				if (
					typeof xVal !== "number" ||
					!Number.isFinite(xVal) ||
					typeof yVal !== "number" ||
					!Number.isFinite(yVal)
				) {
					diagnostics.push({
						severity: "error",
						message: `Node 'position' at ${pathLabel} requires finite numeric x and y coordinates.`,
						path: `${pathLabel}.position`,
						...posOf(lineCounter, nodeOffset(positionEntry.valueNode)),
					});
				} else if (hasNumericPrecisionLoss(xNode, xVal) || hasNumericPrecisionLoss(yNode, yVal)) {
					diagnostics.push({
						severity: "error",
						message: `Node 'position' coordinates at ${pathLabel} lose numeric precision in IEEE-754; edit in Files.`,
						path: `${pathLabel}.position`,
						...posOf(lineCounter, nodeOffset(positionEntry.valueNode)),
					});
				} else if (Math.abs(xVal) > MINDMAP_MAX_COORD || Math.abs(yVal) > MINDMAP_MAX_COORD) {
					diagnostics.push({
						severity: "error",
						message: `Node 'position' coordinates at ${pathLabel} must be within ±${MINDMAP_MAX_COORD}.`,
						path: `${pathLabel}.position`,
						...posOf(lineCounter, nodeOffset(positionEntry.valueNode)),
					});
				} else {
					position = { x: xVal, y: yVal };
				}
			}
		}

		const children: MindmapNode[] = [];
		let explicitEmptyChildren = false;
		const childrenEntry = mapEntryAst(nodeMap, "children");
		if (childrenEntry !== undefined) {
			if (!isSeq(childrenEntry.valueNode)) {
				diagnostics.push({
					severity: "error",
					message: `Node 'children' at ${pathLabel} must be a YAML sequence.`,
					path: `${pathLabel}.children`,
					...posOf(lineCounter, nodeOffset(childrenEntry.valueNode)),
				});
			} else if (childrenEntry.valueNode.items.length === 0) {
				explicitEmptyChildren = true;
			} else {
				for (let index = 0; index < childrenEntry.valueNode.items.length; index += 1) {
					const childAst = childrenEntry.valueNode.items[index];
					const childPath = `${pathLabel}.children[${index}]`;
					const childHint = isRoot ? `node-${index + 1}` : `${idHint}-${index + 1}`;
					if (!isMap(childAst)) {
						diagnostics.push({
							severity: "error",
							message: `Child node at ${childPath} must be a YAML mapping.`,
							path: childPath,
							...posOf(lineCounter, nodeOffset(childAst)),
						});
						continue;
					}
					children.push(parseNode(childAst, childPath, childHint, depth + 1, false));
				}
			}
		}

		const textQuote = sourceQuote((textEntry ?? titleEntry)?.valueNode);
		return {
			id,
			text,
			children,
			...(side ? { side } : {}),
			...(collapsed !== undefined ? { collapsed } : {}),
			...(image !== undefined ? { image } : {}),
			...(position ? { position } : {}),
			...(textQuote ? { textQuote } : {}),
			...(nodeTextKey ? { textKey: nodeTextKey } : {}),
			...(explicitEmptyChildren ? { explicitEmptyChildren: true } : {}),
			...(idEntry ? { sourceExplicitId: true as const } : {}),
			instanceToken: Symbol(id),
		};
	}

	const root = parseNode(rootAst, "root", "root", 0, true);

	const links: MindmapLink[] = [];
	let hasEmptyLinks = false;
	const linksEntry = mapEntryAst(contents, "links");
	if (linksEntry !== undefined) {
		if (!isSeq(linksEntry.valueNode)) {
			diagnostics.push({
				severity: "error",
				message: "Property 'links' must be a YAML sequence.",
				path: "links",
				...posOf(lineCounter, nodeOffset(linksEntry.valueNode)),
			});
		} else if (linksEntry.valueNode.items.length > MINDMAP_MAX_LINKS) {
			diagnostics.push({
				severity: "error",
				message: `Mind map exceeds the ${MINDMAP_MAX_LINKS}-link limit.`,
				path: "links",
				...posOf(lineCounter, nodeOffset(linksEntry.valueNode)),
			});
		} else if (linksEntry.valueNode.items.length === 0) {
			hasEmptyLinks = true;
		} else {
			const seenEdges = new Set<string>();
			for (let i = 0; i < linksEntry.valueNode.items.length; i += 1) {
				const linkAst = linksEntry.valueNode.items[i];
				const linkPath = `links[${i}]`;
				if (!isMap(linkAst)) {
					diagnostics.push({
						severity: "error",
						message: `Cross-reference at ${linkPath} must be a YAML mapping.`,
						path: linkPath,
						...posOf(lineCounter, nodeOffset(linkAst)),
					});
					continue;
				}
				for (const pair of linkAst.items) {
					const k = isScalar(pair.key) ? String(pair.key.value) : "";
					if (!LINK_KEYS.has(k)) {
						diagnostics.push({
							severity: "error",
							message: `Unsupported cross-reference property "${k}" at ${linkPath}.`,
							path: `${linkPath}.${k}`,
							...posOf(lineCounter, nodeOffset(pair.key)),
						});
					}
				}
				const fromEntry = mapEntryAst(linkAst, "from");
				const toEntry = mapEntryAst(linkAst, "to");
				const labelEntry = mapEntryAst(linkAst, "label");

				const fromVal = isScalar(fromEntry?.valueNode) ? fromEntry?.valueNode.value : undefined;
				const toVal = isScalar(toEntry?.valueNode) ? toEntry?.valueNode.value : undefined;

				if (typeof fromVal !== "string" || !fromVal.trim()) {
					diagnostics.push({
						severity: "error",
						message: `Cross-reference at ${linkPath} requires a non-empty 'from' node id.`,
						path: `${linkPath}.from`,
						...posOf(lineCounter, nodeOffset(fromEntry?.valueNode ?? linkAst)),
					});
					continue;
				}
				if (hasOuterWhitespace(fromVal)) {
					diagnostics.push({
						severity: "error",
						message: `Cross-reference 'from' "${fromVal}" at ${linkPath} must not have leading or trailing whitespace.`,
						path: `${linkPath}.from`,
						...posOf(lineCounter, nodeOffset(fromEntry?.valueNode ?? linkAst)),
					});
					continue;
				}
				if (typeof toVal !== "string" || !toVal.trim()) {
					diagnostics.push({
						severity: "error",
						message: `Cross-reference at ${linkPath} requires a non-empty 'to' node id.`,
						path: `${linkPath}.to`,
						...posOf(lineCounter, nodeOffset(toEntry?.valueNode ?? linkAst)),
					});
					continue;
				}
				if (hasOuterWhitespace(toVal)) {
					diagnostics.push({
						severity: "error",
						message: `Cross-reference 'to' "${toVal}" at ${linkPath} must not have leading or trailing whitespace.`,
						path: `${linkPath}.to`,
						...posOf(lineCounter, nodeOffset(toEntry?.valueNode ?? linkAst)),
					});
					continue;
				}

				const from = fromVal;
				const to = toVal;

				if (!declaredLinkableIds.has(from)) {
					diagnostics.push({
						severity: "error",
						message: `Cross-reference at ${linkPath} references unknown or undeclared source node "${from}".`,
						path: `${linkPath}.from`,
						...posOf(lineCounter, nodeOffset(fromEntry?.valueNode ?? linkAst)),
					});
				}
				if (!declaredLinkableIds.has(to)) {
					diagnostics.push({
						severity: "error",
						message: `Cross-reference at ${linkPath} references unknown or undeclared target node "${to}".`,
						path: `${linkPath}.to`,
						...posOf(lineCounter, nodeOffset(toEntry?.valueNode ?? linkAst)),
					});
				}
				if (from === to) {
					diagnostics.push({
						severity: "error",
						message: `Cross-reference at ${linkPath} cannot link node "${from}" to itself.`,
						path: linkPath,
						...posOf(lineCounter, nodeOffset(linkAst)),
					});
				}

				const edgeKey = `${from}\0${to}`;
				if (seenEdges.has(edgeKey)) {
					diagnostics.push({
						severity: "error",
						message: `Duplicate cross-reference from "${from}" to "${to}" at ${linkPath}.`,
						path: linkPath,
						...posOf(lineCounter, nodeOffset(linkAst)),
					});
				}
				seenEdges.add(edgeKey);

				let label: string | undefined;
				if (labelEntry !== undefined) {
					const rawLabel = isScalar(labelEntry.valueNode) ? labelEntry.valueNode.value : undefined;
					if (typeof rawLabel !== "string") {
						diagnostics.push({
							severity: "error",
							message: `Cross-reference 'label' at ${linkPath} must be a string.`,
							path: `${linkPath}.label`,
							...posOf(lineCounter, nodeOffset(labelEntry.valueNode)),
						});
					} else {
						label = rawLabel;
					}
				}

				const labelQuote = sourceQuote(labelEntry?.valueNode);
				links.push({
					from,
					to,
					...(label !== undefined ? { label } : {}),
					...(labelQuote ? { labelQuote } : {}),
				});
			}
		}
	}

	if (diagnostics.length > 0) {
		return { ok: false, diagnostics };
	}

	const textKey: "text" | "title" = dialect === "shorthand" && rootUsedTitle ? "title" : "text";
	const candidateDocument: MindmapDocument = {
		version: 1,
		layout,
		root,
		links,
		reservedIds: new Set(seenIds),
		format: {
			dialect,
			textKey,
			bom,
			lineEnding,
			explicitIds: explicitIdCount > 0,
			hasImplicitIds: explicitIdCount < nodeCount,
			hasVersion,
			hasLayout,
			hasEmptyLinks,
			...(yamlDoc.directives.docStart === true ? { docStart: true } : {}),
			...(yamlDoc.directives.docEnd === true ? { docEnd: true } : {}),
		},
	};

	const structuralProblems = validateMindmapDocument(candidateDocument);
	if (structuralProblems.length > 0) {
		return { ok: false, diagnostics: structuralProblems };
	}

	// Verify serialized YAML stays within the 2 MiB limit so near-limit flow YAML cannot crash first render.
	try {
		serializeMindmapYaml(candidateDocument);
	} catch (err) {
		return {
			ok: false,
			diagnostics: [
				{
					severity: "error",
					message: err instanceof Error ? err.message : String(err),
				},
			],
		};
	}

	return {
		ok: true,
		document: candidateDocument,
	};
}

/**
 * Validate structural invariants on an in-memory `MindmapDocument` before committing state or writing.
 */
export function validateMindmapDocument(doc: MindmapDocument): readonly MindmapDiagnostic[] {
	const diagnostics: MindmapDiagnostic[] = [];
	if (doc.version !== 1) {
		diagnostics.push({ severity: "error", message: `Unsupported mind map version "${String(doc.version)}".` });
	}
	if (!isLayout(doc.layout)) {
		diagnostics.push({ severity: "error", message: `Unsupported layout "${String(doc.layout)}".` });
	}
	if ((doc.format?.dialect ?? "document") === "document" && doc.root.id !== "root") {
		diagnostics.push({
			severity: "error",
			message: `Canonical mind map root id must be "root" (got "${doc.root.id}").`,
			path: "root.id",
		});
	}

	const ids = new Set<string>();
	let count = 0;

	function walk(node: MindmapNode, pathLabel: string, depth: number): void {
		count += 1;
		if (count > MINDMAP_MAX_NODES) {
			diagnostics.push({
				severity: "error",
				message: `Mind map exceeds ${MINDMAP_MAX_NODES} nodes.`,
				path: pathLabel,
			});
			return;
		}
		if (depth > MINDMAP_MAX_DEPTH) {
			diagnostics.push({
				severity: "error",
				message: `Mind map exceeds depth ${MINDMAP_MAX_DEPTH}.`,
				path: pathLabel,
			});
			return;
		}
		if (!node.id.trim()) {
			diagnostics.push({ severity: "error", message: `Empty node id at ${pathLabel}.`, path: pathLabel });
		} else if (hasOuterWhitespace(node.id)) {
			diagnostics.push({
				severity: "error",
				message: `Node id "${node.id}" at ${pathLabel} must not have leading or trailing whitespace.`,
				path: pathLabel,
			});
		} else if (node.id.length > MINDMAP_MAX_ID_LENGTH) {
			diagnostics.push({
				severity: "error",
				message: `Node id at ${pathLabel} exceeds ${MINDMAP_MAX_ID_LENGTH} characters.`,
				path: pathLabel,
			});
		} else if (ids.has(node.id)) {
			diagnostics.push({
				severity: "error",
				message: `Duplicate node id "${node.id}" at ${pathLabel}.`,
				path: pathLabel,
			});
		} else {
			ids.add(node.id);
		}
		if (typeof node.text !== "string") {
			diagnostics.push({
				severity: "error",
				message: `Node text must be a string at ${pathLabel}.`,
				path: pathLabel,
			});
		}
		for (const field of ["id", "text", "image"] as const) {
			const value = node[field];
			if (typeof value === "string" && (!value.isWellFormed() || value.includes("\0")))
				diagnostics.push({
					severity: "error",
					message: `Node ${field} at ${pathLabel} must be valid UTF-8 without NUL bytes.`,
					path: pathLabel,
				});
		}

		if (node.position) {
			if (!Number.isFinite(node.position.x) || !Number.isFinite(node.position.y)) {
				diagnostics.push({
					severity: "error",
					message: `Invalid node coordinates at ${pathLabel}.`,
					path: `${pathLabel}.position`,
				});
			} else if (Math.abs(node.position.x) > MINDMAP_MAX_COORD || Math.abs(node.position.y) > MINDMAP_MAX_COORD) {
				diagnostics.push({
					severity: "error",
					message: `Node 'position' coordinates at ${pathLabel} must be within ±${MINDMAP_MAX_COORD}.`,
					path: `${pathLabel}.position`,
				});
			}
		}
		for (let i = 0; i < node.children.length; i += 1) {
			walk(node.children[i]!, `${pathLabel}.children[${i}]`, depth + 1);
		}
	}

	walk(doc.root, "root", 0);

	if (doc.links.length > MINDMAP_MAX_LINKS) {
		diagnostics.push({
			severity: "error",
			message: `Mind map exceeds ${MINDMAP_MAX_LINKS} cross-references.`,
			path: "links",
		});
		return diagnostics;
	}

	const seenEdges = new Set<string>();
	for (let i = 0; i < doc.links.length; i += 1) {
		const link = doc.links[i]!;
		if (link.label !== undefined && (!link.label.isWellFormed() || link.label.includes("\0")))
			diagnostics.push({
				severity: "error",
				message: `Cross-reference label at links[${i}] must be valid UTF-8 without NUL bytes.`,
				path: `links[${i}].label`,
			});

		if (!ids.has(link.from)) {
			diagnostics.push({
				severity: "error",
				message: `Cross-reference links[${i}] references unknown source "${link.from}".`,
				path: `links[${i}].from`,
			});
		}
		if (!ids.has(link.to)) {
			diagnostics.push({
				severity: "error",
				message: `Cross-reference links[${i}] references unknown target "${link.to}".`,
				path: `links[${i}].to`,
			});
		}
		if (link.from === link.to) {
			diagnostics.push({
				severity: "error",
				message: `Cross-reference links[${i}] cannot link "${link.from}" to itself.`,
				path: `links[${i}]`,
			});
		}
		const edgeKey = `${link.from}\0${link.to}`;
		if (seenEdges.has(edgeKey)) {
			diagnostics.push({
				severity: "error",
				message: `Duplicate cross-reference "${link.from}" -> "${link.to}".`,
				path: `links[${i}]`,
			});
		}
		seenEdges.add(edgeKey);
	}

	return diagnostics;
}

/**
 * Force double-quoted scalar output whenever a multiline string contains whitespace-only lines,
 * carriage returns, or trailing line spaces that YAML 1.2 block scalars (`|` / `|-` / `|+`) can alter.
 */
function quoteLossyBlockScalars(root: unknown): void {
	const stack: unknown[] = [root];
	while (stack.length > 0) {
		const cur = stack.pop();
		if (!cur) continue;
		if (isScalar(cur)) {
			if (typeof cur.value === "string" && (cur.value.includes("\n") || cur.value.includes("\r"))) {
				if (
					!/\S/.test(cur.value) ||
					cur.value.includes("\r") ||
					/^[ \t]+$/m.test(cur.value) ||
					/[ \t]\n/.test(cur.value)
				) {
					cur.type = "QUOTE_DOUBLE";
				}
			}
			continue;
		}
		if (isMap(cur) || isSeq(cur)) {
			for (let i = cur.items.length - 1; i >= 0; i -= 1) {
				stack.push(cur.items[i]);
			}
			continue;
		}
		if (isPair(cur)) {
			stack.push(cur.value);
			stack.push(cur.key);
		}
	}
}

/**
 * Serialize a valid `MindmapDocument` back to YAML while preserving its dialect,
 * exact node properties (`collapsed: false`, `image`, per-node `text`/`title` in shorthand),
 * exact source coordinates, document markers (`---` / `...`), BOM, and line endings.
 */
export function serializeMindmapYaml(doc: MindmapDocument): string {
	const problems = validateMindmapDocument(doc);
	if (problems.length > 0) {
		throw new Error(problems[0]!.message);
	}

	const format = doc.format;
	const dialect = format?.dialect ?? "document";
	const defaultTextKey: "text" | "title" = dialect === "shorthand" ? (format?.textKey ?? "title") : "text";
	const referencedIds = new Set<string>();
	for (const link of doc.links) {
		referencedIds.add(link.from);
		referencedIds.add(link.to);
	}

	// Preserve omissions in mixed document envelopes, as in shorthand. Linked endpoints still require IDs.
	const includeAllIds =
		(dialect === "document" && !format?.hasImplicitIds) ||
		(format?.hasImplicitIds === undefined && (format?.explicitIds ?? false));

	function serializeNode(node: MindmapNode, isRoot: boolean): Record<string, unknown> {
		const out: Record<string, unknown> = {};
		if (includeAllIds || node.sourceExplicitId || (referencedIds.has(node.id) && !(isRoot && node.id === "root"))) {
			out.id = node.id;
		}
		// Canonical `document` dialect always writes `text` for PiClaw compatibility;
		// `shorthand` preserves per-node `title` vs `text`.
		const keyForText = dialect === "document" ? "text" : (node.textKey ?? defaultTextKey);
		out[keyForText] = quoted(node.text, node.textQuote);
		if (node.side) out.side = node.side;
		if (node.collapsed !== undefined) out.collapsed = node.collapsed;
		if (node.image !== undefined) out.image = node.image;
		if (node.position) {
			out.position = {
				x: node.position.x,
				y: node.position.y,
			};
		}
		if (node.children.length > 0) {
			out.children = node.children.map((child) => serializeNode(child, false));
		} else if ((isRoot && dialect === "document") || node.explicitEmptyChildren) {
			out.children = [];
		}
		return out;
	}

	const serializedLinks = doc.links.map((link) => ({
		from: link.from,
		to: link.to,
		...(link.label !== undefined ? { label: quoted(link.label, link.labelQuote) } : {}),
	}));

	const emitLinks = serializedLinks.length > 0 || Boolean(format?.hasEmptyLinks);

	let payload: Record<string, unknown>;
	if (dialect === "shorthand") {
		payload = {
			...(format?.hasVersion ? { version: 1 } : {}),
			...(doc.layout !== "horizontal-tree" || format?.hasLayout ? { layout: doc.layout } : {}),
			...serializeNode(doc.root, true),
			...(emitLinks ? { links: serializedLinks } : {}),
		};
	} else {
		payload = {
			...(format?.hasVersion !== false ? { version: 1 } : {}),
			...(format?.hasLayout !== false || doc.layout !== "horizontal-tree" ? { layout: doc.layout } : {}),
			root: serializeNode(doc.root, true),
			...(emitLinks ? { links: serializedLinks } : {}),
		};
	}

	const outYamlDoc = new Document(payload);
	quoteLossyBlockScalars(outYamlDoc.contents);
	let yamlText = outYamlDoc.toString({
		indent: 2,
		lineWidth: 0,
	});

	if (format?.docStart) {
		yamlText = `---\n${yamlText}`;
	}
	if (format?.docEnd) {
		yamlText = `${yamlText}...\n`;
	}
	if (format?.lineEnding === "\r\n") {
		yamlText = yamlText.replace(/\r?\n/g, "\r\n");
	}
	if (format?.bom) {
		yamlText = `\uFEFF${yamlText}`;
	}
	if (new TextEncoder().encode(yamlText).byteLength > MINDMAP_MAX_BYTES) {
		throw new Error(`Serialized mind map exceeds the ${MINDMAP_MAX_BYTES}-byte size limit.`);
	}
	return yamlText;
}
