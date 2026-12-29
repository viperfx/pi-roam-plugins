// Exercise the real plugin facets, SQLite archive, Thing admissions and a Code Mode call.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, it } from "node:test";
import {
	BACKGROUND_CONTEXT as context,
	type FolderPath,
	type IdOf,
	type JsonObject,
	type JsonValue,
	type ThingKind,
	until,
	type WorkspaceId,
} from "@earendil-works/pi-roam/v1";
import { type MachineId, ThisDevice } from "@earendil-works/pi-roam/v1/environments";
import { OneThing, Things } from "@earendil-works/pi-roam/v1/server";
import {
	builtInPlugin,
	owner,
	person,
	TEST_MODEL_PROVIDER,
	type TestServer,
	testHarness,
	testServer,
	thingsStore,
	within,
} from "@earendil-works/pi-roam/v1/testing";
import { CODEMODE_TOOL_NAME, fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-roam/v1/worker";
import { ArchiveKind, ContactKind, OrgKindThing } from "../contract.ts";
import { crmPlugin } from "../plugin.ts";

import { stageCrm } from "./crm-fixture.ts";

let root: string;
const MIME =
	"From: Elin Example <elin@example.com>\r\nTo: me@example.net\r\nMessage-ID: <synthetic@example.com>\r\nSubject: Test role\r\n\r\nOriginal text.\r\n";
const ATTACHMENT_BYTES = new Uint8Array([0, 1, 2, 3, 254, 255]);
const ATTACHMENT_MIME = [
	"From: Elin Example <elin@example.com>",
	"To: me@example.net",
	"Message-ID: <attachment@example.com>",
	"Subject: Attachment transport",
	"MIME-Version: 1.0",
	'Content-Type: multipart/mixed; boundary="server-bound"',
	"",
	"--server-bound",
	"Content-Type: text/plain; charset=utf-8",
	"",
	"Body",
	"--server-bound",
	"Content-Type: application/octet-stream",
	'Content-Disposition: attachment; filename="report.bin"',
	"Content-Transfer-Encoding: base64",
	"",
	Buffer.from(ATTACHMENT_BYTES).toString("base64"),
	"--server-bound--",
	"",
].join("\r\n");
let server: TestServer;
let pi: WorkspaceId;

before(async () => {
	root = await stageCrm();
	server = await testServer({ plugins: [root, TEST_MODEL_PROVIDER] }, context);
	pi = await server.host.root(async (ctx) => (await ctx.get(Things, {})).pi({}, ctx), context);
});
after(async () => {
	try {
		await server?.close(context);
	} finally {
		if (root) await rm(root, { recursive: true, force: true });
	}
});

async function make<K extends ThingKind>(
	kind: K,
	name: string,
	input: JsonValue = {},
	workspace = pi,
): Promise<IdOf<K>> {
	const things = await thingsStore(server.host, context);
	const thing = await things.make(
		{ kind: kind.name, workspace, name, input, by: { kind: "plugin", plugin: crmPlugin.name } },
		context,
	);
	// The trusted store checks and makes exactly the requested kind above.
	return thing as IdOf<K>;
}

it("stores original mail, reads it in another call and keeps archives separate", async () => {
	const archive = await make(ArchiveKind, "Mail archive");
	const separate = await make(ArchiveKind, "Empty archive");
	const principal = await owner(server, context);
	const client = await server.client(principal, context);
	await client.root(async (ctx) => {
		const crm = await ctx.get(ArchiveKind.contract, { workspace: pi, thing: archive });
		const other = await ctx.get(ArchiveKind.contract, { workspace: pi, thing: separate });
		const paths = {
			database: join(server.dataDir, "crm", archive, "crm.sqlite"),
			imports: join(server.dataDir, "crm", archive, "imports"),
		};
		assert.equal(paths.database, join(server.dataDir, "crm", archive, "crm.sqlite"));
		assert.equal("locations" in crm, false);
		await mkdir(paths.imports, { recursive: true });
		await writeFile(join(paths.imports, "source.eml"), MIME);
		await symlink("source.eml", join(paths.imports, "alias.eml"));
		await writeFile(join(paths.imports, "unrelated.txt"), "not mail");
		await assert.rejects(crm.importMail!({}, ctx), /Register your own/);
		await crm.registerIdentity!({ address: "me@example.net" }, ctx);
		await assert.rejects(crm.importMail!({ path: "../crm.sqlite" }, ctx), /must stay inside/);
		await assert.rejects(crm.importMail!({ path: "alias.eml" }, ctx), /regular files/);
		await assert.rejects(crm.importMail!({ path: "unrelated.txt" }, ctx), /No .eml or mbox/);
		await assert.rejects(crm.importMail!({ path: "unrelated.txt/private.eml" }, ctx), (error: Error) => {
			assert.match(error.message, /Ask the server operator to check/);
			assert.doesNotMatch(error.message, /unrelated.txt|private.eml|ENOTDIR/);
			assert.ok(!error.message.includes(server.dataDir));
			return true;
		});
		const imported = await crm.importMail!({}, ctx);
		assert.deepEqual((imported.data as JsonObject).total, { seen: 1, imported: 1, duplicates: 0, failed: 0 });
		const second = await crm.importMail!({}, ctx);
		assert.deepEqual((second.data as JsonObject).total, { seen: 1, imported: 0, duplicates: 1, failed: 0 });
		assert.deepEqual(await crm.raw!({ messageId: 1 }, ctx), {
			id: 1,
			bytes: Buffer.byteLength(MIME),
			text: MIME,
			truncated: false,
		});
		assert.equal((await crm.stats!({}, ctx)).contacts, 1);
		assert.equal((await other.stats!({}, ctx)).messages, 0);
		assert.equal((await readFile(paths.database)).subarray(0, 15).toString(), "SQLite format 3");
	}, context);
});

it("admits bounded attachment metadata and exact binary bytes to archive readers", async () => {
	const archive = await make(ArchiveKind, "Attachment archive");
	const principal = await owner(server, context);
	const client = await server.client(principal, context);
	const viewer = await person(server, { name: "Attachment viewer", in: [pi], role: "viewer" }, context);
	const viewerClient = await server.client(viewer, context);
	await client.root(async (ctx) => {
		const crm = await ctx.get(ArchiveKind.contract, { workspace: pi, thing: archive });
		const paths = {
			imports: join(server.dataDir, "crm", archive, "imports"),
		};
		await mkdir(paths.imports, { recursive: true });
		await writeFile(join(paths.imports, "attachment.eml"), ATTACHMENT_MIME);
		await crm.registerIdentity!({ address: "me@example.net" }, ctx);
		await crm.importMail!({}, ctx);
		const listed = await crm.attachments!({ messageId: 1 }, ctx);
		assert.equal(listed.total, 1);
		assert.equal(listed.attachments[0]?.name, "report.bin");
		assert.equal(listed.attachments[0]?.bytes, ATTACHMENT_BYTES.byteLength);
		const metadata = await crm.attachment!({ messageId: 1, attachmentIndex: 0, includeData: false }, ctx);
		assert.equal(metadata.data, undefined);
		const downloaded = await crm.attachment!({ messageId: 1, attachmentIndex: 0 }, ctx);
		assert.deepEqual(downloaded.data, ATTACHMENT_BYTES);

		await viewerClient.root(async (viewerCtx) => {
			const ref = await viewerCtx.get(ArchiveKind.contract, { workspace: pi, thing: archive });
			assert.equal((await ref.attachments!({ messageId: 1 }, viewerCtx)).total, 1);
			assert.deepEqual(
				(await ref.attachment!({ messageId: 1, attachmentIndex: 0 }, viewerCtx)).data,
				ATTACHMENT_BYTES,
			);
		}, context);
		const things = await thingsStore(server.host, context);
		await things.setRole(
			{
				workspace: pi,
				thing: archive,
				party: { kind: "person", person: viewer.person },
				role: "none",
				source: { kind: "plugin", plugin: crmPlugin.name },
				by: { kind: "plugin", plugin: crmPlugin.name },
			},
			context,
		);
		await viewerClient.root(async (viewerCtx) => {
			await assert.rejects(
				viewerCtx.get(ArchiveKind.contract, { workspace: pi, thing: archive }),
				/nothing given here|not readable/,
			);
		}, context);
	}, context);
});

it("retains archive records across a restart and does not give a Viewer write or staging paths", async () => {
	const archive = await make(ArchiveKind, "Restart archive");
	await server.host.root(async (ctx) => {
		const ref = await ctx.get(ArchiveKind.contract, { workspace: pi, thing: archive });
		await ref.putContact!({ name: "Ari Example", email: "ari@example.com" }, ctx);
	}, context);
	server = await server.restart(context);
	const viewer = await person(server, { name: "Viewer", in: [pi], role: "viewer" }, context);
	const client = await server.client(viewer, context);
	await client.root(async (ctx) => {
		const ref = await ctx.get(ArchiveKind.contract, { workspace: pi, thing: archive });
		assert.equal((await ref.stats!({}, ctx)).contacts, 1);
		assert.equal("locations" in ref, false);
		assert.equal(ref.putContact, undefined);
		assert.equal(ref.drop, undefined);
	}, context);
});

it("checks archive Read through a linked record and never retargets a deleted row", async () => {
	const archive = await make(ArchiveKind, "Linked records");
	await server.host.root(async (ctx) => {
		const ref = await ctx.get(ArchiveKind.contract, { workspace: pi, thing: archive });
		await ref.putContact!({ name: "Elin Example" }, ctx);
		await ref.putOrg!({ name: "Acme Example" }, ctx);
	}, context);
	const contact = await make(ContactKind, "Linked contact", { archive, row: 1 });
	const org = await make(OrgKindThing, "Linked org", { archive, row: 1 });
	const viewer = await person(server, { name: "Link reader", in: [pi], role: "viewer" }, context);
	const client = await server.client(viewer, context);
	await client.root(async (ctx) => {
		const linked = await ctx.get(ContactKind.contract, { workspace: pi, thing: contact });
		const organisation = await ctx.get(OrgKindThing.contract, { workspace: pi, thing: org });
		assert.equal(((await linked.record!({}, ctx)).data as JsonObject).name, "Elin Example");
		assert.equal(((await organisation.record!({}, ctx)).data as JsonObject).name, "Acme Example");
	}, context);
	const things = await thingsStore(server.host, context);
	await things.setRole(
		{
			workspace: pi,
			thing: archive,
			party: { kind: "person", person: viewer.person },
			role: "none",
			source: { kind: "plugin", plugin: crmPlugin.name },
			by: { kind: "plugin", plugin: crmPlugin.name },
		},
		context,
	);
	await client.root(async (ctx) => {
		const linked = await ctx.get(ContactKind.contract, { workspace: pi, thing: contact });
		await assert.rejects(linked.record!({}, ctx), /not readable/);
	}, context);
	await server.host.root(async (ctx) => {
		const ref = await ctx.get(ArchiveKind.contract, { workspace: pi, thing: archive });
		// @ts-expect-error An untyped caller cannot bypass the required confirmation at the wire boundary.
		await assert.rejects(ref.forget!({ contactId: 1 }, ctx), /apply.*missing/);
		assert.equal((await ref.stats!({}, ctx)).contacts, 1);
		const preview = (await ref.forgetPreview!({ contactId: 1 }, ctx)).data as JsonObject;
		const approved = { contactId: 1, apply: true, previewHash: preview.previewHash as string } as const;
		await ref.forget!(approved, ctx);
		const replacement = await ref.putContact!({ name: "Someone else" }, ctx);
		assert.equal((replacement.data as JsonObject).id, 1);
		await assert.rejects(ref.forget!(approved, ctx), /targets changed/);
		assert.equal((await ref.stats!({}, ctx)).contacts, 1);
		const linked = await ctx.get(ContactKind.contract, { workspace: pi, thing: contact });
		assert.equal((await linked.record!({}, ctx)).data, null);
	}, context);
});

it("refuses stale reconciliation and applies only the batch shown to another workspace member", async () => {
	const archive = await make(ArchiveKind, "Reviewed changes");
	const reviewer = await person(server, { name: "CRM reviewer", in: [pi], role: "participant" }, context);
	const editor = await person(server, { name: "CRM colleague", in: [pi], role: "editor" }, context);
	const first = await server.client(reviewer, context);
	const second = await server.client(editor, context);
	const scope = { workspace: pi, thing: archive };
	await second.root(async (ctx) => {
		const crm = await ctx.get(ArchiveKind.contract, scope);
		await crm.putOrg!({ name: "Acme", kind: "client", notes: "Keep curated fields" }, ctx);
		await crm.putContact!({ name: "Ari", email: "ari@acme.example" }, ctx);
		await crm.putContact!({ name: "Lee", email: "lee@sample.example" }, ctx);
	}, context);
	const receipts = await first.root(async (ctx) => {
		const crm = await ctx.get(ArchiveKind.contract, scope);
		const status = (await crm.triage!({ limit: 1 }, ctx)).data as {
			proposals: unknown[];
			total: number;
			previewHash: string;
		};
		const org = (await crm.orgs!({ limit: 1 }, ctx)).data as {
			proposals: JsonObject[];
			total: number;
			previewHash: string;
		};
		assert.deepEqual(org.proposals[0]?.members, [{ id: 1, name: "Ari", email: "ari@acme.example" }]);
		assert.partialDeepStrictEqual(org.proposals[0]?.existingOrg, { name: "Acme", kind: "client" });
		for (const batch of [status, org]) {
			assert.equal(batch.total, 2);
			assert.equal(batch.proposals.length, 1);
		}
		return { status: status.previewHash, org: org.previewHash };
	}, context);
	await second.root(async (ctx) => {
		const crm = await ctx.get(ArchiveKind.contract, scope);
		const preview = (await crm.forgetPreview!({ contactId: 1 }, ctx)).data as { previewHash: string };
		await crm.forget!({ previewHash: preview.previewHash, contactId: 1, apply: true }, ctx);
		await crm.putContact!({ name: "Different Ari", email: "different@acme.example" }, ctx);
	}, context);
	await first.root(async (ctx) => {
		const crm = await ctx.get(ArchiveKind.contract, scope);
		await assert.rejects(
			crm.applyTriage!({ apply: true, limit: 1, previewHash: receipts.status }, ctx),
			/targets changed/,
		);
		await assert.rejects(
			crm.applyOrgs!({ apply: true, limit: 1, previewHash: receipts.org }, ctx),
			/targets changed/,
		);
		const status = (await crm.triage!({ limit: 1 }, ctx)).data as { previewHash: string };
		const org = (await crm.orgs!({ limit: 1 }, ctx)).data as { previewHash: string };
		assert.deepEqual((await crm.applyTriage!({ apply: true, limit: 1, previewHash: status.previewHash }, ctx)).data, {
			applied: true,
			changed: 1,
		});
		assert.deepEqual((await crm.applyOrgs!({ apply: true, limit: 1, previewHash: org.previewHash }, ctx)).data, {
			applied: true,
			linked: 1,
		});
		assert.equal(((await crm.triage!({}, ctx)).data as JsonObject).total, 1);
		assert.equal(((await crm.orgs!({}, ctx)).data as JsonObject).total, 1);
		const orgs = (await crm.findOrg!({ query: "Acme" }, ctx)).data as JsonObject[];
		assert.equal(orgs[0]?.kind, "client");
		assert.equal(orgs[0]?.notes, "Keep curated fields");
		await crm.putOrg!({ name: "Sample", domain: "different.example" }, ctx);
		const conflicts = (await crm.orgs!({}, ctx)).data as JsonObject;
		assert.equal(conflicts.conflicts, 1);
		assert.deepEqual(conflicts.proposals, []);
	}, context);
});

it("calls the registered CRM tools through Code Mode", async (t) => {
	const device = await server.host.root(async (ctx) => {
		const one = await ctx.get(OneThing, { kind: ThisDevice.name });
		return until(one.thing, (thing) => thing !== "", within("This device", ctx));
	}, context);
	const folder = await mkdtemp(join(tmpdir(), "crm-download-test-"));
	t.after(() => rm(folder, { recursive: true, force: true }));
	const h = await testHarness(
		server,
		{
			plugins: [root, builtInPlugin("environments")],
			location: { machine: device as MachineId, folder: folder as FolderPath },
		},
		context,
	);
	try {
		const archive = await make(ArchiveKind, "Code Mode archive", {}, h.workspace);
		await mkdir(join(folder, "actual"));
		await mkdir(join(folder, "changed"));
		await symlink("actual", join(folder, "alias"));
		await server.host.root(async (ctx) => {
			const ref = await ctx.get(ArchiveKind.contract, { workspace: h.workspace, thing: archive });
			const imports = join(server.dataDir, "crm", archive, "imports");
			await mkdir(imports, { recursive: true });
			await writeFile(join(imports, "attachment.eml"), ATTACHMENT_MIME);
			await ref.registerIdentity!({ address: "me@example.net" }, ctx);
			await ref.importMail!({}, ctx);
		}, context);
		h.respond([
			fauxAssistantMessage(
				[
					fauxToolCall(CODEMODE_TOOL_NAME, {
						code: `const archive = ${JSON.stringify(archive)};
				const added = await tools.rcarmo__crm__archive__put_contact({ archive, request: { name: 'Faye Example' } });
				const found = await tools.rcarmo__crm__archive__brief({ archive, request: { query: 'Faye' } });
				const listed = await tools.rcarmo__crm__archive__attachments({ archive, request: { messageId: 1 } });
				const preview = await tools.rcarmo__crm__archive__download_attachment({ archive, request: { messageId: 1, attachmentIndex: 0, dryRun: true }, local: { outPath: 'alias/attachments/report.bin' } });
				const saved = await tools.rcarmo__crm__archive__download_attachment({ archive, request: { messageId: 1, attachmentIndex: 0, confirm: true, previewHash: preview.previewHash }, local: { outPath: 'alias/attachments/report.bin' } });
				const again = await tools.rcarmo__crm__archive__download_attachment({ archive, request: { messageId: 1, attachmentIndex: 0, dryRun: true }, local: { outPath: 'alias/not-yet/new.bin' } });
				const replace = await tools.rcarmo__crm__archive__download_attachment({ archive, request: { messageId: 1, attachmentIndex: 0, dryRun: true }, local: { outPath: 'actual/attachments/report.bin', overwrite: true } });
				const staleBytes = await tools.rcarmo__crm__archive__download_attachment({ archive, request: { messageId: 1, attachmentIndex: 0, dryRun: true }, local: { outPath: 'stale.bin' } });
				return { added: added.data.name, found: found.data.contact.name, attachment: listed.attachments[0].name, preview, saved, again, replace, staleBytes };`,
					}),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage([fauxText("Read the contact.")]),
		]);
		assert.equal((await h.ask("Record and read the synthetic contact.", context)).status, "done");
		assert.match(h.results()[0]!.text, /"found":\s*"Faye Example"/);
		assert.match(h.results()[0]!.text, /"attachment":\s*"report.bin"/);
		const output = h.results()[0]!.text.split("Output:\n").at(-1)!;
		const returned = JSON.parse(output) as {
			preview: { file: string; dryRun: boolean };
			again: { file: string; previewHash: string };
			replace: { fileExists: boolean; previewHash: string };
			staleBytes: { previewHash: string };
			saved: { file: string; bytes: number; dryRun: boolean };
		};
		assert.equal(returned.preview.dryRun, true);
		assert.equal(returned.saved.dryRun, false);
		assert.equal(returned.saved.bytes, ATTACHMENT_BYTES.byteLength);
		assert.equal(returned.preview.file, join(folder, "actual", "attachments", "report.bin"));
		assert.equal(returned.preview.file, returned.saved.file);
		await assert.rejects(readFile(returned.again.file), { code: "ENOENT" });
		assert.deepEqual(await readFile(returned.saved.file), Buffer.from(ATTACHMENT_BYTES));
		const other = await testHarness(
			server,
			{
				plugins: [root, builtInPlugin("environments")],
				location: { machine: device as MachineId, folder: folder as FolderPath },
			},
			context,
		);
		const things = await thingsStore(server.host, context);
		let moved = false;
		try {
			// Use the very same archive, machine, attachment and destination. Only the conversation changes.
			await things.move({ thing: archive, from: h.workspace, workspace: other.workspace }, context);
			moved = true;
			other.respond([
				fauxAssistantMessage(
					[
						fauxToolCall(CODEMODE_TOOL_NAME, {
							code: `const archive = ${JSON.stringify(archive)};
					const local = { outPath: 'stale.bin' };
					const dry = await tools.rcarmo__crm__archive__download_attachment({ archive, local, request: { messageId: 1, attachmentIndex: 0, dryRun: true } });
					try {
					  return await tools.rcarmo__crm__archive__download_attachment({ archive, local, request: { messageId: 1, attachmentIndex: 0, confirm: true, previewHash: ${JSON.stringify(returned.staleBytes.previewHash)} } });
					} catch (error) { return { admitted: dry.dryRun, error: String(error) }; }`,
						}),
					],
					{ stopReason: "toolUse" },
				),
				fauxAssistantMessage([fauxText("The receipt belongs to a different conversation.")]),
			]);
			assert.equal((await other.ask("Try the other conversation's reviewed target.", context)).status, "done");
			const outside = JSON.parse(other.results().at(-1)!.text.split("Output:\n").at(-1)!);
			assert.equal(outside.admitted, true, JSON.stringify(outside));
			assert.match(outside.error, /changed.*Preview again/);
			await assert.rejects(readFile(join(folder, "stale.bin")), { code: "ENOENT" });
		} finally {
			try {
				if (moved) await things.move({ thing: archive, from: other.workspace, workspace: h.workspace }, context);
			} finally {
				await other.close(context);
			}
		}
		assert.equal(returned.replace.fileExists, true);
		await writeFile(returned.saved.file, "unreviewed replacement");
		await rm(join(folder, "alias"));
		await symlink("changed", join(folder, "alias"));
		h.respond([
			fauxAssistantMessage(
				[
					fauxToolCall(CODEMODE_TOOL_NAME, {
						code: `const archive = ${JSON.stringify(archive)};
				const tryWrite = async (outPath, previewHash, overwrite) => {
				  try {
				    return await tools.rcarmo__crm__archive__download_attachment({ archive, request: { messageId: 1, attachmentIndex: 0, confirm: true, previewHash }, local: { outPath, overwrite } });
				  } catch (error) { return String(error); }
				};
				return {
				  retargeted: await tryWrite('alias/not-yet/new.bin', ${JSON.stringify(returned.again.previewHash)}, false),
				  replacement: await tryWrite('actual/attachments/report.bin', ${JSON.stringify(returned.replace.previewHash)}, true),
				};`,
					}),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage([fauxText("The reviewed target changed.")]),
		]);
		assert.equal((await h.ask("Try the previously reviewed attachment destination.", context)).status, "done");
		const denied = JSON.parse(h.results().at(-1)!.text.split("Output:\n").at(-1)!);
		assert.match(denied.retargeted, /changed.*Preview again/);
		assert.match(denied.replacement, /changed.*Preview again/);
		await assert.rejects(readFile(join(folder, "changed", "not-yet", "new.bin")), { code: "ENOENT" });
		assert.equal(await readFile(returned.saved.file, "utf8"), "unreviewed replacement");

		await server.host.root(async (ctx) => {
			const ref = await ctx.get(ArchiveKind.contract, { workspace: h.workspace, thing: archive });
			const preview = (await ref.dropPreview!({ messageId: 1 }, ctx)).data as { previewHash: string };
			await ref.drop!({ messageId: 1, apply: true, previewHash: preview.previewHash }, ctx);
			const imports = join(server.dataDir, "crm", archive, "imports");
			await writeFile(
				join(imports, "attachment.eml"),
				ATTACHMENT_MIME.replace(
					Buffer.from(ATTACHMENT_BYTES).toString("base64"),
					Buffer.from("different bytes").toString("base64"),
				),
			);
			await ref.importMail!({}, ctx);
			assert.equal((await ref.attachments!({ messageId: 1 }, ctx)).attachments[0]?.bytes, 15);
		}, context);
		h.respond([
			fauxAssistantMessage(
				[
					fauxToolCall(CODEMODE_TOOL_NAME, {
						code: `return await tools.rcarmo__crm__archive__download_attachment({ archive: ${JSON.stringify(archive)}, request: { messageId: 1, attachmentIndex: 0, confirm: true, previewHash: ${JSON.stringify(returned.staleBytes.previewHash)} }, local: { outPath: 'stale.bin' } });`,
					}),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage([fauxText("The attachment contents changed.")]),
		]);
		assert.equal((await h.ask("Try the approval for the original bytes.", context)).status, "done");
		assert.match(h.results().at(-1)!.text, /changed.*Preview again/);
		await assert.rejects(readFile(join(folder, "stale.bin")), { code: "ENOENT" });
	} finally {
		await h.close(context);
	}
});

it("runs the configured Graph preview and imports only original MIME on apply", async () => {
	const archive = await make(ArchiveKind, "Graph fixture");
	const oldFetch = globalThis.fetch;
	const oldToken = process.env.ROAM_CRM_GRAPH_FIXTURE;
	const calls: string[] = [];
	let modifiedAt = "2026-09-04T10:00:01Z";
	let matches = 1;
	process.env.ROAM_CRM_GRAPH_FIXTURE = "test-access-token";
	globalThis.fetch = async (input, init) => {
		const url = String(input);
		if (!url.startsWith("https://graph.microsoft.com/v1.0/me/")) return oldFetch(input, init);
		calls.push(url);
		assert.equal(new Headers(init?.headers).get("authorization"), "Bearer test-access-token");
		return url.endsWith("/$value")
			? new Response(MIME)
			: Response.json({
					value: Array.from({ length: matches }, (_, index) => ({
						id: index === 0 ? "graph-fixture" : `graph-fixture-${index}`,
						subject: "Test role",
						internetMessageId: "<synthetic@example.com>",
						from: { emailAddress: { address: "elin@example.com" } },
						receivedDateTime: "2026-09-04T10:00:01Z",
						lastModifiedDateTime: modifiedAt,
					})),
				});
	};
	try {
		await server.host.root(async (ctx) => {
			const ref = await ctx.get(ArchiveKind.contract, { workspace: pi, thing: archive });
			const folder = join(server.dataDir, "crm", archive, "graph");
			await mkdir(folder, { recursive: true });
			await writeFile(
				join(folder, "graph.json"),
				JSON.stringify({
					version: 1,
					since: "2026-09-01",
					outputDir: "export",
					folders: ["inbox"],
					identities: ["me@example.net"],
					auth: { token: "$ROAM_CRM_GRAPH_FIXTURE" },
					rules: [{ name: "Test", addresses: ["elin@example.com"] }],
				}),
			);
			const selection = (await ref.graphSync!({}, ctx)).data as JsonObject;
			assert.equal(selection.selected, 1);
			assert.equal(calls.length, 1);
			assert.equal((await ref.stats!({}, ctx)).messages, 0);
			modifiedAt = "2026-09-04T10:01:01Z";
			await assert.rejects(
				ref.graphSync!({ apply: true, previewHash: selection.previewHash as string }, ctx),
				/targets changed/,
			);
			assert.equal(calls.filter((url) => url.endsWith("/$value")).length, 0);
			await assert.rejects(readFile(join(folder, "export", "manifest.json")), { code: "ENOENT" });
			const fresh = (await ref.graphSync!({}, ctx)).data as JsonObject;
			const applied = (await ref.graphSync!({ apply: true, previewHash: fresh.previewHash as string }, ctx))
				.data as JsonObject;
			assert.equal((applied.export as JsonObject).exported, 1);
			assert.equal(calls.filter((url) => url.endsWith("/$value")).length, 1);
			assert.equal((await ref.raw!({ messageId: 1 }, ctx)).text, MIME);
			const data = JSON.parse(await readFile(join(folder, "export", "manifest.json"), "utf8"));
			assert.equal(data.entries[0].graphImmutableId, "graph-fixture");
			assert.doesNotMatch(JSON.stringify(applied), /test-access-token/);
			const repeated = (await ref.graphSync!({ apply: true, previewHash: fresh.previewHash as string }, ctx))
				.data as JsonObject;
			assert.equal((repeated.export as JsonObject).skipped, 1);
			modifiedAt = "2026-09-04T10:02:01Z";
			const revised = (await ref.graphSync!({}, ctx)).data as JsonObject;
			const exported = (await ref.graphSync!({ apply: true, previewHash: revised.previewHash as string }, ctx))
				.data as JsonObject;
			assert.equal((exported.export as JsonObject).exported, 1);
			assert.equal(calls.filter((url) => url.endsWith("/$value")).length, 2);
			matches = 101;
			const tooMany = (await ref.graphSync!({}, ctx)).data as JsonObject;
			assert.equal(tooMany.selected, 101);
			assert.equal(tooMany.previewTruncated, true);
			assert.equal((tooMany.preview as JsonValue[]).length, 100);
			await assert.rejects(
				ref.graphSync!({ apply: true, previewHash: tooMany.previewHash as string }, ctx),
				/narrow the selection/,
			);
			assert.equal(calls.filter((url) => url.endsWith("/$value")).length, 2);
		}, context);
	} finally {
		globalThis.fetch = oldFetch;
		if (oldToken === undefined) delete process.env.ROAM_CRM_GRAPH_FIXTURE;
		else process.env.ROAM_CRM_GRAPH_FIXTURE = oldToken;
	}
});
