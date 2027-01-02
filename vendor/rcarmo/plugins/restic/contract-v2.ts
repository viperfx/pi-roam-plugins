// Shared schemas and the `rcarmo.restic.repository` Thing contract.
// Plaintext credentials never enter the Thing's input, state, or worker memory: a person stages one
// through `ResticDraft`, the server seals it in `pi.secrets`, and only `credentialConfigured` is shown.

import { arr, bool, int, nul, obj, oneOf, opt, type Static, str, union, viewer } from "@earendil-works/pi-roam/v1";
import { inputFieldsV1, RepositoryKind as KindV1, setRepositoryFieldsV1, summaryFieldsV1 } from "./contract-v1.ts";
import { messages } from "./messages.ts";
import { MAX_BACKUP_OPTIONS, MAX_RESTORE_SELECTION, MAX_SNAPSHOT_ROWS } from "./validate.ts";

export {
	CredentialHandle,
	MAX_PRUNE_IDS,
	type PrunePreview,
	RepositoryId,
	RepositoryKind as RepositoryKindV1,
	type RepositorySummary as RepositorySummaryV1,
	RepositoryView,
	ResticDraft,
	type Retention,
	RetentionSchema,
	type RunProgress,
	RunProgressSchema,
	type RunRecord,
	RunRecordSchema,
	RunResultSchema,
	type SnapshotRow,
	SnapshotRowSchema,
} from "./contract-v1.ts";
export { messages } from "./messages.ts";

export const RunKindSchema = oneOf("init", "snapshots", "backup", "check", "forget", "restore", "browse", "diff");
export type RunKind = Static<typeof RunKindSchema>;

const ConfigRevision = int({ min: 0 });
const FullId = str({ min: 64, max: 64 });
const SnapshotPath = str({ min: 1, max: 4096 });
const BackupOptionList = arr(str({ min: 1, max: 256 }), { max: MAX_BACKUP_OPTIONS });
const ReviewedPaths = arr(SnapshotPath, { min: 1, max: MAX_RESTORE_SELECTION });
const SelectionId = str({ min: 36, max: 36 });
const SnapshotEntrySchema = obj({
	path: SnapshotPath,
	kind: oneOf("file", "directory", "symlink", "other"),
	size: union([int({ min: 0 }), nul()]),
});
export type SnapshotEntry = Static<typeof SnapshotEntrySchema>;
const SnapshotChangeSchema = obj({ path: SnapshotPath, modifier: str({ min: 1, max: 6 }) });
export type SnapshotChange = Static<typeof SnapshotChangeSchema>;
export const SnapshotListingSchema = obj({
	entries: arr(SnapshotEntrySchema, { max: MAX_SNAPSHOT_ROWS }),
	partial: bool(),
});
export type SnapshotListing = Static<typeof SnapshotListingSchema>;
export const SnapshotDiffSchema = obj({
	changes: arr(SnapshotChangeSchema, { max: MAX_SNAPSHOT_ROWS }),
	partial: bool(),
});
export type SnapshotDiff = Static<typeof SnapshotDiffSchema>;
const RestoreSelectionSchema = obj({ selectionId: SelectionId, expiresAt: int({ min: 0 }), paths: ReviewedPaths });
export type RestoreSelection = Static<typeof RestoreSelectionSchema>;

export const RepositorySummarySchema = obj({
	...summaryFieldsV1,
	excludes: BackupOptionList,
	tags: BackupOptionList,
	running: union([RunKindSchema, nul()]),
});
export type RepositorySummary = Static<typeof RepositorySummarySchema>;

export const RepositoryInputSchema = obj({
	...inputFieldsV1,
	excludes: opt(BackupOptionList),
	tags: opt(BackupOptionList),
});
export type RepositoryInput = Static<typeof RepositoryInputSchema>;

export const SetRepositorySchema = obj({
	...setRepositoryFieldsV1,
	excludes: opt(BackupOptionList),
	tags: opt(BackupOptionList),
});
export type SetRepository = Static<typeof SetRepositorySchema>;

/** Version 2 adds read-only snapshot inspection and exact selected-path restore. */
export const RepositoryKind = KindV1.evolve(
	(e) =>
		e
			.state("summary", RepositorySummarySchema)
			.args(
				"restore",
				obj({
					snapshotId: FullId,
					selectionId: opt(SelectionId),
					expectedRevision: ConfigRevision,
					target: str({ min: 1, max: 4096 }),
					confirm: str({ max: 64 }),
				}),
			)
			.method("setRepository", SetRepositorySchema, RepositorySummarySchema)
			.result("setCredential", RepositorySummarySchema)
			.result("clearCredential", RepositorySummarySchema)
			.addMethod(
				"browseSnapshot",
				obj({ snapshotId: FullId, directory: SnapshotPath, expectedRevision: ConfigRevision }),
				SnapshotListingSchema,
			)
			.addMethod(
				"diffSnapshots",
				obj({ snapshotId: FullId, otherSnapshotId: FullId, expectedRevision: ConfigRevision }),
				SnapshotDiffSchema,
			)
			.addMethod(
				"previewRestore",
				obj({ snapshotId: FullId, paths: ReviewedPaths, expectedRevision: ConfigRevision }),
				RestoreSelectionSchema,
			)
			.addTick("inspect", {
				label: messages.message("tickInspect"),
				gives: ["read", "browseSnapshot", "diffSnapshots"],
			})
			.changeTick("destructive", {
				gives: ["run", "inspect", "previewPrune", "forgetPrune", "previewRestore", "restore"],
			}),
	{ for: { inspect: "people" }, atLeast: { inspect: viewer }, input: RepositoryInputSchema },
);
