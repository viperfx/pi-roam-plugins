import {
	arr,
	Caller,
	type Ctx,
	callerKeyOf,
	forbidden,
	int,
	invalid,
	obj,
	type PiRoamPrincipal,
	type Static,
	sessionOf,
	str,
	uuidv7,
	WorkspaceId,
} from "@earendil-works/pi-roam/v1";
import { type MachineId, ThisDevice } from "@earendil-works/pi-roam/v1/environments";
import { Gives, OneThing, OwnerAccess, Things, WorkspaceKindOf } from "@earendil-works/pi-roam/v1/server";
import { foldersNow, PlaceFoldersOf } from "@earendil-works/pi-roam/v1/server/files";
import { Secrets, withSecret } from "@earendil-works/pi-roam/v1/server/secrets";
import { SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import { cards } from "../../shared/system-map/interaction.ts";
import { MapId, type Snapshot } from "./contract.ts";
import { FeedBridge } from "./feed.bridge.ts";
import { type FeedAction, FeedConfig, type SourceChange } from "./feed.ts";
import { systemmapPlugin } from "./plugin.ts";
import { applyFeedUpdates } from "./sample.ts";
import { endpoint, fileParts, pinFolder, readEndpoint, readWorkspaceFile } from "./sources.server.ts";
import { validateSpec } from "./validate.ts";

export const scope = { map: MapId, workspace: WorkspaceId, by: Caller };
const Job = obj({
	...scope,
	config: FeedConfig,
	credential: str(),
	folder: str(),
	pin: str(),
	failures: int(),
	due: int(),
});
export type Job = Static<typeof Job>;
const Jobs = obj({ items: arr(Job) });
export const Feeds = systemmapPlugin.document("chart-feeds", {
	schema: Jobs,
	version: 1,
	persist: true,
	initial: (): Static<typeof Jobs> => ({ items: [] }),
	checkpointWhen: () => true,
});
type Context = Ctx<PiRoamPrincipal>;

const MAX_CONCURRENT_RUNS = 4;
const MAX_TICK_JOBS = 16;

export type FeedRun = {
	controller: AbortController;
	credential?: string;
	retireCredential?: boolean;
};

/** A lease covers the snapshot, evaluation and outcome, for tests as well as scheduled runs. */
export class FeedRuns {
	#active = new Map<Job["map"], { version: string; run: FeedRun }>();
	#released = Promise.withResolvers<void>();

	canStart(job: Job) {
		return this.#active.size < MAX_CONCURRENT_RUNS && !this.#active.has(job.map);
	}

	get released() {
		return this.#released.promise;
	}

	start<R>(job: Job, task: (run: FeedRun) => Promise<R>, retire: (token: string) => Promise<void>) {
		if (!this.canStart(job)) return undefined;
		const run: FeedRun = { controller: new AbortController() };
		this.#active.set(job.map, { version: job.config.version, run });
		return (async () => {
			try {
				return await task(run);
			} finally {
				this.#active.delete(job.map);
				this.#released.resolve();
				this.#released = Promise.withResolvers<void>();
				if (run.retireCredential && run.credential) await retire(run.credential);
			}
		})();
	}

	abort(map: Job["map"], version: string) {
		const active = this.#active.get(map);
		if (active?.version === version) active.run.controller.abort();
	}

	/** Keep a replaced token until the run using it has finished. */
	deferRetirement(map: Job["map"], credential: string) {
		const run = this.#active.get(map)?.run;
		if (!run || run.credential !== credential) return false;
		run.retireCredential = true;
		return true;
	}
}

/** Start the oldest eligible work, with busy maps left pending and no budget charge until admission. */
export async function runTickJobs(
	jobs: readonly Job[],
	runs: FeedRuns,
	options: {
		readonly aborted: () => boolean;
		readonly current: (job: Job) => boolean;
		readonly execute: (job: Job, run: FeedRun) => Promise<void>;
		readonly retire: (job: Job, token: string) => Promise<void>;
	},
): Promise<void> {
	const pending = [...jobs].sort((a, b) => a.due - b.due);
	const running = new Set<Promise<void>>();
	let starts = 0;
	let failed = false;
	while (!options.aborted() && starts < MAX_TICK_JOBS) {
		const index = pending.findIndex((job) => runs.canStart(job) && options.current(job));
		if (index < 0) {
			// Don't make a tick with no scheduled work wait for a manual test.
			if (!running.size) break;
			await Promise.race([runs.released, ...running]);
			continue;
		}
		const job = pending[index]!;
		pending.splice(index, 1);
		const task = runs.start(
			job,
			(run) => options.execute(job, run),
			(token) => options.retire(job, token),
		);
		if (!task) continue;
		starts++;
		const settled = task
			.catch(() => {
				failed = true;
			})
			.finally(() => running.delete(settled));
		running.add(settled);
	}
	await Promise.all(running);
	// No endpoint, script, credential, or raw exception belongs in the clock log.
	if (failed) throw new Error("A chart script attempt could not be recorded; it remains due if still enabled.");
}

export function sameFeedVersion(candidate: Job, job: Job) {
	return (
		candidate.map === job.map &&
		candidate.workspace === job.workspace &&
		candidate.config.version === job.config.version
	);
}

export function dueJob(items: readonly Job[], job: Job) {
	return items.find((j) => sameFeedVersion(j, job) && j.config.enabled && j.due === job.due);
}

export type FeedAttempt = {
	revision: number;
	// The job version pins the map, workspace and endpoint. Null means the pinned donor is absent or invalid.
	credential: string | null;
	result: Awaited<ReturnType<typeof evaluate>> | undefined;
};

export function applyFeedAttempt(
	items: readonly Job[],
	job: Job,
	snapshot: Snapshot,
	attempt: FeedAttempt,
	now: number,
) {
	const current = dueJob(items, job);
	if (!current || snapshot.revision !== attempt.revision || boundCredential(items, current) !== attempt.credential)
		return;
	const config = current.config;
	if (attempt.result) {
		snapshot.spec = attempt.result.spec;
		snapshot.revision++;
		current.failures = 0;
		config.status = "ok";
	} else {
		current.failures++;
		config.status = "failed";
		if (current.failures >= 3) {
			config.enabled = false;
			config.status = "paused";
			config.version = uuidv7();
		}
	}
	current.due = now + config.seconds * 1000;
	config.last = now;
}

export async function localMap({ map, workspace, by }: Pick<Job, "map" | "workspace" | "by">, ctx: Context) {
	const callerKey = callerKeyOf(by);
	const kind = (await ctx.get(WorkspaceKindOf, { workspace })).kind.value;
	const answers = (await ctx.get(Gives, { workspace, callerKey })).answers.value;
	const row = answers[map];
	if (kind !== SessionWorkspace.name || !row || row.depth !== 0 || !row.ticks.includes("edit"))
		throw forbidden("Chart scripts require a map in its own session.");
	return by.kind === "person" && (await ctx.get(OwnerAccess, { callerKey })).owner.value;
}
async function folderOf(job: Pick<Job, "by" | "workspace">, ctx: Context) {
	const machine = (await ctx.get(OneThing, { kind: ThisDevice.name })).thing.value as MachineId;
	const answers = (await ctx.get(Gives, { workspace: job.workspace, callerKey: callerKeyOf(job.by) })).answers.value;
	if (!machine || !answers[machine]?.ticks.includes(job.by.kind === "agent" ? "work" : "use"))
		throw forbidden("Choose a workspace on This device with Use access.");
	const folders = await foldersNow(await ctx.get(PlaceFoldersOf, { workspace: job.workspace, machine }), ctx);
	const folder = folders[0];
	if (folders.length !== 1 || !folder) throw forbidden("A single local session folder is required.");
	return folder;
}

type TokenUser = Pick<Job, "map" | "workspace" | "config">;

function namesDonor(job: TokenUser, donor: TokenUser) {
	return (
		job.map === donor.map &&
		job.workspace === donor.workspace &&
		job.config.name !== donor.config.name &&
		job.config.tokenFrom === donor.config.name
	);
}

function suppliesToken(donor: Job, job: TokenUser, inherit = false) {
	return (
		namesDonor(job, donor) &&
		!!donor.credential &&
		!donor.config.tokenFrom &&
		!!donor.config.url &&
		((inherit && !job.config.url) || donor.config.url === job.config.url)
	);
}

/** Resolve only a direct vault binding, never another reference. A changed or removed endpoint fails closed. */
export function tokenSource(jobs: readonly Job[], job: TokenUser, inherit = false) {
	if (!job.config.tokenFrom) return undefined;
	const donor = jobs.find((source) => suppliesToken(source, job, inherit));
	if (!donor) throw invalid("args", "Use a script with its own token on this map and the identical HTTPS URL.");
	return donor;
}

export function boundCredential(jobs: readonly Job[], job: Job) {
	if (!job.config.tokenFrom) return job.credential;
	return jobs.find((source) => suppliesToken(source, job))?.credential ?? null;
}

/** Protect existing bindings and allow the exact pinned endpoint to repair an orphaned reference. */
export function checkDonorChange(items: readonly Job[], previous: Job | undefined, next: Job | undefined) {
	const donor = previous ?? next;
	if (!donor) return;
	const broken = items.filter(
		(job) =>
			(previous ? suppliesToken(previous, job) : namesDonor(job, donor) && job.config.url) &&
			!(next && suppliesToken(next, job)),
	);
	if (broken.length)
		throw invalid(
			"args",
			`Scripts ${broken.map((job) => job.config.name).join(", ")} use this script's token. Remove or repoint them first.`,
		);
}

/** Pin a reference by URL now, then compare it again on every run. Only the owner sees the resolved URL. */
export function bindToken(jobs: readonly Job[], job: Job, inherit: boolean) {
	const donor = tokenSource(jobs, job, inherit);
	if (donor) job.config.url = donor.config.url;
}

/** A proposal binds a folder, never opens the file or contacts the endpoint. */
export async function draftSources(
	scope: Pick<Job, "map" | "workspace" | "by">,
	fields: Pick<SourceChange, "url" | "path" | "tokenFrom">,
	ctx: Context,
	previous?: Job,
) {
	const url = fields.url === undefined ? (previous?.config.url ?? "") : fields.url ? endpoint(fields.url) : "";
	const path = fields.path ?? previous?.config.path ?? "";
	const same = url === (previous?.config.url ?? "");
	if (previous?.credential && (!same || fields.tokenFrom !== undefined))
		throw forbidden("Only the owner can change a saved token or its endpoint.");
	const tokenFrom = fields.tokenFrom ?? (same ? previous?.config.tokenFrom : undefined);
	if (path) fileParts(path);
	const folder = path ? await folderOf(scope, ctx) : "";
	const pin = folder ? await pinFolder(folder) : "";
	return {
		folder,
		pin,
		config: { url, path, hasToken: !!(previous?.credential || tokenFrom), ...(tokenFrom ? { tokenFrom } : {}) },
	};
}

export async function prepare(job: Job, action: Extract<FeedAction, { action: "save" }>, ctx: Context) {
	const url = action.url ? endpoint(action.url) : "";
	const path = action.path;
	if (path) fileParts(path);
	const folder = path ? await folderOf(job, ctx) : "";
	const pin = path ? await pinFolder(folder) : "";
	// A credential can only be kept on the identical endpoint of the same script.
	const keep = url === job.config.url && action.token === undefined;
	const { tokenFrom, ...config } = job.config;
	let credential = keep ? job.credential : "";
	if (action.token) {
		if (!url || !/^[\x21-\x7e]+$/.test(action.token))
			throw invalid("args", "A bearer token needs an HTTPS endpoint and cannot contain spaces.");
		const value = new TextEncoder().encode(action.token);
		try {
			credential = await (await ctx.get(Secrets, {})).put({ thing: job.map, value }, ctx);
		} finally {
			value.fill(0);
		}
	}
	return {
		...job,
		folder,
		pin,
		credential,
		config: {
			...config,
			...(keep && tokenFrom ? { tokenFrom } : {}),
			code: action.code,
			seconds: action.seconds,
			url,
			path,
			hasToken: !!credential || !!(keep && tokenFrom),
		},
	};
}

export async function evaluate(job: Job, snapshot: Snapshot, ctx: Context) {
	if (!(await localMap(job, ctx))) throw forbidden("Only a Pi owner can run chart scripts.");
	const [place] = await (await ctx.get(Things, {})).archivedOf({ workspaces: [job.workspace] }, ctx);
	if (!place || place.archived) throw forbidden("Inactive session");
	const { url, path, code } = job.config;
	let file: string | null = null;
	if (path) {
		if ((await folderOf(job, ctx)) !== job.folder) throw forbidden("Workspace changed");
		file = await readWorkspaceFile(job.folder, job.pin, path);
	}
	const timeout = AbortSignal.timeout(5000);
	const signal = ctx.abortSignal ? AbortSignal.any([timeout, ctx.abortSignal]) : timeout;
	const api = !url
		? null
		: job.credential
			? await withSecret(
					await ctx.get(Secrets, {}),
					{ thing: job.map, token: job.credential },
					(bytes) => readEndpoint(url, new TextDecoder().decode(bytes), signal),
					ctx,
				)
			: await readEndpoint(url, "", signal);
	const charts = Object.fromEntries(
		cards(snapshot.spec)
			.filter((card) => card.chart)
			.map((card) => [card.id, card.chart]),
	);
	const bridge = await ctx.get(FeedBridge, { session: sessionOf(job.workspace) }, { readyTimeout: 5000 });
	const updates = await bridge.compute({ code, input: JSON.stringify({ now: Date.now(), api, file, charts }) }, ctx);
	// A grant may have been withdrawn while the request or sandbox was running.
	if (!(await localMap(job, ctx))) throw forbidden("Script permission changed");
	if (path && (await folderOf(job, ctx)) !== job.folder) throw forbidden("Workspace changed");
	const spec = applyFeedUpdates(snapshot.spec, updates);
	validateSpec(spec);
	return { spec, updates };
}
