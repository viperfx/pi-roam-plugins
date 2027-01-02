/** Offline, deterministic SVG diagrams. Geometry checks are automatic; claims,
 * colour meaning, crossing/label clarity and final print appearance need human review.
 * Coordinates are SVG units. A 960-unit scene fills the 481 pt drawing frame, so one unit
 * prints as about 0.5 pt. Type sizes follow the reference manuals' figure roles: node
 * titles 17.2 (8.6 pt), labels and node lines 15.4 (7.7 pt), eyebrows and notes 14.4 (7.2 pt).
 * Text width uses per-glyph-class estimates for Source Sans 3 and exact 0.6 em advances
 * for JetBrains Mono (0.611 em measured), with margins; the book audit measures real browser
 * bounds against each containing box. Enlarge boxes, never shrink type.
 * Literal identifiers, bytes and hex use `mono`; ASCII operator digraphs (->, <=, !=)
 * are refused in prose-face text: use →, ≤, ≠. Hex grids, bar charts and numbered
 * markers lay out captured data deterministically from their inputs.
 * Notes use 24-unit rows at the bottom. Narrow strip fields get a visible legend
 * below the strip (reserve 24 units per narrow/zero field). Table rows are 36 units.
 * Table column widths are absolute units and must sum to the table width.
 * Edge styles: flow solid ink, data dotted blue, optional dashed ink, error solid rose.
 * Local font families are requested without downloads; no font-metric guarantee.
 */
export type Role = "neutral" | "code" | "storage" | "value" | "control" | "effect" | "error";
export type Point = [number, number];
export interface Box {
	x: number;
	y: number;
	w: number;
	h: number;
}
/** A node line: plain prose-face text, or an object selecting the literal face. */
export type Line = string | { text: string; mono?: boolean; bold?: boolean };
export interface Node extends Box {
	id: string;
	title: string;
	lines: Line[];
	role: Role;
}
export interface Panel extends Box {
	id?: string;
	title?: string;
}
/** `caps` renders a tracked, upper-case mono eyebrow (figure sub-heads, axis titles). */
export interface Label {
	x: number;
	y: number;
	text: string;
	size?: number;
	anchor?: "start" | "middle" | "end";
	mono?: boolean;
	bold?: boolean;
	caps?: boolean;
	serif?: boolean;
	role?: Role;
}
/** Captured bytes in rows. Ranges are half-open [start, end) byte offsets; they may not overlap. */
export interface Hex {
	id: string;
	x: number;
	y: number;
	bytes: string;
	columns?: number;
	cellWidth?: number;
	rowHeight?: number;
	offset?: number;
	ranges: { start: number; end: number; role: Role; label: string }[];
	legend?: boolean;
}
/** Proportional horizontal bars. Zero draws no bar; negative values are refused. */
export interface Bars {
	id: string;
	x: number;
	y: number;
	w: number;
	labelWidth: number;
	valueWidth: number;
	rowHeight?: number;
	unit: string;
	max?: number;
	rows: { label: string; value: number; role: Role; display?: string }[];
}
/** Numbered step marker that prose can refer to ("step 3"). */
export interface Marker {
	x: number;
	y: number;
	n: number | string;
	role?: Role;
}
export interface Edge {
	id: string;
	from?: string;
	to?: string;
	points: Point[];
	kind: "flow" | "data" | "optional" | "error";
	label?: { x: number; y: number; text: string };
}
export interface Strip extends Box {
	id: string;
	segments: { label: string; value: number; role: Role }[];
	unit: "bits" | "bytes";
	proportional: boolean;
}
export interface Table {
	x: number;
	y: number;
	width: number;
	columns: { title: string; width: number; mono?: boolean }[];
	rows: string[][];
}
export interface Scene {
	id: string;
	title: string;
	description: string;
	width?: number;
	height: number;
	panels?: Panel[];
	nodes?: Node[];
	labels?: Label[];
	edges?: Edge[];
	strips?: Strip[];
	tables?: Table[];
	hexes?: Hex[];
	bars?: Bars[];
	markers?: Marker[];
	notes?: string[];
}

export const palette = Object.freeze({
	paper: "#faf8f3",
	ink: "#161d27",
	rule: "#cbc8b9",
	panel: "#f4f2ec",
	header: "#f1efe8",
	muted: "#5f6772",
	faint: "#878e97",
	onMarker: "#ffffff",
	neutral: { stroke: "#5f6772", fill: "#f1efe8" },
	code: { stroke: "#2a5f88", fill: "#eaf1f7" },
	storage: { stroke: "#10707a", fill: "#e6f2f1" },
	value: { stroke: "#5c4a8c", fill: "#f0ecf7" },
	control: { stroke: "#8a5a18", fill: "#fbf0d9" },
	effect: { stroke: "#0d6b4f", fill: "#e7f2eb" },
	error: { stroke: "#97405a", fill: "#f7eaf0" },
});
const roles: Role[] = ["neutral", "code", "storage", "value", "control", "effect", "error"];
const PAD = 16;
function fail(message: string): never {
	throw new Error(`Diagram: ${message}`);
}
function finite(n: number, what: string): number {
	if (typeof n !== "number" || !Number.isFinite(n)) fail(`${what} must be finite`);
	return n;
}
function positive(n: number, what: string): number {
	finite(n, what);
	if (n <= 0) fail(`${what} must be positive`);
	return n;
}
function string(s: string, what: string): string {
	if (typeof s !== "string") fail(`${what} must be a string`);
	// biome-ignore lint/suspicious/noControlCharactersInRegex: validate XML literal characters.
	if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/u.test(s) || /[\uD800-\uDFFF]/u.test(s))
		fail(`${what} contains invalid XML characters`);
	return s;
}
function xml(s: string): string {
	return string(s, "text").replace(
		/[&<>"']/g,
		(c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" })[c]!,
	);
}
function role(r: Role): void {
	if (!roles.includes(r)) fail(`unknown role ${String(r)}`);
}
/** Roles follow the reference manuals: SemiBold titles, Medium tracked mono eyebrows, Source Serif 4 Italic annotations. */
export interface TextStyle {
	mono?: boolean;
	bold?: boolean;
	caps?: boolean;
	serif?: boolean;
}
const NARROW = new Set(Array.from("ijlI.,:;'|!()[]{}/\\ft`\""));
const WIDE = new Set(Array.from("mwMW@%&—"));
/** Estimated advance width. JetBrains Mono measures 0.611 em in Chromium (0.62 used);
 * sans uses conservative per-class averages for Source Sans 3 plus a 6% margin. */
export function textWidth(s: string, size: number, style: TextStyle = {}): number {
	string(s, "text");
	if (/[\r\n\t]/.test(s)) fail("text must be a single line");
	const chars = Array.from(style.caps ? s.toUpperCase() : s);
	let em = 0;
	if (style.mono)
		em = chars.length * 0.62; // measured 0.611 em in Chromium
	else
		for (const c of chars)
			em +=
				c === " "
					? 0.26
					: NARROW.has(c)
						? 0.32
						: WIDE.has(c)
							? 0.88
							: /[A-Z]/.test(c)
								? 0.66
								: /[0-9]/.test(c)
									? 0.54
									: /[a-z]/.test(c)
										? 0.53
										: 0.72;
	if (style.caps) em += chars.length * 0.08; // tracking
	return em * size * (style.mono ? 1 : 1.06) * (style.bold ? 1.07 : 1);
}
const DIGRAPH = /->|<-|<=|>=|!=|=>/;
const MONO = "'JetBrains Mono', ui-monospace, monospace";
const SERIF = "'Source Serif 4', Georgia, serif";
/** Reference figure roles, in SVG units (about 0.5 pt each at full width). */
export const TYPE = { title: 17.2, body: 15.4, caps: 14.4, note: 14.4, min: 14.4 } as const;
const MUTED = palette.muted,
	FAINT = palette.faint;
const ANNOTATION = MUTED;
function plural(value: number, unit: "bits" | "bytes"): string {
	return value === 1 ? unit.slice(0, -1) : unit;
}
function attrs(box: Box): string {
	return `data-x="${box.x}" data-y="${box.y}" data-w="${box.w}" data-h="${box.h}"`;
}
function inside(p: Point, b: Box): boolean {
	return p[0] > b.x && p[0] < b.x + b.w && p[1] > b.y && p[1] < b.y + b.h;
}
function boundary(p: Point, b: Box): boolean {
	return (
		((p[0] === b.x || p[0] === b.x + b.w) && p[1] >= b.y && p[1] <= b.y + b.h) ||
		((p[1] === b.y || p[1] === b.y + b.h) && p[0] >= b.x && p[0] <= b.x + b.w)
	);
}
function crosses(a: Point, z: Point, b: Box): boolean {
	if (a[0] === z[0])
		return a[0] > b.x && a[0] < b.x + b.w && Math.max(a[1], z[1]) > b.y && Math.min(a[1], z[1]) < b.y + b.h;
	return a[1] > b.y && a[1] < b.y + b.h && Math.max(a[0], z[0]) > b.x && Math.min(a[0], z[0]) < b.x + b.w;
}
function distance(a: Point, b: Point): number {
	return Math.abs(a[0] - b[0]) + Math.abs(a[1] - b[1]);
}
function towards(a: Point, b: Point, d: number): Point {
	const len = distance(a, b);
	return [a[0] + ((b[0] - a[0]) * d) / len, a[1] + ((b[1] - a[1]) * d) / len];
}
/** Quadratic corner rounds stay within each orthogonal corner's 8-unit envelope. */
function rounded(points: Point[]): string {
	let d = `M ${points[0][0]} ${points[0][1]}`;
	for (let i = 1; i < points.length - 1; i++) {
		const a = points[i - 1],
			b = points[i],
			c = points[i + 1];
		const turn = (b[0] - a[0]) * (c[1] - b[1]) - (b[1] - a[1]) * (c[0] - b[0]);
		if (!turn) {
			d += ` L ${b[0]} ${b[1]}`;
			continue;
		}
		const r = Math.min(
			8,
			distance(a, b) / 3,
			distance(b, c) / 3,
			i === points.length - 2 ? Math.max(0, distance(b, c) - 12) : 8,
		);
		if (r === 0) {
			d += ` L ${b[0]} ${b[1]}`;
			continue;
		}
		const enter = towards(b, a, r),
			leave = towards(b, c, r);
		d += ` L ${enter[0]} ${enter[1]} Q ${b[0]} ${b[1]} ${leave[0]} ${leave[1]}`;
	}
	const end = points.at(-1)!;
	return `${d} L ${end[0]} ${end[1]}`;
}

export function renderDiagram(scene: Scene): string {
	if (!scene || typeof scene !== "object") fail("scene must be an object");
	const width = positive(scene.width ?? 960, "width"),
		height = positive(scene.height, "height");
	string(scene.title, "title");
	string(scene.description, "description");
	const ids = new Set<string>();
	function id(value: string): void {
		string(value, "id");
		if (!value || ids.has(value)) fail(`duplicate or empty ID: ${value}`);
		if (/\s/u.test(value)) fail("IDs must not contain whitespace (ARIA ID references)");
		ids.add(value);
	}
	id(scene.id);
	// Reserve accessibility IDs, too: no collisions in the generated SVG DOM.
	id(`${scene.id}--title`);
	id(`${scene.id}--description`);
	function point(p: Point, what: string): void {
		if (!Array.isArray(p) || p.length !== 2) fail(`${what} must be [x,y]`);
		finite(p[0], `${what}.x`);
		finite(p[1], `${what}.y`);
		if (p[0] < 0 || p[1] < 0 || p[0] > width || p[1] > height) fail(`${what} out of bounds`);
	}
	function box(b: Box, what: string, zeroWidth = false): void {
		finite(b.x, `${what}.x`);
		finite(b.y, `${what}.y`);
		if (zeroWidth) {
			finite(b.w, `${what}.w`);
			if (b.w < 0) fail(`${what}.w negative`);
		} else positive(b.w, `${what}.w`);
		positive(b.h, `${what}.h`);
		if (b.x < 0 || b.y < 0 || b.x + b.w > width || b.y + b.h > height) fail(`${what} out of bounds`);
	}
	function text(
		x: number,
		y: number,
		value: string,
		size: number = TYPE.body,
		anchor: Label["anchor"] = "start",
		bold = false,
		style: TextStyle & { fill?: string } = {},
	): string {
		finite(x, "text.x");
		finite(y, "text.y");
		finite(size, "font size");
		if (size < TYPE.min) fail(`essential font size must be at least ${TYPE.min}`);
		if (!["start", "middle", "end"].includes(anchor)) fail("unknown text anchor");
		if (style.serif && (style.mono || style.caps)) fail("text style: serif annotations cannot also be mono or caps");
		if (!style.mono && DIGRAPH.test(value))
			fail(`ASCII operator in "${value}": use →, ←, ≤, ≥, ≠ or ⇒, or mark the text mono when it is a literal`);
		const shown = style.caps ? value.toUpperCase() : value;
		const w = textWidth(value, size, { ...style, bold }),
			left = x - (anchor === "middle" ? w / 2 : anchor === "end" ? w : 0);
		box({ x: left, y: y - size, w, h: size * 1.25 }, "text", true);
		const face =
			style.mono || style.caps
				? ` font-family="${MONO}"`
				: style.serif
					? ` font-family="${SERIF}" font-style="italic"`
					: "";
		const weight = bold ? ' font-weight="600"' : style.caps ? ' font-weight="500"' : "";
		const tracking = style.caps ? ` letter-spacing="${(size * 0.08).toFixed(2)}"` : "";
		const fill = style.fill ? ` fill="${style.fill}"` : "";
		return `<text x="${x}" y="${y}" font-size="${size}" text-anchor="${anchor}"${weight}${face}${tracking}${fill} data-estimated-width="${Math.round(w * 100) / 100}">${xml(shown)}</text>`;
	}
	function line(l: Line, what: string): { text: string; mono: boolean; bold: boolean } {
		if (typeof l === "string") return { text: l, mono: false, bold: false };
		if (!l || typeof l !== "object") fail(`${what} must be a string or {text, mono?, bold?}`);
		return { text: string(l.text, what), mono: !!l.mono, bold: !!l.bold };
	}
	function rect(b: Box, fill: string, stroke: string, radius = 0): string {
		return `<rect x="${b.x}" y="${b.y}" width="${b.w}" height="${b.h}" rx="${radius}" fill="${fill}" stroke="${stroke}"/>`;
	}
	function list<T>(value: T[] | undefined, name: string): T[] {
		if (value === undefined) return [];
		if (!Array.isArray(value)) fail(`${name} must be an array`);
		return value;
	}
	const nodes = list(scene.nodes, "nodes"),
		panels = list(scene.panels, "panels"),
		edges = list(scene.edges, "edges");
	const strips = list(scene.strips, "strips"),
		labels = list(scene.labels, "labels"),
		tables = list(scene.tables, "tables"),
		notes = list(scene.notes, "notes");
	const hexes = list(scene.hexes, "hexes"),
		bars = list(scene.bars, "bars"),
		markers = list(scene.markers, "markers");
	const nodeMap = new Map<string, Node>();
	const panelSVG = panels.map((p) => {
		if (p.id !== undefined) id(p.id);
		box(p, "panel");
		const heading =
			p.title === undefined
				? ""
				: text(p.x + 14, p.y + 28, p.title, TYPE.caps, "start", false, { caps: true, fill: FAINT });
		if (p.title !== undefined && textWidth(p.title, TYPE.caps, { caps: true }) > p.w - 28)
			fail(`panel title too wide: ${p.title}`);
		return `<g${p.id === undefined ? "" : ` id="${xml(p.id)}"`} data-kind="panel" ${attrs(p)}>${rect(p, palette.panel, palette.rule)}${heading}</g>`;
	});
	const nodeSVG = nodes.map((n) => {
		id(n.id);
		role(n.role);
		box(n, `node ${n.id}`);
		nodeMap.set(n.id, n);
		if (!Array.isArray(n.lines)) fail(`node ${n.id} lines must be an array`);
		const lines = n.lines.map((l, i) => line(l, `node ${n.id} line ${i}`));
		const neededHeight = 2 * PAD + 25 + lines.length * 24;
		if (
			n.h < neededHeight ||
			textWidth(n.title, TYPE.title, { bold: true }) > n.w - PAD * 2 ||
			lines.some((l) => textWidth(l.text, TYPE.body, l) > n.w - PAD * 2)
		)
			fail(`node ${n.id} too small for text; enlarge it`);
		const c = palette[n.role];
		return `<g id="${xml(n.id)}" data-kind="node" data-role="${n.role}" ${attrs(n)}>${rect(n, c.fill, c.stroke, 4)}${text(n.x + PAD, n.y + PAD + 20, n.title, TYPE.title, "start", true)}${lines.map((l, i) => text(n.x + PAD, n.y + PAD + 46 + i * 24, l.text, TYPE.body, "start", l.bold, { mono: l.mono, fill: MUTED })).join("")}</g>`;
	});
	// Node boxes may touch, but may not obscure one another.
	for (let i = 0; i < nodes.length; i++)
		for (let j = i + 1; j < nodes.length; j++) {
			const a = nodes[i],
				b = nodes[j];
			if (a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y)
				fail(`node collision: ${a.id} / ${b.id}`);
		}
	const stripSVG = strips.map((s) => {
		id(s.id);
		box(s, `strip ${s.id}`);
		if (!["bits", "bytes"].includes(s.unit) || typeof s.proportional !== "boolean")
			fail(`invalid strip unit/proportional`);
		if (!Array.isArray(s.segments) || !s.segments.length) fail("strip needs segments");
		let total = 0;
		for (const seg of s.segments) {
			role(seg.role);
			string(seg.label, "segment label");
			finite(seg.value, "segment value");
			if (seg.value < 0) fail("segment value must be nonnegative");
			total += seg.value;
		}
		positive(total, "segment sum");
		let cumulative = 0,
			legend = 0;
		const parts = s.segments.map((seg, i) => {
			// Boundaries come from cumulative fractions, never rounded pixel widths.
			const start = s.proportional ? cumulative / total : i / s.segments.length;
			cumulative += seg.value;
			const end = s.proportional ? cumulative / total : (i + 1) / s.segments.length;
			const x = s.x + s.w * start,
				right = i === s.segments.length - 1 ? s.x + s.w : s.x + s.w * end;
			const b = { x, y: s.y, w: right - x, h: s.h };
			box(b, "segment", true);
			const caption = `${seg.label}: ${seg.value} ${plural(seg.value, s.unit)}`;
			let label: string;
			if (textWidth(caption, TYPE.body) + 16 <= b.w && s.h >= 34)
				label = text(x + b.w / 2, s.y + s.h / 2 + 6, caption, TYPE.body, "middle");
			else label = text(s.x, s.y + s.h + 24 * ++legend, caption).replace("<text ", '<text data-legend="true" ');
			return `<g data-kind="segment" data-index="${i}" data-measure="${seg.value}" data-role="${seg.role}" data-start="${start}" data-end="${end}" ${attrs(b)}><title>${xml(caption)}</title>${rect(b, palette[seg.role].fill, palette[seg.role].stroke)}${label}</g>`;
		});
		return `<g id="${xml(s.id)}" data-kind="strip" data-unit="${s.unit}" data-proportional="${s.proportional}" data-total="${total}" ${attrs(s)}>${parts.join("")}</g>`;
	});
	const tableSVG = tables.map((t) => {
		positive(t.width, "table width");
		if (!Array.isArray(t.columns) || !t.columns.length || !Array.isArray(t.rows))
			fail("table needs columns and rows");
		for (const c of t.columns) positive(c.width, "column width");
		const sum = t.columns.reduce((v, c) => v + c.width, 0);
		if (Math.abs(sum - t.width) > 1e-8 * t.width) fail("column widths must sum to table width");
		const b = { x: t.x, y: t.y, w: t.width, h: 36 * (t.rows.length + 1) };
		box(b, "table");
		const rows = [t.columns.map((c) => c.title), ...t.rows];
		return `<g data-kind="table" ${attrs(b)}>${rows
			.map((row, ri) => {
				if (!Array.isArray(row) || row.length !== t.columns.length) fail("table row has wrong number of cells");
				let x = t.x;
				return row
					.map((cell, ci) => {
						const w = t.columns[ci].width,
							mono = ri > 0 && !!t.columns[ci].mono;
						if (textWidth(cell, TYPE.body, { mono, bold: ri === 0 }) > w - 24)
							fail("table cell too small for text");
						const cellBox = { x, y: t.y + ri * 36, w, h: 36 };
						box(cellBox, "table cell");
						x += w;
						return `<g data-kind="cell" ${attrs(cellBox)}>${rect(cellBox, ri === 0 ? palette.header : palette.paper, palette.rule)}${text(cellBox.x + 12, cellBox.y + 25, cell, TYPE.body, "start", ri === 0, { mono })}</g>`;
					})
					.join("");
			})
			.join("")}</g>`;
	});
	const hexSVG = hexes.map((h) => {
		id(h.id);
		finite(h.x, "hex.x");
		finite(h.y, "hex.y");
		const hexText = string(h.bytes, "hex bytes").trim();
		if (!/^[0-9a-f]{2}( [0-9a-f]{2})*$/i.test(hexText)) fail(`hex ${h.id}: bytes must be space-separated byte pairs`);
		const bytes = hexText.split(" ");
		const columns = h.columns ?? 16,
			cw = h.cellWidth ?? 44,
			rh = h.rowHeight ?? 40,
			base = h.offset ?? 0;
		for (const [v, what] of [
			[columns, "columns"],
			[cw, "cellWidth"],
			[rh, "rowHeight"],
		] as const)
			positive(v, `hex ${what}`);
		if (!Number.isSafeInteger(columns) || !Number.isSafeInteger(base) || base < 0)
			fail(`hex ${h.id}: columns/offset must be nonnegative integers`);
		if (cw < 36 || rh < 32) fail(`hex ${h.id}: cells too small for body-size bytes`);
		if (!Array.isArray(h.ranges)) fail(`hex ${h.id}: ranges must be an array`);
		const owner: (number | undefined)[] = new Array(bytes.length);
		h.ranges.forEach((r, ri) => {
			role(r.role);
			string(r.label, "hex range label");
			if (
				!Number.isSafeInteger(r.start) ||
				!Number.isSafeInteger(r.end) ||
				r.start < 0 ||
				r.end <= r.start ||
				r.end > bytes.length
			)
				fail(`hex ${h.id}: range ${ri} must be half-open within [0, ${bytes.length})`);
			for (let i = r.start; i < r.end; i++) {
				if (owner[i] !== undefined) fail(`hex ${h.id}: ranges ${owner[i]} and ${ri} overlap at byte ${i}`);
				owner[i] = ri;
			}
		});
		const digits = Math.max(
			2,
			(base + bytes.length - 1).toString(16).length + ((base + bytes.length - 1).toString(16).length % 2),
		);
		const offsetW = textWidth(`0x${"0".repeat(digits)}`, TYPE.body, { mono: true }) + 16;
		const rows = Math.ceil(bytes.length / columns);
		const out: string[] = [];
		for (let r = 0; r < rows; r++) {
			const y = h.y + r * rh;
			out.push(
				text(
					h.x,
					y + rh / 2 + 6,
					`0x${(base + r * columns).toString(16).padStart(digits, "0")}`,
					TYPE.body,
					"start",
					false,
					{ mono: true, fill: FAINT },
				),
			);
			for (let c = 0; c < columns && r * columns + c < bytes.length; c++) {
				const i = r * columns + c,
					rr = owner[i],
					cell = { x: h.x + offsetW + c * cw, y, w: cw, h: rh };
				box(cell, `hex ${h.id} cell`);
				const p = palette[rr === undefined ? "neutral" : h.ranges[rr].role];
				out.push(
					`<g data-kind="byte" data-index="${i}"${rr === undefined ? "" : ` data-range="${rr}"`} ${attrs(cell)}>${rect(cell, rr === undefined ? palette.paper : p.fill, p.stroke)}${text(cell.x + cw / 2, y + rh / 2 + 6, bytes[i].toLowerCase(), TYPE.body, "middle", false, { mono: true })}</g>`,
				);
			}
		}
		if (h.legend !== false)
			h.ranges.forEach((r, ri) => {
				const y = h.y + rows * rh + 16 + ri * 30,
					sw = { x: h.x + offsetW, y, w: 18, h: 18 };
				box(sw, "hex legend swatch");
				const span = r.end - r.start === 1 ? `byte ${r.start}` : `bytes ${r.start}–${r.end - 1}`;
				out.push(
					`<g data-kind="legend" data-range="${ri}">${rect(sw, palette[r.role].fill, palette[r.role].stroke)}${text(sw.x + 28, y + 16, `${r.label} · ${span}`, TYPE.body).replace("<text ", '<text data-legend="true" ')}</g>`,
				);
			});
		return `<g id="${xml(h.id)}" data-kind="hex" data-bytes="${bytes.length}" data-offset="${base}">${out.join("")}</g>`;
	});
	const barSVG = bars.map((b) => {
		id(b.id);
		for (const k of ["x", "y"] as const) finite(b[k], `bars.${k}`);
		positive(b.w, "bars.w");
		positive(b.labelWidth, "bars.labelWidth");
		positive(b.valueWidth, "bars.valueWidth");
		string(b.unit, "bars unit");
		const rh = b.rowHeight ?? 36,
			area = b.w - b.labelWidth - b.valueWidth;
		positive(rh, "bars.rowHeight");
		if (rh < 30) fail("bars rowHeight must be at least 30");
		if (area < 80) fail(`bars ${b.id}: bar area too narrow`);
		if (!Array.isArray(b.rows) || !b.rows.length) fail(`bars ${b.id}: rows required`);
		b.rows.forEach((r) => {
			role(r.role);
			string(r.label, "bar label");
			finite(r.value, "bar value");
			if (r.value < 0) fail(`bars ${b.id}: negative values need a diverging chart, not bars`);
		});
		const largest = Math.max(...b.rows.map((r) => r.value)),
			max = b.max ?? largest;
		positive(max, `bars ${b.id} max (all-zero data needs an explicit positive max)`);
		if (largest > max) fail(`bars ${b.id}: max ${max} is below a value ${largest}`);
		const out = b.rows.map((r, i) => {
			const y = b.y + i * rh,
				len = (area * r.value) / max,
				barBox = { x: b.x + b.labelWidth, y: y + 6, w: len, h: rh - 12 };
			box(barBox, "bar", true);
			if (textWidth(r.label, TYPE.body) > b.labelWidth - 12) fail(`bars ${b.id}: label too wide: ${r.label}`);
			const shown = r.display ?? `${r.value.toLocaleString("en-GB")} ${b.unit}`.trim();
			if (textWidth(shown, TYPE.body, { mono: true }) > b.valueWidth + area - len - 10)
				fail(`bars ${b.id}: value text does not fit after bar: ${shown}`);
			return `<g data-kind="bar" data-index="${i}" data-value="${r.value}" data-max="${max}" ${attrs(barBox)}>${text(b.x + b.labelWidth - 12, y + rh / 2 + 6, r.label, TYPE.body, "end")}${len > 0 ? rect(barBox, palette[r.role].fill, palette[r.role].stroke) : ""}${text(barBox.x + len + 8, y + rh / 2 + 6, shown, TYPE.body, "start", false, { mono: true })}</g>`;
		});
		const axis = `<path d="M ${b.x + b.labelWidth} ${b.y} L ${b.x + b.labelWidth} ${b.y + b.rows.length * rh}" stroke="${palette.ink}" stroke-width="1"/>`;
		box({ x: b.x, y: b.y, w: b.w, h: b.rows.length * rh }, `bars ${b.id}`);
		return `<g id="${xml(b.id)}" data-kind="bars" data-max="${max}">${axis}${out.join("")}</g>`;
	});
	const markerSVG = markers.map((mk, i) => {
		finite(mk.x, "marker.x");
		finite(mk.y, "marker.y");
		if (mk.role !== undefined) role(mk.role);
		const label = String(mk.n);
		string(label, "marker");
		if (textWidth(label, TYPE.body, { bold: true }) > 24) fail(`marker ${label}: use at most two digits`);
		box({ x: mk.x - 14, y: mk.y - 14, w: 28, h: 28 }, "marker");
		const c = palette[mk.role ?? "code"];
		return `<g data-kind="marker" data-index="${i}"><circle cx="${mk.x}" cy="${mk.y}" r="14" fill="${c.stroke}"/>${text(mk.x, mk.y + 6, label, TYPE.body, "middle", true, { fill: palette.onMarker })}</g>`;
	});
	const edgeLabels: string[] = [];
	const edgeSVG = edges.map((e) => {
		id(e.id);
		if (!["flow", "data", "optional", "error"].includes(e.kind)) fail(`unknown edge kind ${String(e.kind)}`);
		if (!Array.isArray(e.points) || e.points.length < 2) fail(`edge ${e.id} needs at least two route points`);
		for (const p of e.points) point(p, `edge ${e.id}`);
		for (let i = 1; i < e.points.length; i++) {
			const a = e.points[i - 1],
				b = e.points[i];
			if (!distance(a, b) || (a[0] !== b[0] && a[1] !== b[1]))
				fail(`edge ${e.id} must be orthogonal with distinct adjacent points`);
			if (i > 1) {
				const prev = e.points[i - 2];
				if ((a[0] - prev[0]) * (b[0] - a[0]) + (a[1] - prev[1]) * (b[1] - a[1]) < 0)
					fail(`edge ${e.id} reverses direction`);
			}
		}
		for (const [endpoint, p] of [
			[e.from, e.points[0]],
			[e.to, e.points.at(-1)!],
		] as const) {
			if (endpoint !== undefined) {
				const n = nodeMap.get(endpoint);
				if (!n) fail(`edge ${e.id} unknown endpoint ${endpoint}`);
				if (!boundary(p, n)) fail(`edge ${e.id} endpoint must touch ${endpoint} boundary`);
			}
		}
		for (const n of nodes) {
			if (n.id === e.from || n.id === e.to) continue;
			for (let i = 1; i < e.points.length; i++) {
				if (crosses(e.points[i - 1], e.points[i], n)) fail(`edge ${e.id} collision with node ${n.id}`);
				// Conservative corner envelope includes the rounded curve and stroke.
				if (i < e.points.length - 1) {
					const p = e.points[i],
						a = e.points[i - 1],
						z = e.points[i + 1];
					if ((p[0] - a[0]) * (z[1] - p[1]) !== (p[1] - a[1]) * (z[0] - p[0])) {
						const r = Math.min(8, distance(a, p) / 3, distance(p, z) / 3);
						const u = towards(p, a, r),
							v = towards(p, z, r);
						if (
							Math.min(u[0], v[0], p[0]) < n.x + n.w &&
							Math.max(u[0], v[0], p[0]) > n.x &&
							Math.min(u[1], v[1], p[1]) < n.y + n.h &&
							Math.max(u[1], v[1], p[1]) > n.y
						)
							fail(`edge ${e.id} rounded corner collision with ${n.id}`);
					}
				}
			}
		}
		const end = e.points.at(-1)!,
			previous = e.points.at(-2)!;
		if (distance(previous, end) < 12) fail(`edge ${e.id} last straight segment must be at least 12 units`);
		const base = towards(end, previous, 10),
			dx = Math.sign(end[0] - previous[0]),
			dy = Math.sign(end[1] - previous[1]);
		const arrow: Point[] = [end, [base[0] - dy * 4, base[1] + dx * 4], [base[0] + dy * 4, base[1] - dx * 4]];
		for (const p of arrow) point(p, "arrowhead");
		const arrowBox = {
			x: Math.min(...arrow.map((p) => p[0])),
			y: Math.min(...arrow.map((p) => p[1])),
			w: Math.max(...arrow.map((p) => p[0])) - Math.min(...arrow.map((p) => p[0])),
			h: Math.max(...arrow.map((p) => p[1])) - Math.min(...arrow.map((p) => p[1])),
		};
		for (const n of nodes)
			if (
				n.id !== e.from &&
				n.id !== e.to &&
				(arrow.some((p) => inside(p, n)) ||
					(arrowBox.x < n.x + n.w &&
						arrowBox.x + arrowBox.w > n.x &&
						arrowBox.y < n.y + n.h &&
						arrowBox.y + arrowBox.h > n.y))
			)
				fail(`edge ${e.id} arrowhead collision with ${n.id}`);
		const color = e.kind === "error" ? palette.error.stroke : e.kind === "data" ? palette.code.stroke : palette.ink;
		const dash =
			e.kind === "optional" ? ' stroke-dasharray="8 6"' : e.kind === "data" ? ' stroke-dasharray="2 5"' : "";
		if (e.label) {
			const { x, y, text: label } = e.label,
				w = textWidth(label, TYPE.body);
			const backing = { x: x - w / 2 - 6, y: y - 20, w: w + 12, h: 27 };
			box(backing, "edge label mask");
			edgeLabels.push(
				`<g data-kind="edge-label" data-edge="${xml(e.id)}" ${attrs(backing)}>${rect(backing, palette.paper, "none")}${text(x, y, label, TYPE.body, "middle", false, { fill: MUTED })}</g>`,
			);
		}
		return `<g id="${xml(e.id)}" data-kind="edge" data-edge-kind="${e.kind}"${e.from === undefined ? "" : ` data-from="${xml(e.from)}"`}${e.to === undefined ? "" : ` data-to="${xml(e.to)}"`} data-points="${xml(JSON.stringify(e.points))}"><path d="${rounded(e.points)}" fill="none" stroke="${color}" stroke-width="2"${dash}/><path data-kind="arrowhead" d="M ${arrow.map((p) => p.join(" ")).join(" L ")} Z" fill="${color}"/></g>`;
	});
	const labelSVG = labels.map((l) => {
		if (l.role !== undefined) role(l.role);
		return text(l.x, l.y, l.text, l.size ?? (l.caps ? TYPE.caps : TYPE.body), l.anchor ?? "start", !!l.bold, {
			mono: l.mono,
			caps: l.caps,
			serif: l.serif,
			fill: l.role ? palette[l.role].stroke : l.serif ? ANNOTATION : l.caps ? FAINT : undefined,
		});
	});
	const noteSVG = notes.map((n, i) =>
		text(16, height - 12 - (notes.length - 1 - i) * 24, n, TYPE.note, "start", false, {
			serif: true,
			fill: ANNOTATION,
		}),
	);
	return `<svg xmlns="http://www.w3.org/2000/svg" id="${xml(scene.id)}" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-labelledby="${xml(`${scene.id}--title`)} ${xml(`${scene.id}--description`)}" data-validation="geometry-only" data-semantic-review="required" font-family="'Source Sans 3', Arial, sans-serif" fill="${palette.ink}"><title id="${xml(`${scene.id}--title`)}">${xml(scene.title)}</title><desc id="${xml(`${scene.id}--description`)}">${xml(scene.description)} Automatic validation covers geometry and estimated text containment, not semantic correctness or final visual review.</desc>${rect({ x: 0, y: 0, w: width, h: height }, palette.paper, "none")}${panelSVG.join("")}${edgeSVG.join("")}${nodeSVG.join("")}${stripSVG.join("")}${tableSVG.join("")}${hexSVG.join("")}${barSVG.join("")}${edgeLabels.join("")}${labelSVG.join("")}${markerSVG.join("")}${noteSVG.join("")}</svg>`;
}
