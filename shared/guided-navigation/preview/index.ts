import { Button } from "@earendil-works/elanor-react";
import { createElement as h } from "react";
import { renderToStaticMarkup as render } from "react-dom/server";
import { AGENT, ANN } from "../fixtures.ts";
import { GuideBar } from "../guide-bar.tsx";
import type { GuideState } from "../guided.ts";
import { PREVIEW_LABELS as labels } from "../labels.ts";

const actions = { show: () => "shown" as const, dismiss() {}, follow() {}, stopFollowing() {}, back: () => true };
const bar = (state: Partial<GuideState<unknown>>) =>
	render(
		h(GuideBar, {
			actions,
			labels,
			state: { offer: undefined, following: undefined, back: undefined, status: undefined, ...state },
		}),
	);
const offer = { guide: { id: "x", by: ANN, anchor: 0, scope: "s", seq: 1, at: 1, label: "Checkout" } };
const press = (text: string, id: string) =>
	render(
		h(
			Button,
			{ density: "compact", hierarchy: "secondary", type: "button", ...({ "data-offer": id } as object) },
			text,
		),
	);
const nodes = [
	["Browser", 38, 22, 104, 46],
	["Checkout", 270, 20, 150, 60],
	["Billing", 38, 132, 104, 46],
	["Ledger", 270, 132, 150, 46],
] as const;
const cards = ["Draft spec", "Review", "Ship", "Archive"];

export default {
	group: "collaborate",
	summary: "Offer a place to another viewer: Show, Follow, Back and Dismiss, one local view at a time.",
	entry: "Pure: [`createGuidedNavigation`](guided.ts). Web: [`GuideBar`, `useGuidedNavigation`](guide-bar.tsx). Fixtures: [rectangle and lane/card hosts](fixtures.ts).",
	caption:
		"A map rectangle and a board card are two kinds of target. Show moves only this view. Back returns to where you were.",
	html: `<div class="gn">
		<div class="gn-stage">
			<svg class="gn-map" viewBox="0 0 480 240" role="img" aria-label="Map with four nodes. The outlined rectangle is your view.">
				${nodes.map(([name, x, y, w, h]) => `<g><rect class="gn-node" x="${x}" y="${y}" width="${w}" height="${h}" rx="6"/><text x="${x + w / 2}" y="${y + h / 2}">${name}</text></g>`).join("")}
				<rect class="gn-view" data-gn-view x="24" y="8" width="150" height="75" rx="6"/>
			</svg>
			<ol class="gn-board" aria-label="Board">${cards.map((c) => `<li data-card="${c}">${c}</li>`).join("")}</ol>
		</div>
		<div class="demo-row">${press("Ann points at Checkout", "ann")}${press("Pi points at Ship", "pi")}${press("Pan by hand", "hand")}</div>
		<div data-gn-bars>
			<div data-state="idle">${bar({})}</div>
			<div data-state="offer" hidden>${bar({ offer })}</div>
			<div data-state="following" hidden>${bar({ following: ANN })}</div>
			<div data-state="moved" hidden>${bar({ back: { by: AGENT, guideId: "x" } })}</div>
		</div>
		<output class="gn-status" data-gn-status>Nothing offered</output>
	</div>`,
};
