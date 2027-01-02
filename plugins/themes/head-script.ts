// Synchronous `<head>` script (`PageHeadScripts`) that applies the remembered personal palette,
// explicit light/dark scheme, table stripes, theme colour, and cached custom properties before
// first paint. Folder-theme cache entries are not painted here: the head script cannot know
// which folder the page will show, and painting another folder's colours is worse than one
// frame of the personal palette. The page hold applies the folder entry on mount.

import { THEME_IDS } from "./catalogue.ts";
import {
	MAX_REMEMBERED_CHARS,
	MAX_REMEMBERED_TOTAL_CHARS,
	REMEMBERED_KEY,
	REMEMBERED_KEYS,
	REMEMBERED_VALUE,
	REMEMBERED_VERSION,
	THEMES_META_ATTR,
} from "./remembered.ts";

export const THEME_HEAD_SCRIPT = `(() => {
	let raw;
	try {
		raw = localStorage.getItem(${JSON.stringify(REMEMBERED_KEY)});
	} catch {
		return;
	}
	if (!raw || raw.length > ${MAX_REMEMBERED_TOTAL_CHARS}) return;
	let parsed;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return;
	}
	if (!parsed || typeof parsed !== "object") return;
	if (typeof parsed.version === "number" && parsed.version > ${REMEMBERED_VERSION}) return;
	if (parsed.version !== ${REMEMBERED_VERSION} && raw.length > ${MAX_REMEMBERED_CHARS}) return;
	const state = parsed.version === ${REMEMBERED_VERSION} ? parsed.personal : parsed;
	if (!state || typeof state !== "object") return;
	const root = document.documentElement;
	root.toggleAttribute("data-rcarmo-striped-tables", state.stripedTables === true);
	// Auto and Default tint colours belong to one rendering, not both schemes.
	const fixed = state.explicitScheme === "light" || state.explicitScheme === "dark";
	const scheme = fixed ? state.explicitScheme : root.dataset.colorScheme ??
		(typeof matchMedia === "function" && matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light");
	if ((state.renderedScheme ?? (fixed ? state.explicitScheme : null)) !== scheme) return;
	if (typeof state.palette === "string" && state.palette !== "default" && ${JSON.stringify(THEME_IDS)}.includes(state.palette)) {
		root.dataset.piTheme = state.palette;
	}
	if (fixed) {
		root.dataset.colorScheme = state.explicitScheme;
	}
	if (typeof state.themeColor === "string" && /^#[0-9a-fA-F]{6}$/.test(state.themeColor)) {
		const attr = ${JSON.stringify(THEMES_META_ATTR)};
		const existing = document.head.querySelector("meta[" + attr + "]");
		const meta = existing ?? document.createElement("meta");
		meta.name = "theme-color";
		meta.content = state.themeColor;
		if (!existing) {
			meta.setAttribute(attr, "");
			document.head.prepend(meta);
		}
	}
	if (state.vars && typeof state.vars === "object") {
		const accepted = ${REMEMBERED_VALUE.toString()};
		for (const key of ${JSON.stringify(REMEMBERED_KEYS)}) {
			const val = state.vars[key];
			if (typeof val === "string" && val.length <= 120 && accepted.test(val)) {
				root.style.setProperty(key, val);
			}
		}
	}
})();`;
