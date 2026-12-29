import { DescriptionIcon } from "@earendil-works/elanor-icons-react/description";
import { createElement as h } from "react";
import { renderToStaticMarkup as render } from "react-dom/server";
import { choice } from "../../../scripts/site/controls.tsx";

const file = render(h(DescriptionIcon, { size: 16 }));

export default {
	group: "integrate",
	summary: "Match closable side tabs or a local Thing in one area and spare unsaved files.",
	entry: "[`closableSidePaneIds` and `closableThingPaneId`](pane-close.ts), [local Thing hook](use-session-thing-tab.ts), [draft protection](protection.ts). Contract: [`thingCloseContract`](thing-close.ts). Worker: [`thingCloseWorker`](thing-close.worker.ts).",
	caption: "Match a tab by route. An unsaved draft stays open.",
	html: `
		<div class="demo-row"><strong>Close request</strong>${choice("Requested file", ["notes.md", "draft.md"])}</div>
		<div class="demo-line"><span class="demo-inline">${file}notes.md</span><small>Saved</small></div>
		<div class="demo-line"><span class="demo-inline">${file}draft.md</span><small>Unsaved</small></div>
		<output>Would close notes.md only</output>`,
};
