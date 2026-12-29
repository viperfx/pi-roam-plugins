// The plugin's texts people read: the section heading and its fold control.

import { reposPlugin } from "./plugin.ts";

export const messages = reposPlugin.messages({
	en: {
		// The section heading.
		repositories: "Repositories",
		// The fold control's label for a screen reader.
		collapse: "Collapse Repositories",
		expand: "Expand Repositories",
	},
});
