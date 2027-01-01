// The plugin on the page: the Repositories section of the coding app's sidebar.

import { defineFacet, Translations } from "@earendil-works/pi-roam/v1";
import { CodingRailSections } from "@earendil-works/pi-roam/v1/web/coding";
import { messages } from "./messages.ts";
import { reposPlugin } from "./plugin.ts";
import { GridsSection, ReposSection } from "./src/rail.tsx";

export default defineFacet((_host, self) => {
	// Grids sit just below Pinned (10) and above everything else (Repositories 25, the tree 50), so grids nested under
	// hidden project folders are always in reach; Repositories above the tree (order 50), below Pinned and a Projects
	// section (20).
	self.contribute(CodingRailSections, [
		{ slot: "body", part: reposPlugin.id("grids-section"), order: 15, component: GridsSection },
		{ slot: "body", part: reposPlugin.id("repos"), order: 25, component: ReposSection },
	]);
	self.contribute(Translations, messages.translations);
});
