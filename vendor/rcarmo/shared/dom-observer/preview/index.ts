import { DescriptionIcon } from "@earendil-works/elanor-icons-react/description";
import { Button } from "@earendil-works/elanor-react";
import { createElement as h } from "react";
import { renderToStaticMarkup as render } from "react-dom/server";

const toggle = (label: string) => render(h(Button, { density: "compact", hierarchy: "secondary" }, label));

export default {
	group: "integrate",
	summary: "Check added and removed subtrees before rescanning the page.",
	entry: "Web: [`changesSubtree`](changes.ts).",
	caption: "Toggle the file tab or the change count. Only the tab matches the watched subtree.",
	html: `<div class="demo-inline">${toggle("Toggle pane")}${toggle("Toggle badge")}</div>
		<div class="demo-line"><span class="demo-inline" data-tabs>${render(h(DescriptionIcon, { size: 16 }))}notes.md</span><small>2 changes</small></div>
		<output>Watching for pane tabs</output>`,
};
