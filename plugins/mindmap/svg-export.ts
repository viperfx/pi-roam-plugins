import { estimateTextLinePx, type MindmapLayoutResult } from "./layout.ts";
import type { MindmapDocument } from "./yaml-codec.ts";

export type MindmapColorScheme = "light" | "dark";

export interface MindmapSvgExport {
	readonly svg: string;
	readonly width: number;
	readonly height: number;
}

interface ExportPalette {
	readonly bg: string;
	readonly nodeBg: string;
	readonly rootBg: string;
	readonly selectedBg: string;
	readonly nodeBorder: string;
	readonly rootBorder: string;
	readonly selectedBorder: string;
	readonly text: string;
	readonly mutedText: string;
	readonly treeEdge: string;
	readonly crossEdge: string;
	readonly labelBg: string;
	readonly badgeBg: string;
}

export const MINDMAP_EXPORT_PALETTES: Readonly<Record<MindmapColorScheme, ExportPalette>> = {
	light: {
		bg: "#F7F7F5",
		nodeBg: "#FFFFFF",
		rootBg: "#EEF5FA",
		selectedBg: "#E6F2FB",
		nodeBorder: "#C9D1DC",
		rootBorder: "#3683AA",
		selectedBorder: "#246B91",
		text: "#1D2330",
		mutedText: "#556070",
		treeEdge: "#7A8699",
		crossEdge: "#3683AA",
		labelBg: "#F0F5F9",
		badgeBg: "#E6EBF2",
	},
	dark: {
		bg: "#16181F",
		nodeBg: "#1F2430",
		rootBg: "#1D2D3D",
		selectedBg: "#21364A",
		nodeBorder: "#353E4F",
		rootBorder: "#4D9ABF",
		selectedBorder: "#83CCD2",
		text: "#EDF1F7",
		mutedText: "#9AA6B8",
		treeEdge: "#6E7B8F",
		crossEdge: "#6BC1E0",
		labelBg: "#1D2733",
		badgeBg: "#2B3344",
	},
};

export const MAX_EXPORT_PNG_SIDE = 4096;
const EXPORT_PADDING = 36;
const EXPORT_LINE_HEIGHT = 18;

export function escapeXml(value: string): string {
	return value
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;")
		.replaceAll("'", "&apos;");
}

/**
 * Render a standalone, self-contained `<svg>` snapshot of the mind map in `"light"` or `"dark"` scheme.
 * Uses pure SVG primitives (no `<foreignObject>` or external URLs) so both `.svg` files and
 * browser `<canvas>` `.png` rasterization work offline without canvas tainting.
 */
export function renderMindmapExportSvg(
	doc: MindmapDocument,
	layoutResult: MindmapLayoutResult,
	options: {
		readonly scheme: MindmapColorScheme;
		readonly selectedNodeId?: string | null | undefined;
	},
): MindmapSvgExport {
	const palette = MINDMAP_EXPORT_PALETTES[options.scheme];
	const { bounds } = layoutResult;
	const minX = Math.floor(bounds.minX - EXPORT_PADDING);
	const minY = Math.floor(bounds.minY - EXPORT_PADDING);
	const width = Math.max(160, Math.ceil(bounds.width + EXPORT_PADDING * 2));
	const height = Math.max(120, Math.ceil(bounds.height + EXPORT_PADDING * 2));

	const parts: string[] = [];
	parts.push(
		`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="${minX} ${minY} ${width} ${height}" data-mindmap-export="${options.scheme}" data-mindmap-layout="${escapeXml(doc.layout)}">`,
	);
	parts.push(
		`<defs><marker id="mindmap-export-arrow" viewBox="0 -5 10 10" refX="8" refY="0" markerWidth="6" markerHeight="6" orient="auto"><path d="M0,-4.5L10,0L0,4.5" fill="${palette.crossEdge}"/></marker></defs>`,
	);
	parts.push(`<rect x="${minX}" y="${minY}" width="${width}" height="${height}" fill="${palette.bg}"/>`);

	parts.push(
		`<g data-layer="tree-edges" fill="none" stroke="${palette.treeEdge}" stroke-width="1.75" stroke-linecap="round">`,
	);
	for (const edge of layoutResult.treeEdges) {
		parts.push(`<path data-edge="${escapeXml(edge.key)}" d="${edge.path}"/>`);
	}
	parts.push("</g>");

	parts.push(`<g data-layer="cross-links">`);
	for (const link of layoutResult.crossLinks) {
		parts.push(
			`<path data-crosslink="${escapeXml(link.key)}" d="${link.path}" fill="none" stroke="${palette.crossEdge}" stroke-width="2" stroke-dasharray="6 4" marker-end="url(#mindmap-export-arrow)"/>`,
		);
		if (link.label) {
			const pillW = Math.max(32, estimateTextLinePx(link.label) + 14);
			const pillH = 20;
			parts.push(
				`<rect x="${Math.round((link.labelX - pillW / 2) * 10) / 10}" y="${Math.round((link.labelY - pillH + 5) * 10) / 10}" width="${pillW}" height="${pillH}" rx="10" fill="${palette.labelBg}" stroke="${palette.crossEdge}" stroke-width="1"/>`,
			);
			parts.push(
				`<text x="${link.labelX}" y="${link.labelY}" text-anchor="middle" fill="${palette.crossEdge}" font-family="system-ui, -apple-system, sans-serif" font-size="11" font-style="italic">${escapeXml(link.label)}</text>`,
			);
		}
	}
	parts.push("</g>");

	parts.push(`<g data-layer="nodes" font-family="system-ui, -apple-system, sans-serif" font-size="13">`);
	for (const item of layoutResult.nodes) {
		const isRoot = item.depth === 0;
		const isSelected = options.selectedNodeId === item.id;
		const fill = isSelected ? palette.selectedBg : isRoot ? palette.rootBg : palette.nodeBg;
		const stroke = isSelected ? palette.selectedBorder : isRoot ? palette.rootBorder : palette.nodeBorder;
		const strokeWidth = isSelected || isRoot ? "2" : "1.25";
		const fontWeight = isRoot ? "600" : "400";

		const rx = Math.round((item.x - item.width / 2) * 10) / 10;
		const ry = Math.round((item.y - item.height / 2) * 10) / 10;

		parts.push(`<g data-node-id="${escapeXml(item.id)}">`);
		parts.push(
			`<rect x="${rx}" y="${ry}" width="${item.width}" height="${item.height}" rx="8" ry="8" fill="${fill}" stroke="${stroke}" stroke-width="${strokeWidth}"/>`,
		);

		const lineCount = item.lines.length;
		const firstBaselineY = Math.round((item.y - ((lineCount - 1) * EXPORT_LINE_HEIGHT) / 2 + 4.5) * 10) / 10;
		const textCenterX = item.hiddenChildCount > 0 ? item.x - 10 : item.x;

		parts.push(
			`<text x="${textCenterX}" y="${firstBaselineY}" text-anchor="middle" fill="${palette.text}" font-weight="${fontWeight}">`,
		);
		for (let i = 0; i < lineCount; i += 1) {
			const dy = i === 0 ? "0" : String(EXPORT_LINE_HEIGHT);
			parts.push(`<tspan x="${textCenterX}" dy="${dy}">${escapeXml(item.lines[i] ?? "")}</tspan>`);
		}
		parts.push("</text>");

		if (item.hiddenChildCount > 0) {
			const badgeText = `+${item.hiddenChildCount}`;
			const badgeX = Math.round((item.x + item.width / 2 - 26) * 10) / 10;
			const badgeY = Math.round((item.y - 9) * 10) / 10;
			parts.push(
				`<rect x="${badgeX}" y="${badgeY}" width="20" height="18" rx="9" fill="${palette.badgeBg}" stroke="${palette.nodeBorder}" stroke-width="1"/>`,
			);
			parts.push(
				`<text x="${badgeX + 10}" y="${item.y + 3.5}" text-anchor="middle" fill="${palette.mutedText}" font-size="10" font-weight="600">${escapeXml(badgeText)}</text>`,
			);
		}
		parts.push("</g>");
	}
	parts.push("</g></svg>");

	return {
		svg: parts.join(""),
		width,
		height,
	};
}

export function computePngExportDimensions(
	width: number,
	height: number,
	preferredScale = 2,
): { readonly pixelWidth: number; readonly pixelHeight: number; readonly scale: number } {
	const safeW = Math.max(1, width);
	const safeH = Math.max(1, height);
	const scale = Math.min(Math.max(0.01, preferredScale), MAX_EXPORT_PNG_SIDE / safeW, MAX_EXPORT_PNG_SIDE / safeH);
	return {
		scale,
		pixelWidth: Math.min(MAX_EXPORT_PNG_SIDE, Math.max(1, Math.floor(safeW * scale))),
		pixelHeight: Math.min(MAX_EXPORT_PNG_SIDE, Math.max(1, Math.floor(safeH * scale))),
	};
}

/**
 * Rasterize a standalone `MindmapSvgExport` into a PNG `Blob` in the browser.
 * Strictly caps output pixel dimensions to `MAX_EXPORT_PNG_SIDE` (`4096px`).
 */
export async function rasterizeMindmapSvgToPng(exported: MindmapSvgExport, preferredScale = 2): Promise<Blob> {
	const { pixelWidth, pixelHeight } = computePngExportDimensions(exported.width, exported.height, preferredScale);

	const dataUrl = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(exported.svg)}`;
	const image = new Image();
	image.decoding = "async";
	await new Promise<void>((resolve, reject) => {
		image.onload = () => resolve();
		image.onerror = () => reject(new Error("Browser could not rasterize mind map SVG."));
		image.src = dataUrl;
	});

	const canvas = document.createElement("canvas");
	canvas.width = pixelWidth;
	canvas.height = pixelHeight;
	const ctx = canvas.getContext("2d");
	if (!ctx) {
		throw new Error("2D canvas context is unavailable for PNG export.");
	}
	ctx.drawImage(image, 0, 0, pixelWidth, pixelHeight);

	return await new Promise<Blob>((resolve, reject) => {
		canvas.toBlob((blob) => {
			if (blob) resolve(blob);
			else reject(new Error("Canvas PNG encoding returned an empty result."));
		}, "image/png");
	});
}
