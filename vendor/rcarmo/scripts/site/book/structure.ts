/**
 * Reads the book's structure from `memo.md`, so no script hardcodes parts, sections or figures.
 *
 * Magic comments (all optional attributes have defaults):
 *   # Part title
 *   <!-- part deck="..." [id=...] [tier="..."] [art=containment|commit|host|catalogue|plain] -->
 *   ## Section title
 *   <!-- sec deck="..." claims="C1 C2" [id=...] -->
 *   ![Figure title](figures/name.json "kind · provenance")   scene JSON, rendered to diagrams/name.svg
 *   ![Figure title](images/photo.png "kind · provenance")     any local SVG, PNG, JPEG, WebP or GIF
 *   **Bold finding.** Caption text...                         the paragraph straight after the image
 *   <!-- fig [id=...] [title="..."] [tag="..."] [claims="..."] [source="..."] -->  optional, before the image
 */

export type FigureRef = { src: string; alt: string; tag?: string; line: number };
export type Section = { id: string; title: string; deck: string; claims: string; figures: FigureRef[] };
export type Part = {
	index: number;
	id: string;
	title: string;
	deck: string;
	tier: string;
	art: string;
	sections: Section[];
};
export type Structure = { meta: Record<string, string>; parts: Part[]; figures: (FigureRef & { part: number })[] };

export const slug = (text: string) =>
	text
		.toLowerCase()
		.replace(/`/g, "")
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "");

export const attrs = (text: string): Record<string, string> => {
	const out: Record<string, string> = {};
	for (const m of text.matchAll(/([\w-]+)=(?:"([^"]*)"|(\S+))/g)) out[m[1]!] = m[2] ?? m[3]!;
	return out;
};

/** Typographic dashes for reader-facing attribute text (decks, titles, tags); Markdown body text is handled by md2book. */
export const dashes = (text: string) =>
	text.replace(/ -- /g, " \u2014 ").replace(/([A-Za-z0-9)])--([A-Za-z0-9(])/g, "$1\u2014$2");

/** Image line: `![alt](path "optional tag")` alone on its line. */
export const IMAGE_LINE = /^!\[([^\]]*)\]\(([^)\s]+)(?:\s+"([^"]*)")?\)\s*$/;

/** Art styles available for Part opener vignettes; `plain` suits any subject. */
export const PART_ARTS = ["containment", "commit", "host", "catalogue", "plain"] as const;

const fail = (message: string): never => {
	throw new Error(`memo.md: ${message}`);
};

export function readStructure(raw: string): Structure {
	const fm = /^---\n([\s\S]*?)\n---\n/.exec(raw) ?? fail("needs front matter");
	const meta: Record<string, string> = {};
	for (const line of fm[1]!.split("\n")) {
		const m = /^(\w+):\s*(.*)$/.exec(line);
		if (m) meta[m[1]!] = m[2]!.replace(/^"(.*)"$/, "$1");
	}
	const lines = raw.split("\n");
	const parts: Part[] = [];
	let part: Part | undefined;
	let section: Section | undefined;
	let fence = false;
	let inComment = false;
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i]!;
		if (/^\s*(```|~~~)/.test(line)) fence = !fence;
		if (fence) continue;
		// Multi-line comments are notes for authors; directives are always single-line comments.
		if (!inComment && /<!--/.test(line) && !/-->/.test(line)) inComment = true;
		if (inComment) {
			if (/-->/.test(line)) inComment = false;
			continue;
		}
		const h1 = /^# (.+)$/.exec(line);
		if (h1) {
			const title = h1[1]!.trim();
			const d =
				/<!-- part ([^>]*?) -->/.exec(lines.slice(i + 1, i + 4).join("\n")) ??
				fail(`part "${title}" needs <!-- part deck="..." --> after its heading`);
			const a = attrs(d[1]!);
			if (!a.deck) fail(`part "${title}" needs a deck`);
			const index = parts.length + 1;
			const art = a.art ?? "plain";
			if (!(PART_ARTS as readonly string[]).includes(art))
				fail(`part "${title}": art must be one of ${PART_ARTS.join(", ")}`);
			part = {
				index,
				id: a.id ?? `part-${slug(title)}`,
				title,
				deck: dashes(a.deck!),
				tier: a.tier ?? `Part ${index}`,
				art,
				sections: [],
			};
			parts.push(part);
			section = undefined;
			continue;
		}
		const h2 = /^## (.+)$/.exec(line);
		if (h2 && part) {
			const title = h2[1]!.trim();
			const d =
				/<!-- sec ([^>]*?) -->/.exec(lines.slice(i + 1, i + 4).join("\n")) ??
				fail(`section "${title}" needs <!-- sec deck="..." claims="..." --> after its heading`);
			const a = attrs(d[1]!);
			for (const k of ["deck", "claims"]) if (!a[k]) fail(`section "${title}" needs ${k}`);
			section = { id: a.id ?? slug(title), title, deck: dashes(a.deck!), claims: a.claims!, figures: [] };
			part.sections.push(section);
			continue;
		}
		const img = IMAGE_LINE.exec(line);
		if (img && section) section.figures.push({ alt: img[1]!, src: img[2]!, tag: img[3], line: i + 1 });
	}
	if (parts.length > 9) fail("at most nine parts (part numerals are single pixel digits)");
	const figures = parts.flatMap((p) => p.sections.flatMap((s) => s.figures.map((f) => ({ ...f, part: p.index }))));
	return { meta, parts, figures };
}

/** The SVG a figure reference renders from: scene JSON in `figures/` becomes `diagrams/<name>.svg`. */
export const figureOutput = (src: string) =>
	src.endsWith(".json") ? `diagrams/${src.replace(/^.*\//, "").replace(/\.json$/, "")}.svg` : src;

export async function loadStructure(path = "memo.md"): Promise<Structure> {
	return readStructure(await Bun.file(path).text());
}
