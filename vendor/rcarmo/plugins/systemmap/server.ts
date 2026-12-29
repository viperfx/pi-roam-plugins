import { setTimeout as delay } from "node:timers/promises";
import {
	BACKGROUND_CONTEXT,
	bool,
	type Ctx,
	callerKeyOf,
	contribute,
	defineFacet,
	forbidden,
	invalid,
	keyed,
	method,
	obj,
	opt,
	type PiRoamPrincipal,
	reportError,
	reportWarning,
	sessionOf,
	until,
	uuidv7,
	withAbortSignal,
} from "@earendil-works/pi-roam/v1";
import { Gives, ServerRuntime, thingServer, WorkspaceKindOf } from "@earendil-works/pi-roam/v1/server";
import { Secrets } from "@earendil-works/pi-roam/v1/server/secrets";
import { PHOTO_MAP_SPEC } from "../../shared/system-map/examples.ts";
import { SystemMapSpecSchema } from "../../shared/system-map/schema.ts";
import { MapId, MapKind, Revision, Snapshot } from "./contract.ts";
import {
	applyFeedAttempt,
	bindToken,
	boundCredential,
	checkDonorChange,
	draftSources,
	dueJob,
	evaluate,
	type FeedAttempt,
	type FeedRun,
	FeedRuns,
	Feeds,
	type Job,
	localMap,
	prepare,
	runTickJobs,
	sameFeedVersion,
	scope,
	tokenSource,
} from "./feed.server.ts";
import { FeedAction, FeedReply, Proposal, SourceChange, SourceList } from "./feed.ts";
import { Live, serveLive } from "./live.ts";
import { systemmapPlugin } from "./plugin.ts";
import { sent } from "./send.server.ts";
import { checkRevision, validateSelection, validateSpec } from "./validate.ts";

// The document key is the thing, not the workspace in which a link was opened.
const initialMap = (): Snapshot => ({ revision: 1, spec: PHOTO_MAP_SPEC });
const Maps = systemmapPlugin.document("maps", {
	schema: Snapshot,
	version: 1,
	keyed: true,
	persist: true,
	initial: initialMap,
	checkpointWhen: () => true,
});
const Store = systemmapPlugin.local("store", {
	version: 1,
	params: {},
	members: {
		maps: keyed(Snapshot),
		manage: method(obj({ ...scope, action: FeedAction }), FeedReply),
		sources: method(obj({ ...scope, revision: Revision, set: opt(SourceChange) }), SourceList),
		suggest: method(obj({ ...scope, revision: Revision, script: Proposal })),
		scheduled: bool(),
		tick: method(obj({})),
		start: method(obj({ map: MapId, spec: SystemMapSpecSchema })),
		save: method(obj({ map: MapId, next: Snapshot }), Revision),
		drop: method(obj({ map: MapId })),
	},
});

export default defineFacet((host) => {
	serveLive(host);
	contribute(host, systemmapPlugin.id("clock"), (self) => {
		const store = self.get(Store, {});
		self.onLive(async (ctx) => {
			while (!ctx.abortSignal?.aborted) {
				await until(store.scheduled, (enabled) => enabled, ctx);
				await store.tick({}, ctx).catch(() => {
					if (!ctx.abortSignal?.aborted)
						reportWarning("System Map could not finish recording a chart script tick.", ctx);
				});
				await delay(1000, undefined, { signal: ctx.abortSignal, ref: false }).catch((error) => {
					if (!ctx.abortSignal?.aborted) throw error;
				});
			}
		});
	});
	host.serve(Store, (_params, self) => {
		const maps = self.document(Maps);
		const feeds = self.document(Feeds);
		const runtime = self.registry(ServerRuntime);
		const runs = new FeedRuns();
		const stale = () => invalid("args", "Script changed. Reload before editing.");
		// Run cleanup with its own deadline after a committed edit or once the last user of the old token releases it.
		// A failed cleanup does not roll back a feed change; map deletion also retires these secrets.
		const purgeSecret = async (map: Job["map"], token: string) => {
			for (let attempt = 0; attempt < 2; attempt++) {
				try {
					await runtime.value.host.root(
						async (root) => {
							const secrets = await root.get(Secrets, {});
							if (feeds.value.items.some((job) => job.map === map && job.credential === token)) return;
							if (runs.deferRetirement(map, token)) return;
							await secrets.remove({ thing: map, token }, root);
						},
						withAbortSignal(AbortSignal.timeout(5000), BACKGROUND_CONTEXT),
					);
					return;
				} catch {
					// The vault error may expose a binding. Only report the cleanup outcome.
				}
			}
			reportWarning(
				"System Map could not retire an unused chart script token after two attempts.",
				BACKGROUND_CONTEXT,
			);
		};
		const run = async (job: Job, active: FeedRun, ctx: Ctx<PiRoamPrincipal>): Promise<FeedAttempt> => {
			const credential = boundCredential(feeds.value.items, job);
			if (credential) active.credential = credential;
			const snapshot = (await maps.get(job.map, ctx)) ?? initialMap();
			const signals = [active.controller.signal, AbortSignal.timeout(15000)];
			if (ctx.abortSignal) signals.push(ctx.abortSignal);
			const result =
				credential === null
					? undefined
					: await runtime.value.host
							.root(
								(root) => evaluate({ ...job, credential }, snapshot, root),
								withAbortSignal(AbortSignal.any(signals), ctx),
							)
							.catch(() => undefined);
			return { result, credential, revision: snapshot.revision };
		};

		return {
			maps,
			suggest: async ({ map, workspace, by, revision, script }, ctx) => {
				const owner = await localMap({ map, workspace, by }, ctx);
				if (by.kind === "person" && !owner)
					throw forbidden("Only an owner or the session’s agents can configure sources.");
				if (by.kind === "agent" && by.session !== sessionOf(workspace))
					throw forbidden("Configure scripts from the map’s own session.");
				const source = await draftSources({ map, workspace, by }, script, ctx);
				return self.tx(async (tx) => {
					const snapshot = await tx.draft(maps, map);
					checkRevision(snapshot.revision, revision);
					const { items } = await tx.draft(feeds);
					const existing = items.filter((j) => j.map === map);
					if (existing.length >= 8 || existing.some((j) => j.config.name === script.name))
						throw invalid("args", "Use a new name (up to eight scripts per map).");
					const job: Job = {
						map,
						workspace,
						by,
						credential: "",
						folder: source.folder,
						pin: source.pin,
						due: 0,
						failures: 0,
						config: {
							name: script.name,
							code: script.code,
							seconds: script.seconds,
							...source.config,
							version: uuidv7(),
							enabled: false,
							status: "idle",
							last: 0,
						},
					};
					bindToken(items, job, script.url === undefined);
					items.push(job);
					return null;
				}, ctx);
			},
			sources: async ({ map, workspace, by, revision, set }, ctx) => {
				if (by.kind !== "agent" || by.session !== sessionOf(workspace))
					throw forbidden("Only the map session’s agents can configure sources here.");
				await localMap({ map, workspace, by }, ctx);
				const current = await maps.get(map, ctx);
				checkRevision(current?.revision ?? 1, revision);
				const local = (j: Job) => j.map === map && j.workspace === workspace;
				if (set) {
					const previous = feeds.value.items.find((j) => local(j) && j.config.name === set.name);
					if (!previous || previous.config.version !== set.version) throw stale();
					if (previous.config.enabled)
						throw forbidden("The owner must disable this script before its sources change.");
					if (set.path === undefined && set.url === undefined && set.tokenFrom === undefined)
						throw invalid("args", "Specify a source change.");
					const source = await draftSources({ map, workspace, by }, set, ctx, previous);
					await self.tx(async (tx) => {
						const snapshot = await tx.draft(maps, map);
						checkRevision(snapshot.revision, revision);
						const { items } = await tx.draft(feeds);
						const job = items.find((j) => local(j) && j.config.version === set.version);
						if (!job || job.config.enabled) throw stale();
						job.by = by;
						job.pin = source.pin;
						job.folder = source.folder;
						const { name, code, seconds } = job.config;
						job.config = {
							name,
							code,
							seconds,
							...source.config,
							version: uuidv7(),
							enabled: false,
							status: "idle",
							last: 0,
						};
						bindToken(items, job, set.url === undefined);
						return null;
					}, ctx);
					runs.abort(map, set.version);
				}
				return {
					scripts: feeds.value.items.filter(local).map(({ config: c }) => ({
						name: c.name,
						version: c.version,
						enabled: c.enabled,
						hasUrl: !!c.url,
						hasFile: !!c.path,
						hasToken: c.hasToken,
						...(c.tokenFrom ? { tokenFrom: c.tokenFrom } : {}),
					})),
				};
			},
			manage: async ({ map, workspace, by, action }, ctx) => {
				if (by.kind !== "person" || !(await localMap({ map, workspace, by }, ctx))) return null;
				const list = () =>
					feeds.value.items
						.filter((j) => j.map === map)
						.map((j) => ({ ...j.config, folder: j.folder, proposed: j.by.kind === "agent" }));
				if (action.action === "list") return { items: list() };
				const previous = feeds.value.items.find((j) => j.map === map && j.config.name === action.name);
				if ((previous?.config.version ?? "") !== action.version) throw stale();
				if (action.action === "test") {
					if (!previous || previous.workspace !== workspace) throw stale();
					const test = runs.start(
						previous,
						async (active) => {
							const attempt = await run({ ...previous, by }, active, ctx);
							const revision = (await maps.get(map, ctx))?.revision ?? 1;
							const items = feeds.value.items;
							if (
								active.controller.signal.aborted ||
								ctx.abortSignal?.aborted ||
								revision !== attempt.revision ||
								!items.some((item) => sameFeedVersion(item, previous)) ||
								boundCredential(items, previous) !== attempt.credential
							)
								throw stale();
							if (!attempt.result)
								throw invalid(
									"args",
									"Check the approved sources, script and returned updates. The test did not update the map.",
								);
							return { items: list(), preview: JSON.stringify(attempt.result.updates).slice(0, 1024) };
						},
						(token) => purgeSecret(map, token),
					);
					if (!test) throw invalid("args", "Other scripts are running. Try the test again shortly.");
					return test;
				}
				const version = uuidv7();
				let next: Job | undefined;
				if (action.action === "save") {
					const job: Job = {
						map,
						workspace,
						by,
						credential: previous?.credential ?? "",
						folder: "",
						pin: "",
						failures: 0,
						due: 0,
						config: {
							version,
							name: action.name,
							seconds: action.seconds,
							code: action.code,
							url: previous?.config.url ?? "",
							...(previous?.config.tokenFrom ? { tokenFrom: previous.config.tokenFrom } : {}),
							path: "",
							enabled: false,
							hasToken: false,
							last: 0,
							status: "idle",
						},
					};
					next = await runtime.value.host.root((root) => prepare(job, action, root), ctx);
				} else if (action.action !== "remove") {
					if (!previous || previous.workspace !== workspace) throw stale();
					next = {
						...previous,
						by,
						failures: 0,
						due: Date.now() + previous.config.seconds * 1000,
						config: { ...previous.config, version, status: "idle", enabled: action.action === "enable" },
					};
				}
				try {
					await self.tx(async (tx) => {
						await tx.draft(maps, map);
						const { items } = await tx.draft(feeds);
						const index = items.findIndex((j) => j.map === map && j.config.name === action.name);
						if ((items[index]?.config.version ?? "") !== action.version) throw stale();
						checkDonorChange(items, items[index], next);
						if (index >= 0) items.splice(index, 1);
						if (next) {
							if (next.config.enabled) tokenSource(items, next);
							if (items.filter((j) => j.map === map).length >= 8)
								throw invalid("args", "Eight scripts per map.");
							items.push(next);
						}
						return null;
					}, ctx);
				} catch (error) {
					if (next?.credential && next.credential !== previous?.credential)
						await purgeSecret(map, next.credential);
					throw error;
				}
				runs.abort(map, action.version);
				if (previous?.credential && previous.credential !== next?.credential)
					await purgeSecret(map, previous.credential);
				return { items: list() };
			},
			scheduled: self.derive([feeds], ([state]) => state.items.some((job) => job.config.enabled)),
			tick: async (_, ctx) => {
				const now = Date.now();
				const due = feeds.value.items.filter((j) => j.config.enabled && j.due <= now);
				try {
					await runTickJobs(due, runs, {
						aborted: () => !!ctx.abortSignal?.aborted,
						current: (job) => !!dueJob(feeds.value.items, job),
						retire: (job, token) => purgeSecret(job.map, token),
						execute: async (job, active) => {
							const aborted = () => active.controller.signal.aborted || ctx.abortSignal?.aborted;
							const attempt = await run(job, active, ctx);
							if (aborted()) return;
							await self.tx(async (tx) => {
								const { items } = await tx.draft(feeds);
								if (aborted() || !dueJob(items, job)) return null;
								const snapshot = await tx.draft(maps, job.map);
								if (!aborted()) applyFeedAttempt(items, job, snapshot, attempt, Date.now());
								return null;
							}, ctx);
						},
					});
				} catch (error) {
					if (!ctx.abortSignal?.aborted) reportError("System Map chart scripts", error, ctx);
				}
				return null;
			},
			start: ({ map, spec }, ctx) => {
				validateSpec(spec);
				return maps.change(
					map,
					(draft) => {
						draft.spec = spec;
						return null;
					},
					ctx,
				);
			},
			save: ({ map, next }, ctx) => {
				validateSpec(next.spec);
				// Compare inside the commit: two simultaneous saves can never both win.
				return maps.change(
					map,
					(draft) => {
						checkRevision(draft.revision, next.revision);
						draft.spec = next.spec;
						return ++draft.revision;
					},
					ctx,
				);
			},
			drop: ({ map }, ctx) =>
				self.tx(async (tx) => {
					const state = await tx.draft(feeds);
					for (const job of state.items) if (job.map === map) runs.abort(map, job.config.version);
					state.items = state.items.filter((j) => j.map !== map);
					await tx.retire(maps, map);
					return null;
				}, ctx),
		};
	});
	thingServer(host, MapKind, {
		making: async ({ thing, input }, ctx) => {
			const store = await ctx.get(Store, {});
			await store.start({ map: thing, spec: input.spec ?? PHOTO_MAP_SPEC }, ctx);
		},
		deleted: async (thing, ctx) => {
			await (await ctx.get(Store, {})).drop({ map: thing }, ctx);
			await (await ctx.get(Secrets, {})).keepOnly({ thing }, ctx);
		},
		implement: ({ thing, workspace, caller, self }) => {
			const store = self.get(Store, {});
			const snapshot = store.maps.at(thing);
			const live = self.get(Live, { map: thing, workspace });
			const given = self.get(Gives, { workspace, callerKey: callerKeyOf(caller) }).answers;
			const place = self.get(WorkspaceKindOf, { workspace }).kind;
			const runtime = self.registry(ServerRuntime);
			const current = (ctx: Ctx<PiRoamPrincipal>) => until(snapshot, () => true, ctx);
			const actor = (ctx: Ctx<PiRoamPrincipal>) => ({
				by: caller,
				name: ctx.principal?.kind === "person" ? ctx.principal.name : "",
			});
			return {
				snapshot: () => snapshot,
				sources: ({ revision, set }, ctx) =>
					store.sources({ map: thing, workspace, by: caller, revision, ...(set ? { set } : {}) }, ctx),
				feeds: (action, ctx) => store.manage({ map: thing, workspace, by: caller, action }, ctx),
				propose: ({ revision, script }, ctx) =>
					store.suggest({ map: thing, workspace, by: caller, revision, script }, ctx),
				readMap: (_args, ctx) => current(ctx),
				write: (next, ctx) => store.save({ map: thing, next }, ctx),
				stage: async (next, ctx) => {
					if (next !== null) {
						checkRevision((await current(ctx)).revision, next.revision);
						validateSpec(next.spec);
					}
					return live.move({ who: caller, stage: next }, ctx);
				},
				here: () =>
					self.derive([live.here, snapshot], ([rows, now]) =>
						rows.filter((row) => row.tab !== "guide" || row.revision === now.revision),
					),
				motion: () => live.motion,
				look: async (view, ctx) => {
					validateSelection(await current(ctx), view);
					return live.look({ ...actor(ctx), view }, ctx);
				},
				leave: ({ tab }, ctx) => live.leave({ by: caller, tab }, ctx),
				point: (at, ctx) => live.move({ who: caller, at }, ctx),
				guide: async (guide, ctx) => {
					validateSelection(await current(ctx), {
						revision: guide.revision,
						point: guide.point ?? null,
						focus: guide.focus ?? null,
						highlights: guide.highlights ?? [],
						callouts: guide.callouts ?? [],
					});
					return live.guide({ ...actor(ctx), guide }, ctx);
				},
				send: (args, ctx) =>
					sent(
						{ host: runtime.value.host, workspace, map: thing, given, place, snapshot: () => current(ctx) },
						args,
						ctx,
					),
			};
		},
	});
});
