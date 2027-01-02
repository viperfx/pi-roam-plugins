// Browser-local remembered theme state for zero-flash first paint before Chord's WebSocket connects.
//
// Version 2 adds a per-workspace folder-theme cache beside the personal
// palette: when the apply component mounts in a folder it can paint the
// remembered folder theme immediately, then live resolution replaces it.
// Version 1 entries (personal only, no `version` field) still read. Every
// field is strictly validated against fixed vocabularies; anything stale,
// oversized or from a newer version falls back to the personal palette —
// never to another folder's colours. The head script paints only the
// personal entry (it cannot know the folder reliably before the page loads);
// folder entries are applied by the page hold on mount.

import { normaliseHexTint, resolveThemePreset, THEME_IDS, type ThemeId, type ThemeMode } from "./catalogue.ts";
import { deriveSemanticVariables } from "./derive.ts";
import { themesPlugin } from "./plugin.ts";

export const REMEMBERED_KEY = themesPlugin.id("remembered");
export const THEMES_META_ATTR = "data-rcarmo-themes-color";
export const REMEMBERED_VERSION = 2;

export interface RememberedThemeState {
	readonly palette: ThemeId;
	readonly tint: string;
	readonly stripedTables: boolean;
	readonly ignoreFolderThemes?: boolean;
	readonly explicitScheme: ThemeMode | null;
	readonly renderedScheme?: ThemeMode;
	readonly themeColor: string | null;
	readonly vars: Readonly<Record<string, string>>;
}

/** A remembered folder theme for one workspace. */
export interface RememberedFolderTheme {
	readonly thing: string;
	readonly name: string;
	readonly mode: ThemeMode | "auto";
	readonly glow: boolean;
	readonly stripedTables: boolean;
	readonly explicitScheme: ThemeMode | null;
	readonly renderedScheme?: ThemeMode;
	readonly themeColor: string | null;
	readonly vars: Readonly<Record<string, string>>;
	readonly updatedAt: number;
}

const VALID_IDS: ReadonlySet<string> = new Set(THEME_IDS);
const HEX = /^#[0-9a-f]{6}$/i;
const ID_SHAPE = /^[A-Za-z0-9._~-]{1,200}$/;

// Every palette and tint uses the same fixed token vocabulary. Keep both restore paths in sync.
export const MAX_REMEMBERED_CHARS = 16 * 1024;
/** Whole v2 entry cap (personal + up to MAX_FOLDER_ENTRIES folder themes). */
export const MAX_REMEMBERED_TOTAL_CHARS = 128 * 1024;
export const MAX_FOLDER_ENTRIES = 8;
export const REMEMBERED_KEYS = Object.keys(deriveSemanticVariables(resolveThemePreset("dracula").dark!, "dark"));
export const REMEMBERED_VALUE =
	/^(?:#[0-9a-f]{6}(?:[0-9a-f]{2})?|rgba?\([0-9.,% /]+\)|(?:[0-9]+px ){4}rgb\([0-9.% /]+\))$/i;

function safeStorage(): Storage | undefined {
	try {
		return localStorage;
	} catch {
		return undefined;
	}
}

function readVars(value: unknown): Record<string, string> {
	const vars: Record<string, string> = {};
	if (value !== null && typeof value === "object" && !Array.isArray(value)) {
		for (const k of REMEMBERED_KEYS) {
			const v = (value as Record<string, unknown>)[k];
			if (typeof v === "string" && v.length <= 120 && REMEMBERED_VALUE.test(v)) vars[k] = v;
		}
	}
	return vars;
}

function readPersonal(parsed: Record<string, unknown>): RememberedThemeState {
	const palette =
		typeof parsed.palette === "string" && VALID_IDS.has(parsed.palette) ? (parsed.palette as ThemeId) : "default";
	const tint = typeof parsed.tint === "string" ? normaliseHexTint(parsed.tint) : "";
	const explicitScheme =
		parsed.explicitScheme === "light" || parsed.explicitScheme === "dark" ? parsed.explicitScheme : null;
	const themeColor = typeof parsed.themeColor === "string" && HEX.test(parsed.themeColor) ? parsed.themeColor : null;
	return {
		palette,
		tint,
		stripedTables: parsed.stripedTables === true,
		ignoreFolderThemes: parsed.ignoreFolderThemes === true,
		explicitScheme,
		...(parsed.renderedScheme === "dark" || parsed.renderedScheme === "light"
			? { renderedScheme: parsed.renderedScheme }
			: {}),
		themeColor,
		vars: readVars(parsed.vars),
	};
}

function readFolderEntry(value: unknown): RememberedFolderTheme | null {
	if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
	const entry = value as Record<string, unknown>;
	if (typeof entry.thing !== "string" || !ID_SHAPE.test(entry.thing)) return null;
	if (entry.mode !== "light" && entry.mode !== "dark" && entry.mode !== "auto") return null;
	const renderedScheme = entry.renderedScheme ?? entry.mode;
	// Prior fixed-mode entries describe their colours. Prior Auto entries do not.
	if (renderedScheme !== "light" && renderedScheme !== "dark") return null;
	if (entry.mode !== "auto" && entry.mode !== renderedScheme) return null;
	const vars = readVars(entry.vars);
	if (Object.keys(vars).length === 0) return null;
	return {
		thing: entry.thing,
		name: typeof entry.name === "string" ? entry.name.slice(0, 200) : "",
		mode: entry.mode,
		renderedScheme,
		glow: entry.glow === true,
		stripedTables: entry.stripedTables === true,
		explicitScheme: entry.explicitScheme === "light" || entry.explicitScheme === "dark" ? entry.explicitScheme : null,
		themeColor: typeof entry.themeColor === "string" && HEX.test(entry.themeColor) ? entry.themeColor : null,
		vars,
		updatedAt:
			typeof entry.updatedAt === "number" && Number.isInteger(entry.updatedAt) && entry.updatedAt >= 0
				? entry.updatedAt
				: 0,
	};
}

interface RememberedFile {
	readonly personal: RememberedThemeState;
	readonly folders: Record<string, RememberedFolderTheme>;
}

const EMPTY_PERSONAL: RememberedThemeState = {
	palette: "default",
	tint: "",
	stripedTables: false,
	explicitScheme: null,
	themeColor: null,
	vars: {},
};

function readFile(): RememberedFile {
	try {
		const raw = safeStorage()?.getItem(REMEMBERED_KEY);
		if (!raw || raw.length > MAX_REMEMBERED_TOTAL_CHARS) return { personal: EMPTY_PERSONAL, folders: {} };
		const parsed = JSON.parse(raw) as Record<string, unknown>;
		if (parsed === null || typeof parsed !== "object") return { personal: EMPTY_PERSONAL, folders: {} };
		// Newer than we understand: fail closed to defaults, keep nothing.
		if (typeof parsed.version === "number" && parsed.version > REMEMBERED_VERSION) {
			return { personal: EMPTY_PERSONAL, folders: {} };
		}
		if (parsed.version === REMEMBERED_VERSION) {
			const personal =
				parsed.personal !== null && typeof parsed.personal === "object"
					? readPersonal(parsed.personal as Record<string, unknown>)
					: EMPTY_PERSONAL;
			const folders: Record<string, RememberedFolderTheme> = {};
			if (parsed.folders !== null && typeof parsed.folders === "object" && !Array.isArray(parsed.folders)) {
				for (const [workspace, entry] of Object.entries(parsed.folders as Record<string, unknown>)) {
					if (!ID_SHAPE.test(workspace)) continue;
					const read = readFolderEntry(entry);
					if (read !== null) folders[workspace] = read;
					if (Object.keys(folders).length >= MAX_FOLDER_ENTRIES) break;
				}
			}
			return { personal, folders };
		}
		// Version 1: the whole entry was the personal palette.
		if (raw.length > MAX_REMEMBERED_CHARS) return { personal: EMPTY_PERSONAL, folders: {} };
		return { personal: readPersonal(parsed), folders: {} };
	} catch {
		return { personal: EMPTY_PERSONAL, folders: {} };
	}
}

export function readRememberedTheme(): RememberedThemeState {
	return readFile().personal;
}

/** The remembered folder theme for `workspace`, or null. Strictly validated. */
export function readRememberedFolderTheme(workspace: string, scheme: ThemeMode): RememberedFolderTheme | null {
	if (!ID_SHAPE.test(workspace)) return null;
	const entry = readFile().folders[workspace];
	return entry && (entry.mode !== "auto" || entry.renderedScheme === scheme) ? entry : null;
}

/**
 * Write the personal entry, optionally updating one workspace's folder entry
 * (`entry: null` clears it; omitted preserves all folder entries).
 */
export function writeRememberedTheme(
	state: RememberedThemeState,
	folder?: { readonly workspace: string; readonly entry: RememberedFolderTheme | null },
): void {
	try {
		const existing = readFile();
		const folders = { ...existing.folders };
		if (folder !== undefined && ID_SHAPE.test(folder.workspace)) {
			if (folder.entry === null) delete folders[folder.workspace];
			else folders[folder.workspace] = folder.entry;
		}
		// Keep the most recently used folder entries within the cap.
		const kept = Object.fromEntries(
			Object.entries(folders)
				.sort((a, b) => b[1].updatedAt - a[1].updatedAt)
				.slice(0, MAX_FOLDER_ENTRIES),
		);
		const personalEmpty =
			state.palette === "default" && state.tint === "" && !state.stripedTables && !state.ignoreFolderThemes;
		if (personalEmpty && Object.keys(kept).length === 0) {
			safeStorage()?.removeItem(REMEMBERED_KEY);
			return;
		}
		let text = JSON.stringify({ version: REMEMBERED_VERSION, personal: state, folders: kept });
		if (text.length > MAX_REMEMBERED_TOTAL_CHARS) {
			// Shed folder entries oldest-first rather than losing the personal palette.
			const entries = Object.entries(kept).sort((a, b) => b[1].updatedAt - a[1].updatedAt);
			while (entries.length > 0 && text.length > MAX_REMEMBERED_TOTAL_CHARS) {
				entries.pop();
				text = JSON.stringify({
					version: REMEMBERED_VERSION,
					personal: state,
					folders: Object.fromEntries(entries),
				});
			}
			if (text.length > MAX_REMEMBERED_TOTAL_CHARS) return;
		}
		safeStorage()?.setItem(REMEMBERED_KEY, text);
	} catch {
		// Ignore quota or sandboxed-storage refusals.
	}
}
