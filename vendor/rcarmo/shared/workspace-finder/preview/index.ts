import { DescriptionIcon } from "@earendil-works/elanor-icons-react/description";
import { Search } from "@earendil-works/elanor-react";
import { createElement as h } from "react";
import { renderToStaticMarkup as render } from "react-dom/server";
import s from "../path-typeahead.module.css";
import { matchFuzzyPath, splitHighlightedLabel } from "../typeahead.ts";

const paths = ["docs/map.md", "src/map.ts", "src/index.ts", "docs/release.md"];
function option(path: string) {
	const match = matchFuzzyPath("map", path);
	return render(
		h(
			"button",
			{ type: "button", className: `demo-inline ${s.option}`, hidden: !match },
			h(DescriptionIcon, { size: 14 }),
			h(
				"span",
				{ className: s.optionLabel },
				...splitHighlightedLabel(path, match?.marks).map((seg) =>
					seg.highlighted ? h("mark", null, seg.text) : seg.text,
				),
			),
		),
	);
}

const query = render(
	h(Search, {
		id: "finder-query",
		density: "compact",
		type: "text",
		rootClassName: s.inputShell,
		className: s.pathInput,
		"aria-label": "Workspace path",
		defaultValue: "map",
		autoComplete: "off",
		spellCheck: false,
	}),
);

export default {
	group: "choose",
	summary: "A path input with fuzzy matches, highlights, keyboard completion, and direct file or folder opens.",
	entry: "Web: [`WorkspacePathFinder`](path-typeahead.tsx), [`filePaneTarget`](file-pane-target.web.ts). Server: [`WorkspaceSearchPool`, `completeFolderPath`](file-search.ts). Pure: [`matchFuzzyPath`](typeahead.ts). Wire: [search schemas](schema.ts).",
	caption: "Type part of a path. Choose a match to complete the field without opening a file.",
	html: `<div class="demo-inline ${s.pathBar}">
		${query}
		<output>2 matches</output></div>
		<div class="${s.dropdown} path-list">${paths.map(option).join("")}</div>`,
};
