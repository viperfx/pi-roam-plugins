// Pure note-level helpers: line-ending preservation, outline extraction,
// word counting and vault-relative path maths. The editor buffer always uses
// LF internally (CodeMirror); the original file's dominant line ending is
// restored on save so an untouched CRLF note is never rewritten as LF.

export type LineEnding = "\n" | "\r\n";

export function dominantLineEnding(text: string): LineEnding {
	let crlf = 0;
	let lf = 0;
	for (let i = 0; i < text.length; i++) {
		if (text[i] === "\n") {
			if (i > 0 && text[i - 1] === "\r") crlf++;
			else lf++;
		}
	}
	return crlf > lf ? "\r\n" : "\n";
}

export function toBufferText(text: string): string {
	return text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

export function fromBufferText(text: string, ending: LineEnding): string {
	const lf = toBufferText(text);
	return ending === "\r\n" ? lf.replace(/\n/g, "\r\n") : lf;
}

export interface OutlineHeading {
	readonly level: number;
	readonly text: string;
	readonly line: number;
	readonly from: number;
}

const FENCE_RE = /^\s{0,3}(`{3,}|~{3,})/;

/** Headings outside fenced code and frontmatter, for the outline pane. */
export function extractOutline(text: string): OutlineHeading[] {
	const lines = toBufferText(text).split("\n");
	const out: OutlineHeading[] = [];
	let fence: string | null = null;
	let inFrontmatter = lines[0]?.trim() === "---" || lines[0]?.trim() === "+++";
	let offset = 0;
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i]!;
		const lineFrom = offset;
		offset += line.length + 1;
		if (inFrontmatter) {
			if (i > 0 && (line.trim() === "---" || line.trim() === "..." || line.trim() === "+++")) inFrontmatter = false;
			continue;
		}
		const fenceMatch = FENCE_RE.exec(line);
		if (fenceMatch) {
			const marker = fenceMatch[1]!;
			if (fence === null) fence = marker[0]!;
			else if (marker[0] === fence) fence = null;
			continue;
		}
		if (fence) continue;
		const atx = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line);
		if (atx) {
			out.push({ level: atx[1]!.length, text: stripInline(atx[2]!), line: i + 1, from: lineFrom });
			continue;
		}
		if (i + 1 < lines.length && line.trim() && /^\s{0,3}(=+|-+)\s*$/.test(lines[i + 1]!)) {
			out.push({
				level: lines[i + 1]!.trim().startsWith("=") ? 1 : 2,
				text: stripInline(line.trim()),
				line: i + 1,
				from: lineFrom,
			});
		}
	}
	return out;
}

export function stripInline(text: string): string {
	return text
		.replace(/!?\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/g, (_m, target: string, alias?: string) => alias ?? target)
		.replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
		.replace(/(\*\*|__|\*|_|~~|==|`)/g, "")
		.trim();
}

export interface WordCount {
	readonly words: number;
	readonly characters: number;
	readonly lines: number;
}

/** Obsidian-style count: words in the body, frontmatter excluded. */
export function countWords(text: string): WordCount {
	const lf = toBufferText(text);
	let body = lf;
	if (lf.startsWith("---\n") || lf.startsWith("+++\n")) {
		const close = lf.indexOf("\n---", 3) >= 0 ? lf.indexOf("\n---", 3) : lf.indexOf("\n+++", 3);
		if (close >= 0) {
			const after = lf.indexOf("\n", close + 1);
			body = after >= 0 ? lf.slice(after + 1) : "";
		}
	}
	const words = body.split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w)).length;
	return { words, characters: body.length, lines: lf === "" ? 0 : lf.split("\n").length };
}

export function noteTitleFromPath(path: string): string {
	const name = path.split("/").at(-1) ?? path;
	return name.replace(/\.(?:md|markdown|mdx|mdown|mkd)$/i, "");
}

export function folderOf(path: string): string {
	const slash = path.lastIndexOf("/");
	return slash > 0 ? path.slice(0, slash) : slash === 0 ? "/" : "";
}

/** Sanitise a pasted/dropped image filename for the vault. */
export function attachmentFileName(original: string, now: Date): string {
	const base = (original.split(/[\\/]/).at(-1) ?? "").trim();
	const cleaned = base.replace(/[^\p{L}\p{N}._-]+/gu, "-").replace(/^-+|-+$/g, "");
	if (cleaned && /\.[A-Za-z0-9]{2,5}$/.test(cleaned)) return cleaned;
	const stamp = now.toISOString().replace(/[:.]/g, "-").slice(0, 19);
	return `Pasted image ${stamp}.png`;
}

/** `name.png` -> `name 1.png`, `name 2.png`, … against a set of taken names. */
export function uniqueFileName(name: string, taken: ReadonlySet<string>): string {
	if (!taken.has(name)) return name;
	const dot = name.lastIndexOf(".");
	const stem = dot > 0 ? name.slice(0, dot) : name;
	const ext = dot > 0 ? name.slice(dot) : "";
	for (let i = 1; i < 10000; i++) {
		const candidate = `${stem} ${i}${ext}`;
		if (!taken.has(candidate)) return candidate;
	}
	return `${stem} ${Date.now()}${ext}`;
}

export interface CropRect {
	readonly x: number;
	readonly y: number;
	readonly width: number;
	readonly height: number;
}

/** Clamp a crop rectangle (natural image pixels) inside the image. */
export function clampCrop(rect: CropRect, naturalWidth: number, naturalHeight: number): CropRect {
	const x = Math.max(0, Math.min(rect.x, naturalWidth - 1));
	const y = Math.max(0, Math.min(rect.y, naturalHeight - 1));
	return {
		x: Math.round(x),
		y: Math.round(y),
		width: Math.max(1, Math.round(Math.min(rect.width, naturalWidth - x))),
		height: Math.max(1, Math.round(Math.min(rect.height, naturalHeight - y))),
	};
}

/** Path of `target` relative to `folder` (both vault/machine paths), using `../` segments. */
export function relativePathFrom(folder: string, target: string): string {
	const from = folder.split("/").filter(Boolean);
	const to = target.split("/").filter(Boolean);
	let common = 0;
	while (common < from.length && common < to.length && from[common] === to[common]) common++;
	const parts = [...Array.from({ length: from.length - common }, () => ".."), ...to.slice(common)];
	return parts.join("/") || ".";
}
