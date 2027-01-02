import { type Camera, type ViewSize, viewOf } from "../geometry.ts";

// The two panels repeat one fictional world at the same scale. Only the camera bounds differ.
const nodes = [
	{ x: 16, y: 62, w: 48, h: 24, label: "Browser" },
	{ x: 97, y: 75, w: 34, h: 24, label: "API" },
	{ x: 164, y: 107, w: 38, h: 24, label: "Ledger" },
];
const world = `<path class="viewport-world-links" d="M64 74 H80 V87 H97 M131 87 H147 V119 H164"/>${nodes
	.map(
		({ x, y, w, h, label }) =>
			`<rect class="viewport-world-node" x="${x}" y="${y}" width="${w}" height="${h}" rx="4"/><text x="${x + w / 2}" y="${y + h / 2}" text-anchor="middle" dominant-baseline="central">${label}</text>`,
	)
	.join("")}`;

function panel(label: string, size: ViewSize, camera: Camera) {
	const { x, y, w, h } = viewOf(camera, size);
	const visible = nodes.filter(
		(node) => node.x >= x && node.x + node.w <= x + w && node.y >= y && node.y + node.h <= y + h,
	);
	return `<div class="viewport-panel">
		<svg viewBox="0 0 220 170" role="img" aria-label="${label} camera bounds over the shared map: ${visible.map((node) => node.label).join(" and ")}">
			<rect class="viewport-world-edge" x="1" y="1" width="218" height="168" rx="6"/>
			${world}
			<rect data-camera-window x="${x}" y="${y}" width="${w}" height="${h}" rx="3"/>
		</svg>
		<strong>${label} view</strong> <small>${size.width} × ${size.height} px · ${camera.zoom} px per world unit</small>
	</div>`;
}

export default {
	group: "inspect",
	summary: "Keep a private world-space camera for a map view.",
	entry: "Pure: [`geometry`](geometry.ts), [`framing`](framing.ts), [`CameraStore`](camera.ts).",
	caption:
		"The dashed outlines show what each camera sees on the same map. One viewer’s zoom does not change the other view.",
	html: `<div class="viewport-compare">${panel("Wide", { width: 800, height: 400 }, { x: 3, y: 35, zoom: 5 })}${panel("Narrow", { width: 320, height: 480 }, { x: 96, y: 8, zoom: 3 })}</div>`,
};
