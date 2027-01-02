// Pure vault-wide link rewriting for rename/move (#351). Given the vault's
// Markdown files and a path mapping, compute the new content of every file
// whose wikilinks, embeds or Markdown links point at a moved file — and of
// the moved file itself, whose relative links must be recomputed from its
// new folder. Nothing is written here; the server previews this plan, checks
// hashes, and only then applies it. Code blocks and inline code spans are
// never rewritten.

import { parser } from "@lezer/markdown";
import { parseMarkdownLinkTarget, resolveRelativeMarkdownImagePath } from "./markdown-links.ts";
import { folderOf, relativePathFrom } from "./note-model.ts";

export interface LinkRewriteFile {
	readonly path: string;
	readonly content: string;
}

export interface LinkRewriteChange {
	readonly original: string;
	readonly path: string;
	readonly content: string;
	readonly replacements: number;
	/** Human-readable `line N: old → new` samples for the confirmation preview. */
	readonly samples: readonly string[];
}

export interface LinkRewritePlan {
	readonly changes: readonly LinkRewriteChange[];
	readonly totalReplacements: number;
}

const MD_EXT = /\.(?:md|markdown|mdx|mdown|mkd)$/i;

function stripExt(path: string): string {
	return path.replace(MD_EXT, "");
}

function vaultRelative(path: string, vaultRoot: string): string {
	const root = vaultRoot.replace(/\/+$/, "");
	return path.startsWith(`${root}/`) ? path.slice(root.length + 1) : path;
}

/** Use the same path rules as the viewer, including machine-absolute paths. */
export function resolveMarkdownTarget(fromPath: string, rawTarget: string): string | null {
	const target = parseMarkdownLinkTarget(fromPath, rawTarget);
	return target?.kind === "workspace" ? target.path : null;
}

export interface RenameLinkOptions {
	readonly vaultRoot: string;
	/** Absolute paths, including every duplicate basename. */
	readonly attachments?: readonly string[];
	/** Map an absolute vault path to its new location, or null if unmoved. */
	readonly mapPath: (path: string) => string | null;
	/**
	 * Resolve a wikilink note part (`Note`, `Folder/Note`, an alias) written in
	 * `fromPath` to an absolute vault path, or null when unresolved/ambiguous.
	 * Ambiguous bare titles must return null: Flint never guesses which note
	 * a link meant before rewriting it.
	 */
	readonly resolveNote: (note: string, fromPath: string) => string | null;
	/** True when the note part is an alias of the resolved path (aliases survive renames). */
	readonly isAlias?: (note: string, resolvedPath: string) => boolean;
}

// Match loadImage: image embeds try the source folder first, then the
// exact vault path. Only trust the viewer’s basename fallback if unique.
function attachmentResolver(root: string, paths: readonly string[]) {
	const exact = new Set(paths);
	const bare = new Map<string, string | null>();
	for (const path of paths) {
		const key = path.split("/").at(-1)!.toLowerCase();
		bare.set(key, bare.has(key) ? null : path);
	}
	return (name: string, source: string | undefined, allowQualifiedFallback = false) => {
		const relative = source && resolveRelativeMarkdownImagePath(source, name);
		if (relative && exact.has(relative)) return relative;
		const key = name.replace(/^\/+/, "");
		const absolute = `${root.replace(/\/+$/, "")}/${key}`;
		if (exact.has(absolute)) return absolute;
		const match = bare.get(key.split("/").at(-1)!.toLowerCase());
		if (!match || !name.includes("/")) return match;
		// A same-named asset in an excluded folder can still be displayed.
		// Recover casing only when the full source or vault path agrees.
		if (!allowQualifiedFallback || key.startsWith("~/") || key.split(/[\\/]/).includes("..")) return null;
		const folded = match.toLowerCase();
		return folded === absolute.toLowerCase() || folded === relative?.toLowerCase() ? match : null;
	};
}

function rewriteLine(
	line: string,
	fromPath: string,
	effectiveFromPath: string,
	options: RenameLinkOptions,
	duplicateTitles: ReadonlySet<string>,
	before: ReturnType<typeof attachmentResolver>,
	after: ReturnType<typeof attachmentResolver>,
): { text: string; replacements: number; samples: string[] } {
	let replacements = 0;
	const samples: string[] = [];
	// Protect inline code spans without consuming any following spaces.
	const codeSpans: string[] = [];
	const scrubbed = line.replace(/(?<!`)(`+)(?!`)[^\n]*?(?<!`)\1(?!`)|%%.*?%%/g, (m) => {
		codeSpans.push(m);
		return `\u0000${codeSpans.length - 1}\u0000`;
	});

	let text = scrubbed.replace(
		/(!)?\[\[([^\][\n|]+)(?:\|([^\][\n]*))?\]\]/g,
		(whole, bang: string | undefined, rawTarget: string, alias: string | undefined) => {
			const target = rawTarget.trim();
			const hash = target.indexOf("#");
			const note = hash >= 0 ? target.slice(0, hash) : target;
			const fragment = hash >= 0 ? target.slice(hash) : "";
			if (!note) return whole;
			const attachment = before(note, bang ? fromPath : undefined, true);
			let newNote: string | undefined;
			if (attachment !== undefined) {
				if (!attachment) return whole;
				const destination = options.mapPath(attachment) ?? attachment;
				const source = bang ? effectiveFromPath : undefined;
				// Do not keep a stale qualified path after a move just because
				// the old basename still finds the asset somewhere in the vault.
				const unchanged = destination === attachment && folderOf(fromPath) === folderOf(effectiveFromPath);
				if (after(note, source, unchanged) === destination) return whole;
				const vaultPath = vaultRelative(destination, options.vaultRoot);
				const relative = relativePathFrom(folderOf(effectiveFromPath), destination);
				const wasRelative = bang && resolveRelativeMarkdownImagePath(fromPath, note) === attachment;
				// A vault path can itself be shadowed in the source folder. Check
				// each spelling against the paths that will exist after the move.
				const candidates = note.includes("/") ? [] : [destination.split("/").at(-1)!];
				if (wasRelative) candidates.push(relative);
				candidates.push(vaultPath);
				if (bang && !wasRelative) candidates.push(relative);
				newNote = candidates.find((candidate) => after(candidate, source) === destination);
				if (!newNote) return whole;
			} else {
				const resolved = options.resolveNote(note, fromPath);
				if (!resolved || options.isAlias?.(note, resolved)) return whole;
				const mapped = options.mapPath(resolved);
				if (!mapped) return whole;
				const newRel = vaultRelative(mapped, options.vaultRoot);
				const basename = newRel.split("/").at(-1) ?? newRel;
				newNote = note.includes("/") || duplicateTitles.has(stripExt(basename).toLowerCase()) ? newRel : basename;
				if (!MD_EXT.test(note)) newNote = stripExt(newNote);
			}
			const next = `${bang ?? ""}[[${newNote}${fragment}${alias !== undefined ? `|${alias}` : ""}]]`;
			if (next !== whole) {
				replacements++;
				if (samples.length < 3) samples.push(`${whole} → ${next}`);
			}
			return next;
		},
	);

	text = text.replace(
		/(!)?\[([^\]\n]*)\]\((<[^>\n]+>|[^\s)]+)(\s+"[^"]*")?\)/g,
		(whole, bang: string | undefined, label: string, rawDest: string, title: string | undefined) => {
			const angled = rawDest.startsWith("<");
			const dest = angled ? rawDest.slice(1, -1) : rawDest;
			const resolved = resolveMarkdownTarget(fromPath, dest);
			if (!resolved) return whole;
			const targetPath = options.mapPath(resolved) ?? resolved;
			if (resolveMarkdownTarget(effectiveFromPath, dest) === targetPath) return whole;
			const suffixAt = dest.search(/[?#]/);
			const suffix = suffixAt >= 0 ? dest.slice(suffixAt) : "";
			let rel = dest.startsWith("/") ? targetPath : relativePathFrom(folderOf(effectiveFromPath), targetPath);
			if (!rel.startsWith(".") && !rel.startsWith("/")) rel = `./${rel}`;
			// A rename can introduce spaces, parentheses or URL delimiters even
			// when the original path was unencoded.
			const encoded = rel.replace(angled ? /[<>%?#]/g : /[\s()<>%?#]/g, (char) =>
				char === "(" ? "%28" : char === ")" ? "%29" : encodeURIComponent(char),
			);
			const nextDest = angled ? `<${encoded}${suffix}>` : `${encoded}${suffix}`;
			const next = `${bang ?? ""}[${label}](${nextDest}${title ?? ""})`;
			if (next !== whole) {
				replacements++;
				if (samples.length < 3) samples.push(`${whole} → ${next}`);
			}
			return next;
		},
	);

	// biome-ignore lint/suspicious/noControlCharactersInRegex: placeholder sentinel, never in real notes
	text = text.replace(/\u0000(\d+)\u0000/g, (_m, index: string) => codeSpans[Number(index)] ?? _m);
	return { text, replacements, samples };
}

/**
 * Compute the link-rewrite plan for a rename/move. `files` should be every
 * Markdown file in the vault (the server bounds and reports truncation);
 * only files that actually change are returned.
 */
export function planLinkRewrite(files: readonly LinkRewriteFile[], options: RenameLinkOptions): LinkRewritePlan {
	const attachments = options.attachments ?? [];
	const before = attachmentResolver(options.vaultRoot, attachments);
	const after = attachmentResolver(
		options.vaultRoot,
		attachments.map((path) => options.mapPath(path) ?? path),
	);
	const changes: LinkRewriteChange[] = [];
	let totalReplacements = 0;
	const titles = new Set<string>();
	const duplicates = new Set<string>();
	for (const { path } of files) {
		const key = stripExt((options.mapPath(path) ?? path).split("/").at(-1)!).toLowerCase();
		if (titles.has(key)) duplicates.add(key);
		titles.add(key);
	}
	for (const file of files) {
		if (!file.content.includes("[[") && !file.content.includes("](")) continue;
		const effectiveFromPath = options.mapPath(file.path) ?? file.path;
		const out: string[] = [];
		let replacements = 0;
		let lineNumber = 1;
		const samples: string[] = [];
		let cursor = 0;
		// Split only prose into lines. A multiline code span can start and end
		// mid-line, so links immediately before and after it still participate.
		const proseUntil = (end: number) => {
			const lines = file.content.slice(cursor, end).split(/(\r\n|\r|\n)/);
			for (const [index, line] of lines.entries()) {
				if (index % 2 === 1) {
					lineNumber++;
					out.push(line);
					continue;
				}
				const result = rewriteLine(line, file.path, effectiveFromPath, options, duplicates, before, after);
				replacements += result.replacements;
				for (const sample of result.samples) if (samples.length < 3) samples.push(`line ${lineNumber}: ${sample}`);
				out.push(result.text);
			}
		};
		// Lezer treats a leading BOM as Markdown text. Parse without it and
		// translate offsets back to the untouched source, including line endings.
		const bom = file.content.startsWith("\ufeff") ? 1 : 0;
		const source = file.content.slice(bom).replace(/\r(?!\n)/g, "\n");
		parser.parse(source).iterate({
			enter({ name, from, to }) {
				if (name !== "FencedCode" && name !== "CodeBlock" && name !== "InlineCode") return;
				const code = file.content.slice(from + bom, to + bom);
				// A closing fence can include the CR but not the LF of a CRLF.
				const breaks = source.slice(from, to).match(/\n/g)?.length ?? 0;
				// Single-line spans are masked in rewriteLine to preserve link labels.
				if (name === "InlineCode" && !breaks) return false;
				proseUntil(from + bom);
				out.push(code);
				lineNumber += breaks;
				cursor = to + bom;
				return false;
			},
		});
		proseUntil(file.content.length);
		if (replacements > 0) {
			changes.push({ path: file.path, original: file.content, content: out.join(""), replacements, samples });
			totalReplacements += replacements;
		}
	}
	return { changes, totalReplacements };
}
