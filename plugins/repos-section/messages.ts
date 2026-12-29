// The plugin's texts people read: the fold row's label and its collapse/expand control.

import { reposPlugin } from "./plugin.ts";

export const messages = reposPlugin.messages({
	en: {
		// The fold row's label.
		repositories: "Repositories",
		// The fold control's label for a screen reader.
		collapse: "Collapse Repositories",
		expand: "Expand Repositories",
	},
});
