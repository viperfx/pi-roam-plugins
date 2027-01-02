import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import {
	BACKGROUND_CONTEXT as context,
	type FolderPath,
	idOf,
	PI_WORKSPACE,
	ThingsList,
} from "@earendil-works/pi-roam/v1";
import { Machine } from "@earendil-works/pi-roam/v1/environments";
import {
	builtInPlugin,
	owner,
	TEST_MODEL_PROVIDER,
	TEST_PLACES,
	testHarness,
	testServer,
} from "@earendil-works/pi-roam/v1/testing";
import { CODEMODE_TOOL_NAME, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-roam/v1/worker";
import { stagePlugin } from "../../../scripts/lib/stage-plugin.ts";

const SOURCE = "const a = foo(1);\nconsole.log(foo(4));\n";

// A stand-in ast-grep executable: answers --version and emits streamed JSON
// matches for the fixture file, like the real CLI. The plugin must find it on
// PATH, run it with argv, and apply rewrites itself.
const FAKE_AST_GREP = `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.includes("--version")) {
	console.log("ast-grep 0.51.4");
	process.exit(0);
}
const rewrite = args.find((arg) => arg.startsWith("--rewrite="));
const scan = args[0] === "scan";
const rows = [
	{ text: "foo(1)", start: 10, line: 0, column: 10, lines: "const a = foo(1);" },
	{ text: "foo(4)", start: 30, line: 1, column: 12, lines: "console.log(foo(4));" },
];
for (const row of rows) {
	const match = {
		text: row.text,
		range: {
			byteOffset: { start: row.start, end: row.start + row.text.length },
			start: { line: row.line, column: row.column },
			end: { line: row.line, column: row.column + row.text.length },
		},
		file: "src/app.ts",
		lines: row.lines,
		language: "TypeScript",
		metaVariables: { single: { A: { text: row.text.slice(4, -1) } }, multi: {}, transformed: {} },
	};
	if (rewrite) match.replacement = row.text.replace("foo", "bar");
	if (scan) Object.assign(match, { ruleId: "no-foo", severity: "warning", message: "Avoid foo" });
	console.log(JSON.stringify(match));
}
`;

it("discovers and invokes ast-grep tools through actual staged Code Mode", { timeout: 90_000 }, async (test) => {
	const isolated = await mkdtemp(join(tmpdir(), "astgrep-stage-"));
	const bin = await mkdtemp(join(tmpdir(), "astgrep-bin-"));
	const oldPath = process.env.PATH;
	test.after(async () => {
		process.env.PATH = oldPath;
		await rm(isolated, { recursive: true, force: true });
		await rm(bin, { recursive: true, force: true });
	});
	await writeFile(join(bin, "ast-grep"), FAKE_AST_GREP.replace("#!/usr/bin/env node", `#!${process.execPath}`));
	await chmod(join(bin, "ast-grep"), 0o755);
	process.env.PATH = `${bin}:${oldPath ?? ""}`;
	await stagePlugin(isolated, "astgrep");
	const server = await testServer({ plugins: [isolated, TEST_MODEL_PROVIDER, TEST_PLACES] }, context);
	try {
		const admin = await server.client(await owner(server, context), context);
		const machine = await admin.root(async (call) => {
			const ref = await call.get(ThingsList, { workspace: PI_WORKSPACE, kind: Machine.name, from: "" });
			const list = await ref.list.watch(call);
			try {
				const machine = list.value.rows.map((row) => idOf(Machine, row)).find(Boolean);
				assert.ok(machine);
				return machine;
			} finally {
				await list.stop();
			}
		}, context);
		const folder = join(server.home, "astgrep-work");
		await mkdir(join(folder, "src"), { recursive: true });
		await writeFile(join(folder, "src", "app.ts"), SOURCE);
		const harness = await testHarness(
			server,
			{
				plugins: [isolated, TEST_PLACES, builtInPlugin("environments")],
				settings: "agent thing",
				location: { machine, folder: folder as FolderPath },
			},
			context,
		);
		try {
			let result = "";
			harness.respond([
				fauxAssistantMessage(
					fauxToolCall(CODEMODE_TOOL_NAME, {
						code: `
						const found = await tools.rcarmo__astgrep__code__search({pattern:"foo($A)", lang:"typescript", paths:["src"]});
						const scanned = await tools.rcarmo__astgrep__code__scan({rule:"id: no-foo\\nlanguage: TypeScript\\nseverity: warning\\nmessage: Avoid foo\\nrule:\\n  pattern: foo($A)", paths:["src"]});
						const preview = await tools.rcarmo__astgrep__code__rewrite({pattern:"foo($A)", rewrite:"bar($A)", lang:"ts", paths:["src"]});
						const refused = await tools.rcarmo__astgrep__code__search({pattern:"foo($A)", paths:["../outside"]}).then(() => "not refused", (error) => String(error));
						return {found, scanned, preview, refused};
					`,
					}),
					{ stopReason: "toolUse" },
				),
				(req) => {
					result = JSON.stringify(req.messages.at(-1));
					return fauxAssistantMessage("Done.");
				},
			]);
			await harness.ask("Search for foo calls", context);
			assert.match(result, /ast-grep/);
			assert.match(result, /src\/app\.ts/);
			assert.match(result, /no-foo/);
			assert.match(result, /Avoid foo/);
			assert.match(result, /dryRun/);
			assert.match(result, /bar\(1\)/);
			assert.match(result, /workspace-relative/);
			// The dry run wrote nothing.
			assert.equal(await readFile(join(folder, "src", "app.ts"), "utf8"), SOURCE);

			let applied = "";
			harness.respond([
				fauxAssistantMessage(
					fauxToolCall(CODEMODE_TOOL_NAME, {
						code: `return await tools.rcarmo__astgrep__code__rewrite({pattern:"foo($A)", rewrite:"bar($A)", lang:"ts", paths:["src"], dryRun:false});`,
					}),
					{ stopReason: "toolUse" },
				),
				(req) => {
					applied = JSON.stringify(req.messages.at(-1));
					return fauxAssistantMessage("Applied.");
				},
			]);
			await harness.ask("Apply the rewrite", context);
			assert.match(applied, /changedFiles/);
			assert.equal(
				await readFile(join(folder, "src", "app.ts"), "utf8"),
				"const a = bar(1);\nconsole.log(bar(4));\n",
			);
		} finally {
			await harness.close(context);
		}
	} finally {
		await server.close(context);
	}
});
