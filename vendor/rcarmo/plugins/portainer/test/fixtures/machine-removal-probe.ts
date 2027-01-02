// Test-only wait points around the real scoped native remove. Generic removal does not use this gate.
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { bool, method, obj, oneOf } from "@earendil-works/pi-roam/v1";
import { portainerPlugin } from "../../plugin.ts";

export const RemovalProbe = portainerPlugin.local("machine-removal-probe", {
	version: 1,
	params: {},
	members: {
		pause: method(obj({ at: oneOf("before", "after") })),
		waiting: method(obj({}), bool()),
		resume: method(obj({ lost: bool() })),
	},
});

export async function stageRemovalGate(dir: string): Promise<void> {
	const path = join(dir, "machine-removal.server.ts");
	let text = await readFile(path, "utf8");
	const native = "await place.removeThing({ thing: machine }, ctx);";
	assert.ok(text.includes(native));
	text = text.replace(native, `await probeWait("before");\n\t\t\t${native}\n\t\t\tawait probeWait("after");`);
	const start = "const receipts = new Map";
	assert.ok(text.includes(start));
	await writeFile(
		path,
		`import { RemovalProbe } from "./test/fixtures/machine-removal-probe.ts";\n${text.replace(
			start,
			`
	let probeGate;
	async function probeWait(at) {
		const gate = probeGate;
		if (gate?.at !== at) return;
		gate.waiting = true;
		if (await gate.release.promise) throw new Error("fixture lost the detach acknowledgment");
	}
	host.serve(RemovalProbe, () => ({
		pause: async ({ at }) => { probeGate = { at, waiting: false, release: Promise.withResolvers() }; return null; },
		waiting: async () => probeGate?.waiting ?? false,
		resume: async ({ lost }) => { probeGate?.release.resolve(lost); probeGate = undefined; return null; },
	}));
	${start}`,
		)}`,
	);
}
