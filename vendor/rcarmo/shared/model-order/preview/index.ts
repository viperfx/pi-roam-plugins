import { ExpandLessIcon } from "@earendil-works/elanor-icons-react/expand-less";
import { ExpandMoreIcon } from "@earendil-works/elanor-icons-react/expand-more";
import { Chip, IconButton, type IconButtonProps } from "@earendil-works/elanor-react";
import { createElement as h } from "react";
import { renderToStaticMarkup as render } from "react-dom/server";
import s from "../model-order.module.css";

// Static stand-in for ModelOrder, like the transfer picker preview: the real
// component imports Pi Roam's web icons, which the catalogue page must not load.
const models = [
	{ id: "fast", label: "Fast model", hints: ["Example provider", "$0.30 / $1.20 per 1M", "128k context"] },
	{ id: "standard", label: "Standard model", hints: ["Example provider", "$1.00 / $4.00 per 1M", "Reasoning"] },
	{
		id: "deep",
		label: "Deep model",
		hints: ["Example provider", "$5.00 / $20.00 per 1M", "Reasoning · 200k context"],
	},
];

function chip(text: string, kind: string, hidden: boolean, variant: "soft" | "outline") {
	const rendered = render(h(Chip.Root, { variant, density: "compact" }, h(Chip.Label, null, text)));
	return `<span data-chip="${kind}"${hidden ? " hidden" : ""}>${rendered}</span>`;
}

function row(model: (typeof models)[number], index: number) {
	const first = index === 0;
	const last = index === models.length - 1;
	const move = (label: string, icon: typeof ExpandLessIcon, disabled: boolean, direction: string) =>
		render(
			h(
				IconButton,
				{
					type: "button",
					"aria-label": label,
					title: label,
					density: "compact",
					hierarchy: "tertiary",
					disabled,
					"data-move": direction,
				} as IconButtonProps,
				h(icon),
			),
		);
	return `<li class="${s.row}"${first ? ' data-first="true"' : ""} data-model-order-id="${model.id}">
		<span aria-hidden="true" class="${s.rank}">${index + 1}</span>
		<button type="button" class="${s.handle}" aria-label="Drag ${model.label} to reorder" data-handle>
			<span aria-hidden="true" class="${s.grip}"><i></i><i></i><i></i><i></i><i></i><i></i></span>
		</button>
		<span class="${s.main}">
			<span class="${s.labelLine}"><span class="${s.label}">${model.label}</span>
			${chip("Least powerful", "least", !first, "soft")}${chip("Fallback", "fallback", !first, "soft")}${chip("Most powerful", "most", !last, "outline")}</span>
			<span class="${s.hints}">${model.hints.map((hint) => `<span class="${s.hint}">${hint}</span>`).join("")}</span>
		</span>
		<span class="${s.controls}">${move(`Move ${model.label} towards least powerful`, ExpandLessIcon, first, "up")}${move(`Move ${model.label} towards most powerful`, ExpandMoreIcon, last, "down")}</span>
	</li>`;
}

export default {
	group: "choose",
	summary: "Rank models least to most powerful, with the first marked as the fallback.",
	entry: "Pure: [`reorderModelIds`, `moveModelId`, `reconcileModelOrder`](model-order.ts). Web: [`ModelOrder`](model-order.tsx).",
	caption:
		"Drag a handle, focus it and press the arrow keys, or use the move buttons. The first model is the least powerful fallback.",
	html: `<div class="${s.container}"><ol aria-label="Model order, least to most powerful" class="${s.list}">
		${models.map(row).join("")}
	</ol><output aria-live="polite" aria-atomic="true" class="${s.visuallyHidden}" data-announcer></output></div>`,
};
