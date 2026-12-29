// Server-only registry contract (`./contract.server`) allowing sibling plugins (such as `rcarmo.dream`)
// to register recurring server-side jobs without hard runtime npm coupling.

import type { TableItem } from "@earendil-works/pi-roam/v1";
import { schedulerPlugin } from "./plugin.ts";

/** Scheduler skips missed firings and does not retry a claimed invocation. */
export interface RegisteredServerJob {
	readonly id: string;
	readonly title: string;
	readonly cron: string;
	readonly timezone?: string | undefined;
	/** Await all work for this invocation. Use idempotency keys for external side effects. */
	run(nowMs: number): Promise<void>;
}

/** Server registry collecting internal plugin cron jobs executed alongside user-scheduled session tasks. */
export const SchedulerJobs = schedulerPlugin.registry<
	readonly RegisteredServerJob[],
	ReadonlyMap<string, TableItem<RegisteredServerJob>>
>("jobs", { version: 1 });
