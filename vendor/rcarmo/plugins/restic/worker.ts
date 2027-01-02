// Worker facet for `rcarmo.restic`: Code Mode tools on `RepositoryKind`
// (`rcarmo__restic__repository__snapshots`, `backup`, `check`).
// Workers never hold credentials; every run executes on the server against the target machine.
// Prune and restore are people-only in the Thing view and deliberately have no agent tool.

import { arr, defineFacet, described, int, obj, opt, str, until } from "@earendil-works/pi-roam/v1";
import { chord } from "@earendil-works/pi-roam/v1/worker";
import { answered, defineTool, getThingWith, thingTools } from "@earendil-works/pi-roam/v1/worker/harness";
import {
	RepositoryId,
	RepositoryKind,
	RunResultSchema,
	SnapshotDiffSchema,
	SnapshotListingSchema,
	SnapshotRowSchema,
} from "./contract.ts";

const REPOSITORY = described(
	RepositoryId,
	"Restic repository Thing ID (from pi__things__workspace__things with kind rcarmo__restic__repository).",
);

const fullId = str({ min: 64, max: 64, pattern: "^[0-9a-f]{64}$" });
const limitArg = opt(int({ min: 1, max: 200 }));

export default defineFacet((_host, self) => {
	thingTools(self, RepositoryKind, {
		description:
			"Encrypted Restic repositories: list and inspect snapshots, run a backup of the configured paths, or check repository integrity. Prune and restore are people-only in the repository view.",
		tools: () => [
			defineTool({
				name: "snapshots",
				description:
					"List snapshots in a Restic repository by running `restic snapshots` on its target machine. Requires the Run backups tick and Work on the target machine.",
				parameters: obj({ repository: REPOSITORY }),
				structuredOutputSchema: obj({ snapshots: arr(SnapshotRowSchema) }),
				subject: ({ repository }) => ({ thing: repository }),
				replay: "safe",
				execute: async ({ repository }, _api, context) =>
					answered(
						await chord(
							async (ctx) => (await getThingWith(RepositoryKind, repository, "run", ctx)).listSnapshots({}, ctx),
							context,
						),
					),
			}),
			defineTool({
				name: "browse",
				description:
					"List the immediate children of a directory in a saved snapshot. Needs Snapshot inspector on the Thing and Work on the machine. Returns names, types and sizes, never content.",
				parameters: obj({
					repository: REPOSITORY,
					snapshotId: fullId,
					directory: opt(str({ min: 1, max: 4096 })),
					limit: limitArg,
				}),
				structuredOutputSchema: SnapshotListingSchema,
				subject: ({ repository }) => ({ thing: repository }),
				replay: "safe",
				execute: async ({ repository, snapshotId, directory = "/", limit = 50 }, _api, context) =>
					answered(
						await chord(async (ctx) => {
							const ref = await getThingWith(RepositoryKind, repository, "agentInspect", ctx);
							const { configRevision } = await until(ref.summary, () => true, ctx);
							const { entries, partial } = await ref.browseSnapshot(
								{ snapshotId, directory, expectedRevision: configRevision },
								ctx,
							);
							return { entries: entries.slice(0, limit), partial: partial || entries.length > limit };
						}, context),
					),
			}),
			defineTool({
				name: "compare",
				description:
					"Compare two saved snapshots in order. Needs Snapshot inspector on the Thing and Work on the machine. Returns changed paths and markers, never file content.",
				parameters: obj({ repository: REPOSITORY, snapshotId: fullId, otherSnapshotId: fullId, limit: limitArg }),
				structuredOutputSchema: SnapshotDiffSchema,
				subject: ({ repository }) => ({ thing: repository }),
				replay: "safe",
				execute: async ({ repository, snapshotId, otherSnapshotId, limit = 50 }, _api, context) =>
					answered(
						await chord(async (ctx) => {
							const ref = await getThingWith(RepositoryKind, repository, "agentInspect", ctx);
							const { configRevision } = await until(ref.summary, () => true, ctx);
							const { changes, partial } = await ref.diffSnapshots(
								{ snapshotId, otherSnapshotId, expectedRevision: configRevision },
								ctx,
							);
							return { changes: changes.slice(0, limit), partial: partial || changes.length > limit };
						}, context),
					),
			}),
			defineTool({
				name: "backup",
				description:
					"Run a Restic backup of the repository's configured paths on its target machine. Returns the structured run result and records it in the repository's history.",
				parameters: obj({ repository: REPOSITORY }),
				structuredOutputSchema: RunResultSchema,
				subject: ({ repository }) => ({ thing: repository }),
				replay: "unsafe",
				execute: async ({ repository }, _api, context) =>
					answered(
						await chord(
							async (ctx) => (await getThingWith(RepositoryKind, repository, "run", ctx)).backup({}, ctx),
							context,
						),
					),
			}),
			defineTool({
				name: "check",
				description:
					"Verify a Restic repository's integrity (`restic check`) on its target machine. Returns the structured run result.",
				parameters: obj({ repository: REPOSITORY }),
				structuredOutputSchema: RunResultSchema,
				subject: ({ repository }) => ({ thing: repository }),
				replay: "safe",
				execute: async ({ repository }, _api, context) =>
					answered(
						await chord(
							async (ctx) => (await getThingWith(RepositoryKind, repository, "run", ctx)).check({}, ctx),
							context,
						),
					),
			}),
		],
	});
});
