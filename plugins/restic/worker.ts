// Worker facet for `rcarmo.restic`: Code Mode tools on `RepositoryKind`
// (`rcarmo__restic__repository__snapshots`, `backup`, `check`).
// Workers never hold credentials; every run executes on the server against the target machine.
// Prune and restore are people-only in the Thing view and deliberately have no agent tool.

import { arr, defineFacet, described, obj } from "@earendil-works/pi-roam/v1";
import { chord } from "@earendil-works/pi-roam/v1/worker";
import { answered, defineTool, getThingWith, thingTools } from "@earendil-works/pi-roam/v1/worker/harness";
import { RepositoryId, RepositoryKind, RunResultSchema, SnapshotRowSchema } from "./contract.ts";

const REPOSITORY = described(
	RepositoryId,
	"Restic repository Thing ID (from pi__things__workspace__things with kind rcarmo__restic__repository).",
);

export default defineFacet((_host, self) => {
	thingTools(self, RepositoryKind, {
		description:
			"Encrypted Restic repositories: list snapshots, run a backup of the configured paths, or check repository integrity. Prune and restore are people-only in the repository view.",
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
