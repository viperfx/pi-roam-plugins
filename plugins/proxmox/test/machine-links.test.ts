import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import {
	type Ctx,
	constant,
	BACKGROUND_CONTEXT as context,
	defineFacet,
	type PiRoamPrincipal,
	type ThingId,
	Workspace,
	withCancel,
} from "@earendil-works/pi-roam/v1";
import { Machine, type MachineId, ThisDevice } from "@earendil-works/pi-roam/v1/environments";
import { makeThing, makeWorkspace, Things, thingServer } from "@earendil-works/pi-roam/v1/server";
import { SshHost } from "@earendil-works/pi-roam/v1/ssh";
import { ids, owner, Place, person, TEST_PLACES, testServer } from "@earendil-works/pi-roam/v1/testing";
import { stagePlugin } from "../../../scripts/lib/stage-plugin.ts";
import { setProxmoxTransportForTests } from "../client.ts";
import { ClusterKind, EMPTY_PROXMOX_HEALTH_STATUS, ProxmoxDraft } from "../contract.ts";
import { createMachineLinkReviews, machineLinkMethods } from "../machine-links.server.ts";
import { migrateClusterRecord } from "../server.ts";

it("retains the saved vault reference and credential-write fence when migrating a v3 cluster", () => {
	const record = {
		baseUrl: "https://pve.example.invalid:8006/api2/json",
		origin: "https://pve.example.invalid:8006",
		connectionRevision: "source-epoch",
		credentialWriteFence: "synthetic-write-fence",
		tokenId: "fixture@pve!standin",
		secretToken: "synthetic-vault-reference",
		tokenHint: "fixture-only",
		allowInsecureTls: false,
		readOnly: true,
		allowDestructive: false,
		status: EMPTY_PROXMOX_HEALTH_STATUS,
	};
	const empty = { ...record, machineLinks: [], machineLinksGeneration: null };
	assert.deepEqual(migrateClusterRecord(record, 3), empty);
	assert.deepEqual(migrateClusterRecord({ ...record, connectionRevision: null }, 3), {
		...empty,
		connectionRevision: null,
	});
	const v4 = { ...record, machineLinks: [{ revision: "saved-v4-association" }] };
	assert.deepEqual(migrateClusterRecord(v4, 4), { ...v4, machineLinksGeneration: null });
});

it("links one reviewed guest registration in one source and workspace with native Edit and SSH Machine Use", async (test) => {
	const guest = { type: "qemu", vmid: 117, name: "Fixture guest", node: "fixture-node" } as const;
	const slot = { type: guest.type, vmid: guest.vmid };
	const registered = { ...guest, uid: "abcdefghijklmnopqrst", rtime: 1_800_000_000_123 };
	let rows: Record<string, unknown>[] = [registered];
	let wait: { seen: () => void; proceed: Promise<void> } | undefined;
	const holdNextRead = () => {
		const seen = Promise.withResolvers<void>();
		const proceed = Promise.withResolvers<void>();
		wait = { seen: seen.resolve, proceed: proceed.promise };
		return { seen: seen.promise, release: proceed.resolve };
	};
	const calls: string[] = [];
	const pve = createServer(async (req, res) => {
		calls.push(`${req.method} ${req.url}`);
		const snapshot = rows;
		const held = wait;
		if (held) {
			wait = undefined;
			held.seen();
			await held.proceed;
		}
		res.writeHead(200, { "content-type": "application/json" });
		res.end(JSON.stringify({ data: snapshot }));
	});
	await new Promise<void>((resolve) => pve.listen(0, "127.0.0.1", resolve));
	test.after(() => new Promise<void>((resolve, reject) => pve.close((err) => (err ? reject(err) : resolve()))));
	const address = pve.address();
	assert.ok(address && typeof address !== "string");
	const root = await mkdtemp(join(tmpdir(), "proxmox-machine-links-"));
	test.after(() => rm(root, { recursive: true, force: true }));
	await stagePlugin(root, "proxmox");
	let sshCalls = 0;
	const rejectSsh = () => {
		sshCalls++;
		throw new Error("This fixture must never touch SSH settings or credentials");
	};
	let server = await testServer(
		{
			plugins: [root, TEST_PLACES],
			leaveOut: ["ssh"],
			facets: [
				{
					name: "pi.ssh",
					facet: defineFacet((host) =>
						thingServer(host, SshHost, {
							policy: { restrict: {} },
							implement: () => ({
								status: constant<"ready" | "unavailable">("ready"),
								address: rejectSsh,
								signIn: rejectSsh,
								hostKey: rejectSsh,
								problem: rejectSsh,
								setAddress: rejectSsh,
								setSignIn: rejectSsh,
							}),
						}),
					),
				},
			],
		},
		context,
	);
	test.after(() => server.close(context));
	const admin = await owner(server, context);
	const pi = await server.host.root(async (ctx) => (await ctx.get(Things, {})).pi({}, ctx), context);
	const { here, elsewhere, cluster, other, machine, wrongMachine, device } = await server.host.root(
		async (ctx) => {
			const things = await ctx.get(Things, {});
			const draft = await ctx.get(ProxmoxDraft, {});
			const by = { kind: "person", person: admin.person } as const;
			const here = (
				await makeWorkspace(things, Place, { workspace: pi, name: "First workspace", by, input: {} }, ctx)
			).workspace;
			const elsewhere = (
				await makeWorkspace(things, Place, { workspace: pi, name: "Other workspace", by, input: {} }, ctx)
			).workspace;
			const makeCluster = async (name: string) => {
				const token = await draft.stageToken(
					{ tokenId: "fixture@pve!standin", secret: "fake-not-a-real-credential-00000000" },
					ctx,
				);
				return (
					await makeThing(
						things,
						ClusterKind,
						{
							workspace: pi,
							name,
							by,
							input: {
								baseUrl: `http://127.0.0.1:${address.port}`,
								tokenId: token.tokenId,
								tokenHandle: token.tokenHandle,
							},
						},
						ctx,
					)
				).thing;
			};
			const makeSsh = async (workspace: typeof here, name: string) =>
				(
					await makeThing(
						things,
						SshHost,
						{
							workspace,
							name,
							by,
							input: {
								address: { host: "fixture.invalid", user: "fixture" },
								hostKeys: [],
								signIn: { kind: "system" },
							},
						},
						ctx,
					)
				).thing;
			const cluster = await makeCluster("Cluster fixture");
			const other = await makeCluster("Second cluster fixture");
			const machine = await makeSsh(here, "Approved fixture Machine");
			const wrongMachine = await makeSsh(elsewhere, "Private machine label");
			const device = (
				await makeThing(things, ThisDevice, { workspace: pi, name: "Non-SSH fixture", by, input: {} }, ctx)
			).thing;
			return { here, elsewhere, cluster, other, machine, wrongMachine, device };
		},
		context,
		{ principal: admin },
	);
	const editor = await person(server, { name: "Source editor", role: "editor", in: [pi] }, context);
	const viewer = await person(server, { name: "Source viewer", role: "viewer", in: [pi] }, context);
	let client = await server.client(editor, context);
	const parts = { workspace: here, thing: cluster };
	const request = { guest, machine, revision: null };
	const unavailable = /machineLinkUnavailable/;
	const changed = /machineLinkReviewChanged/;
	const setRole = (thing: ThingId, role: "viewer" | "editor") =>
		server.host.root(
			async (ctx) => {
				const ws = await ctx.get(Workspace, { workspace: thing === cluster ? pi : here });
				await ws.setRole!({ thing, party: { kind: "person", person: editor.person }, role }, ctx);
			},
			context,
			{ principal: admin },
		);
	const revision = await client.root(async (ctx) => {
		const link = await ctx.get(ClusterKind.contract, parts);
		assert.equal(await link.machineLinkRevision!(slot, ctx), null);
		await assert.rejects(link.reviewMachineLink!({ ...request, machine: wrongMachine }, ctx), unavailable);
		await assert.rejects(link.reviewMachineLink!({ ...request, machine: device as MachineId }, ctx), unavailable);
		assert.deepEqual(calls, [], "scope and native type must be checked before calling Proxmox");
		// Older inventory rows cannot be associated, even if they carry other plausible identifiers.
		for (const type of ["qemu", "lxc"] as const) {
			const selection = { ...guest, type };
			rows = [
				{
					...selection,
					ctime: 1_800_000_000,
					...(type === "qemu" ? { smbios1: "uuid=98aded28-00c0-4be4-9f60-a7c6f12c6ebc" } : {}),
				},
			];
			await assert.rejects(
				link.reviewMachineLink!({ ...request, guest: selection }, ctx),
				/machineLinkIdentityMissing/,
			);
			assert.equal(await link.machineLinkRevision!({ type, vmid: guest.vmid }, ctx), null);
		}
		for (const missing of [
			[{ ...registered, uid: undefined }],
			[{ ...registered, rtime: 0 }],
			[{ ...registered, lock: "create" }],
			[registered, { ...registered, vmid: 118 }],
		]) {
			rows = missing;
			await assert.rejects(link.reviewMachineLink!(request, ctx), /machineLinkIdentityMissing/);
		}
		rows = [registered];
		const preview = await link.reviewMachineLink!(request, ctx);
		assert.deepEqual(
			{ ...preview, review: "opaque" },
			{ review: "opaque", registration: registered.rtime, uidSuffix: "opqrst", name: "Approved fixture Machine" },
		);
		const fromWrongPlace = await ctx.get(ClusterKind.contract, { ...parts, workspace: elsewhere });
		const fromWrongSource = await ctx.get(ClusterKind.contract, { ...parts, thing: other });
		await assert.rejects(fromWrongPlace.saveMachineLink!({ review: preview.review }, ctx), changed);
		await assert.rejects(fromWrongSource.saveMachineLink!({ review: preview.review }, ctx), changed);
		const changedGuest = await link.reviewMachineLink!(request, ctx);
		rows = [{ ...registered, rtime: registered.rtime + 1 }];
		await assert.rejects(link.saveMachineLink!({ review: changedGuest.review }, ctx), /machineLinkGuestChanged/);
		rows = [registered];
		await setRole(machine, "viewer");
		await assert.rejects(link.saveMachineLink!({ review: preview.review }, ctx), unavailable);
		await setRole(machine, "editor");
		const saveThenForget = async () => {
			const { review } = await link.reviewMachineLink!(request, ctx);
			const revision = await link.saveMachineLink!({ review }, ctx);
			await link.forgetMachineLink!({ guest: slot, revision }, ctx);
			assert.equal(await link.machineLinkRevision!(slot, ctx), null);
		};
		const beforeABA = await link.reviewMachineLink!(request, ctx);
		await saveThenForget();
		await assert.rejects(link.saveMachineLink!({ review: beforeABA.review }, ctx), changed);

		const heldReview = holdNextRead();
		const rejectedReview = assert.rejects(link.reviewMachineLink!(request, ctx), changed);
		await heldReview.seen;
		try {
			await saveThenForget();
		} finally {
			heldReview.release();
		}
		await rejectedReview;

		const inFlight = await link.reviewMachineLink!(request, ctx);
		const heldSave = holdNextRead();
		const rejectedSave = assert.rejects(link.saveMachineLink!({ review: inFlight.review }, ctx), changed);
		await heldSave.seen;
		try {
			await saveThenForget();
		} finally {
			heldSave.release();
		}
		await rejectedSave;
		assert.equal(await link.machineLinkRevision!(slot, ctx), null);

		const interrupted = await link.reviewMachineLink!(request, ctx);
		const holding = holdNextRead();
		const panel = withCancel(ctx);
		const rejectedCancel = assert.rejects(link.saveMachineLink!({ review: interrupted.review }, panel.context));
		await holding.seen;
		try {
			panel.cancel();
			await rejectedCancel;
		} finally {
			holding.release();
		}
		assert.equal(await link.machineLinkRevision!(slot, ctx), null, "cancelled before commit");

		const accepted = await link.reviewMachineLink!(request, ctx);
		const concurrent = await link.reviewMachineLink!(request, ctx);
		const revision = await link.saveMachineLink!({ review: accepted.review }, ctx);
		await assert.rejects(link.saveMachineLink!({ review: accepted.review }, ctx), changed);
		await assert.rejects(link.saveMachineLink!({ review: concurrent.review }, ctx), changed);
		await assert.rejects(fromWrongPlace.openMachineLink!({ guest, revision }, ctx), changed);
		await assert.rejects(fromWrongSource.openMachineLink!({ guest, revision }, ctx), changed);
		assert.equal(await link.openMachineLink!({ guest, revision }, ctx), machine);
		return revision;
	}, context);

	server = await server.restart(context);
	client = await server.client(editor, context);
	const viewClient = await server.client(viewer, context);
	await client.root(async (ctx) => {
		const link = await ctx.get(ClusterKind.contract, parts);
		assert.equal(await link.machineLinkRevision!(slot, ctx), revision);
		assert.equal(
			await link.openMachineLink!({ guest, revision }, ctx),
			machine,
			"the vault and association survive a server restart",
		);
		await viewClient.root(async (vc) => {
			const viewed = await vc.get(ClusterKind.contract, parts);
			for (const key of [
				"machineLinkRevision",
				"reviewMachineLink",
				"saveMachineLink",
				"openMachineLink",
				"forgetMachineLink",
			] as const)
				assert.equal(viewed[key], undefined);
		}, context);
		await server.host.root(
			async (ownerCtx) =>
				(await ownerCtx.get(Things, {})).rename({ thing: machine, name: "Renamed Machine" }, ownerCtx),
			context,
		);
		assert.equal(await link.openMachineLink!({ guest, revision }, ctx), machine);
		rows = [guest];
		await assert.rejects(link.openMachineLink!({ guest, revision }, ctx), /machineLinkIdentityMissing/);
		assert.equal(await link.machineLinkRevision!(slot, ctx), revision, "downgrade leaves only an inert reference");
		for (const replacement of [
			{ ...registered, uid: "bcdefghijklmnopqrstu" },
			{ ...registered, rtime: registered.rtime + 1 },
		]) {
			rows = [replacement];
			await assert.rejects(link.openMachineLink!({ guest, revision }, ctx), /machineLinkGuestChanged/);
		}
		rows = [registered];
		const seen = Promise.withResolvers<void>();
		const proceed = Promise.withResolvers<void>();
		wait = { seen: seen.resolve, proceed: proceed.promise };
		const rejected = assert.rejects(link.openMachineLink!({ guest, revision }, ctx), unavailable);
		await seen.promise;
		try {
			await setRole(machine, "viewer");
		} finally {
			wait = undefined;
			proceed.resolve();
		}
		await rejected;
		await setRole(machine, "editor");
		const staleConnection = await link.reviewMachineLink!({ ...request, revision }, ctx);
		await link.setSafety!({ readOnly: false }, ctx);
		await assert.rejects(link.openMachineLink!({ guest, revision }, ctx), changed);
		await assert.rejects(link.saveMachineLink!({ review: staleConnection.review }, ctx), changed);
		const beforeRemoval = await link.reviewMachineLink!({ ...request, revision }, ctx);
		await server.host.root(
			async (ownerCtx) => (await ownerCtx.get(Things, {})).remove({ thing: machine }, ownerCtx),
			context,
		);
		await assert.rejects(link.openMachineLink!({ guest, revision }, ctx), unavailable);
		await assert.rejects(link.saveMachineLink!({ review: beforeRemoval.review }, ctx), unavailable);
		const noRequest = calls.length;
		await link.forgetMachineLink!({ guest: slot, revision }, ctx);
		assert.equal(await link.machineLinkRevision!(slot, ctx), null);
		assert.equal(calls.length, noRequest);
		await setRole(cluster, "viewer");
	}, context);
	await client.root(async (ctx) => {
		const seen = await ctx.get(ClusterKind.contract, parts);
		assert.equal(seen.saveMachineLink, undefined);
		assert.equal(seen.openMachineLink, undefined);
		assert.equal(seen.forgetMachineLink, undefined);
	}, context);
	assert.ok(calls.length > 0);
	assert.ok(calls.every((call) => call === "GET /api2/json/cluster/resources?type=vm"));
	assert.equal(sshCalls, 0);
});

it("returns no success or native target when Machine authority changes between the last check and the write", async (test) => {
	const workspace = ids.workspace("review-place");
	const parent = ids.workspace("review-parent");
	const thing = ids.thing("review-source", ClusterKind);
	const machine = ids.thing("review-target", SshHost);
	const caller = { kind: "person", person: ids.person("review-person") } as const;
	const call = context as Ctx<PiRoamPrincipal>;
	const guest = { type: "lxc", vmid: 300, name: "Fixture container", node: "fixture-node" } as const;
	const slot = { type: guest.type, vmid: guest.vmid };
	const auth = {
		baseUrl: "https://pve.example.invalid:8006/api2/json",
		tokenId: "fixture@pve!standin",
		secret: "fake-not-a-real-credential-00000000",
		allowInsecureTls: false,
	};
	const initial = migrateClusterRecord(
		{
			baseUrl: auth.baseUrl,
			origin: "https://pve.example.invalid:8006",
			tokenId: auth.tokenId,
			connectionRevision: "source-epoch",
			credentialWriteFence: null,
			secretToken: "fixture-vault-reference",
			tokenHint: "fixture",
			allowInsecureTls: false,
			readOnly: true,
			allowDestructive: false,
			status: EMPTY_PROXMOX_HEALTH_STATUS,
		},
		3,
	);
	setProxmoxTransportForTests(async () => ({
		status: 200,
		bodyText: JSON.stringify({
			data: [{ ...guest, uid: "abcdefghijklmnopqrst", rtime: 1_800_000_000_123 }],
		}),
	}));
	test.after(() => setProxmoxTransportForTests(null));
	for (const race of ["revoked", "moved", "cancelled"] as const) {
		let record = initial;
		let sourceEdit = true;
		let targetUse = true;
		let targetDepth = 0;
		let onWrite: (() => void) | undefined;
		const panel = withCancel(call);
		const methods = machineLinkMethods({
			caller,
			workspace,
			thing,
			reviews: createMachineLinkReviews(),
			things: {
				answerOf: async (args) => {
					if (args.thing === thing)
						return {
							kind: ClusterKind.name,
							implements: ids.kind(""),
							version: 2,
							ticks: sourceEdit ? ["edit"] : ["use"],
							depth: 0,
							name: "Source",
						};
					if (args.thing === machine)
						return {
							kind: SshHost.name,
							implements: Machine.name,
							version: 1,
							ticks: targetUse ? ["use"] : ["read"],
							depth: targetDepth,
							name: "Private Machine",
						};
					if (args.thing === workspace)
						return {
							kind: ids.kind("pi.things.workspace"),
							implements: ids.kind(""),
							version: 1,
							ticks: ["present"],
							depth: 0,
							name: "Workspace",
							above: [parent],
						};
					return null;
				},
			},
			readCurrent: async () => record,
			update: async (fn) => {
				onWrite?.();
				record = fn(record);
				return null;
			},
			withClusterAuth: async (ctx, run, publish) => {
				const signal = ctx.abortSignal ?? new AbortController().signal;
				const result = await run(auth, record, signal);
				await publish(result, record, {
					signal,
					dispatch: (start) => start(),
					assertCurrent: async () => {},
					assertRecordCurrent: () => signal.throwIfAborted(),
				});
				return result;
			},
			serialize: (_ctx, run) => run(),
		});
		const { review } = await methods.reviewMachineLink({ guest, machine, revision: null }, call);
		onWrite = () => {
			if (race === "revoked") targetUse = false;
			else if (race === "moved") targetDepth = 1;
			else panel.cancel(new Error("panel closed at updater"));
		};
		await assert.rejects(methods.saveMachineLink({ review }, panel.context as typeof call), (error: Error) => {
			assert.doesNotMatch(error.message, /Private Machine|review-target/);
			assert.match(error.message, /machineLinkUnavailable|machineLinkReviewChanged|panel closed at updater/);
			return true;
		});
		onWrite = undefined;
		const revision = await methods.machineLinkRevision(slot, call);
		if (race === "cancelled") {
			assert.equal(revision, null);
			assert.equal(record.machineLinksGeneration, null);
			continue;
		}
		assert.ok(revision, "only the source editor sees an opaque revision for the inert association");
		assert.doesNotMatch(revision, /review-target|Private Machine/);
		await assert.rejects(
			methods.openMachineLink({ guest, revision }, call),
			/machineLinkUnavailable|machineLinkReviewChanged/,
		);
		sourceEdit = false;
		await assert.rejects(methods.machineLinkRevision(slot, call), /machineLinkUnavailable/);
		sourceEdit = true;
		await methods.forgetMachineLink({ guest: slot, revision }, call);
		assert.equal(await methods.machineLinkRevision(slot, call), null);
		assert.ok(record.machineLinksGeneration, "forget leaves the collection generation behind");
	}
});
