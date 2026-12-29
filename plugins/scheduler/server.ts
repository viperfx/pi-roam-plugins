// Server facet for `rcarmo.scheduler`: manages the SQLite WAL `SchedulerStore`, validates `modelOverride`
// and `defaultModel` against `SessionModels` (`listOffers`), executes due `"agent"` and `"script"` tasks
// + `SchedulerJobs` registry, and serves `SchedulerService`.

import { join } from "node:path";
import {
	allow,
	BACKGROUND_CONTEXT,
	type Context,
	type Ctx,
	collectedByKey,
	constant,
	contribute,
	defineFacet,
	forbidden,
	type Host,
	invalid,
	type PiRoamPrincipal,
	reportError,
	type SessionId,
	uuidv7,
	type WorkspaceId,
	withAbortSignal,
} from "@earendil-works/pi-roam/v1";
import type { ConversationKey, ModelChoice } from "@earendil-works/pi-roam/v1/harness";
import { SessionModels } from "@earendil-works/pi-roam/v1/providers";
import { admitOwner, ServerRuntime, Things } from "@earendil-works/pi-roam/v1/server";
import { Preferences } from "@earendil-works/pi-roam/v1/server/preferences";
import { listOffers } from "@earendil-works/pi-roam/v1/server/providers";
import { ScheduledAttempts } from "./attempts.server.ts";
import { type RegisteredServerJob, SchedulerJobs } from "./contract.server.ts";
import {
	defaultSystemTimezone,
	isInQuietHours,
	nextCronFireMs,
	type ScheduledTask,
	type ScheduledTaskRun,
	SchedulerPanePreference,
	SchedulerService,
	type SchedulerSettings,
} from "./contract.ts";
import { SessionSchedulerBridge } from "./own.ts";
import { schedulerPlugin } from "./plugin.ts";
import { SchedulerStore } from "./store.ts";

const TICK_INTERVAL_MS = 15_000;
const LEASE_HEARTBEAT_MS = 20_000;
const LEASE_HEARTBEAT_EXTENSION_MS = 120_000;
const WORKER_READY_TIMEOUT_MS = 15_000;
const ROOT_MAIN_CONVERSATION = "1" as ConversationKey;
async function assertModelOfferedToWorkspace(
	serverHost: Host<PiRoamPrincipal>,
	workspace: WorkspaceId,
	agents: "own" | "new",
	model: ModelChoice,
	ctx: Ctx<PiRoamPrincipal>,
): Promise<void> {
	const offered = await serverHost.root(
		async (root) => listOffers(await root.get(SessionModels, { workspace, agents }), model, root),
		ctx,
	);
	if (!offered) {
		throw forbidden(
			`rcarmo.scheduler: model ${model.model} (${model.provider}) is not offered at workspace ${workspace}`,
		);
	}
}

// SchedulerService admission grants person access only to the machine owner.
function requireOwnerOrServer(principal: PiRoamPrincipal | undefined, action: string): void {
	if (principal?.kind !== "person" && principal?.kind !== "server") {
		throw forbidden(`rcarmo.scheduler: only the machine owner can ${action}`);
	}
}

function scopeToWorkerSession(principal: PiRoamPrincipal | undefined, session?: SessionId): SessionId | undefined {
	if (principal?.kind !== "worker") return session;
	if (session !== undefined && session !== principal.session) {
		throw forbidden("rcarmo.scheduler: a worker may only manage tasks in its own session");
	}
	return principal.session;
}

export default defineFacet((host, self) => {
	self.contribute(Preferences, [SchedulerPanePreference]);

	host.serve(SchedulerJobs, {
		compose: (table, { report }) => collectedByKey(table, (job) => job.id, report),
	});

	let store: SchedulerStore | undefined;
	let revision = 1;
	const revisionListeners = new Set<(rev: number) => void>();

	const bumpRevision = () => {
		revision += 1;
		for (const fn of revisionListeners) fn(revision);
	};

	const ensureStore = (dataDir: string): SchedulerStore => {
		if (!store) {
			store = new SchedulerStore(join(dataDir, "scheduler", "scheduler.sqlite"));
		}
		return store;
	};

	let registeredJobs: readonly RegisteredServerJob[] = [];
	const jobNextFire = new Map<string, number | null>();

	const executeTaskAttemptInner = async (
		serverHost: Host<PiRoamPrincipal>,
		thingsRef: {
			archivedOf(
				args: { workspaces: WorkspaceId[] },
				context: Context,
			): Promise<{ workspace: WorkspaceId; archived: boolean }[]>;
		},
		activeStore: SchedulerStore,
		task: ScheduledTask,
		opts: {
			readonly runId: string;
			readonly requestId: string;
			readonly trigger: "schedule" | "manual";
			readonly force?: boolean;
			readonly leaseToken?: string;
			readonly signal?: AbortSignal | undefined;
		},
	): Promise<ScheduledTaskRun> => {
		const startedAtMs = Date.now();
		const runContext = opts.signal ? withAbortSignal(opts.signal, BACKGROUND_CONTEXT) : BACKGROUND_CONTEXT;

		if (task.muted && !opts.force) {
			const done = activeStore.completeRun({
				runId: opts.runId,
				taskId: task.id,
				taskName: task.name,
				session: task.session,
				executionKind: task.executionKind,
				trigger: opts.trigger,
				status: "skipped_muted",
				startedAtMs,
				finishedAtMs: Date.now(),
				error: null,
				requestId: opts.requestId,
				leaseToken: opts.leaseToken,
			});
			bumpRevision();
			return done;
		}

		if (!opts.force && task.quietHours && isInQuietHours(startedAtMs, task.timezone, task.quietHours)) {
			const done = activeStore.completeRun({
				runId: opts.runId,
				taskId: task.id,
				taskName: task.name,
				session: task.session,
				executionKind: task.executionKind,
				trigger: opts.trigger,
				status: "skipped_quiet",
				startedAtMs,
				finishedAtMs: Date.now(),
				error: null,
				requestId: opts.requestId,
				leaseToken: opts.leaseToken,
			});
			bumpRevision();
			return done;
		}

		try {
			const [dest] = await thingsRef.archivedOf({ workspaces: [task.session] }, runContext);
			if (!dest || dest.archived) {
				const done = activeStore.completeRun({
					runId: opts.runId,
					taskId: task.id,
					taskName: task.name,
					session: task.session,
					executionKind: task.executionKind,
					trigger: opts.trigger,
					status: "skipped_archived",
					startedAtMs,
					finishedAtMs: Date.now(),
					error: !dest ? "Target session no longer exists." : "Target session is archived.",
					requestId: opts.requestId,
					leaseToken: opts.leaseToken,
				});
				bumpRevision();
				return done;
			}

			const settings = activeStore.getSettings();

			if (task.executionKind === "script") {
				const command = task.command;
				if (!command?.trim()) throw new Error("Review and save an explicit command before running this script.");
				const timeoutSec = task.timeoutSec ?? settings.defaultTimeoutSec;
				const scriptOutcome = await serverHost.root(async (root) => {
					const bridge = await root.get(
						SessionSchedulerBridge,
						{ session: task.session },
						{ readyTimeout: WORKER_READY_TIMEOUT_MS },
					);
					return bridge.executeScript(
						{ conversation: task.conversation, command, cwd: task.cwd, timeoutSec },
						root,
					);
				}, runContext);

				const done = activeStore.completeRun({
					runId: opts.runId,
					taskId: task.id,
					taskName: task.name,
					session: task.session,
					executionKind: "script",
					trigger: opts.trigger,
					status: scriptOutcome.ok ? "succeeded" : "failed",
					startedAtMs,
					finishedAtMs: Date.now(),
					exitCode: scriptOutcome.exitCode,
					outputSummary: scriptOutcome.outputSummary,
					error: scriptOutcome.error,
					requestId: opts.requestId,
					leaseToken: opts.leaseToken,
				});
				bumpRevision();
				return done;
			}

			const effectiveModel = task.modelOverride ?? settings.defaultModel;
			const effectiveSystemPrompt = (task.systemPromptOverride ?? settings.defaultSystemPrompt).trim() || null;

			const outcome = await serverHost.root(async (root) => {
				const bridge = await root.get(
					SessionSchedulerBridge,
					{ session: task.session },
					{ readyTimeout: WORKER_READY_TIMEOUT_MS },
				);
				return bridge.dispatchPrompt(
					{
						conversation: task.conversation,
						taskName: task.name,
						prompt: task.prompt,
						systemPrompt: effectiveSystemPrompt,
						requestId: opts.requestId,
						modelOverride: effectiveModel,
					},
					root,
				);
			}, runContext);

			const done = activeStore.completeRun({
				runId: opts.runId,
				taskId: task.id,
				taskName: task.name,
				session: task.session,
				executionKind: "agent",
				trigger: opts.trigger,
				status: outcome.dispatched ? "dispatched" : "failed",
				startedAtMs,
				finishedAtMs: Date.now(),
				error: outcome.error,
				requestId: opts.requestId,
				leaseToken: opts.leaseToken,
			});
			bumpRevision();
			return done;
		} catch (err) {
			const done = activeStore.completeRun({
				runId: opts.runId,
				taskId: task.id,
				taskName: task.name,
				session: task.session,
				executionKind: task.executionKind,
				trigger: opts.trigger,
				status: "failed",
				startedAtMs,
				finishedAtMs: Date.now(),
				error: err instanceof Error ? err.message : String(err),
				requestId: opts.requestId,
				leaseToken: opts.leaseToken,
			});
			bumpRevision();
			return done;
		}
	};

	// Heartbeat the claim lease while an attempt runs, so an execution that outlives its
	// initial lease estimate cannot be re-claimed underneath itself.
	const executeTaskAttempt = async (
		...args: Parameters<typeof executeTaskAttemptInner>
	): Promise<ScheduledTaskRun> => {
		const [, , activeStore, task, opts] = args;
		if (!opts.leaseToken) return executeTaskAttemptInner(...args);
		const leaseToken = opts.leaseToken;
		const heartbeat = setInterval(() => {
			try {
				activeStore.renewLease(task.id, leaseToken, Date.now() + LEASE_HEARTBEAT_EXTENSION_MS);
			} catch {
				// Store closed during shutdown; the initial lease still bounds re-claims.
			}
		}, LEASE_HEARTBEAT_MS);
		heartbeat.unref?.();
		try {
			return await executeTaskAttemptInner(...args);
		} finally {
			clearInterval(heartbeat);
		}
	};

	// Background scheduler loop on the server.
	contribute(host, schedulerPlugin.id("runner"), (runnerSelf) => {
		const runtime = runnerSelf.registry(ServerRuntime);
		const things = runnerSelf.get(Things, {});
		const jobsReg = runnerSelf.registry(SchedulerJobs);

		const syncJobs = () => {
			const next = [...jobsReg.value.values()].map((item) => item.value);
			for (const old of registeredJobs) {
				const replacement = next.find((job) => job.id === old.id);
				if (!replacement || replacement.cron !== old.cron || replacement.timezone !== old.timezone)
					jobNextFire.delete(old.id);
			}
			registeredJobs = next;
		};
		runnerSelf.on(jobsReg, syncJobs);
		syncJobs();

		runnerSelf.onLive(async (ctx) => {
			const tasks = new ScheduledAttempts();
			const runningJobs = new Set<string>();
			const tick = () => {
				if (ctx.abortSignal?.aborted) return;
				try {
					const nowMs = Date.now();
					const s = ensureStore(runtime.value.dataDir);
					const due = tasks.dispatch(
						s,
						nowMs,
						(claimed) =>
							executeTaskAttempt(runtime.value.host, things, s, claimed.task, {
								runId: claimed.runId,
								requestId: claimed.requestId,
								trigger: "schedule",
								leaseToken: claimed.leaseToken,
								signal: ctx.abortSignal,
							}),
						(id, error) => reportError(`rcarmo.scheduler: task ${id} failed`, error, BACKGROUND_CONTEXT),
					);
					for (const job of registeredJobs) {
						try {
							const tz = job.timezone || defaultSystemTimezone();
							const nextFire = jobNextFire.get(job.id);
							if (nextFire === undefined || (nextFire !== null && nowMs >= nextFire)) {
								jobNextFire.set(job.id, nextCronFireMs(job.cron, tz, nowMs));
								if (nextFire === undefined || runningJobs.has(job.id)) continue;
								runningJobs.add(job.id);
								void Promise.resolve()
									.then(() => job.run(nowMs))
									.catch((error) =>
										reportError(`rcarmo.scheduler: job ${job.id} failed`, error, BACKGROUND_CONTEXT),
									)
									.finally(() => runningJobs.delete(job.id));
							}
						} catch (error) {
							jobNextFire.set(job.id, null);
							reportError(`rcarmo.scheduler: invalid schedule for job ${job.id}`, error, BACKGROUND_CONTEXT);
						}
					}
					const repair = s.repairCronSchedules(Date.now());
					if (due.changed || repair.changed) bumpRevision();
					const reported = new Set<string>();
					for (const { taskId, error } of [...due.issues, ...repair.issues]) {
						if (reported.has(taskId)) continue;
						reported.add(taskId);
						reportError(`rcarmo.scheduler: schedule for task ${taskId}`, error, BACKGROUND_CONTEXT);
					}
				} catch (error) {
					reportError("rcarmo.scheduler: tick failed", error, BACKGROUND_CONTEXT);
				}
			};

			const interval = setInterval(() => {
				tick();
			}, TICK_INTERVAL_MS);
			interval.unref?.();
			tick();

			try {
				await new Promise<void>((resolve) => {
					if (ctx.abortSignal?.aborted) {
						resolve();
						return;
					}
					ctx.abortSignal?.addEventListener("abort", () => resolve(), { once: true });
				});
			} finally {
				clearInterval(interval);
				await tasks.settle();
				store?.close();
				store = undefined;
			}
		});
	});

	host.serve(
		SchedulerService,
		(_params, principal, _admitted, svcSelf) => {
			const runtime = svcSelf.registry(ServerRuntime);
			const things = svcSelf.get(Things, {});
			const revCell = svcSelf.writable(revision);
			const isPerson = principal?.kind === "person";

			svcSelf.onLive(async (ctx) => {
				const onRev = (nextRev: number) => revCell.set(nextRev);
				revisionListeners.add(onRev);
				try {
					await new Promise<void>((resolve) => {
						if (ctx.abortSignal?.aborted) {
							resolve();
							return;
						}
						ctx.abortSignal?.addEventListener("abort", () => resolve(), { once: true });
					});
				} finally {
					revisionListeners.delete(onRev);
				}
			});

			const readSettingsWithWorkspace = async (callCtx: Ctx<PiRoamPrincipal>): Promise<SchedulerSettings> => {
				const s = ensureStore(runtime.value.dataDir);
				const piWorkspace = isPerson ? await things.pi({}, callCtx).catch(() => undefined) : undefined;
				return {
					...s.getSettings(),
					...(piWorkspace ? { piWorkspace } : {}),
				};
			};

			const taskForCaller = (s: SchedulerStore, id: string, callCtx: Ctx<PiRoamPrincipal>): ScheduledTask => {
				const task = s.getTask(id);
				if (!task) throw invalid("args", `Scheduled task "${id}" not found.`);
				scopeToWorkerSession(callCtx.principal, task.session);
				return task;
			};

			return {
				revision: svcSelf.derive([revCell], ([r]) => r),
				settings: async (_args, callCtx) => readSettingsWithWorkspace(callCtx),
				configure: async (patch, callCtx) => {
					requireOwnerOrServer(callCtx.principal, "change Scheduler defaults");
					if (patch.defaultModel) {
						const piWs = await things.pi({}, callCtx).catch(() => undefined);
						if (piWs) {
							await assertModelOfferedToWorkspace(runtime.value.host, piWs, "new", patch.defaultModel, callCtx);
						}
					}
					const s = ensureStore(runtime.value.dataDir);
					try {
						s.updateSettings(patch);
						bumpRevision();
						return readSettingsWithWorkspace(callCtx);
					} catch (err) {
						throw invalid("args", err instanceof Error ? err.message : String(err));
					}
				},
				list: async ({ session }, callCtx) => {
					const s = ensureStore(runtime.value.dataDir);
					const targetSession = scopeToWorkerSession(callCtx.principal, session);
					return {
						tasks: s.listTasks(targetSession),
						runs: s.listRuns({ ...(targetSession !== undefined ? { session: targetSession } : {}), limit: 40 }),
					};
				},
				make: async (input, callCtx) => {
					const targetSession = scopeToWorkerSession(callCtx.principal, input.session);
					if (targetSession === undefined) throw invalid("args", "Target `session` is required.");
					const s = ensureStore(runtime.value.dataDir);
					const executionKind = s.newTaskExecutionKind(input);
					if (executionKind === "script") requireOwnerOrServer(callCtx.principal, "create script tasks");
					if (input.modelOverride) {
						await assertModelOfferedToWorkspace(
							runtime.value.host,
							targetSession,
							"own",
							input.modelOverride,
							callCtx,
						);
					}
					try {
						const task = s.createTask({
							...input,
							executionKind,
							session: targetSession,
							conversation: input.conversation ?? ROOT_MAIN_CONVERSATION,
						});
						bumpRevision();
						return { task };
					} catch (err) {
						throw invalid("args", err instanceof Error ? err.message : String(err));
					}
				},
				update: async (input, callCtx) => {
					const s = ensureStore(runtime.value.dataDir);
					const checkUpdate = () => {
						const task = taskForCaller(s, input.id, callCtx);
						if (task.executionKind === "script" || input.executionKind === "script") {
							requireOwnerOrServer(callCtx.principal, "edit script tasks");
						}
						return task;
					};
					const existing = checkUpdate();
					if (input.modelOverride) {
						await assertModelOfferedToWorkspace(
							runtime.value.host,
							existing.session,
							"own",
							input.modelOverride,
							callCtx,
						);
						// The owner could have changed the task's mode while model validation was in flight.
						checkUpdate();
					}
					try {
						const task = s.updateTask(input);
						bumpRevision();
						return { task };
					} catch (err) {
						throw invalid("args", err instanceof Error ? err.message : String(err));
					}
				},
				pause: async ({ id }, callCtx) => {
					const s = ensureStore(runtime.value.dataDir);
					const task = taskForCaller(s, id, callCtx);
					if (task.executionKind === "script") requireOwnerOrServer(callCtx.principal, "pause script tasks");
					try {
						const task = s.setEnabled(id, false);
						bumpRevision();
						return { task };
					} catch (err) {
						throw invalid("args", err instanceof Error ? err.message : String(err));
					}
				},
				resume: async ({ id }, callCtx) => {
					const s = ensureStore(runtime.value.dataDir);
					const task = taskForCaller(s, id, callCtx);
					if (task.executionKind === "script") requireOwnerOrServer(callCtx.principal, "resume script tasks");
					try {
						const task = s.setEnabled(id, true);
						bumpRevision();
						return { task };
					} catch (err) {
						throw invalid("args", err instanceof Error ? err.message : String(err));
					}
				},
				remove: async ({ id }, callCtx) => {
					const s = ensureStore(runtime.value.dataDir);
					const task = taskForCaller(s, id, callCtx);
					if (task.executionKind === "script") requireOwnerOrServer(callCtx.principal, "remove script tasks");
					if (!s.removeTask(id)) {
						throw invalid("args", `Scheduled task "${id}" not found.`);
					}
					bumpRevision();
					return { removed: true as const };
				},
				runNow: async ({ id, force }, callCtx) => {
					const s = ensureStore(runtime.value.dataDir);
					const task = taskForCaller(s, id, callCtx);
					if (task.executionKind === "script") requireOwnerOrServer(callCtx.principal, "run script tasks");
					const runId = uuidv7();
					const run = await executeTaskAttempt(runtime.value.host, things, s, task, {
						runId,
						requestId: `rcarmo.scheduler:manual:${runId}`,
						trigger: "manual",
						force: force === true,
					});
					return { run };
				},
				runs: async ({ taskId, session, limit }, callCtx) => {
					const s = ensureStore(runtime.value.dataDir);
					const targetSession = scopeToWorkerSession(callCtx.principal, session);
					return {
						runs: s.listRuns({
							...(taskId !== undefined ? { taskId } : {}),
							...(targetSession !== undefined ? { session: targetSession } : {}),
							...(limit !== undefined ? { limit } : {}),
						}),
					};
				},
			};
		},
		{
			admit: (params, principal, admitSelf) =>
				principal?.kind === "worker" || principal?.kind === "server"
					? constant(allow({}))
					: admitOwner(params, principal, admitSelf),
		},
	);
});
