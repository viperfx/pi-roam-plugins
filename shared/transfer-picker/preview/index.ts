import { ChevronLeftIcon } from "@earendil-works/elanor-icons-react/chevron-left";
import { ChevronRightIcon } from "@earendil-works/elanor-icons-react/chevron-right";
import { IconButton, Search } from "@earendil-works/elanor-react";
import { createElement as h } from "react";
import { renderToStaticMarkup as render } from "react-dom/server";
import s from "../transfer-picker.module.css";

// Keep selection native in the static page: SearchableDropdown needs a mounted Base UI combobox.
function pane(title: string, repos: string[]) {
	const search = `Search ${title.toLowerCase()} repositories`;
	const field = render(
		h(Search, {
			id: `repos-${title}`,
			density: "compact",
			"aria-label": search,
			placeholder: "Search repositories",
			autoComplete: "off",
		}),
	);
	return `<section aria-label="${title} repositories" class="${s.transferPane}">
		<div class="${s.paneHeader}"><span class="${s.paneTitle}">${title} repositories</span><output class="${s.countBadge}">${repos.length}</output></div>
		<div class="repos">${field}<small>breakwater</small>
		${repos.map((repo) => `<label><input type="checkbox" ${repo === "gateway" ? "checked" : ""}>${repo}</label>`).join("")}
		<small data-empty hidden>No matches</small></div></section>`;
}

function action(label: string, icon: typeof ChevronRightIcon, disabled = false) {
	return render(h(IconButton, { hierarchy: "secondary", "aria-label": label, title: label, disabled }, h(icon)));
}

export default {
	group: "choose",
	summary: "Search two grouped lists and move one or more items between them.",
	entry: "Web: [`TransferPicker`](transfer-picker.tsx).",
	caption: "Filter each list and move selected repositories with the arrows. Filtering keeps your selection.",
	html: `<div class="${s.container}"><div class="${s.transferGrid}">
		${pane("Available", ["gateway", "web-client", "cache-tools"])}
		<div class="${s.transferControls}">
		${action("Track selected repositories", ChevronRightIcon)}
		${action("Stop tracking selected repositories", ChevronLeftIcon, true)}</div>
		${pane("Tracked", ["release-notes", "charts"])}</div></div>`,
};
