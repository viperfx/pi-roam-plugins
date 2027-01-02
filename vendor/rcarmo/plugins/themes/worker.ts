// Worker facet for `rcarmo.themes`: Code Mode tools for session agents.
// `rcarmo__themes__catalog__list` / `__read` expose the 56 built-in palettes
// (ids/labels, and one palette's full colour values on read) and Default
// accent tints. `rcarmo__themes__theme__*` list, read, make, save, activate
// and export/import folder theme Things under the same role rules as people
// (#474): the host ticks decide, so an agent below the rung is refused with
// the fix, and a theme in an ancestor folder needs the role there (or an
// elevation), never a bypass. Personal preferences stay the person's.

import {
	arr,
	bool,
	type Context,
	type Ctx,
	contribute,
	defineFacet,
	int,
	invalid,
	nul,
	obj,
	oneOf,
	opt,
	type PiRoamPrincipal,
	str,
	ThingsList,
	union,
	type Watchable,
	WorkspaceId,
} from "@earendil-works/pi-roam/v1";
import { chord, defineExtension } from "@earendil-works/pi-roam/v1/worker";
import {
	answered,
	defineTool,
	getThingWith,
	HarnessPlugins,
	MAKER_NOTE,
	makeAsAgents,
	type SessionObjects,
	thingTools,
	WORKSPACE_FROM,
} from "@earendil-works/pi-roam/v1/worker/harness";
import { DEFAULT_TINT_OPTIONS, THEME_ALIASES, WEB_THEME_PRESETS } from "./catalogue.ts";
import {
	EditablePaletteSchema,
	type ThemeThingId as ThemeId,
	ThemeKind,
	ThemeStateSchema,
	ThemeThingId,
} from "./contract.ts";
import { themesPlugin } from "./plugin.ts";
import { exportTheme, importTheme, materialisePalette } from "./theme-state.ts";

const ThemeCatalogEntrySchema = obj({
	id: str(),
	label: str(),
	mode: oneOf("light", "dark", "auto"),
	hasLight: bool(),
	hasDark: bool(),
	glow: bool(),
});

const FolderThemeEntrySchema = obj({
	theme: ThemeThingId,
	name: str(),
	home: WorkspaceId,
	mode: oneOf("light", "dark", "auto"),
	active: bool(),
	level: int({ min: 0 }),
	may: arr(str()),
});

const ThemeReadSchema = obj({
	theme: ThemeThingId,
	name: opt(str()),
	home: opt(WorkspaceId),
	state: ThemeStateSchema,
});

const THEME_FROM = "`theme` from rcarmo__themes__theme__list or a make's answer";

async function valueOnce<T>(member: Watchable<T>, ctx: Context): Promise<T> {
	const watched = await member.watch(ctx);
	try {
		return watched.value;
	} finally {
		await watched.stop();
	}
}

/** Folder themes visible from this session, with what the agents may do with each. */
async function folderThemes(context: Ctx<PiRoamPrincipal>) {
	if (context.principal?.kind !== "worker") throw invalid("args", "rcarmo.themes: session agents only");
	const session = context.principal.session;
	const listed = await context.get(ThingsList, {
		workspace: session,
		kind: ThemeKind.name,
		from: "", // Both local and inherited themes, as in the gallery.
	});
	const rows = (await valueOnce(listed.list, context)).rows.filter((row) => row.letIn && !row.hidden);
	const entries = [];
	for (const row of rows) {
		try {
			const ref = await context.get(ThemeKind.contract, { workspace: session, thing: row.thing });
			try {
				const summary = await valueOnce(ref.summary!, context);
				entries.push({
					theme: row.thing as ThemeId,
					name: row.name,
					home: row.from ?? session,
					mode: summary.mode,
					active: summary.active,
					level: row.level,
					may: [...row.ticks],
				});
			} finally {
				ref.release();
			}
		} catch {
			// A theme the agent cannot summarise is simply not listed.
		}
	}
	return entries;
}

export default defineFacet((host: import("@earendil-works/pi-roam/v1").FacetHost<PiRoamPrincipal>, self) => {
	contribute(host, themesPlugin.id("tools"), (toolsSelf) => {
		const catalogListTool = defineTool({
			name: "rcarmo__themes__catalog__list",
			description:
				"List all 56 curated light/dark/auto colour palettes, Default accent tint swatches, and folder theme Things visible from this session (id, name, home folder, mode, active and the ticks you hold). Read one palette's colour values with rcarmo__themes__catalog__read; work with folder themes through rcarmo__themes__theme__*.",
			parameters: obj({}),
			structuredOutputSchema: obj({
				palettes: arr(ThemeCatalogEntrySchema),
				defaultTints: arr(obj({ label: str(), hex: str() })),
				folderThemes: arr(FolderThemeEntrySchema),
			}),
			replay: "safe",
			execute: async (_args, _api, context) =>
				answered({
					palettes: WEB_THEME_PRESETS.map((p) => ({
						id: p.id,
						label: p.label,
						mode: p.mode,
						hasLight: p.light !== undefined,
						hasDark: p.dark !== undefined,
						glow: p.glow === true,
					})),
					defaultTints: DEFAULT_TINT_OPTIONS.map((t) => ({ label: t.label, hex: t.value })),
					folderThemes: await chord((ctx) => folderThemes(ctx), context).catch(() => []),
				}),
		});

		const catalogReadTool = defineTool({
			name: "rcarmo__themes__catalog__read",
			description:
				"Read one built-in palette's full colour values (materialised light/dark editable palettes: surface, text, accent, status, code, syntax and terminal roles, all #rrggbb) by id from rcarmo__themes__catalog__list. Use them to build documents, widgets or sites in a palette, or as the starting point of a theme you make.",
			parameters: obj({ palette: str({ min: 1, max: 64 }) }),
			structuredOutputSchema: obj({
				id: str(),
				label: str(),
				mode: oneOf("light", "dark", "auto"),
				glow: bool(),
				light: union([EditablePaletteSchema, nul()]),
				dark: union([EditablePaletteSchema, nul()]),
			}),
			replay: "safe",
			execute: async ({ palette }, _api, _context) => {
				const key = palette.trim().toLowerCase();
				const preset = WEB_THEME_PRESETS.find((p) => p.id === (THEME_ALIASES[key as never] ?? key));
				if (!preset) throw invalid("args", `rcarmo.themes: no built-in palette "${palette}"; list them first`);
				return answered({
					id: preset.id,
					label: preset.label,
					mode: preset.mode,
					glow: preset.glow === true,
					light: preset.light ? materialisePalette(preset.light, "light") : null,
					dark: preset.dark ? materialisePalette(preset.dark, "dark") : null,
				});
			},
		});

		const extension = defineExtension({
			name: themesPlugin.id("extension"),
			namespace: {
				name: "rcarmo__themes",
				description:
					"Themes catalogue: inspect all 56 light/dark colour palettes (ids, labels and full colour values) and Default accent tint presets.",
			},
			tools: [catalogListTool, catalogReadTool],
		});

		toolsSelf.contribute(HarnessPlugins, [extension]);
	});

	thingTools(self, ThemeKind, {
		description:
			"Folder theme Things: editable colour themes that theme their folder and below for everyone there. " +
			"You work with them under the same role rules as people: Read at Viewer, make/save/activate at Editor of the theme's home folder.",
		tools: ({ here }) => [
			listThemes(folderThemes),
			readTheme(folderThemes),
			makeTheme(here),
			saveTheme(),
			setActiveTheme(),
			exportThemeTool(folderThemes),
			importThemeTool(here),
		],
	});
});

type FolderThemes = typeof folderThemes;

async function knownTheme(folderThemes: FolderThemes, theme: string, ctx: Ctx<PiRoamPrincipal>) {
	try {
		return (await folderThemes(ctx)).find((entry) => entry.theme === theme);
	} catch {
		return undefined;
	}
}

/** rcarmo__themes__theme__list */
function listThemes(folderThemes: FolderThemes) {
	return defineTool({
		name: "list",
		description:
			"List the folder theme Things visible from this session (local and inherited): id, name, home folder, mode, active, home-folder depth and the ticks you hold on each (`read`, `configure`). The nearest active theme (highest level) is the one applying here.",
		parameters: obj({}),
		structuredOutputSchema: obj({ themes: arr(FolderThemeEntrySchema) }),
		replay: "safe",
		execute: async (_args, _api, context) => answered({ themes: await chord((ctx) => folderThemes(ctx), context) }),
	});
}

/** rcarmo__themes__theme__read */
function readTheme(folderThemes: FolderThemes) {
	return defineTool({
		name: "read",
		description: `Read a folder theme's full state (${THEME_FROM}; needs Read): base, mode, light/dark editable palettes with syntax and terminal roles, glow, stripedTables, active and revision. Answers { theme, name, home, state } (name/home when visible from this session).`,
		parameters: obj({ theme: ThemeThingId }),
		structuredOutputSchema: ThemeReadSchema,
		replay: "safe",
		execute: async ({ theme }, _api, context) =>
			answered(
				await chord(async (ctx: Ctx<PiRoamPrincipal>) => {
					const ref = await getThingWith(ThemeKind, theme, "read", ctx);
					const state = await valueOnce(ref.theme, ctx);
					const known = await knownTheme(folderThemes, theme, ctx);
					return {
						theme,
						...(known ? { name: known.name, home: known.home } : {}),
						state,
					};
				}, context),
			),
	});
}

/** rcarmo__themes__theme__make */
function makeTheme(here: SessionObjects["here"]) {
	return defineTool({
		name: "make",
		description:
			`Make a theme Thing in your session's folder, or in a folder you may make one in (${WORKSPACE_FROM}; needs Editor there). ` +
			"Give `base` (a built-in palette id to duplicate) or `theme` (a full theme state to copy, e.g. one you composed from a brief); " +
			"it is forced inactive, so making one never changes anyone's appearance. Activate it with rcarmo__themes__theme__set_active. " +
			`Answers { theme }. ${MAKER_NOTE}`,
		parameters: obj({
			workspace: opt(WorkspaceId),
			name: str({ min: 1, max: 200 }),
			base: opt(str({ max: 64 })),
			theme: opt(ThemeStateSchema),
		}),
		structuredOutputSchema: obj({ theme: ThemeThingId }),
		execute: async ({ workspace, name, base, theme }, _api, context) =>
			answered({
				theme: await chord(
					(ctx) =>
						makeAsAgents(
							here,
							workspace,
							ThemeKind,
							{
								name,
								input: { ...(base !== undefined ? { base } : {}), ...(theme !== undefined ? { theme } : {}) },
							},
							ctx,
						),
					context,
				),
			}),
	});
}

/** rcarmo__themes__theme__save */
function saveTheme() {
	return defineTool({
		name: "save",
		description:
			`Save a folder theme's whole state (${THEME_FROM}; needs Configure at its home folder). ` +
			"Read it first and pass its `revision` as `expectedRevision`: a stale revision is refused, never overwritten. " +
			"Saving changes colours, not the folder's selection. Answers the saved state.",
		parameters: obj({ theme: ThemeThingId, state: ThemeStateSchema, expectedRevision: int({ min: 0 }) }),
		structuredOutputSchema: ThemeStateSchema,
		execute: async ({ theme, state, expectedRevision }, _api, context) =>
			answered(
				await chord(
					async (ctx: Ctx<PiRoamPrincipal>) =>
						(await getThingWith(ThemeKind, theme, "configure", ctx)).save(
							{ theme: state, expectedRevision },
							ctx,
						),
					context,
				),
			),
	});
}

/** rcarmo__themes__theme__set_active */
function setActiveTheme() {
	return defineTool({
		name: "set-active",
		description:
			`Select a theme in its home folder, or clear its selection (${THEME_FROM}; needs Configure there, and on the theme it replaces). ` +
			"Pass the `revision` you read as `expectedRevision` and the theme's `home` from list/read as `expectedHome`: " +
			"a stale revision or a moved theme is refused. Activation is visible to everyone in the folder and below, and reversible the same way. Answers the theme state.",
		parameters: obj({
			theme: ThemeThingId,
			active: bool(),
			expectedRevision: int({ min: 0 }),
			expectedHome: opt(WorkspaceId),
		}),
		structuredOutputSchema: ThemeStateSchema,
		execute: async ({ theme, active, expectedRevision, expectedHome }, _api, context) =>
			answered(
				await chord(
					async (ctx: Ctx<PiRoamPrincipal>) =>
						(await getThingWith(ThemeKind, theme, "configure", ctx)).setActive(
							{ active, expectedRevision, ...(expectedHome !== undefined ? { expectedHome } : {}) },
							ctx,
						),
					context,
				),
			),
	});
}

/** rcarmo__themes__theme__export */
function exportThemeTool(folderThemes: FolderThemes) {
	return defineTool({
		name: "export",
		description: `Export a folder theme as plain JSON (${THEME_FROM}; needs Read). Activation and revision never travel. Answers { name, json }; import it with rcarmo__themes__theme__import.`,
		parameters: obj({ theme: ThemeThingId }),
		structuredOutputSchema: obj({ name: str(), json: str() }),
		replay: "safe",
		execute: async ({ theme }, _api, context) =>
			answered(
				await chord(async (ctx: Ctx<PiRoamPrincipal>) => {
					const ref = await getThingWith(ThemeKind, theme, "read", ctx);
					const state = await valueOnce(ref.theme, ctx);
					const known = await knownTheme(folderThemes, theme, ctx);
					const name = known?.name ?? "";
					return { name, json: exportTheme(state, name) };
				}, context),
			),
	});
}

/** rcarmo__themes__theme__import */
function importThemeTool(here: SessionObjects["here"]) {
	return defineTool({
		name: "import",
		description:
			`Import a theme from native theme JSON or a self-contained VS Code colour theme (JSON or JSONC) as a new theme Thing in your session's folder, or in a folder you may make one in (${WORKSPACE_FROM}; needs Editor there). ` +
			"Validated and size-capped; unknown fields are dropped and reported. It never activates itself. " +
			`Answers { theme, name, dropped }. ${MAKER_NOTE}`,
		parameters: obj({
			workspace: opt(WorkspaceId),
			name: opt(str({ min: 1, max: 200 })),
			json: str({ min: 1, max: 64 * 1024 }),
		}),
		structuredOutputSchema: obj({ theme: ThemeThingId, name: str(), dropped: arr(str()) }),
		execute: async ({ workspace, name, json }, _api, context) => {
			const imported = importTheme(json);
			if (!imported.ok)
				throw invalid("args", `rcarmo.themes: ${imported.error}`, {
					...(imported.dropped.length > 0 ? { dropped: [...imported.dropped] } : {}),
				});
			const themeName = name ?? (imported.name || "Imported theme");
			const theme = await chord(
				(ctx) =>
					makeAsAgents(here, workspace, ThemeKind, { name: themeName, input: { theme: imported.state } }, ctx),
				context,
			);
			return answered({ theme, name: themeName, dropped: [...imported.dropped] });
		},
	});
}
