import { createElement as h } from "react";
import { renderToStaticMarkup as render } from "react-dom/server";
import { Sunburst } from "../sunburst.tsx";

// Fictional data only: an invented home folder.
const tree = {
	name: "/home/example",
	size: 100,
	children: [
		{
			name: "Videos",
			size: 42,
			children: [
				{ name: "holiday.mp4", size: 25 },
				{ name: "screen-casts", size: 17 },
			],
		},
		{
			name: "Projects",
			size: 31,
			children: [
				{ name: "website", size: 18 },
				{ name: "notes", size: 13 },
			],
		},
		{ name: "Photos", size: 17 },
		{ name: "(other)", size: 10 },
	],
};

// This specimen is static. Keep the real chart geometry, but don't advertise
// the live component's SVG controls or breadcrumb as interactive here.
const staticChart = (markup: string) =>
	markup
		.replace('role="group"', 'role="img"')
		.replace(/\s(?:tabindex="-?\d+"|role="button")/gi, "")
		.replace(/<button type="button"([^>]*)>/g, "<span$1>")
		.replaceAll("</button>", "</span>");

export default {
	group: "inspect",
	summary: "Draw a weighted tree as concentric rings, with zoom and a breadcrumb.",
	entry: "Pure: [`layoutSunburst`](sunburst.ts). Web: [`Sunburst`](sunburst.tsx).",
	caption:
		"Static example: angles show shares of the parent, so Videos is 42% of this fictional home folder. In Daisy, select a segment to zoom in or select the centre to go up.",
	html: staticChart(
		render(
			h(Sunburst, {
				root: tree,
				size: 360,
				labels: {
					chart: "Storage sunburst for /home/example",
					summary: "Total 100 units. Videos 42, Projects 31, Photos 17, Other 10.",
					root: "/home/example",
					zoomOut: (parent: string) => `Go up to ${parent}`,
					segment: (node: { name: string; size: number }) => `${node.name}, ${node.size} units`,
					formatSize: (size: number) => `${size} units`,
				},
			}),
		),
	),
};
