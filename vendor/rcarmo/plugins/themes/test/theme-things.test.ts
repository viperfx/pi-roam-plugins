// Editable theme Things (#436): schema/security corpus, nearest-ancestor
// resolution over generated trees, activation exclusivity, derive parity,
// contrast anchors, migration, remembered-cache fallback, and RBAC through a
// real kind server (agents under the same role rules as people, #474).

import assert from "node:assert/strict";
import { afterEach, beforeEach, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
	BACKGROUND_CONTEXT as context,
	defineFacet,
	invalid,
	PI_WORKSPACE,
	type PiRoamPrincipal,
	type Self,
	type SessionId,
	until,
	Workspace,
	withAbortSignal,
} from "@earendil-works/pi-roam/v1";
import { thingServer } from "@earendil-works/pi-roam/v1/server";
import { type KindServer, kindServer, within } from "@earendil-works/pi-roam/v1/testing";
import { WEB_THEME_PRESETS } from "../catalogue.ts";
import { ThemeKind, ThemeKindV1, ThemeKindV2, ThemeStateSchema } from "../contract.ts";
import { deriveSemanticVariables, themeContrast } from "../derive.ts";
import { themesPlugin } from "../plugin.ts";
import {
	MAX_REMEMBERED_TOTAL_CHARS,
	REMEMBERED_KEY,
	readRememberedFolderTheme,
	readRememberedTheme,
	writeRememberedTheme,
} from "../remembered.ts";
import themesServer from "../server.ts";
import {
	apcaLc,
	contrastPairs,
	deriveVariant,
	diffPaths,
	exportTheme,
	importTheme,
	materialisePalette,
	migrateThemeState,
	paletteForMode,
	resolveFolderTheme,
	type ThemeCandidate,
	themeStateFromBase,
	themeStateFromPreset,
	validateThemeState,
} from "../theme-state.ts";

const ROOT = fileURLToPath(new URL("../", import.meta.url));

const dracula = () => themeStateFromBase("dracula");

it("materialises every built-in into a valid editable state with derive parity", () => {
	for (const preset of WEB_THEME_PRESETS) {
		const state = themeStateFromPreset(preset);
		const checked = validateThemeState(state);
		assert.ok(checked.ok, `${preset.id}: ${checked.ok ? "" : checked.error}`);
		assert.deepEqual(checked.dropped, []);
		for (const mode of ["light", "dark"] as const) {
			const original = mode === "light" ? preset.light : preset.dark;
			const editable = paletteForMode(state, mode);
			if (!original) {
				assert.equal(editable, null, `${preset.id} has no ${mode}`);
				continue;
			}
			assert.ok(editable);
			// Thing palette derives the same semantic vars as the built-in,
			// except where materialisation filled a token derivation would have
			// defaulted identically (bgHover/accentHover/warning/code/syntax).
			const derivedEditable = deriveSemanticVariables(editable, mode);
			const derivedOriginal = deriveSemanticVariables(original, mode);
			// The one catalogue alpha colour (bearded-arc punctuation) is composited
			// to #rrggbb on duplicate; every other var must match byte-for-byte.
			for (const [key, value] of Object.entries(derivedOriginal)) {
				if (/^#[0-9a-f]{8}$/i.test(value)) continue;
				assert.equal(derivedEditable[key], value, `${preset.id} ${mode} ${key} derive parity`);
			}
		}
	}
});

it("rejects CSS-injection and malformed payloads, drops unknown fields with a report", () => {
	const good = dracula();
	const payloads: [string, unknown][] = [
		["url()", { ...good, dark: { ...good.dark!, accent: "url(https://evil.example/x)" } }],
		["expression()", { ...good, dark: { ...good.dark!, accent: "expression(alert(1))" } }],
		["var()", { ...good, dark: { ...good.dark!, accent: "var(--semantic-color-text-primary)" } }],
		["gradient", { ...good, dark: { ...good.dark!, bgPrimary: "linear-gradient(red,blue)" } }],
		["font name", { ...good, dark: { ...good.dark!, textPrimary: "Comic Sans MS" } }],
		["short hex", { ...good, dark: { ...good.dark!, accent: "#abc" } }],
		["alpha hex", { ...good, dark: { ...good.dark!, accent: "#aabbccdd" } }],
		["named colour", { ...good, dark: { ...good.dark!, accent: "rebeccapurple" } }],
		[
			"unknown syntax role value",
			{ ...good, dark: { ...good.dark!, syntax: { ...good.dark!.syntax, keyword: "red" } } },
		],
		["missing variant", { ...good, mode: "auto", light: null }],
		["bad mode", { ...good, mode: "sepia" }],
		["bad base", { ...good, base: "not-a-palette" }],
		["negative revision", { ...good, revision: -1 }],
		["striped not tri-state", { ...good, stripedTables: "yes" }],
	];
	for (const [label, payload] of payloads) {
		const result = validateThemeState(payload);
		assert.equal(result.ok, false, label);
		if (!label.includes("revision")) {
			const imported = importTheme(JSON.stringify({ kind: "rcarmo.themes.theme", version: 1, theme: payload }));
			assert.equal(imported.ok, false, `import ${label}`);
		}
	}
	// Unknown fields (incl. prototype-pollution keys) are dropped, never assigned.
	const polluted = JSON.parse(
		`{"__proto__":{"polluted":true},${JSON.stringify({ ...good, extra: 1, dark: { ...good.dark, bogus: "#123456", syntax: { ...good.dark!.syntax, evil: "#123456" } } }).slice(1)}`,
	) as Record<string, unknown>;
	const checked = validateThemeState(polluted);
	assert.ok(checked.ok);
	assert.ok(checked.dropped.includes("extra"));
	assert.ok(checked.dropped.includes("__proto__"));
	assert.ok(checked.dropped.includes("dark.bogus"));
	assert.ok(checked.dropped.includes("dark.syntax.evil"));
	assert.equal(({} as Record<string, unknown>).polluted, undefined);
	// Oversized import refused before parsing.
	assert.equal(importTheme(" ".repeat(70 * 1024)).ok, false);
	assert.equal(importTheme("not json").ok, false);
	assert.equal(importTheme(JSON.stringify({ kind: "other", version: 1, theme: good })).ok, false);
});

it("export/import round-trips and never auto-activates", () => {
	const state = { ...dracula(), active: true, revision: 7, glow: true, stripedTables: true as boolean | null };
	const text = exportTheme(state, "My Dracula");
	assert.ok(!text.includes('"active"'));
	const imported = importTheme(text);
	assert.ok(imported.ok);
	assert.equal(imported.name, "My Dracula");
	assert.equal(imported.state.active, false);
	assert.equal(imported.state.revision, 0);
	assert.deepEqual(imported.state.dark, state.dark);
	assert.equal(imported.state.stripedTables, true);
});

it("resolves nearest ancestor over generated trees", () => {
	// Deterministic generator: levels, hidden/not-let-in/archived/inactive mixes.
	let seed = 436;
	const rand = () => {
		seed = (seed * 1103515245 + 12345) % 2147483648;
		return seed / 2147483648;
	};
	for (let trial = 0; trial < 300; trial++) {
		const candidates: ThemeCandidate[] = [];
		const count = 1 + Math.floor(rand() * 12);
		for (let i = 0; i < count; i++) {
			candidates.push({
				thing: `thing-${i}`,
				name: `Theme ${i}`,
				level: Math.floor(rand() * 5),
				hidden: rand() < 0.25,
				letIn: rand() < 0.8,
				archived: rand() < 0.15,
				state: { ...dracula(), active: rand() < 0.6, updatedAt: Math.floor(rand() * 1000) },
			});
		}
		const winner = resolveFolderTheme(candidates);
		const eligible = candidates.filter((c) => c.letIn && !c.hidden && !c.archived && c.state?.active);
		if (eligible.length === 0) {
			assert.equal(winner, null, `trial ${trial}`);
			continue;
		}
		assert.ok(winner);
		assert.equal(winner.level, Math.max(...eligible.map((c) => c.level)), `trial ${trial} nearest`);
		assert.ok(winner.letIn && !winner.hidden && !winner.archived && winner.state?.active);
		// Deterministic under permutation.
		assert.equal(resolveFolderTheme([...candidates].reverse())?.thing, winner.thing);
	}
	// Disable here: hidden nearest falls through to the ancestor.
	const ancestor: ThemeCandidate = {
		thing: "a",
		name: "A",
		level: 1,
		hidden: false,
		letIn: true,
		state: { ...dracula(), active: true },
	};
	const hiddenNearest: ThemeCandidate = { ...ancestor, thing: "b", level: 3, hidden: true };
	assert.equal(resolveFolderTheme([ancestor, hiddenNearest])?.thing, "a");
	assert.equal(resolveFolderTheme([{ ...ancestor, letIn: false }]), null);
});

it("contrast anchors: APCA Lc and WCAG pairs, authored vs derived", () => {
	assert.ok(Math.abs(apcaLc("#000000", "#ffffff") - 106.0) < 0.6);
	assert.ok(Math.abs(apcaLc("#ffffff", "#000000") + 107.9) < 0.6);
	assert.ok(Math.abs(apcaLc("#888888", "#ffffff") - 63.1) < 0.6);
	assert.equal(apcaLc("#808080", "#808080"), 0);
	assert.ok(Math.abs(themeContrast("#000000", "#ffffff") - 21) < 0.01);
	const palette = materialisePalette(
		{ ...WEB_THEME_PRESETS.find((p) => p.id === "dracula")!.dark!, textPrimary: "#44475a" },
		"dark",
	);
	const pairs = contrastPairs(palette, "dark");
	const primary = pairs[0]!;
	assert.equal(primary.foreground, "#44475a");
	assert.notEqual(primary.derivedForeground, primary.foreground, "derivation lifts authored text");
	assert.ok(primary.derivedWcag >= 4.5);
	assert.ok(pairs.every((pair) => [75, 60, 24].includes(pair.targetLc)));
});

it("derive dark from light inverts lightness and stays valid; diff/reset vs base", () => {
	const light = themeStateFromBase("github").light!;
	const derived = deriveVariant(light);
	const checked = validateThemeState({ ...themeStateFromBase("github"), dark: derived, mode: "auto" });
	assert.ok(checked.ok);
	assert.ok(themeContrast(derived.bgPrimary, "#000000") < themeContrast(light.bgPrimary, "#000000"));
	const edited = { ...dracula(), dark: { ...dracula().dark!, accent: "#123456" } };
	assert.deepEqual(diffPaths(edited, "dark"), ["accent"]);
});

it("migration reconstructs v1, drops unknown, fails closed on newer", () => {
	const state = dracula();
	const migrated = migrateThemeState({ ...state, futureField: "#fff" }, 1);
	assert.deepEqual(migrated, state);
	assert.throws(() => migrateThemeState(state, 2), /Unrecognised theme state version 2/);
	assert.throws(() => migrateThemeState({ nope: true }, 1), /Unrecognised theme state/);
});

it("remembered cache: v1 reads, v2 folder entries validate, newer/oversized fall back", () => {
	const store = new Map<string, string>();
	(globalThis as Record<string, unknown>).localStorage = {
		getItem: (key: string) => store.get(key) ?? null,
		setItem: (key: string, value: string) => store.set(key, value),
		removeItem: (key: string) => store.delete(key),
	};
	try {
		// v1 personal entry still reads; no folder entry.
		store.set(REMEMBERED_KEY, JSON.stringify({ palette: "dracula", tint: "", stripedTables: true, vars: {} }));
		assert.equal(readRememberedTheme().palette, "dracula");
		assert.equal(readRememberedFolderTheme("ws-1", "light"), null);
		// Write v2 with a folder entry; other folders do not see it.
		writeRememberedTheme(
			{
				palette: "dracula",
				tint: "",
				stripedTables: false,
				explicitScheme: "dark",
				themeColor: "#282a36",
				vars: {},
			},
			{
				workspace: "ws-1",
				entry: {
					thing: "thing-1",
					name: "Folder",
					mode: "dark",
					glow: false,
					stripedTables: true,
					explicitScheme: "dark",
					themeColor: "#282a36",
					vars: { "--semantic-color-background-canvas": "#282a36", "--evil": "url(x)" },
					updatedAt: 10,
				},
			},
		);
		const entry = readRememberedFolderTheme("ws-1", "light");
		assert.equal(entry?.thing, "thing-1");
		assert.deepEqual(Object.keys(entry!.vars), ["--semantic-color-background-canvas"]);
		assert.equal(readRememberedFolderTheme("ws-2", "light"), null);
		assert.ok(entry);
		for (const renderedScheme of [undefined, "invalid", "dark"]) {
			store.set(
				REMEMBERED_KEY,
				JSON.stringify({
					version: 2,
					personal: readRememberedTheme(),
					folders: { "ws-1": { ...entry, mode: "auto", explicitScheme: null, renderedScheme } },
				}),
			);
			assert.equal(readRememberedFolderTheme("ws-1", "light"), null);
			assert.equal(
				readRememberedFolderTheme("ws-1", "dark")?.thing,
				renderedScheme === "dark" ? "thing-1" : undefined,
			);
		}
		// Clearing removes only that folder.
		writeRememberedTheme(readRememberedTheme(), { workspace: "ws-1", entry: null });
		assert.equal(readRememberedFolderTheme("ws-1", "light"), null);
		// Newer version and oversized entries fall back to defaults.
		store.set(REMEMBERED_KEY, JSON.stringify({ version: 99, personal: { palette: "dracula" }, folders: {} }));
		assert.equal(readRememberedTheme().palette, "default");
		store.set(REMEMBERED_KEY, "x".repeat(MAX_REMEMBERED_TOTAL_CHARS + 1));
		assert.equal(readRememberedTheme().palette, "default");
		// Malformed folder entries are ignored, personal survives.
		store.set(
			REMEMBERED_KEY,
			JSON.stringify({
				version: 2,
				personal: { palette: "nord", tint: "", stripedTables: false, vars: {} },
				folders: {
					"ws-1": { thing: "t", mode: "sepia", vars: { "--semantic-color-background-canvas": "#000000" } },
				},
			}),
		);
		assert.equal(readRememberedTheme().palette, "nord");
		assert.equal(readRememberedFolderTheme("ws-1", "light"), null);
	} finally {
		delete (globalThis as Record<string, unknown>).localStorage;
	}
});

// --- Kind server: RBAC + exclusivity -------------------------------------------

let k: KindServer<typeof ThemeKind>;
beforeEach(async () => {
	k = await kindServer({ name: themesPlugin.name, root: ROOT, server: themesServer }, ThemeKind, context);
});
afterEach(() => k.close());

it("editor person saves and activates; sibling deactivates; revision fence holds", async () => {
	const ann = await k.person("Ann");
	const first = await k.thingIn(k.pi, "First", { base: "dracula" });
	const second = await k.thingIn(k.pi, "Second", { base: "nord" });
	await k.holding(ann, k.pi, first, async (ref, ctx) => {
		await until(ref.theme!, (state) => state.base === "dracula", within("dracula state", ctx));
		const committed = await ref.setActive!({ active: true, expectedRevision: 0 }, ctx);
		assert.equal(committed.active, true);
		// Stale revision is refused.
		await assert.rejects(ref.save!({ theme: committed, expectedRevision: 0 }, ctx));
	});
	await k.holding(ann, k.pi, second, async (ref, ctx) => {
		await ref.setActive!({ active: true, expectedRevision: 0 }, ctx);
	});
	await k.holding(ann, k.pi, first, async (ref, ctx) => {
		await until(ref.theme!, (state) => state.active === false, within("first deactivated", ctx));
	});
});

it("rejects the old displayed home after a completed move even at the same revision", async () => {
	const ann = await k.person("Ann");
	const child = await k.workspace("intermediate" as SessionId);
	const leaf = await k.workspace("viewed" as SessionId);
	await k.things.moveWorkspace({ workspace: leaf, parent: k.pi, to: child }, context);
	const first = await k.thingIn(child, "Selected");
	const thing = await k.thingIn(k.pi, "Inherited");
	const selected = await k.holding(ann, child, first, (ref, ctx) =>
		ref.setActive!({ active: true, expectedRevision: 0 }, ctx),
	);
	await k.things.setSwitch({ workspace: child, item: { kind: "thing", thing }, shown: true }, context);
	await k.things.setSwitch({ workspace: leaf, item: { kind: "thing", thing }, shown: true }, context);
	await k.holding(ann, leaf, thing, async (ref, ctx) => {
		const displayed = await until(ref.theme!, () => true, ctx);
		const intent = { active: true, expectedRevision: displayed.revision, expectedHome: k.pi };
		await k.things.move({ from: k.pi, workspace: child, thing }, context);
		assert.ok(ref.setActive);
		await assert.rejects(ref.setActive(intent, ctx), /theme home changed/);
		assert.deepEqual(await until(ref.theme!, () => true, ctx), displayed);
		await assert.rejects(ref.setActive({ ...intent, expectedHome: leaf }, ctx), /theme home changed/);
	});
	await k.holding(ann, child, first, async (ref, ctx) =>
		assert.deepEqual(await until(ref.theme!, () => true, ctx), selected),
	);
});

it("accepts legacy local activation but requires an explicit home for inherited themes", async () => {
	assert.equal(ThemeKindV1.contract.fingerprint, "5212da8eef8c7321");
	assert.equal(ThemeKind.contract.version, 3);
	const ann = await k.person("Ann");
	const child = await k.workspace("legacy-theme" as SessionId);
	const thing = await k.thingIn(k.pi, "Shared");
	await k.things.setSwitch({ workspace: child, item: { kind: "thing", thing }, shown: true }, context);
	await k.host.root(
		async (ctx) => {
			const local = await ctx.get(ThemeKindV1.contract, { workspace: k.pi, thing });
			const inherited = await ctx.get(ThemeKindV1.contract, { workspace: child, thing });
			const current = await ctx.get(ThemeKind.contract, { workspace: child, thing });
			assert.ok(local.setActive && inherited.setActive && current.setActive);
			const selected = await local.setActive({ active: true, expectedRevision: 0 }, ctx);
			assert.ok(selected.active);
			const stop = { active: false, expectedRevision: 1 };
			await assert.rejects(inherited.setActive(stop, ctx), /theme home changed/);
			assert.deepEqual(await until(inherited.theme!, () => true, ctx), selected);
			const cleared = await current.setActive({ ...stop, expectedHome: k.pi }, ctx);
			assert.equal(cleared.active, false);
			assert.deepEqual(await until(local.theme!, () => true, ctx), cleared);
		},
		context,
		{ principal: ann },
	);
});

it("keeps the v2 theme wire usable against the v3 server", async () => {
	assert.equal(ThemeKindV2.contract.version, 2);
	assert.equal(ThemeKindV2.contract.fingerprint, "4e9ad2f66ed68067");
	const ann = await k.person("Ann");
	const thing = await k.thingIn(k.pi, "Version two theme");
	await k.host.root(
		async (ctx) => {
			const params = { workspace: k.pi, thing };
			const legacy = await ctx.get(ThemeKindV2.contract, params);
			const current = await ctx.get(ThemeKind.contract, params);
			assert.ok(legacy.theme && legacy.setActive && current.theme);
			const before = await until(legacy.theme, () => true, ctx);
			const active = await legacy.setActive(
				{ active: true, expectedHome: k.pi, expectedRevision: before.revision },
				ctx,
			);
			assert.equal(active.active, true);
			assert.deepEqual(await until(legacy.theme, (theme) => theme.active, ctx), active);
			assert.deepEqual(await until(current.theme, (theme) => theme.active, ctx), active);
		},
		context,
		{ principal: ann },
	);
});

it("resolves legacy PI_WORKSPACE activation to the concrete Pi folder only", async () => {
	const ann = await k.person("Ann");
	const thing = await k.thingIn(k.pi, "Root theme");
	assert.notEqual(k.pi, PI_WORKSPACE);
	await k.host.root(
		async (ctx) => {
			const alias = await ctx.get(ThemeKindV1.contract, { workspace: PI_WORKSPACE, thing });
			const concrete = await ctx.get(ThemeKind.contract, { workspace: k.pi, thing });
			assert.ok(alias.setActive);
			const selected = await alias.setActive({ active: true, expectedRevision: 0 }, ctx);
			assert.ok(selected.active);
			assert.deepEqual(await until(concrete.theme!, () => true, ctx), selected);
			const cleared = await alias.setActive({ active: false, expectedRevision: 1 }, ctx);
			assert.equal(cleared.active, false);
			assert.deepEqual(await until(concrete.theme!, () => true, ctx), cleared);
		},
		context,
		{ principal: ann },
	);
});

it("keeps folder choices on move, return and reload; a stale selection never overrides a new one", async () => {
	const ann = await k.person("Ann");
	const below = await k.workspace("theme-move" as SessionId);
	const first = await k.thingIn(k.pi, "First", { base: "nord" });
	const second = await k.thingIn(below, "Second", { base: "dracula" });
	const third = await k.thingIn(below, "Third", { base: "github" });
	const activate = (thing: typeof first, where: typeof below) =>
		k.holding(ann, where, thing, (ref, ctx) => ref.setActive!({ active: true, expectedRevision: 0 }, ctx));
	const active = (thing: typeof first, where: typeof below) =>
		k.holding(ann, where, thing, async (ref, ctx) => {
			const state = await until(ref.theme!, () => true, ctx);
			assert.equal((await until(ref.summary!, () => true, ctx)).active, state.active);
			return state.active;
		});
	await activate(first, k.pi);
	await activate(second, below);
	await k.reload();
	assert.ok(await active(second, below));
	await k.things.move({ from: below, workspace: k.pi, thing: second }, context);
	assert.equal(await active(second, k.pi), false);
	assert.ok(await active(first, k.pi));
	const result = await k.holding(ann, k.pi, second, (ref, ctx) =>
		ref.save!({ theme: { ...dracula(), active: true }, expectedRevision: 1 }, ctx),
	);
	assert.equal(result.active, false);
	assert.ok(await active(first, k.pi));
	await k.things.move({ from: k.pi, workspace: below, thing: second }, context);
	assert.ok(await active(second, below), "unchanged folder choice applies again");
	await k.things.move({ from: below, workspace: k.pi, thing: second }, context);
	await activate(third, below);
	await k.things.move({ from: k.pi, workspace: below, thing: second }, context);
	assert.equal(await active(second, below), false);
	assert.ok(await active(third, below));
	await k.things.remove({ workspace: below, thing: third }, context);
	await k.holding(ann, below, second, (ref, ctx) => ref.setActive!({ active: true, expectedRevision: 2 }, ctx));
	assert.ok(await active(second, below));
});

it("cannot replace an inaccessible selection or clear another theme through an inactive one", async () => {
	const ann = await k.person("Ann");
	const bob = await k.person("Bob");
	const first = await k.thingIn(k.pi, "First");
	const second = await k.thingIn(k.pi, "Second");
	const selected = await k.holding(ann, k.pi, first, (ref, ctx) =>
		ref.setActive!({ active: true, expectedRevision: 0 }, ctx),
	);
	await k.role(k.pi, first, { kind: "person", person: bob.person }, "none");
	await k.holding(bob, k.pi, second, async (ref, ctx) => {
		assert.ok(ref.setActive);
		await assert.rejects(ref.setActive({ active: true, expectedRevision: 0 }, ctx));
		await assert.rejects(ref.setActive({ active: false, expectedRevision: 0 }, ctx));
	});
	await k.holding(ann, k.pi, first, async (ref, ctx) =>
		assert.deepEqual(await until(ref.theme!, () => true, ctx), selected),
	);
});

it("serialises concurrent activations; neither overwrites a simultaneous save", async () => {
	const ann = await k.person("Ann");
	const bob = await k.person("Bob");
	const first = await k.thingIn(k.pi, "First");
	const second = await k.thingIn(k.pi, "Second");
	const third = await k.thingIn(k.pi, "Third");
	const activate = (thing: typeof first, who = ann) =>
		k.holding(who, k.pi, thing, (ref, ctx) => ref.setActive!({ active: true, expectedRevision: 0 }, ctx));
	const state = (thing: typeof first) => k.holding(ann, k.pi, thing, (ref, ctx) => until(ref.theme!, () => true, ctx));
	await Promise.all([activate(first), activate(second, bob)]);
	const before = await Promise.all([state(first), state(second)]);
	assert.equal(before.filter((s) => s.active).length, 1);
	const results = await Promise.allSettled([
		activate(third),
		k.holding(bob, k.pi, third, (ref, ctx) => ref.save!({ theme: dracula(), expectedRevision: 0 }, ctx)),
	]);
	assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
	const target = await state(third);
	assert.equal(target.revision, 1);
	assert.equal(target.active, results[0]!.status === "fulfilled");
	if (!target.active) {
		assert.equal(target.base, "dracula");
		assert.deepEqual(await Promise.all([state(first), state(second)]), before);
	}
	assert.equal((await Promise.all([state(first), state(second), state(third)])).filter((s) => s.active).length, 1);
});

// Pause after the store has resolved the previous choice and live grants,
// before its transaction runs. A late refusal runs after the draft is staged.
async function holdSelection(refuseCommit: boolean) {
	const started = Promise.withResolvers<void>();
	const go = Promise.withResolvers<void>();
	const delayed = defineFacet((host, self) => {
		const serve = new Proxy(host.serve, {
			apply(target, _receiver, args) {
				if (args[0].name === themesPlugin.id("selection-store")) {
					const factory = args[1];
					args[1] = (params: unknown, owner: Self<PiRoamPrincipal>) => {
						const tx: typeof owner.tx = async (run, ctx) => {
							started.resolve();
							await go.promise;
							return owner.tx(async (transaction) => {
								const result = await run(transaction);
								if (refuseCommit)
									transaction.check(() => {
										throw invalid("args", "refuse staged choice");
									});
								return result;
							}, ctx);
						};
						return Reflect.apply(factory, undefined, [params, { document: owner.document.bind(owner), tx }]);
					};
				}
				return Reflect.apply(target, host, args);
			},
		});
		themesServer.setup({ ...host, serve }, self);
	});
	await k.world.reload(themesPlugin.name, context, delayed);
	return { started: started.promise, release: go.resolve };
}

for (const race of ["cancel", "move", "move and save", "deny prior", "deny target", "refuse commit"] as const)
	it(`keeps the previous selection when a pending switch fails: ${race}`, async () => {
		const ann = await k.person("Ann");
		const child = await k.workspace("queued" as SessionId);
		const first = await k.thingIn(child, "First", { base: "dracula" });
		const second = await k.thingIn(child, "Second", { base: "github" });
		const activate = (thing: typeof first, signal: AbortSignal) =>
			k.holding(ann, child, thing, (ref, ctx) =>
				ref.setActive!({ active: true, expectedRevision: 0 }, withAbortSignal(signal, ctx)),
			);
		const ctrl = new AbortController();
		const previous = await activate(first, ctrl.signal);
		const gate = await holdSelection(race === "refuse commit");
		const failed = assert.rejects(activate(second, ctrl.signal));
		try {
			await gate.started;
			if (race === "cancel") ctrl.abort();
			else if (race === "move") await k.things.move({ thing: second, from: child, workspace: k.pi }, context);
			else if (race === "move and save") {
				await k.things.move({ thing: second, from: child, workspace: k.pi }, context);
				await k.holding(ann, k.pi, second, (ref, ctx) => ref.save!({ theme: dracula(), expectedRevision: 0 }, ctx));
				await k.things.move({ thing: second, from: k.pi, workspace: child }, context);
			} else if (race !== "refuse commit")
				await k.role(
					child,
					race === "deny prior" ? first : second,
					{ kind: "person", person: ann.person },
					"viewer",
				);
		} finally {
			gate.release();
		}
		await failed;
		await k.holding(ann, child, first, async (ref, ctx) =>
			assert.deepEqual(await until(ref.theme!, () => true, ctx), previous),
		);
		await k.holding(ann, race === "move" ? k.pi : child, second, async (ref, ctx) =>
			assert.equal((await until(ref.theme!, () => true, ctx)).active, false),
		);
	});

it("viewer reads but cannot configure; agent viewer reads, agent editor configures", async () => {
	const ann = await k.person("Ann");
	const vic = await k.person("Vic");
	const thing = await k.thingIn(k.pi, "Folder theme", { base: "dracula" });
	await k.role(k.pi, thing, { kind: "person", person: vic.person }, "viewer");
	await k.holding(vic, k.pi, thing, async (ref, ctx) => {
		await until(ref.theme!, (state) => state.base === "dracula", within("viewer reads theme", ctx));
		assert.equal(ref.save, undefined);
		assert.equal(ref.setActive, undefined);
	});
	// An agent holding Viewer reads the full state but cannot write.
	const session = "theme-agent-session" as SessionId;
	await k.role(k.pi, thing, { kind: "agent", session }, "viewer");
	const agent = { kind: "worker", session } as const;
	let granted = await k.granted(agent, k.pi, thing);
	assert.ok(granted.includes("theme"), `agent viewer reads values: ${granted}`);
	assert.ok(!granted.includes("save") && !granted.includes("setActive"), `agent viewer no writes: ${granted}`);
	await k.holding(agent, k.pi, thing, async (ref, ctx) => {
		await until(ref.theme!, (state) => state.base === "dracula", within("agent reads theme", ctx));
		assert.equal(ref.save, undefined);
		assert.equal(ref.setActive, undefined);
	});
	// The same agent at Editor saves and activates, revision-fenced, home-checked.
	await k.role(k.pi, thing, { kind: "agent", session }, "editor");
	granted = await k.granted(agent, k.pi, thing);
	assert.ok(granted.includes("save") && granted.includes("setActive"), `agent editor writes: ${granted}`);
	await k.holding(agent, k.pi, thing, async (ref, ctx) => {
		const state = await until(ref.theme!, () => true, ctx);
		await assert.rejects(
			ref.save!({ theme: state, expectedRevision: state.revision + 1 }, ctx),
			/theme or home changed/,
		);
		const saved = await ref.save!({ theme: { ...state, glow: true }, expectedRevision: state.revision }, ctx);
		assert.equal(saved.glow, true);
		await assert.rejects(
			ref.setActive!(
				{ active: true, expectedRevision: saved.revision, expectedHome: "elsewhere" as typeof k.pi },
				ctx,
			),
			/theme home changed/,
		);
		const active = await ref.setActive!({ active: true, expectedRevision: saved.revision, expectedHome: k.pi }, ctx);
		assert.equal(active.active, true);
	});
	// The editor person who made it can still configure.
	await k.holding(ann, k.pi, thing, async (ref) => {
		assert.ok(ref.save && ref.setActive);
	});
});

it("agent editor makes a theme Thing; viewer cannot", async () => {
	const ann = await k.person("Ann");
	const vic = await k.person("Vic");
	await k.role(k.pi, k.pi, { kind: "person", person: vic.person }, "viewer");
	const session = "theme-maker-session" as SessionId;
	const workspace = await k.workspace(session);
	const makeAs = (principal: typeof ann | { kind: "worker"; session: SessionId }, where: typeof k.pi) =>
		k.host.root(
			async (call) => {
				const place = await call.get(Workspace, { workspace: where });
				await until(place.state, () => true, call);
				if (place.makeThing === undefined) throw new Error("makeThing not offered");
				return place.makeThing({ kind: ThemeKind.name, name: "Made theme", input: { base: "nord" } }, call);
			},
			context,
			{ principal },
		);
	// Agents are Editors in their session workspace, and make is no longer people-only.
	const agentMade = await makeAs({ kind: "worker", session }, workspace);
	assert.ok(agentMade.thing);
	// A Viewer person still cannot make one.
	await assert.rejects(makeAs(vic, k.pi));
	const made = await makeAs(ann, k.pi);
	assert.ok(made.thing);
});

it("keeps pre-release v1 palettes but does not infer a folder selection from a legacy flag", async () => {
	const legacy = { ...dracula(), active: true, glow: true, revision: 7 };
	const old = defineFacet((host) => {
		const values = themesPlugin.thingValue(ThemeKindV1, "state", {
			version: 1,
			schema: ThemeStateSchema,
			empty: dracula(),
		});
		thingServer(host, ThemeKindV1, {
			values: [values],
			making: async ({ thing }, ctx) => {
				await values.start(thing, legacy, ctx);
			},
			implement: () => {
				throw new Error("creation fixture only");
			},
		});
	});
	await k.close();
	k = await kindServer({ name: themesPlugin.name, root: ROOT, server: old }, ThemeKind, context);
	const ann = await k.person("Ann");
	const thing = await k.thingIn(k.pi, "Pre-release");
	await k.world.reload(themesPlugin.name, context, themesServer);
	await k.holding(ann, k.pi, thing, async (ref, ctx) => {
		assert.deepEqual(await until(ref.theme!, () => true, ctx), { ...legacy, active: false });
		const result = await ref.setActive!({ active: true, expectedRevision: 7 }, ctx);
		assert.deepEqual(result, { ...legacy, revision: 8 });
	});
});

it("old v1 store reopens: state survives a server reload whole", async () => {
	const ann = await k.person("Ann");
	const thing = await k.thingIn(k.pi, "Persisted", { base: "solarized" });
	await k.holding(ann, k.pi, thing, async (ref, ctx) => {
		await until(ref.theme!, (state) => state.base === "solarized", within("solarized", ctx));
		const current = await new Promise<ReturnType<typeof themeStateFromBase>>((resolve) => {
			void ref.theme!.watch(ctx).then(async (watched) => {
				resolve(watched.value);
				await watched.stop();
			});
		});
		await ref.save!(
			{ theme: { ...current, glow: true, stripedTables: false }, expectedRevision: current.revision },
			ctx,
		);
	});
	await k.reload();
	await k.holding(ann, k.pi, thing, async (ref, ctx) => {
		await until(
			ref.theme!,
			(state) =>
				state.base === "solarized" && state.glow === true && state.stripedTables === false && state.revision === 1,
			within("reopened v1 state", ctx),
		);
	});
});
