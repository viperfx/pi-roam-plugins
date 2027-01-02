import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import {
	BACKGROUND_CONTEXT as ctx,
	type PiRoamPrincipal,
	Workspace,
	withAbortSignal,
} from "@earendil-works/pi-roam/v1";
import { Files } from "@earendil-works/pi-roam/v1/files";
import { ThingBlocks } from "@earendil-works/pi-roam/v1/server";
import { MachineHosts } from "@earendil-works/pi-roam/v1/server/environments";
import {
	builtInPlugin,
	owner,
	person,
	TEST_MODEL_PROVIDER,
	testHarness,
	testServer,
	thingsStore,
} from "@earendil-works/pi-roam/v1/testing";
import { MachineEnvs } from "@earendil-works/pi-roam/v1/worker/environments";
import { stagePlugin } from "../../../scripts/lib/stage-plugin.ts";
import { type ClusterId, ClusterKind, ClusterKindV3, ProxmoxDraft } from "../contract.ts";
import { GuestMachine, GuestMachineDraft, type GuestMachineId } from "../guest-machine-contract.ts";

it(
	"pins native Work and Files, cancels after live revocation, and retires on disconnect, rollback and source edits",
	{ timeout: 110_000 },
	async (t) => {
		const root = await mkdtemp(join(tmpdir(), "proxmox-guest-machine-test-"));
		t.after(() => rm(root, { force: true, recursive: true }));
		const keyPath = join(root, "key.pem");
		const certPath = join(root, "cert.pem");
		execFileSync(
			"openssl",
			[
				"req",
				"-x509",
				"-newkey",
				"rsa:2048",
				"-nodes",
				"-days",
				"1",
				"-subj",
				"/CN=127.0.0.1",
				"-addext",
				"subjectAltName=IP:127.0.0.1",
				"-keyout",
				keyPath,
				"-out",
				certPath,
			],
			{ stdio: "ignore" },
		);
		const key = await readFile(keyPath);
		const cert = await readFile(certPath);
		const guest = { type: "qemu", vmid: 117, name: "Fixture guest", node: "pve1" } as const;
		const tokenId = "fixture@pve!standin";
		const secret = "fake-not-a-real-credential-00000000";
		const home = "/home/fixture";
		let registration = 1_800_000_000_001;
		let serial = 100;
		let starts = 0;
		let cancelResult = "stopped\n";
		let cancels = 0;
		let needDispatch = Promise.withResolvers<void>();
		const reached = (run: Promise<unknown>, label: string) =>
			Promise.race([
				needDispatch.promise,
				run.then(() => {
					throw new Error(`${label}: command finished before QGA dispatch`);
				}),
				delay(6_000, undefined, { ref: false }).then(() => {
					throw new Error(`${label}: no dispatch`);
				}),
			]);
		const running = new Set<number>();
		const replies = new Map<number, unknown>();
		const calls: string[] = [];
		const pve = createServer({ key, cert }, async (request, response) => {
			const answer = (value: unknown) => response.end(JSON.stringify({ data: value }));
			const url = new URL(request.url!, "https://fixture.invalid");
			calls.push(`${request.method} ${url.pathname}`);
			if (request.headers.authorization !== `PVEAPIToken=${tokenId}=${secret}`) {
				response.writeHead(403);
				response.end();
				return;
			}
			switch (url.pathname.slice("/api2/json".length)) {
				case "/cluster/resources":
					return answer([{ ...guest, status: "running", uid: "abcdefghijklmnopqrst", rtime: registration }]);
				case "/nodes/pve1/qemu/117/config":
					return answer({ agent: "1,type=virtio" });
				case "/nodes/pve1/qemu/117/status/current":
					return answer({ status: "running", qmpstatus: "running", pid: 4321 });
				case "/nodes/pve1/qemu/117/snapshot/fixture/rollback":
					response.writeHead(503);
					return answer(null); // The caller cannot know whether the guest changed.
				case "/nodes/pve1/qemu/117/agent/exec": {
					let data = "";
					for await (const chunk of request) data += String(chunk);
					const call = JSON.parse(data) as { command: string[]; "input-data": string };
					const mode = call.command[5];
					const pid = ++serial;
					starts++;
					let output: string;
					if (call.command.length === 8 && mode === "runuser")
						output = `${call.command.at(-1)}\nrunuser\nfixture\n1001\n1002\n12345678-9abc-4def-8123-456789abcdef\n${home}\n`;
					else if (call.command.length === 13 && call["input-data"] === "") {
						cancels++;
						output = cancelResult;
					} else {
						const body = Buffer.from(call["input-data"], "base64").toString();
						if (body.includes("fixture-block") || body.includes("mkfifo -m 600")) {
							running.add(pid);
							needDispatch.resolve();
							return answer({ pid });
						}
						const runId = call.command.at(-2);
						const result = body.includes("realpath -ez")
							? `${home}\0`
							: body.includes("stat -c")
								? body.includes("/proc/")
									? "1:1\n"
									: "d:0:1\n"
								: "fixture work";
						output = `pi-qga:${runId}:0\n${Buffer.from(result).toString("base64")}\n\n`;
					}
					replies.set(pid, { exited: 1, exitcode: 0, "out-data": output });
					return answer({ pid });
				}
				case "/nodes/pve1/qemu/117/agent/exec-status": {
					const pid = Number(url.searchParams.get("pid"));
					if (running.has(pid)) return answer({ exited: 0 });
					const read = replies.get(pid);
					replies.delete(pid);
					return answer(read);
				}
				default:
					response.writeHead(404);
					response.end();
			}
		});
		pve.listen(0, "127.0.0.1");
		await once(pve, "listening");
		t.after(() => new Promise<void>((resolve) => pve.close(() => resolve())));
		const addr = pve.address();
		assert.ok(addr && typeof addr !== "string");
		const http = createHttpServer((request, response) => {
			calls.push(`${request.method} ${request.url}`);
			response.writeHead(500).end();
		});
		http.listen(0, "127.0.0.1");
		await once(http, "listening");
		t.after(() => new Promise<void>((resolve) => http.close(() => resolve())));
		const httpAddr = http.address();
		assert.ok(httpAddr && typeof httpAddr !== "string");
		const staged = join(root, "stage");
		const plugin = await stagePlugin(staged, "proxmox", ["@xterm/xterm", "@xterm/addon-fit"]);
		const admin = join(root, "admin");
		await mkdir(admin);
		const config = join(admin, "pi.json");
		await writeFile(config, "{}\n");
		let server = await testServer({ plugins: [staged, TEST_MODEL_PROVIDER], admin: { folder: admin } }, ctx);
		let blockedTarget: { source: ClusterId; machine: GuestMachineId } | undefined;
		try {
			const h = await testHarness(server, { plugins: [plugin, builtInPlugin("environments")] }, ctx);
			try {
				const by = await owner(server, ctx);
				const delegate = await person(server, { name: "Fixture delegate", role: "admin", in: [h.workspace] }, ctx);
				const ownerStore = await thingsStore(server.host, ctx);
				await ownerStore.setOwner({ person: delegate.person, owner: true }, ctx);
				const viewer = await person(server, { name: "Fixture viewer", role: "viewer", in: [h.workspace] }, ctx);
				const run = <T>(principal: PiRoamPrincipal, fn: Parameters<typeof server.host.root<T>>[0]) =>
					server.host.root(fn, ctx, { principal });
				const makeSource = (baseUrl: string) =>
					run(by, async (c) => {
						const draft = await c.get(ProxmoxDraft, {});
						const token = await draft.stageToken({ tokenId, secret }, c);
						const workspace = await c.get(Workspace, { workspace: h.workspace });
						const made = await workspace.makeThing!(
							{
								kind: ClusterKind.name,
								name: "Fixture source",
								input: {
									baseUrl,
									tokenId: token.tokenId,
									tokenHandle: token.tokenHandle,
									readOnly: false,
									allowDestructive: true,
								},
							},
							c,
						);
						return made.thing as ClusterId;
					});
				const source = await makeSource(`https://127.0.0.1:${addr.port}`);
				await run(by, async (c) => {
					const v3 = await c.get(ClusterKindV3.contract, { workspace: h.workspace, thing: source });
					assert.equal(v3.summary?.value.allowDestructive, true);
				});
				const review = (principal: PiRoamPrincipal, selected = source) =>
					run(principal, async (c) =>
						(await c.get(GuestMachineDraft, { workspace: h.workspace })).review(
							{ source: selected, guest, account: "fixture", standingDelegation: true },
							c,
						),
					);
				await assert.rejects(review(viewer));
				await assert.rejects(review({ kind: "worker", session: h.session }));
				await assert.rejects(review(delegate), /TLS certificate verification failed/);
				const httpSource = await makeSource(`http://127.0.0.1:${httpAddr.port}`);
				const allowSelfSigned = (thing: ClusterId) =>
					run(by, async (c) => {
						const link = await c.get(ClusterKind.contract, { workspace: h.workspace, thing });
						await link.setConnection!({ allowInsecureTls: true }, c);
					});
				await allowSelfSigned(httpSource);
				await assert.rejects(review(delegate, httpSource), /guest Machines require saved HTTPS/);
				assert.equal(calls.length, 0, "neither untrusted TLS nor the HTTP source receives a guest request");
				assert.equal(starts, 0);
				await allowSelfSigned(source);
				const make = (id: string) =>
					run(delegate, async (c) => {
						const workspace = await c.get(Workspace, { workspace: h.workspace });
						return (
							await workspace.makeThing!(
								{ kind: GuestMachine.name, name: "Fixture VM", input: { review: id } },
								c,
							)
						).thing as GuestMachineId;
					});
				const obsolete = await review(delegate);
				assert.equal(obsolete.uid, 1001);
				registration++;
				await assert.rejects(make(obsolete.review));
				const admitted = await review(delegate);
				const machine = await make(admitted.review);
				await assert.rejects(make(admitted.review));
				const bound = withAbortSignal(AbortSignal.timeout(10_000), ctx);
				const hosts = (await server.host.registry(MachineHosts, bound)).value.get(GuestMachine.name);
				assert.ok(hosts);
				const native = await hosts.connect(machine, ctx);
				try {
					assert.equal(native.host.home, home);
					assert.equal(native.host.terminals, undefined);
					await run(by, async (c) => {
						const ref = await c.get(Files, { workspace: h.workspace, machine });
						assert.equal((await ref.info({ path: home }, c)).kind, "directory");
					});
					const envs = (await h.host.registry(MachineEnvs, bound)).value.get(GuestMachine.name);
					assert.ok(envs);
					const worker = await envs.env(machine, h.workspace, { machine, folder: native.host.home }, ctx);
					let output = "";
					assert.ok(
						(
							await worker.exec(
								["fixture-command"],
								{
									onOutput: (piece) => {
										output += piece;
									},
								},
								ctx,
							)
						).ok,
					);
					assert.equal(output, "fixture work");
					const access = await thingsStore(server.host, ctx);
					const role = (thing: ClusterId | GuestMachineId) => ({
						workspace: h.workspace,
						thing,
						party: { kind: "agent", session: h.session } as const,
					});
					const revoke = (thing: ClusterId | GuestMachineId) =>
						access.setRole(
							{
								...role(thing),
								role: "none",
								source: { kind: "manual" },
								by: { kind: "person", person: by.person },
							},
							ctx,
						);
					const restore = (thing: ClusterId | GuestMachineId) => access.unsetRole({ ...role(thing) }, ctx);
					const machineControl = (
						principal: PiRoamPrincipal,
						target: GuestMachineId,
						mode: "disconnect" | "revoke",
					) =>
						run(principal, async (c) =>
							(await c.get(GuestMachine.contract, { workspace: h.workspace, thing: target })).disconnect!(
								{ mode },
								c,
							),
						);
					const confirmed = worker.exec(["fixture-block"], undefined, ctx);
					await reached(confirmed, "source loss");
					await revoke(source);
					assert.equal((await confirmed).ok, false);
					assert.equal(cancels, 1, "server-side cleanup still runs after the acting source Use is revoked");

					const beforeDenied = starts;
					assert.equal((await worker.exec(["fixture-command"], undefined, ctx)).ok, false);
					assert.equal(starts, beforeDenied);
					assert.equal(
						(await native.host.env.fileInfo(home, ctx)).ok,
						true,
						"standing Files does not borrow the worker's denied tick",
					);
					await restore(source);
					needDispatch = Promise.withResolvers<void>();
					const machineRevoked = worker.exec(["fixture-block"], undefined, ctx);
					await reached(machineRevoked, "machine Work loss");
					await revoke(machine);
					assert.equal((await machineRevoked).ok, false);
					for (let i = 0; i < 50 && cancels < 2; i++) await delay(50);
					assert.equal(cancels, 2, "machine Work revocation must not block a previously dispatched run's cleanup");
					await restore(machine);
					cancelResult = "pending\n";
					needDispatch = Promise.withResolvers<void>();
					const refreshedWorker = await envs.env(machine, h.workspace, { machine, folder: native.host.home }, ctx);
					const uncertain = refreshedWorker.exec(["fixture-block"], undefined, ctx);
					await reached(uncertain, "uncertain cleanup");
					await revoke(source);
					const abandoned = await uncertain;
					assert.ok(!abandoned.ok);
					assert.match(abandoned.error.message, /could not confirm the guest command stopped/);
					assert.equal(cancels, 3);
					await restore(source);
					cancelResult = "stopped\n";

					const readers = [];
					for (let i = 0; i < 4; i++) {
						const reader = await native.host.env.openBinaryReader("fixture-reader", undefined, ctx);
						assert.ok(reader.ok, "each held-reader lease can still probe its metadata at the pool limit");
						readers.push(reader.value);
					}
					assert.equal((await native.host.env.openBinaryReader("fixture-reader", undefined, ctx)).ok, false);
					assert.ok(
						(await native.host.env.fileInfo(home, ctx)).ok,
						"held readers do not occupy ordinary command slots",
					);
					await Promise.all(readers.map((reader) => reader.close(ctx)));

					await ownerStore.setOwner({ person: delegate.person, owner: false }, ctx);
					const beforeOwnerLoss = starts;
					assert.equal((await native.host.env.fileInfo(home, ctx)).ok, false);
					assert.equal(starts, beforeOwnerLoss, "shared Files cannot borrow a revoked owner's source");
					await ownerStore.setOwner({ person: delegate.person, owner: true }, ctx);
					await assert.rejects(machineControl(by, machine, "revoke"), /authority/);
					assert.equal(await machineControl(delegate, machine, "disconnect"), true);
					assert.equal((await native.host.env.fileInfo(home, ctx)).ok, false);
					await run(by, async (c) => {
						const ref = await c.get(Files, { workspace: h.workspace, machine });
						assert.equal(
							(await ref.info({ path: home }, c)).kind,
							"directory",
							"the native Files keeper reconnects after disconnect",
						);
					});
					const reconnected = await hosts.connect(machine, ctx);
					reconnected.close();

					const staleReview = await review(delegate);
					await assert.rejects(
						run(by, async (c) => {
							const link = await c.get(ClusterKind.contract, { workspace: h.workspace, thing: source });
							await link.request!({ method: "POST", path: "/nodes/pve1/qemu/117/snapshot/fixture/rollback" }, c);
						}),
						/503/,
					);
					assert.equal(
						calls.filter((call) => call.endsWith("/rollback")).length,
						1,
						"an uncertain mutation is not retried",
					);
					await assert.rejects(make(staleReview.review));
					await assert.rejects(hosts.connect(machine, ctx), /review/);
					const replacement = await make((await review(delegate)).review);
					assert.equal(await machineControl(delegate, replacement, "revoke"), true);
					await assert.rejects(hosts.connect(replacement, ctx));
					const changedSource = await make((await review(delegate)).review);

					await run(by, async (c) => {
						const link = await c.get(ClusterKind.contract, { workspace: h.workspace, thing: source });
						await link.setSafety!({ allowDestructive: false }, c);
						await link.setSafety!({ allowDestructive: true }, c);
					});
					assert.equal((await native.host.env.fileInfo(home, ctx)).ok, false);
					await assert.rejects(hosts.connect(changedSource, ctx));
				} finally {
					native.close();
				}
				assert.ok(calls.every((call) => !/file-(?:read|write)|termproxy/.test(call)));
				blockedTarget = { source, machine: await make((await review(delegate)).review) };
			} finally {
				await h.close(ctx);
			}
			assert.ok(blockedTarget);
			for (const [kind, thing] of [
				[GuestMachine.name, blockedTarget.machine],
				[ClusterKind.name, blockedTarget.source],
			] as const) {
				await writeFile(config, JSON.stringify({ kinds: { [kind]: { make: "none" } } }));
				server = await server.restart(ctx);
				await server.host.root(async (c) => {
					const blocks = await c.get(ThingBlocks, { kind, thing });
					assert.equal(blocks.judged.value.block?.reason, "noMake");
				}, ctx);
				const provider = (await server.host.registry(MachineHosts, ctx)).value.get(GuestMachine.name);
				assert.ok(provider);
				const before: number = starts;
				await assert.rejects(provider.connect(blockedTarget.machine, ctx));
				assert.equal(starts, before, `server Files refuses device policy on ${kind} before any guest command`);
			}
		} finally {
			await server.close(ctx);
		}
	},
);
