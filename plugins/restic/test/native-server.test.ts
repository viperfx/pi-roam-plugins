import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type TestContext, test } from "node:test";
import {
	awaitWithContext,
	callerKeyOf,
	BACKGROUND_CONTEXT as context,
	contribute,
	defineFacet,
	editor,
	type FolderPath,
	idOf,
	plugin,
	until,
	Workspace,
	withAbortSignal,
} from "@earendil-works/pi-roam/v1";
import { Machine, type MachineId, ThisDevice } from "@earendil-works/pi-roam/v1/environments";
import {
	makeWorkspace,
	NodeExecutionEnv,
	OneThing,
	processLock,
	Things,
	thingServer,
} from "@earendil-works/pi-roam/v1/server";
import { MachineHosts, machineGone, machineStatus } from "@earendil-works/pi-roam/v1/server/environments";
import { SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import { owner, person, testServer, thingsStore, within } from "@earendil-works/pi-roam/v1/testing";
import { stagePlugin } from "../../../scripts/lib/stage-plugin.ts";
import { type RepositoryId, RepositoryKind, ResticDraft } from "../contract.ts";
import { scheduleLockName } from "../scheduled-delivery.ts";

const policy = { keepLast: 1, keepDaily: 0, keepWeekly: 0, keepMonthly: 0 };
const password = "synthetic-restic-pass-98bd17";

const fake = plugin("rcarmo.resticschedulefixture");
const FixtureMachine = fake.thing("machine", {
	implements: Machine,
	version: 1,
	ticks: {},
	make: { atLeast: editor, for: "people" },
});

function controlledMachine(home: FolderPath) {
	type Held = { done: PromiseWithResolvers<void>; aborted: PromiseWithResolvers<void> };
	let next = Promise.withResolvers<Held>();
	let calls = 0;
	let cleanup: { entered: PromiseWithResolvers<void>; release: PromiseWithResolvers<void> } | undefined;
	class Env extends NodeExecutionEnv {
		async exec(...args: Parameters<NodeExecutionEnv["exec"]>): ReturnType<NodeExecutionEnv["exec"]> {
			const [argv, , ctx] = args;
			if (!Array.isArray(argv) || argv[0] !== "restic") return super.exec(...args);
			assert.ok(argv.includes("backup"));
			calls++;
			const held = { done: Promise.withResolvers<void>(), aborted: Promise.withResolvers<void>() };
			next.resolve(held);
			next = Promise.withResolvers<Held>();
			try {
				await awaitWithContext(held.done.promise, ctx);
				return { ok: true, value: { exitCode: 0 } };
			} finally {
				if (ctx.abortSignal?.aborted) held.aborted.resolve();
			}
		}
		async remove(...args: Parameters<NodeExecutionEnv["remove"]>): ReturnType<NodeExecutionEnv["remove"]> {
			if (cleanup && args[0].includes("rcarmo-restic-")) {
				const held = cleanup;
				cleanup = undefined;
				held.entered.resolve();
				await held.release.promise;
			}
			return super.remove(...args);
		}
	}
	const facet = defineFacet((host) => {
		thingServer(host, FixtureMachine, {
			implement: ({ thing, self }) => ({ status: machineStatus(self, thing) }),
			deleted: (machine, ctx) => machineGone(machine, ctx),
		});
		contribute(host, fake.id("connector"), (self) => {
			self.contribute(MachineHosts, {
				kind: FixtureMachine.name,
				connect: async () => ({
					host: {
						env: new Env({ cwd: home }),
						home,
						hidden: [],
						platform: "posix",
						uploads: join(home, "uploads"),
						fetch: () => Promise.reject(new Error("No network in schedule fixtures")),
					},
					close: () => {},
				}),
			});
		});
	});
	return {
		entry: { name: fake.name, facet },
		next: () => next.promise,
		calls: () => calls,
		holdCleanup: () => {
			cleanup = { entered: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() };
			return cleanup;
		},
	};
}

async function fixtures(t: TestContext, withCredential = false, controlled = false, childHome = false) {
	const root = await mkdtemp(join(await realpath(tmpdir()), "restic-native-sdk-"));
	let server: Awaited<ReturnType<typeof testServer>> | undefined;
	t.after(async () => {
		try {
			await server?.close(context);
		} finally {
			await rm(root, { force: true, recursive: true });
		}
	});
	const staged = join(root, "plugin");
	await stagePlugin(staged, "restic");
	const control = controlled ? controlledMachine(root as FolderPath) : undefined;
	server = await testServer({ plugins: [staged], ...(control ? { facets: [control.entry] } : {}) }, context);
	const as = await owner(server, context);
	const byOwner = await server.client(as, context);
	const { workspace: pi, machine: thisDevice } = await server.host.root(async (ctx) => {
		const things = await ctx.get(Things, {});
		const one = await ctx.get(OneThing, { kind: ThisDevice.name });
		return {
			workspace: await things.pi({}, ctx),
			machine: (await until(one.thing, Boolean, within("native This device", ctx))) as MachineId,
		};
	}, context);
	const workspace = childHome
		? await server.host.root(async (ctx) => {
				const things = await ctx.get(Things, {});
				return (
					await makeWorkspace(
						things,
						SessionWorkspace,
						{
							workspace: pi,
							name: "Fixture repository home",
							input: { shared: true, model: null, location: null },
							by: { kind: "person", person: as.person },
						},
						ctx,
					)
				).workspace;
			}, context)
		: pi;
	const machine = control
		? await byOwner.root(async (ctx) => {
				const ws = await ctx.get(Workspace, { workspace });
				const { thing } = await ws.makeThing!(
					{ kind: FixtureMachine.name, name: "Controlled machine", input: {} },
					ctx,
				);
				return idOf(Machine, { thing, kind: FixtureMachine.name, implements: Machine.name })!;
			}, context)
		: thisDevice;
	const source = join(root, "source");
	const repository = control ? "s3:server/bucket" : join(root, "backups");
	const target = join(root, "restored");
	await mkdir(source);
	await writeFile(join(source, "check.txt"), "first fixture version");
	const input = { repository, machine, paths: [source], retention: policy };
	const thing = await byOwner.root(async (ctx) => {
		const ws = await ctx.get(Workspace, { workspace });
		const credential = withCredential
			? await (await ctx.get(ResticDraft, {})).stageCredential({ password }, ctx)
			: {};
		return (
			await ws.makeThing!(
				{ kind: RepositoryKind.name, name: "Fixture repository", input: { ...input, ...credential } },
				ctx,
			)
		).thing as RepositoryId;
	}, context);
	const colleague = await person(server, { name: "Backup editor", in: [workspace], role: "editor" }, context);
	const byColleague = await server.client(colleague, context);
	const setMachineRole = (role: "viewer" | "editor") =>
		byOwner.root(async (ctx) => {
			const ws = await ctx.get(Workspace, { workspace });
			await ws.setRole!({ thing: machine, party: { kind: "person", person: colleague.person }, role }, ctx);
		}, context);
	const restart = async () => {
		server = await server!.restart(context);
		return server;
	};
	return {
		params: { workspace, thing },
		input,
		source,
		target,
		byOwner,
		byColleague,
		server,
		setMachineRole,
		restart,
		control,
		pi,
		as,
		colleague,
	};
}

test("fences settings by revision and refuses unchanged-machine edits after Use is revoked", async (t) => {
	const { params, byOwner, byColleague, setMachineRole, input } = await fixtures(t);
	const first = await byOwner.root(async (ctx) => {
		const ref = await ctx.get(RepositoryKind.contract, params);
		await assert.rejects(ref.backup!({}, ctx), /no credential sealed/);
		return (await until(ref.summary!, (summary) => summary.paths.length > 0, within("repository settings", ctx)))
			.configRevision;
	}, context);
	await byColleague.root(async (ctx) => {
		const ref = await ctx.get(RepositoryKind.contract, params);
		const edited = await ref.setRepository!({ expectedRevision: first, retention: { ...policy, keepLast: 3 } }, ctx);
		assert.equal(edited.configRevision, first + 1);
	}, context);
	await byOwner.root(async (ctx) => {
		const ref = await ctx.get(RepositoryKind.contract, params);
		await assert.rejects(ref.setRepository!({ expectedRevision: first, retention: policy }, ctx), /settings changed/);
		await assert.rejects(ref.previewPrune!({ expectedRevision: first }, ctx), /settings changed/);
		await assert.rejects(ref.init!({ expectedRevision: first, confirm: "init" }, ctx), /settings changed/);
		await assert.rejects(ref.clearCredential!({ expectedRevision: first }, ctx), /settings changed/);
	}, context);
	await setMachineRole("viewer");
	await byColleague.root(async (ctx) => {
		const ref = await ctx.get(RepositoryKind.contract, params);
		assert.ok(ref.setRepository, "the colleague still holds the repository Edit tick");
		await assert.rejects(ref.setRepository({ expectedRevision: first + 1, retention: policy }, ctx), /noUse/);
		await assert.rejects(ref.clearCredential!({ expectedRevision: first + 1 }, ctx), /noUse/);
		const ws = await ctx.get(Workspace, { workspace: params.workspace });
		await assert.rejects(
			ws.makeThing!({ kind: RepositoryKind.name, name: "Should not be made", input }, ctx),
			/noUse/,
		);
	}, context);
});

const scheduleInput = { cron: "* * * * *", timezone: "UTC", expectedRevision: 0, expectedSchedule: null };

function dueOnNextTick(dataDir: string, thing: RepositoryId): void {
	const db = new DatabaseSync(join(dataDir, "restic", "schedules.sqlite"));
	try {
		assert.equal(db.prepare("UPDATE schedule SET nextAt=? WHERE thing=?").run(Date.now(), thing).changes, 1);
	} finally {
		db.close();
	}
}

test(
	"scheduled backup rechecks the original editor's machine Use and rejects wire dispatch",
	{ timeout: 30_000 },
	async (t) => {
		const { params, byOwner, byColleague, server, setMachineRole } = await fixtures(t, true);
		await byColleague.root(async (ctx) => {
			const repo = await ctx.get(RepositoryKind.contract, params);
			await repo.setSchedule!(scheduleInput, ctx);
			await until(repo.schedule!, (value) => value !== null, within("schedule saved", ctx));
			await assert.rejects(repo.fireScheduledBackup!({ token: "x".repeat(36) }, ctx), /only the schedule runner/);
			await assert.rejects(repo.setSchedule!(scheduleInput, ctx), /schedule changed/);
		}, context);
		await setMachineRole("viewer");
		dueOnNextTick(server.dataDir, params.thing);
		await byOwner.root(async (ctx) => {
			const repo = await ctx.get(RepositoryKind.contract, params);
			const blocked = await until(
				repo.schedule!,
				(value) => value?.last?.outcome === "blocked",
				within("revoked authorizer blocked", ctx),
			);
			assert.equal(blocked?.nextAt, null);
			assert.equal(repo.summary?.value?.history.length, 0, "no backup started as the owner or server");
		}, context);
		assert.deepEqual(server.errors, []);
	},
);

test(
	"scheduled dispatch shares the manual backup gate and aborts when Use is revoked mid-run",
	{ timeout: 45_000 },
	async (t) => {
		const { params, byOwner, byColleague, server, setMachineRole, control } = await fixtures(t, true, true);
		assert.ok(control);
		await byColleague.root(async (ctx) => {
			const repo = await ctx.get(RepositoryKind.contract, params);
			await repo.setSchedule!(scheduleInput, ctx);
		}, context);
		const manualStarted = control.next();
		const manual = byOwner.root(
			async (ctx) => (await ctx.get(RepositoryKind.contract, params)).backup!({}, ctx),
			context,
		);
		void manual.catch(() => {});
		const first = await manualStarted;
		try {
			dueOnNextTick(server.dataDir, params.thing);
			await byOwner.root(async (ctx) => {
				const repo = await ctx.get(RepositoryKind.contract, params);
				await until(
					repo.schedule!,
					(value) => value?.last?.outcome === "busy",
					within("same repository gate", ctx),
				);
			}, context);
			assert.equal(control.calls(), 1);
		} finally {
			first.done.resolve();
		}
		assert.equal((await manual).ok, true);
		const scheduledStarted = control.next();
		dueOnNextTick(server.dataDir, params.thing);
		const second = await scheduledStarted;
		try {
			await setMachineRole("viewer");
			await second.aborted.promise;
			await byOwner.root(async (ctx) => {
				const repo = await ctx.get(RepositoryKind.contract, params);
				const blocked = await until(
					repo.schedule!,
					(value) => value?.last?.outcome === "blocked",
					within("live revocation stopped execution", ctx),
				);
				assert.equal(blocked?.nextAt, null);
			}, context);
			assert.equal(control.calls(), 2);
		} finally {
			second.done.resolve();
		}
		await setMachineRole("editor");
		await byColleague.root(async (ctx) => {
			const repo = await ctx.get(RepositoryKind.contract, params);
			const status = await until(repo.schedule!, (value) => value !== null, within("paused schedule", ctx));
			await repo.setSchedule!({ ...scheduleInput, expectedSchedule: status!.revision }, ctx);
		}, context);
		const unloading = control.next();
		dueOnNextTick(server.dataDir, params.thing);
		const third = await unloading;
		const cleanup = control.holdCleanup();
		const stopping = server.stop(context);
		void stopping.catch(() => undefined);
		const lock = scheduleLockName(server.dataDir);
		try {
			await third.aborted.promise;
			await cleanup.entered.promise;
			const probeCtx = withAbortSignal(AbortSignal.timeout(150), context);
			const probe = processLock(lock, probeCtx).then(
				async (lock) => {
					await lock.release();
					return "acquired";
				},
				(error: unknown) => {
					if (!probeCtx.abortSignal?.aborted) throw error;
					return "blocked";
				},
			);
			assert.equal(await probe, "blocked", "replacement cannot take the generation lock during cleanup");
			cleanup.release.resolve();
			await stopping;
			await (await processLock(lock, withAbortSignal(AbortSignal.timeout(2_000), context))).release();
			const db = new DatabaseSync(join(server.dataDir, "restic", "schedules.sqlite"));
			try {
				assert.equal(db.prepare("SELECT token FROM schedule WHERE thing=?").get(params.thing)?.token, null);
				assert.equal(
					db
						.prepare("SELECT outcome FROM schedule_events WHERE thing=? ORDER BY id DESC LIMIT 1")
						.get(params.thing)?.outcome,
					"interrupted",
				);
			} finally {
				db.close();
			}
		} finally {
			third.done.resolve();
			cleanup.release.resolve();
		}

		assert.deepEqual(server.errors, []);
	},
);

test(
	"moving an active repository to its parent blocks scheduled work even with inherited Edit",
	{ timeout: 40_000 },
	async (t) => {
		const { params, pi, as, byOwner, server, control } = await fixtures(t, true, true, true);
		assert.ok(control);
		await byOwner.root(async (ctx) => {
			const repo = await ctx.get(RepositoryKind.contract, params);
			await repo.setSchedule!(scheduleInput, ctx);
		}, context);
		const started = control.next();
		dueOnNextTick(server.dataDir, params.thing);
		const attempt = await started;
		try {
			await byOwner.root(async (ctx) => {
				const parent = await ctx.get(Workspace, { workspace: pi });
				await parent.moveThing!({ thing: params.thing, from: params.workspace }, ctx);
			}, context);
			const store = await thingsStore(server.host, context);
			await store.setSwitch(
				{ workspace: params.workspace, item: { kind: "thing", thing: params.thing }, shown: true },
				context,
			);
			await server.host.root(async (ctx) => {
				const things = await ctx.get(Things, {});
				const inherited = await things.answerOf(
					{ ...params, callerKey: callerKeyOf({ kind: "person", person: as.person }) },
					ctx,
				);
				assert.ok(inherited?.ticks.includes("edit"));
				assert.equal(inherited?.depth, 1);
			}, context);
			await attempt.aborted.promise;
			await byOwner.root(async (ctx) => {
				const current = await ctx.get(RepositoryKind.contract, { ...params, workspace: pi });
				const blocked = await until(
					current.schedule!,
					(status) => status?.last?.outcome === "blocked",
					within("moved schedule blocked", ctx),
				);
				assert.equal(blocked?.nextAt, null);
				const inherited = await ctx.get(RepositoryKind.contract, params);
				await assert.rejects(
					inherited.setSchedule!({ ...scheduleInput, expectedSchedule: blocked!.revision }, ctx),
					/home workspace/,
				);
				const audit = await until(
					current.scheduleAudit!,
					(value) => value.length > 0,
					within("audit contains the stopped run", ctx),
				);
				assert.equal(audit[0]?.authorizer, as.person);
			}, context);
		} finally {
			attempt.done.resolve();
		}
		assert.equal(control.calls(), 1);
	},
);

test("startup records downtime without running the missed backup", { timeout: 45_000 }, async (t) => {
	const { params, byOwner, server, restart } = await fixtures(t, true);
	await byOwner.root(async (ctx) => {
		const repo = await ctx.get(RepositoryKind.contract, params);
		await repo.setSchedule!(scheduleInput, ctx);
	}, context);
	await server.stop(context);
	dueOnNextTick(server.dataDir, params.thing);
	const restarted = await restart();
	const byOwnerAgain = await restarted.client(await owner(restarted, context), context);
	await byOwnerAgain.root(async (ctx) => {
		const repo = await ctx.get(RepositoryKind.contract, params);
		const skipped = await until(
			repo.schedule!,
			(value) => value?.last?.outcome === "missed",
			within("missed firing recorded", ctx),
		);
		assert.ok(skipped?.nextAt && skipped.nextAt > Date.now());
		assert.equal(repo.summary?.value?.history.length, 0);
	}, context);
	assert.deepEqual(restarted.errors, []);
});

test(
	"native scheduled backup reaches Restic on a disposable repository",
	{
		skip: process.env.RESTIC_SDK_SMOKE !== "1" && "set RESTIC_SDK_SMOKE=1 with Restic >=0.17 on PATH",
		timeout: 90_000,
	},
	async (t) => {
		const { params, byOwner, server, source } = await fixtures(t, true);
		await writeFile(join(source, "excluded.tmp"), "not in backup");
		await byOwner.root(async (ctx) => {
			const repo = await ctx.get(RepositoryKind.contract, params);
			assert.equal((await repo.init!({ expectedRevision: 0, confirm: "init" }, ctx)).ok, true);
			const configured = await repo.setRepository!(
				{ expectedRevision: 0, excludes: ["*.tmp"], tags: ["scheduled-fixture"] },
				ctx,
			);
			const revision = await repo.setSchedule!(
				{ ...scheduleInput, expectedRevision: configured.configRevision },
				ctx,
			);
			dueOnNextTick(server.dataDir, params.thing);
			const status = await until(
				repo.schedule!,
				(value) => value?.last !== null && value?.last !== undefined,
				within("scheduled backup settles", ctx),
			);
			assert.equal(status?.last?.outcome, "succeeded");
			await until(
				repo.summary!,
				(value) => value.history[0]?.trigger === "scheduled",
				within("scheduled trigger persisted", ctx),
			);
			const { snapshots } = await repo.listSnapshots!({}, ctx);
			assert.equal(snapshots.length, 1);
			assert.deepEqual(snapshots[0]?.tags, ["scheduled-fixture"]);
			const listing = await repo.browseSnapshot!(
				{ snapshotId: snapshots[0]!.id, directory: source, expectedRevision: configured.configRevision },
				ctx,
			);
			assert.deepEqual(
				listing.entries.map(({ path }) => path),
				[join(source, "check.txt")],
			);
			await repo.pauseSchedule!({ expectedSchedule: revision }, ctx);
			await until(
				repo.schedule!,
				(value) => value !== null && value.nextAt === null,
				within("schedule paused", ctx),
			);
		}, context);
		assert.deepEqual(server.errors, []);
	},
);

test(
	"native SDK and real Restic back up, check, restore and remove only reviewed snapshots",
	{
		skip: process.env.RESTIC_SDK_SMOKE !== "1" && "set RESTIC_SDK_SMOKE=1 with Restic >=0.17 on PATH",
		timeout: 90_000,
	},
	async (t) => {
		const { params, byOwner, byColleague, source, target, server, setMachineRole } = await fixtures(t, true);
		const tempRoot = await mkdtemp(join(tmpdir(), "restic-native-temp-"));
		const originalTemp = process.env.TMPDIR;
		process.env.TMPDIR = tempRoot;
		t.after(async () => {
			if (originalTemp === undefined) delete process.env.TMPDIR;
			else process.env.TMPDIR = originalTemp;
			await rm(tempRoot, { recursive: true, force: true });
		});
		await byOwner.root(async (ctx) => {
			const ref = await ctx.get(RepositoryKind.contract, params);
			const ready = await until(
				ref.summary!,
				(value) => value.credentialConfigured,
				within("credential sealed", ctx),
			);
			const revision = ready.configRevision;
			assert.equal((await ref.init!({ expectedRevision: revision, confirm: "init" }, ctx)).ok, true);
			const first = await ref.backup!({}, ctx);
			assert.equal(first.ok, true, first.summary);
			await writeFile(join(source, "check.txt"), "second fixture version and a different length");
			const second = await ref.backup!({}, ctx);
			assert.equal(second.ok, true, second.summary);
			assert.equal((await ref.check!({}, ctx)).ok, true);
			const { snapshots } = await ref.listSnapshots!({}, ctx);
			assert.equal(snapshots.length, 2);
			const latest = snapshots.find((item) => item.id.startsWith(second.snapshotId ?? "invalid"));
			const oldest = snapshots.find((item) => item.id.startsWith(first.snapshotId ?? "invalid"));
			assert.ok(latest && oldest);
			const restored = await ref.restore!(
				{ expectedRevision: revision, snapshotId: latest.id, target, confirm: latest.shortId },
				ctx,
			);
			assert.equal(restored.ok, true, restored.summary);
			assert.equal((await stat(target)).mode & 0o777, 0o700, "the restore destination is private");
			assert.equal(
				await readFile(join(target, source, "check.txt"), "utf8"),
				"second fixture version and a different length",
			);
			await assert.rejects(
				ref.restore!({ expectedRevision: revision, snapshotId: latest.id, target, confirm: latest.shortId }, ctx),
				/new|exist/i,
			);
			const plan = await ref.previewPrune!({ expectedRevision: revision }, ctx);
			assert.ok(plan.previewId);
			assert.deepEqual(plan.snapshotIds, [oldest.id]);
			await byColleague.root(async (other) => {
				const foreign = await other.get(RepositoryKind.contract, params);
				await assert.rejects(
					foreign.forgetPrune!(
						{ expectedRevision: revision, confirm: "prune", previewId: plan.previewId! },
						other,
					),
					/review again/,
				);
			}, context);
			await byColleague.root(async (other) => {
				const foreign = await other.get(RepositoryKind.contract, params);
				const foreignPlan = await foreign.previewPrune!({ expectedRevision: revision }, other);
				assert.ok(foreignPlan.previewId);
				await setMachineRole("viewer");
				await assert.rejects(
					foreign.forgetPrune!(
						{ expectedRevision: revision, confirm: "prune", previewId: foreignPlan.previewId },
						other,
					),
					/noUse/,
				);
				await assert.rejects(
					foreign.restore!(
						{
							expectedRevision: revision,
							snapshotId: latest.id,
							target: `${target}-unauthorised`,
							confirm: latest.shortId,
						},
						other,
					),
					/noUse/,
				);
			}, context);
			assert.equal(
				(await ref.forgetPrune!({ expectedRevision: revision, confirm: "prune", previewId: plan.previewId }, ctx))
					.ok,
				true,
			);
			const invalidated = await until(
				ref.summary!,
				(value) => value.snapshotsAt === null,
				within("snapshot cache invalidated", ctx),
			);
			assert.equal(invalidated.snapshots.length, 0);
			assert.deepEqual(
				(await ref.listSnapshots!({}, ctx)).snapshots.map(({ id }) => id),
				[latest.id],
			);
			await assert.rejects(
				ref.forgetPrune!({ expectedRevision: revision, confirm: "prune", previewId: plan.previewId }, ctx),
				/review again/,
			);
			const emptyPlan = await ref.previewPrune!({ expectedRevision: revision }, ctx);
			assert.equal(emptyPlan.previewId, null);
			assert.deepEqual(emptyPlan.snapshotIds, []);
			await rm(source, { recursive: true });
			await assert.rejects(ref.backup!({}, ctx), /verify|resolve|source/i);
			const afterFailure = await until(
				ref.summary!,
				(value) => value.snapshotsAt === null,
				within("failed backup invalidates the cache", ctx),
			);
			assert.deepEqual(afterFailure.snapshots, []);
			for (const value of [ready, first, second, restored, snapshots, invalidated, plan]) {
				assert.ok(!JSON.stringify(value).includes(password));
				assert.ok(!JSON.stringify(value).includes("outputTail"));
			}
		}, context);
		assert.deepEqual(
			(await readdir(tempRoot)).filter((name) => name.startsWith("rcarmo-restic-")),
			[],
		);
		assert.deepEqual(server.errors, []);
	},
);

test(
	"native SDK and real Restic browse, compare and restore exact reviewed files",
	{
		skip: process.env.RESTIC_SDK_SMOKE !== "1" && "set RESTIC_SDK_SMOKE=1 with Restic >=0.17 on PATH",
		timeout: 90_000,
	},
	async (t) => {
		const { params, byOwner, byColleague, source, target, server, setMachineRole } = await fixtures(t, true);
		const file = join(source, "selected file.txt");
		const sibling = `${file}.extra`;
		const nested = join(source, "nested");
		const excluded = join(source, "scratch.ignore");
		const unsafe = join(source, "name[1].txt");
		await mkdir(nested);
		for (const path of [file, sibling, excluded, unsafe, join(nested, "selected file.txt"), join(source, password)])
			await writeFile(path, "first version");
		await byOwner.root(async (ctx) => {
			const ref = await ctx.get(RepositoryKind.contract, params);
			const ready = await until(
				ref.summary!,
				(value) => value.credentialConfigured,
				within("credential sealed", ctx),
			);
			const configured = await ref.setRepository!(
				{ expectedRevision: ready.configRevision, excludes: ["*.ignore"], tags: ["fixture", "weekly review"] },
				ctx,
			);
			const expectedRevision = configured.configRevision;
			assert.deepEqual(configured.excludes, ["*.ignore"]);
			assert.deepEqual(configured.tags, ["fixture", "weekly review"]);
			assert.equal(configured.credentialConfigured, true);
			assert.equal((await ref.init!({ expectedRevision, confirm: "init" }, ctx)).ok, true);
			const first = await ref.backup!({}, ctx);
			assert.equal(first.ok, true, first.summary);
			await writeFile(file, "updated bytes, selected file only");
			await writeFile(join(source, "another-new-file"), "new fixture");
			const second = await ref.backup!({}, ctx);
			assert.equal(second.ok, true, second.summary);
			const { snapshots } = await ref.listSnapshots!({}, ctx);
			const latest = snapshots.find(({ id }) => id.startsWith(second.snapshotId ?? "invalid"));
			const oldest = snapshots.find(({ id }) => id.startsWith(first.snapshotId ?? "invalid"));
			assert.ok(latest && oldest);
			assert.deepEqual(latest.tags, ["fixture", "weekly review"]);
			const snapshotId = latest.id;
			const root = await ref.browseSnapshot!({ snapshotId, expectedRevision, directory: "/" }, ctx);
			assert.ok(root.entries.some((item) => item.path === `/${source.split("/")[1]}` && item.kind === "directory"));
			const listing = await ref.browseSnapshot!({ snapshotId, expectedRevision, directory: source }, ctx);
			assert.equal(listing.partial, true, "filename coinciding with the credential is withheld");
			assert.ok(listing.entries.some((entry) => entry.path === file && entry.kind === "file"));
			assert.ok(listing.entries.some((entry) => entry.path === unsafe));
			assert.ok(!listing.entries.some((entry) => entry.path === excluded));
			assert.doesNotMatch(JSON.stringify(listing), new RegExp(password));
			const diff = await ref.diffSnapshots!(
				{ snapshotId: oldest.id, otherSnapshotId: snapshotId, expectedRevision },
				ctx,
			);
			assert.ok(diff.changes.some((change) => change.path === file && change.modifier.includes("M")));
			assert.ok(diff.changes.some((change) => change.path.endsWith("/another-new-file") && change.modifier === "+"));
			await assert.rejects(ref.previewRestore!({ snapshotId, paths: [unsafe], expectedRevision }, ctx), /glob/);
			await assert.rejects(
				ref.previewRestore!({ snapshotId, paths: [excluded], expectedRevision }, ctx),
				/could not verify/,
			);
			const reviewed = await ref.previewRestore!({ snapshotId, paths: [file], expectedRevision }, ctx);
			assert.deepEqual(reviewed.paths, [file]);
			const apply = {
				snapshotId,
				expectedRevision,
				selectionId: reviewed.selectionId,
				target,
				confirm: latest.shortId,
			};
			await assert.rejects(
				ref.restore!({ ...apply, expectedRevision: expectedRevision - 1 }, ctx),
				/settings changed/,
			);
			await assert.rejects(ref.restore!({ ...apply, confirm: "not-the-id" }, ctx), /type the snapshot ID/);
			await assert.rejects(
				ref.restore!({ ...apply, snapshotId: oldest.id, confirm: oldest.shortId }, ctx),
				/review again/,
			);
			await byColleague.root(async (other) => {
				const foreign = await other.get(RepositoryKind.contract, params);
				await assert.rejects(foreign.restore!(apply, other), /review again/);
				const theirs = await foreign.previewRestore!({ snapshotId, paths: [file], expectedRevision }, other);
				await setMachineRole("viewer");
				await assert.rejects(
					foreign.browseSnapshot!({ snapshotId, directory: source, expectedRevision }, other),
					/noUse/,
				);
				await assert.rejects(foreign.restore!({ ...apply, selectionId: theirs.selectionId }, other), /noUse/);
			}, context);
			assert.equal((await ref.restore!(apply, ctx)).ok, true);
			assert.equal((await stat(target)).mode & 0o777, 0o700);
			assert.equal(await readFile(join(target, file), "utf8"), "updated bytes, selected file only");
			assert.deepEqual(await readdir(join(target, source)), ["selected file.txt"]);
			await assert.rejects(ref.restore!({ ...apply, target: `${target}-replay` }, ctx), /review again/);
			const folder = await ref.previewRestore!({ snapshotId, paths: [nested], expectedRevision }, ctx);
			const folderTarget = `${target}-folder`;
			assert.equal(
				(await ref.restore!({ ...apply, selectionId: folder.selectionId, target: folderTarget }, ctx)).ok,
				true,
			);
			assert.deepEqual(await readdir(join(folderTarget, source)), ["nested"]);
			assert.equal(await readFile(join(folderTarget, nested, "selected file.txt"), "utf8"), "first version");
		}, context);
		assert.deepEqual(server.errors, []);
	},
);
