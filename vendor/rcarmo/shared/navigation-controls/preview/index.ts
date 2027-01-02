import { Button } from "@earendil-works/elanor-react";
import { createElement as h } from "react";
import { renderToStaticMarkup as render } from "react-dom/server";

function control(action: string, text: string, label: string) {
	const props = {
		"data-zoom": action,
		"aria-label": label,
		density: "compact",
		hierarchy: "secondary",
		type: "button",
	} as const;
	return render(h(Button, props, text));
}

export default {
	group: "inspect",
	summary: "Change scale or recenter a diagram from an overview of its visible world.",
	entry: "Web: [`ZoomStrip`, `NavigationHint`](zoom-strip.tsx), [`OverviewMap`](overview-map.tsx). Pure: [`projectOverview`](overview-projection.ts).",
	caption: "Zoom or fit the diagram. Click the overview, or focus it and use the arrow keys to move the view.",
	html: `<div class="navigation-demo">
		<svg viewBox="0 0 188 116" data-world role="img" aria-label="Three example services"><g><rect x="12" y="46" width="40" height="24"/><rect x="73" y="18" width="40" height="24"/><rect x="134" y="66" width="40" height="24"/></g></svg>
		<button type="button" class="overview-trigger" data-overview aria-label="Recenter on services" aria-description="Click to recenter, or pan with the arrow keys"><svg viewBox="0 0 188 116" aria-hidden="true"><rect x="12" y="46" width="40" height="24"/><rect x="73" y="18" width="40" height="24"/><rect x="134" y="66" width="40" height="24"/><rect x="0" y="0" width="188" height="116" data-window/></svg></button>
		<div class="demo-row" role="group" aria-label="Zoom">${control("out", "−", "Zoom out")}<output>100%</output>${control("in", "+", "Zoom in")}${control("fit", "Fit", "Fit")}</div>
	</div>`,
};
