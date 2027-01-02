// Palettes are versioned Thing values. The one selection for a folder is a
// separate server-only choice, never two successive writes to siblings.
import {
	bool,
	Caller,
	type Ctx,
	callerKeyOf,
	defineFacet,
	int,
	invalid,
	map,
	method,
	obj,
	PI_WORKSPACE,
	type PiRoamPrincipal,
	type Reference,
	ThingId,
	ThingPlace,
	Workspace,
	WorkspaceId,
} from "@earendil-works/pi-roam/v1";
import { callerOfPrincipal, Gives, PageHeadScripts, thingServer } from "@earendil-works/pi-roam/v1/server";
import { Preferences } from "@earendil-works/pi-roam/v1/server/preferences";
import {
	IgnoreFolderThemesPreference,
	PalettePreference,
	StripedTablesPreference,
	ThemeKind,
	ThemeStateSchema,
	TintPreference,
} from "./contract.ts";
import { THEME_HEAD_SCRIPT } from "./head-script.ts";
import { messages } from "./messages.ts";
import { themesPlugin } from "./plugin.ts";
import {
	defaultThemeState,
	migrateThemeState,
	type ThemeThingState,
	themeStateFromBase,
	validateThemeState,
} from "./theme-state.ts";

const ThemeValue = themesPlugin.thingValue(ThemeKind, "state", {
	version: 1,
	schema: ThemeStateSchema,
	empty: defaultThemeState(),
	migrate: migrateThemeState,
});

const refused = (key: "refusedChanged" | "refusedInvalid" | "refusedAccess" | "refusedHome", detail: string) =>
	invalid("args", `rcarmo.themes: ${detail}`, { message: messages.message(key) });

// Keep the v1 revision fence across both saves and switches. The per-Thing
// counters record changes, not selections. Only byHome determines active.
const Choices = obj({ byHome: map(ThingId), changes: map(int({ min: 0 })) });
const Selections = themesPlugin.document("selections", {
	schema: Choices,
	version: 1,
	persist: true,
	checkpointWhen: (_state, _ops, info) => info.deltasSinceBase >= 32,
	initial: () => ({ byHome: {}, changes: {} }),
});
const Store = themesPlugin.local("selection-store", {
	version: 1,
	params: {},
	members: {
		choices: Choices,
		select: method(
			obj({ home: WorkspaceId, thing: ThingId, active: bool(), by: Caller, expectedRevision: int({ min: 0 }) }),
		),
		forget: method(obj({ thing: ThingId })),
		drop: method(obj({ home: WorkspaceId })),
	},
});

function requireConfigure(grants: Reference<typeof Gives>, thing: ThingId) {
	const row = grants.answers.value[thing];
	if (
		grants.state.value.kind !== "live" ||
		!row ||
		row.kind !== ThemeKind.name ||
		row.version !== ThemeKind.contract.version ||
		row.depth !== 0 ||
		!row.ticks.includes("configure")
	)
		throw refused("refusedAccess", "theme home or Configure changed");
}

export default defineFacet((host, self) => {
	self.contribute(Preferences, [
		PalettePreference,
		StripedTablesPreference,
		TintPreference,
		IgnoreFolderThemesPreference,
	]);
	self.contribute(PageHeadScripts, { source: THEME_HEAD_SCRIPT, when: "always" });

	host.serve(Store, (_params, owner) => {
		const choices = owner.document(Selections);
		return {
			choices,
			select: async ({ home, thing, active, by, expectedRevision }, ctx) => {
				const grants = await ctx.get(Gives, {
					workspace: home,
					callerKey: callerKeyOf(by),
				});
				requireConfigure(grants, thing);
				const target = await ctx.get(ThemeKind.contract, { workspace: home, thing });
				const prior = choices.value.byHome[home];
				if (!active && prior !== thing) throw refused("refusedChanged", "theme is not selected here");
				// The local handler can resolve a previous Thing's place even when the
				// person lost access. It cannot replace a live choice without their grant.
				const previous = prior && prior !== thing ? await ctx.get(ThingPlace, { thing: prior }) : undefined;
				const replacing = previous?.workspace.value === home;
				const check = () => {
					ctx.abortSignal?.throwIfAborted();
					requireConfigure(grants, thing);
					// The target could have been saved under another folder's queue
					// during a move away and back. Check its live revision at commit.
					if (target.state.value.kind !== "live" || target.theme?.value.revision !== expectedRevision)
						throw refused("refusedChanged", "theme revision changed");
					if (
						previous &&
						(previous.state.value.kind !== "live" || (previous.workspace.value === home) !== replacing)
					)
						throw refused("refusedChanged", "previous selection moved");
					if (prior && replacing) requireConfigure(grants, prior);
				};
				return owner.tx(async (tx) => {
					const draft = await tx.draft(choices);
					if (draft.byHome[home] !== prior) throw refused("refusedChanged", "folder selection changed");
					check();
					if (active) draft.byHome[home] = thing;
					else delete draft.byHome[home];
					draft.changes[thing] = (draft.changes[thing] ?? 0) + 1;
					if (prior && replacing) draft.changes[prior] = (draft.changes[prior] ?? 0) + 1;
					// Check again at the commit step, not only before waiting on the document.
					tx.check(check);
					return null;
				}, ctx);
			},
			forget: ({ thing }, ctx) =>
				choices.change((draft) => {
					for (const home of Object.keys(draft.byHome))
						if (draft.byHome[home] === thing) delete draft.byHome[home];
					delete draft.changes[thing];
					return null;
				}, ctx),
			drop: ({ home }, ctx) =>
				choices.change((draft) => {
					delete draft.byHome[home];
					return null;
				}, ctx),
		};
	});

	// Share the revision fence between the palette and selection writers.
	const pending = new Map<WorkspaceId, Promise<unknown>>();
	thingServer(host, ThemeKind, {
		accepts: { 1: { methods: { setActive: { args: (old) => old } } }, 2: {} },
		values: [ThemeValue],
		making: async ({ thing, input }, ctx) => {
			// Copy-on-duplicate: from a built-in, from a copied theme (forced
			// inactive), or Default auto when made bare from the host's New sheet.
			let state: ThemeThingState;
			if (input.theme !== undefined) {
				const checked = validateThemeState(input.theme);
				if (!checked.ok) throw refused("refusedInvalid", checked.error);
				state = { ...checked.state, active: false, revision: 0, updatedAt: Date.now() };
			} else {
				state = { ...themeStateFromBase(input.base ?? "default"), updatedAt: Date.now() };
			}
			await ThemeValue.start(thing, state, ctx);
		},
		deleted: async (thing, ctx) => {
			await (await ctx.get(Store, {})).forget({ thing }, ctx);
		},
		workspaceGone: async (home, ctx) => {
			await (await ctx.get(Store, {})).drop({ home }, ctx);
		},
		implement: ({ thing, workspace, self: thingSelf }) => {
			const value = ThemeValue.at(thingSelf, thing);
			const store = thingSelf.get(Store, {});
			const place = thingSelf.get(ThingPlace, { thing });
			// Ignore flags from pre-release copies. A folder choice only applies while
			// the Thing lives there; a move never selects it at the destination.
			const theme = thingSelf.derive([value.value, store.choices, place.workspace], ([palette, choices, home]) => ({
				...palette,
				active: choices.byHome[home] === thing,
				revision: palette.revision + (choices.changes[thing] ?? 0),
			}));
			const write = async (
				expectedRevision: number,
				ctx: Ctx<PiRoamPrincipal>,
				operation: ThemeThingState | boolean,
				expectedHome?: WorkspaceId,
			) => {
				// People and session agents alike, under their own role at the
				// theme's home (checked through Gives below); never the server.
				if (!ctx.principal || ctx.principal.kind === "server")
					throw refused("refusedAccess", "a person or session agent must do this");
				const by = callerOfPrincipal(ctx.principal);
				const home = place.workspace.value;
				if (!home || (expectedHome !== undefined && home !== expectedHome))
					throw refused("refusedHome", "theme home changed");
				const run = async () => {
					ctx.abortSignal?.throwIfAborted();
					if (
						place.state.value.kind !== "live" ||
						place.workspace.value !== home ||
						theme.value.revision !== expectedRevision
					)
						throw refused("refusedChanged", "theme or home changed");
					if (typeof operation === "boolean") {
						await store.select({ thing, home, by, expectedRevision, active: operation }, ctx);
					} else {
						const grants = await ctx.get(Gives, {
							workspace: home,
							callerKey: callerKeyOf(by),
						});
						await value.update((stored) => {
							requireConfigure(grants, thing);
							if (stored.revision + (store.choices.value.changes[thing] ?? 0) !== expectedRevision)
								throw refused("refusedChanged", "theme revision changed");
							return { ...operation, active: false, revision: stored.revision + 1, updatedAt: Date.now() };
						}, ctx);
					}
					return theme.value;
				};
				const next = (pending.get(home) ?? Promise.resolve()).then(run, run);
				pending.set(home, next);
				try {
					return await next;
				} finally {
					if (pending.get(home) === next) pending.delete(home);
				}
			};
			return {
				theme: () => theme,
				summary: () => thingSelf.derive([theme], ([state]) => ({ mode: state.mode, active: state.active })),
				save: async ({ theme, expectedRevision }, ctx) => {
					const checked = validateThemeState(theme);
					if (!checked.ok) throw refused("refusedInvalid", checked.error);
					return write(expectedRevision, ctx, checked.state);
				},
				setActive: async ({ active, expectedRevision, expectedHome }, ctx) => {
					// A v1 reference may hold Pi by alias. Resolve the reference, not the moving Thing.
					const pinned =
						expectedHome ??
						(workspace === PI_WORKSPACE
							? (await ctx.get(Workspace, { workspace: PI_WORKSPACE })).info.value.workspace
							: workspace);
					return write(expectedRevision, ctx, active, pinned);
				},
			};
		},
	});
});
