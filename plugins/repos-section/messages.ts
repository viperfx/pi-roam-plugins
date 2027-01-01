// The plugin's texts people read: the fold row's label, its collapse/expand control, and the notes an open project
// shows while its children are out of reach or there are none.

import { reposPlugin } from "./plugin.ts";

export const messages = reposPlugin.messages({
	en: {
		// The fold row's label.
		repositories: "Repositories",
		// The fold control's label for a screen reader.
		collapse: "Collapse Repositories",
		expand: "Expand Repositories",
		// The Grids section's fold row label and its control's screen-reader labels.
		grids: "Grids",
		collapseGrids: "Collapse Grids",
		expandGrids: "Expand Grids",
		// Below an open project whose children can't be read.
		notAvailable: "Not available",
		// Below an open project with no sessions or sub-places.
		empty: "Nothing here",
	},
});
