import { Button, TextArea } from "@earendil-works/elanor-react";
import { createElement as h } from "react";
import { renderToStaticMarkup as render } from "react-dom/server";
import { sendLabels as t } from "../messages.ts";
import s from "../send-to-agent.module.css";

// Render the review inline: the Pi popover and its conversation are host-only.
const trigger = render(
	h(
		Button,
		{ density: "compact", hierarchy: "secondary", "aria-expanded": false, "aria-controls": "review-sample" },
		t.paneSendTitle,
	),
);
const note = render(
	h(TextArea, { id: "sample-note", "aria-label": t.paneSendNote, placeholder: t.paneSendNote, maxLength: 4000 }),
);

export default {
	group: "collaborate",
	summary: "Review a bounded pane snapshot and optional note before sending to the agent or posting to main chat.",
	entry: "Web: [`SendToAgent`, `SendToChosenAgent`, `usePaneSend`](send-to-agent.tsx), [`RecipientPicker`](recipient-picker.tsx), [`usePaneSendDeadline`](use-deadline.ts). Catalogue: [translated labels](messages.ts). Tests: [`sendStandIn`](test/stand-in.ts).",
	caption: "Review one reference. This example has no conversation and cannot send.",
	html: `<div class="demo-row"><strong>Breakwater · Harbour</strong>${trigger}</div>
		<div id="review-sample" class="${s.popup}" hidden><strong>Proxmox</strong><div class="${s.preview}">Proxmox cluster: Breakwater<br>Node: Harbour</div>
		<span>${t.paneSendHint}</span>
		${note}
		<div class="${s.actions}">${render(h(Button, { density: "compact", hierarchy: "secondary" }, "Cancel"))}${render(h(Button, { density: "compact", disabled: true }, t.paneSendAction))}</div></div>`,
};
