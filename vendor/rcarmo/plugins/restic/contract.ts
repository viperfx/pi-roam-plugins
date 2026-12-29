// Restic v3: scheduling and run attribution. Earlier wire schemas are intentionally frozen.
import { arr, bool, int, nul, obj, oneOf, opt, PersonId, type Static, str, union } from "@earendil-works/pi-roam/v1";
import { RunKindSchema as BaseRunKindSchema, summaryFieldsV1 } from "./contract-v1.ts";
import { RepositoryKind as KindV2, RunKindSchema } from "./contract-v2.ts";
import { MAX_BACKUP_OPTIONS } from "./validate.ts";

export * from "./contract-v2.ts";
export { RepositoryKind as RepositoryKindV2, type RepositorySummary as RepositorySummaryV2 } from "./contract-v2.ts";

const ConfigRevision = int({ min: 0 });

const ScheduleRevision = str({ min: 36, max: 36 });
const ScheduleTimestamp = int({ min: 0 });
const ScheduleOutcomeSchema = oneOf("missed", "interrupted", "busy", "blocked", "succeeded", "failed");
const ScheduleAuditSchema = arr(
	obj({ at: ScheduleTimestamp, outcome: ScheduleOutcomeSchema, authorizer: union([PersonId, nul()]) }),
	{ max: 20 },
);
export type ScheduleAudit = Static<typeof ScheduleAuditSchema>;
export const ScheduleStatusSchema = obj({
	cron: str({ min: 1, max: 128 }),
	timezone: str({ min: 1, max: 100 }),
	revision: ScheduleRevision,
	configRevision: ConfigRevision,
	nextAt: union([ScheduleTimestamp, nul()]),
	running: bool(),
	last: union([obj({ at: ScheduleTimestamp, outcome: ScheduleOutcomeSchema }), nul()]),
});
export type ScheduleStatus = Static<typeof ScheduleStatusSchema>;

const RunRecordFields = {
	kind: BaseRunKindSchema,
	startedAt: int({ min: 0 }),
	finishedAt: int({ min: 0 }),
	ok: bool(),
	exitCode: int(),
	summary: str({ max: 512 }),
};
// Earlier records did not distinguish background and manual runs. Never infer attribution.
export const RunRecordSchema = obj({ ...RunRecordFields, trigger: opt(oneOf("manual", "scheduled")) });
export type RunRecord = Static<typeof RunRecordSchema>;

const BackupOptionList = arr(str({ min: 1, max: 256 }), { max: MAX_BACKUP_OPTIONS });
export const RepositorySummarySchema = obj({
	...summaryFieldsV1,
	excludes: BackupOptionList,
	tags: BackupOptionList,
	running: union([RunKindSchema, nul()]),
	history: arr(RunRecordSchema, { max: 20 }),
});
export type RepositorySummary = Static<typeof RepositorySummarySchema>;

export const RepositoryKind = KindV2.evolve((e) =>
	e
		.state("summary", RepositorySummarySchema)
		.result("setRepository", RepositorySummarySchema)
		.result("setCredential", RepositorySummarySchema)
		.result("clearCredential", RepositorySummarySchema)
		.addState("schedule", union([ScheduleStatusSchema, nul()]))
		.addState("scheduleAudit", ScheduleAuditSchema)
		.addMethod(
			"setSchedule",
			obj({
				expectedRevision: ConfigRevision,
				expectedSchedule: union([ScheduleRevision, nul()]),
				cron: str({ min: 1, max: 128 }),
				timezone: str({ min: 1, max: 100 }),
			}),
			ScheduleRevision,
		)
		.addMethod("pauseSchedule", obj({ expectedSchedule: ScheduleRevision }), ScheduleRevision)
		// The implementation requires the server principal and a durable claim.
		.addMethod(
			"fireScheduledBackup",
			obj({ token: ScheduleRevision }),
			oneOf("busy", "blocked", "succeeded", "failed", "interrupted"),
		)
		.changeTick("read", { gives: ["summary", "schedule"] })
		.changeTick("edit", {
			gives: [
				"destructive",
				"init",
				"setRepository",
				"setCredential",
				"clearCredential",
				"setSchedule",
				"pauseSchedule",
				"fireScheduledBackup",
				"scheduleAudit",
			],
		}),
);
