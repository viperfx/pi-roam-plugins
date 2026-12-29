// Minimal 0.1.0 server fixture: the original wire contract and record shape with a real vault write.
// This creates old on-disk data without depending on the checkout's Git history or a Restic binary.
import { setTimeout as delay } from "node:timers/promises";
import {
	allow,
	arr,
	constant,
	defineFacet,
	deny,
	int,
	invalid,
	nul,
	obj,
	PluginError,
	str,
	union,
} from "@earendil-works/pi-roam/v1";
import type { MachineId } from "@earendil-works/pi-roam/v1/environments";
import { thingServer } from "@earendil-works/pi-roam/v1/server";
import { Secrets } from "@earendil-works/pi-roam/v1/server/secrets";
import { RepositoryKind, ResticDraft, RetentionSchema, RunRecordSchema, SnapshotRowSchema } from "../../contract-v1.ts";
import { resticPlugin } from "../../plugin.ts";
import { CredentialStaging, credentialBytes } from "../../staging.ts";
import { EMPTY_RETENTION } from "../../validate.ts";

const recordV2 = resticPlugin.thingValue(RepositoryKind, "record", {
	version: 2,
	schema: obj({
		configRevision: int({ min: 0 }),
		repository: str(),
		machine: str(),
		paths: arr(str()),
		retention: RetentionSchema,
		secretToken: union([str(), nul()]),
		snapshots: arr(SnapshotRowSchema),
		snapshotsAt: union([int({ min: 0 }), nul()]),
		history: arr(RunRecordSchema),
	}),
	empty: {
		configRevision: 0,
		repository: "",
		machine: "",
		paths: [],
		retention: EMPTY_RETENTION,
		secretToken: null,
		snapshots: [],
		snapshotsAt: null,
		history: [],
	},
	migrate: () => {
		throw new Error("This fixture only creates version 2 records");
	},
});

export default defineFacet((host) => {
	const staging = new CredentialStaging();
	const unavailable = async () => {
		throw invalid("args", "Not implemented in the foundation seed fixture");
	};
	host.serve(
		ResticDraft,
		(_args, principal) => {
			if (principal?.kind !== "person") throw new Error("A person must stage the fixture credential");
			return {
				stageCredential: async (draft) => ({ credentialHandle: staging.stage(principal.person, draft) }),
				dropCredential: async ({ credentialHandle }) => ({
					dropped: staging.drop(principal.person, credentialHandle),
				}),
			};
		},
		{
			admit: (_args, principal) => constant(principal?.kind === "person" ? allow({}) : deny("A person is required")),
		},
	);
	thingServer(host, RepositoryKind, {
		values: [recordV2],
		making: async ({ thing, input, by }, ctx) => {
			if (by.kind !== "person" || !input.credentialHandle) throw invalid("args", "Fixture credential required");
			const secrets = await ctx.get(Secrets, {});
			const bytes = credentialBytes(staging.take(by.person, input.credentialHandle));
			let secretToken: string;
			try {
				for (let attempts = 0; ; attempts++) {
					try {
						secretToken = await secrets.put({ thing, value: bytes }, ctx);
						break;
					} catch (error) {
						if (
							!(error instanceof PluginError) ||
							!["pi.secrets.key-missing", "pi.secrets.vault-failed"].includes(error.code) ||
							attempts === 40
						)
							throw error;
						await delay(50, undefined, { signal: ctx.abortSignal });
					}
				}
			} finally {
				bytes.fill(0);
			}
			await recordV2.start(
				thing,
				{
					configRevision: 7,
					repository: input.repository,
					machine: input.machine,
					paths: input.paths,
					retention: input.retention,
					secretToken,
					snapshots: [],
					snapshotsAt: null,
					history: [],
				},
				ctx,
			);
		},
		implement: ({ thing, self }) => {
			const record = recordV2.at(self, thing);
			return {
				summary: () =>
					self.derive([record.value], ([{ secretToken, ...fields }]) => ({
						...fields,
						machine: fields.machine as MachineId,
						credentialConfigured: secretToken !== null,
						running: null,
						progress: null,
					})),
				listSnapshots: unavailable,
				backup: unavailable,
				check: unavailable,
				previewPrune: unavailable,
				forgetPrune: unavailable,
				restore: unavailable,
				init: unavailable,
				setRepository: unavailable,
				setCredential: unavailable,
				clearCredential: unavailable,
			};
		},
	});
});
