import { createElement as h } from "react";
import { renderToStaticMarkup as render } from "react-dom/server";
import { MetricCell, MetricGrid } from "../metric-grid.tsx";

export default {
	group: "inspect",
	summary: "Present labelled dashboard readings and optional detail in a responsive definition list.",
	entry: "Web: [`MetricGrid` and `MetricCell`](metric-grid.tsx).",
	caption: "The cluster readings wrap into fewer columns as the pane narrows.",
	html: render(
		h(
			MetricGrid,
			null,
			h(MetricCell, { label: "Cluster", value: "Breakwater", detail: "v9.1" }),
			h(MetricCell, { label: "Nodes", value: "2/3", detail: "online" }),
			h(MetricCell, { label: "QEMU VMs", value: "6/8", detail: "running" }),
			h(MetricCell, { label: "LXC", value: "4/4", detail: "running" }),
		),
	),
};
