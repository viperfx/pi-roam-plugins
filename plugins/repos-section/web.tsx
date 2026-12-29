// The plugin on the page: the Repositories section of the coding app's sidebar.

import { defineFacet, Translations } from "@earendil-works/pi-roam/v1";
import { CodingRailSections } from "@earendil-works/pi-roam/v1/web/coding";
import { messages } from "./messages.ts";
import { reposPlugin } from "./plugin.ts";
import { ReposSection } from "./src/rail.tsx";

export default defineFacet((_host, self) => {
	// Above the tree (order 50), below Pinned (10) and a Projects section (20).
	self.contribute(CodingRailSections, [
		{ slot: "body", part: reposPlugin.id("repos"), order: 25, component: ReposSection },
	]);
	self.contribute(Translations, messages.translations);
});
