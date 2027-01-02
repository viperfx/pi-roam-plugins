import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

/** Test-only access to the actual hosted declarations, never registered on a real Pi. */
export async function stageMachineStoreProbe(dir: string, legacy = false): Promise<void> {
	const path = join(dir, "machine.server.ts");
	let source = await readFile(path, "utf8");
	const history = "const history = part.document(MachineHistory);";
	assert.ok(source.includes(history));
	const hook = "\tthingServer(host, ContainerMachine, {";
	const commitBoundary = "\n\t\t},\n\t\tmade: async ({ thing }, ctx) => {";
	assert.ok(source.includes(commitBoundary));
	source = source.replace(
		commitBoundary,
		`\n\t\t\tif (probeCommitPause) await probeCommitPause.promise;${commitBoundary}`,
	);
	assert.ok(source.includes(hook));
	source = source.replace(history, `${history}\n\t\tprobeHistory = history;`);
	if (legacy) {
		const open = /\t\tpart\.onLive\(async \(context\) => \{[\s\S]+?^\t\t\}\);\n/m;
		assert.match(source, open);
		source = source.replace(open, "");
	}
	await writeFile(
		path,
		`import { SandboxStoreProbe } from "./test/fixtures/sandbox-store-probe.ts";\n${source
			.replace(
				hook,
				`\thost.serve(SandboxStoreProbe, () => ({
		async getValue({ machine }, ctx) {
			const store = await ctx.get(MachineMetadataValue["~owner"].Store, {});
			return (await store.values.get(machine, ctx)) ?? null;
		},
		setValue: ({ machine, value }, ctx) => MachineMetadataValue.start(machine, value, ctx),
		async getTarget({ machine }, ctx) {
			const store = await ctx.get(Enrolment["~owner"].Store, {});
			return (await store.values.get(machine, ctx)) ?? null;
		},
		setTarget: ({ machine, value }, ctx) => Enrolment.start(machine, value, ctx),
		getRegistry: async () => ({ records: probeHistory.value.records, audit: probeHistory.value.audit }),
		async setRegistry({ value }, ctx) {
			await probeHistory.change((draft) => { Object.assign(draft, value); }, ctx);
			return null;
		},
		pauseBeforeCommit: async () => {
			probeCommitPause = Promise.withResolvers();
			return null;
		},
		resumeCommit: async () => {
			probeCommitPause?.resolve();
			probeCommitPause = undefined;
			return null;
		},
		async seedSetup({ machine, value }, ctx) {
			await setupJournal.change(machine, (draft) => { draft.entry = value; }, ctx);
			return null;
		},
		async setup(_args, ctx) {
			const entries = [];
			for await (const key of setupJournal.keys(ctx)) entries.push([key, (await setupJournal.get(key, ctx)).entry]);
			return entries;
		},
		async cutover(_args, ctx) { return await awaitWithContext(legacyHolds.promise, ctx).then(({ at }) => at); },
		async checkLoad({ machine }, ctx) {
			await load(machine, ctx);
			return null;
		},
	}));\n${hook}`,
			)
			.replace("\tconst inFlight", "\tlet probeHistory;\n\tlet probeCommitPause;\n\tconst inFlight")}`,
	);
}
