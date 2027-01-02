// Personal appearance preferences, the editable theme Thing kind, and shared
// theme catalogue exports for `rcarmo.themes`.
//
// Stored identity: plugin `rcarmo.themes`, kind `theme`
// (`rcarmo.themes.theme`), preference names and the theme state shape below
// are keys in stored rows. Renaming any of them orphans existing themes
// instead of moving them; see README/SECURITY.

import {
	bool,
	editor,
	type IdOf,
	int,
	method,
	nul,
	obj,
	oneOf,
	opt,
	type Schema,
	str,
	union,
	viewer,
	WorkspaceId,
} from "@earendil-works/pi-roam/v1";
import {
	DEFAULT_TINT_OPTIONS,
	normaliseHexTint,
	resolveThemePreset,
	THEME_ALIASES,
	THEME_IDS,
	type ThemeId,
	type ThemeMode,
	type ThemePalette,
	type ThemePreset,
	WEB_THEME_PRESETS,
} from "./catalogue.ts";
import { messages } from "./messages.ts";
import { themesPlugin } from "./plugin.ts";
import {
	type EditablePalette,
	PALETTE_TOKENS,
	SYNTAX_ROLES,
	TERMINAL_ROLES,
	type ThemeSummary,
	type ThemeThingState,
} from "./theme-state.ts";

export {
	DEFAULT_TINT_OPTIONS,
	normaliseHexTint,
	resolveThemePreset,
	THEME_ALIASES,
	THEME_IDS,
	type ThemeId,
	type ThemeMode,
	type ThemePalette,
	type ThemePreset,
	WEB_THEME_PRESETS,
};
export { messages } from "./messages.ts";
export type { EditablePalette, ThemeSummary, ThemeThingState };

/** The person's chosen colour palette across Pi Roam pages (`default` keeps Pi Roam's native tokens). */
export const PalettePreference = themesPlugin.preference<ThemeId>("palette", {
	version: 1,
	schema: oneOf(...THEME_IDS),
	default: "default",
});

/** Shade alternating table body rows, independently of the selected palette. */
export const StripedTablesPreference = themesPlugin.preference<boolean>("striped-tables", {
	version: 1,
	schema: bool(),
	default: false,
});

/** Optional `#rrggbb` accent override applied only when `PalettePreference` is `"default"`. */
export const TintPreference = themesPlugin.preference<string>("tint", {
	version: 1,
	schema: str({ max: 7, pattern: "^(|#[0-9a-fA-F]{6})$" }),
	default: "",
});

/**
 * Personal escape hatch: ignore folder theme Things and always use the
 * palette chosen above. Default off — a folder theme is a place property and
 * wins over the personal palette until a person opts out here.
 */
export const IgnoreFolderThemesPreference = themesPlugin.preference<boolean>("ignore-folder-themes", {
	version: 1,
	schema: bool(),
	default: false,
});

// --- Theme Thing ---------------------------------------------------------------

/** Every stored colour: `#rrggbb` only, so a theme can never inject CSS. */
const HexColour = str({ max: 7, pattern: "^#[0-9a-f]{6}$" });

function colourMap(roles: readonly string[]): Schema<Record<string, string>> {
	return obj(Object.fromEntries(roles.map((role) => [role, HexColour]))) as Schema<Record<string, string>>;
}

/** A complete editable palette; syntax/terminal keys are fixed vocabularies. */
export const EditablePaletteSchema = obj({
	...Object.fromEntries(PALETTE_TOKENS.map((token) => [token, HexColour])),
	syntax: colourMap(SYNTAX_ROLES),
	terminal: colourMap(TERMINAL_ROLES),
	monochrome: bool(),
}) as Schema<EditablePalette>;

/** Stored theme state, version 1 (see `theme-state.ts` for semantics). */
export const ThemeStateSchema = obj({
	base: str({ max: 64 }),
	mode: oneOf("light", "dark", "auto"),
	light: union([EditablePaletteSchema, nul()]),
	dark: union([EditablePaletteSchema, nul()]),
	glow: bool(),
	stripedTables: union([bool(), nul()]),
	active: bool(),
	revision: int({ min: 0 }),
	updatedAt: int({ min: 0 }),
}) as Schema<ThemeThingState>;

/** Name/mode/active only: what the catalogue tick gives without Read. */
export const ThemeSummarySchema = obj({
	mode: oneOf("light", "dark", "auto"),
	active: bool(),
}) as Schema<ThemeSummary>;

/** The theme editor view (`rcarmo.themes.editor`). */
export const ThemeEditorView = themesPlugin.view("editor");

/**
 * An editable theme living in a folder. The v1 declaration below was
 * people-only; v3 (see `ThemeKind`) gives agents the same role rules as
 * people: make at Editor of the place, Read at Viewer, Configure (save/
 * activate) at Editor, while the catalogue tick gives only the summary.
 * The folder owns its selection, so a moved Thing cannot replace the
 * destination choice. Disable here opts a subtree out.
 */
export const ThemeKindV1 = themesPlugin.thing("theme", {
	version: 1,
	make: { atLeast: editor, for: "people" },
	state: { theme: ThemeStateSchema, summary: ThemeSummarySchema },
	methods: {
		/** Replaces the whole theme state (revision-fenced); activation is not changed by save. */
		save: method(obj({ theme: ThemeStateSchema, expectedRevision: int({ min: 0 }) }), ThemeStateSchema),
		/** Selects this theme or clears its selection in its home folder. */
		setActive: method(obj({ active: bool(), expectedRevision: int({ min: 0 }) }), ThemeStateSchema),
	},
	ticks: {
		read: { label: messages.message("tickRead"), for: "people", atLeast: viewer, gives: ["theme"] },
		catalog: { label: messages.message("tickCatalog"), atLeast: viewer, gives: ["summary"] },
		configure: {
			label: messages.message("tickConfigure"),
			for: "people",
			atLeast: editor,
			gives: ["read", "catalog", "save", "setActive"],
		},
	},
	input: obj({
		/** Built-in palette id to duplicate from. */
		base: opt(str({ max: 64 })),
		/** A full theme to copy (duplicate/import); forced inactive on make. */
		theme: opt(ThemeStateSchema),
	}),
});

// Even an optional argument changes Chord's fingerprint. Keep the v1 wire
// declaration above; old requests can only act in the reference's workspace.
export const ThemeKindV2 = ThemeKindV1.evolve((e) =>
	e.args("setActive", obj({ active: bool(), expectedRevision: int({ min: 0 }), expectedHome: opt(WorkspaceId) })),
);

// v3: agents under the same role rules as people (#474). Only the audience
// of the read/configure ticks and of make changes; no member or wire shape
// does, so the tick edit restates what read already gives.
export const ThemeKind = ThemeKindV2.evolve((e) => e.changeTick("read", { gives: ["theme"] }), {
	for: { read: "all", configure: "all" },
	make: { atLeast: editor },
});

export type ThemeThingId = IdOf<typeof ThemeKind>;
export const ThemeThingId = str<ThemeThingId>({ min: 1, max: 120 });
