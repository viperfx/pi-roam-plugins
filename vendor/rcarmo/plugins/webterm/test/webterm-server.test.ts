import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative } from "node:path";
import { it } from "node:test";
import {
	BACKGROUND_CONTEXT as context,
	contribute,
	defineFacet,
	editor,
	type FolderPath,
	idOf,
	plugin,
	type SessionId,
	until,
	uuidv7,
	Workspace,
} from "@earendil-works/pi-roam/v1";
import { Machine, type MachineId } from "@earendil-works/pi-roam/v1/environments";
import { type ShownPart, ShownThings } from "@earendil-works/pi-roam/v1/harness";
import {
	NodeExecutionEnv,
	type RemoteTerminal,
	type TerminalOptions,
	Things,
	thingServer,
} from "@earendil-works/pi-roam/v1/server";
import {
	type KeptTerminals,
	MachineHosts,
	machineGone,
	machineStatus,
} from "@earendil-works/pi-roam/v1/server/environments";
import {
	owner,
	person,
	TEST_MODEL_PROVIDER,
	TEST_PLACES,
	testHarness,
	testServer,
	within,
} from "@earendil-works/pi-roam/v1/testing";
import { CODEMODE_TOOL_NAME, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-roam/v1/worker";
import { stagePlugin } from "../../../scripts/lib/stage-plugin.ts";
import {
	buildWebtermSpawnEnv,
	EXPORT_HTML_CSP,
	encodeWebtermKeys,
	formatTerminalExport,
	quoteWebtermUploadPaths,
	RetainedByteRing,
	sanitizeWebtermUploadName,
	stripVtToPlainText,
	VtMetadataScanner,
	WebtermService,
} from "../contract.ts";
import { webtermRoute } from "../contract.web.ts";

it("scans OSC 0/7/133/7501 & standalone BEL, bounds retained ring, encodes tmux keys, and exports offline CSP HTML", () => {
	const ring = new RetainedByteRing(16);
	ring.append(new TextEncoder().encode("0123456789"));
	ring.append(new TextEncoder().encode("abcdefghij"));
	assert.equal(ring.byteLength, 16);
	assert.equal(ring.startOffset, 4);
	assert.equal(ring.endOffset, 20);
	assert.equal(new TextDecoder().decode(ring.snapshotFrom(0).bytes), "456789abcdefghij");

	const scanner = new VtMetadataScanner();
	// OSC 0 title terminated by BEL should NOT increment bellCount; standalone \x07 SHOULD!
	const sampleStream = new TextEncoder().encode(
		"\x1b]0;cargo test\x07" +
			"\x1b]7;file://host/home/pi/project\x07" +
			"\x1b]133;A\x07$ " +
			"\x1b]7501;compiling;65\x07" +
			"\x1b_Ga=T,f=100;AAAA\x1b\\" +
			"\x1b[1;32mPASS\x1b[0m\r\n\x07",
	);
	assert.equal(scanner.feed(sampleStream), true);
	assert.equal(scanner.state.title, "cargo test");
	assert.equal(scanner.state.reportedCwd, "/home/pi/project");
	assert.equal(scanner.state.promptCount, 1);
	assert.equal(scanner.state.programStatus, "compiling");
	assert.equal(scanner.state.progressPercent, 65);
	assert.equal(scanner.state.bellCount, 1, "counts standalone BEL but ignores OSC terminator BEL");

	assert.equal(stripVtToPlainText(sampleStream), "$ PASS\n");

	const htmlExport = formatTerminalExport(sampleStream, "html", "Build <script>alert(1)</script>");
	assert.match(htmlExport.content, new RegExp(EXPORT_HTML_CSP.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
	assert.equal(htmlExport.content.includes("<script>"), false, "escapes untrusted title HTML");
	assert.match(htmlExport.content, /font-weight:700/);
	assert.match(htmlExport.content, /PASS/);

	const encodedKeys = encodeWebtermKeys(["C-c", "echo hi", "Enter"]);
	assert.deepEqual(Array.from(encodedKeys), [3, ...Array.from(new TextEncoder().encode("echo hi\r"))]);

	assert.equal(sanitizeWebtermUploadName("../shot 1.png"), ".._shot 1.png");
	assert.equal(quoteWebtermUploadPaths(["/tmp/my file.png"], "posix"), "'/tmp/my file.png'");

	const env = buildWebtermSpawnEnv("dark", "/tmp/ghostty");
	assert.equal(env.PI_IMAGE_PROTOCOL, "kitty");
	assert.equal(env.GHOSTTY_RESOURCES_DIR, "/tmp/ghostty");
	assert.equal(webtermRoute.parse(webtermRoute.format("wt_123"))?.value, "wt_123");
});

const fixture = plugin("rcarmo.webtermfixture");
const RemoteMachine = fixture.thing("remote", {
	implements: Machine,
	ticks: {},
	version: 1,
	make: { atLeast: editor, for: "people" },
});

// Register a real kind and connector with the native keeper, with test-only files and PTYs at the adapter boundary.
function remoteMachines(options?: { beforeOpen?: () => Promise<void>; close?: (id: string) => Promise<void> }) {
	const hosts = new Map<MachineId, { home: FolderPath; pty: boolean }>();
	const connects: MachineId[] = [];
	const opens: {
		machine: MachineId;
		options: TerminalOptions;
		kept: string;
		exit: PromiseWithResolvers<number>;
		input: string[];
		detached: boolean;
	}[] = [];
	const closes: { machine: MachineId; scope: string; id: string }[] = [];
	const facet = defineFacet((host) => {
		thingServer(host, RemoteMachine, {
			implement: ({ thing, self }) => ({ status: machineStatus(self, thing) }),
			deleted: (machine, ctx) => machineGone(machine, ctx),
		});
		contribute(host, fixture.id("connector"), (self) => {
			self.contribute(MachineHosts, {
				kind: RemoteMachine.name,
				connect: async (machine) => {
					connects.push(machine);
					const config = hosts.get(machine);
					assert.ok(config, "no other machine may be reached");
					const terminals: KeptTerminals = {
						open: async (spawn) => {
							await options?.beforeOpen?.();
							const kept = `kept-${opens.length + 1}`;
							const exit = Promise.withResolvers<number>();
							const input: string[] = [];
							const row = { machine, options: spawn, kept, exit, input, detached: false };
							opens.push(row);
							const handle = {
								kept,
								exited: exit.promise,
								write: (bytes: Uint8Array) => {
									input.push(new TextDecoder().decode(bytes));
									spawn.onData?.(new TextEncoder().encode("mocked native PTY\n"), 0);
								},
								resize: () => {},
								detach: () => {
									row.detached = true;
								},
							};
							return handle as unknown as RemoteTerminal;
						},
						attach: async () => {
							throw new Error("unexpected PTY attach");
						},
						list: async () => [],
						close: async (scope, id) => {
							closes.push({ machine, scope, id });
							await options?.close?.(id);
						},
					};
					return {
						host: {
							env: new NodeExecutionEnv({ cwd: config.home }),
							home: config.home,
							hidden: [],
							platform: "posix",
							uploads: join(config.home, "uploads"),
							fetch: () => Promise.reject(new Error("unexpected HTTP request")),
							...(config.pty ? { terminals } : {}),
						},
						close: () => {},
					};
				},
			});
		});
	});
	return { hosts, opens, closes, connects, entry: { name: "rcarmo.webtermfixture", facet } };
}

it("publishes agent-opened Webterms to current and late authorized viewers", async (test) => {
	const stageRoot = await mkdtemp(join(tmpdir(), "rcarmo-webterm-stage-"));
	test.after(() => rm(stageRoot, { recursive: true, force: true }));
	const stagedPlugin = await stagePlugin(stageRoot, "webterm");

	const remotes = remoteMachines();
	const server = await testServer(
		{ plugins: [stageRoot, TEST_MODEL_PROVIDER, TEST_PLACES], facets: [remotes.entry] },
		context,
	);
	try {
		const as = await owner(server, context);
		const admin = await server.client(as, context);
		const pi = await server.host.root(async (call) => (await call.get(Things, {})).pi({}, call), context);
		const create = async (label: string, pty: boolean) => {
			const home = join(stageRoot, label) as FolderPath;
			await mkdir(home);
			const machine = await admin.root(async (call) => {
				const root = await call.get(Workspace, { workspace: pi });
				const { thing } = await root.makeThing!({ kind: RemoteMachine.name, name: label, input: {} }, call);
				return idOf(Machine, { thing, kind: RemoteMachine.name, implements: Machine.name })!;
			}, context);
			remotes.hosts.set(machine, { home, pty });
			return { machine, home };
		};
		const source = await create("conversation-machine", true);
		const other = await create("other-machine", true);
		const noPty = await create("no-pty-machine", false);
		const folder = join(source.home, "session-folder") as FolderPath;
		const selected = join(other.home, "selected-folder ") as FolderPath;
		await Promise.all([mkdir(folder), mkdir(selected)]);
		const location = { machine: source.machine, folder };
		const harness = await testHarness(server, { plugins: [stagedPlugin, TEST_PLACES], location }, context);
		try {
			const { session } = harness;
			const runTools = async (code: string) => {
				harness.respond([
					() => fauxAssistantMessage(fauxToolCall(CODEMODE_TOOL_NAME, { code }), { stopReason: "toolUse" }),
					() => fauxAssistantMessage("Webterm verified."),
				]);
				assert.equal((await harness.ask("Run these Webterm tools", context)).status, "done");
				const result = harness.results().at(-1);
				assert.ok(result && !result.isError, result?.text);
				return result.text;
			};

			await harness.host.root(async (call) => {
				const shown = await call.get(ShownThings, { session });
				const pane = Promise.withResolvers<ShownPart>();
				assert.ok(shown.shownPart);
				const subscription = await shown.shownPart.on(({ value }) => pane.resolve(value), call);
				let deadline: ReturnType<typeof setTimeout> | undefined;
				try {
					const shownResult = await runTools("return await tools.rcarmo__webterm__pane__open({});");
					assert.match(shownResult, /"opened":true/);
					const event = await Promise.race([
						pane.promise,
						new Promise<never>((_, reject) => {
							deadline = setTimeout(() => reject(new Error("Missing Webterm pane open event")), 5000);
						}),
					]);
					assert.deepEqual(event, { part: "rcarmo.webterm.pane", value: "" });
				} finally {
					clearTimeout(deadline);
					await subscription.stop();
				}
			}, context);

			await admin.root(async (call) => {
				const service = await call.get(WebtermService, { session });
				const followed = await service.terminals.watch(call);
				let socket: WebSocket | undefined;
				try {
					assert.deepEqual(followed.value, []);
					assert.deepEqual((await service.listTerminals({ session }, call)).terminals, []);
					const result = await runTools(`
						const opened = await tools.rcarmo__webterm__terminal__open({
							name: "build",
							command: "printf 'WEBTERM_OK\\n'"
						});
						await tools.rcarmo__webterm__terminal__send({ terminal: opened.id, keys: ["echo SECOND_LINE", "Enter"] });
						const listed = await tools.rcarmo__webterm__terminal__list({});
						const cap = await tools.rcarmo__webterm__terminal__capture({ terminal: opened.id, format: "html" });
						return { count: listed.terminals.length, mime: cap.mime };
					`);
					assert.match(result, /"count":1/);
					assert.match(result, /text\/html/);
					const [opened] = await until(service.terminals, (rows) => rows.length === 1, within("agent open", call));
					assert.ok(opened);
					assert.equal(opened.name, "build");
					assert.equal(opened.opener, "agent");
					assert.equal(opened.machine, source.machine);
					assert.equal(opened.cwd, folder);
					assert.deepEqual(remotes.opens[0]?.options.keep, {
						scope: "rcarmo.webterm",
						tag: `${session}:${opened.id}`,
					});

					const uploadDir = join(source.home, "uploads", session);
					const input = remotes.opens[0]!.input;
					const inputBefore = input.length;
					const notes = { name: "review notes.txt", mime: "text/plain", base64: "aGk=" };
					await assert.rejects(
						service.uploadFiles(
							{ session, terminal: opened.id, files: [notes, { ...notes, base64: "invalid!" }] },
							call,
						),
						/Invalid base64/,
					);
					await assert.rejects(readdir(uploadDir), { code: "ENOENT" });
					assert.equal(input.length, inputBefore);
					const saved = await service.uploadFiles({ session, terminal: opened.id, files: [notes] }, call);
					assert.equal(saved.inserted, false);
					assert.equal(saved.pasteAllowed, true);
					const [target] = saved.paths;
					assert.ok(target);
					assert.equal(relative(uploadDir, dirname(target)), "");
					assert.equal(await readFile(target, "utf8"), "hi");
					assert.equal(saved.quotedText, `'${target}'`);
					assert.equal(input.length, inputBefore, "upload RPC must not write directly to the shell");

					// Run the same service a pane pick calls, including a different target with an explicit folder.
					const chosen = await service.openTerminal({ session, machine: other.machine, cwd: selected }, call);
					assert.equal(chosen.machine, other.machine);
					assert.equal(chosen.cwd, selected);
					assert.equal(remotes.opens[1]?.machine, other.machine);
					assert.equal(remotes.opens[1]?.options.cwd, selected);
					await service.closeTerminal({ session, terminal: chosen.id }, call);

					const otherResult = await runTools(`return await tools.rcarmo__webterm__terminal__open({
						machine: ${JSON.stringify(other.machine)},
					});`);
					assert.ok(otherResult.includes(JSON.stringify(other.home)), otherResult);
					const otherAgent = (await service.listTerminals({ session }, call)).terminals.find(
						(row) => row.machine === other.machine,
					);
					assert.ok(otherAgent);
					assert.equal(
						otherAgent.cwd,
						other.home,
						"an explicit different machine never borrows the conversation's cwd",
					);
					assert.equal(remotes.opens[2]?.machine, other.machine);
					assert.equal(remotes.opens[2]?.options.cwd, other.home);
					await service.closeTerminal({ session, terminal: otherAgent.id }, call);
					assert.deepEqual(
						remotes.closes.map(({ scope, machine }) => ({ scope, machine })),
						[
							{ scope: "rcarmo.webterm", machine: other.machine },
							{ scope: "rcarmo.webterm", machine: other.machine },
						],
					);

					await assert.rejects(
						service.openTerminal({ session, machine: noPty.machine }, call),
						/does not provide kept terminals/,
					);
					await assert.rejects(
						service.openTerminal({ session, machine: uuidv7() as MachineId }, call),
						/not available/,
					);
					assert.equal(remotes.opens.length, 3, "a missing machine or PTY must not start another shell");
					assert.deepEqual(remotes.connects, [source.machine, other.machine, noPty.machine]);

					const late = await server.client(
						await person(server, { name: "Late viewer", in: [session], role: "viewer" }, context),
						context,
					);
					const ticket = await late.root(async (lateCall) => {
						const lateService = await lateCall.get(WebtermService, { session });
						const lateState = await lateService.terminals.watch(lateCall);
						try {
							await assert.rejects(
								lateService.openTerminal({ session, machine: other.machine }, lateCall),
								/not available/,
							);
							await assert.rejects(
								lateService.uploadFiles({ session, terminal: opened.id, files: [notes] }, lateCall),
								/not available/,
							);
							assert.deepEqual(await readdir(uploadDir), [basename(target)]);
							assert.equal(remotes.opens.length, 3, "Read does not grant Use");
							assert.deepEqual(
								lateState.value.map((row) => row.id),
								[opened.id],
							);
							return await lateService.mintAttachTicket({ session, terminal: opened.id }, lateCall);
						} finally {
							await lateState.stop();
						}
					}, context);
					assert.equal(ticket.access, "read");
					const attached = new WebSocket(`ws://127.0.0.1:${server.port}${ticket.socketPath}`);
					socket = attached;
					await new Promise<void>((resolve, reject) => {
						const deadline = setTimeout(() => reject(new Error("No ready frame from Webterm")), 10_000);
						attached.addEventListener(
							"close",
							({ code, reason }) => {
								clearTimeout(deadline);
								reject(new Error(`Webterm closed before replay: ${code} ${reason}`));
							},
							{ once: true },
						);
						attached.addEventListener("message", ({ data }) => {
							if (typeof data === "string" && data.startsWith('["ready",')) {
								clearTimeout(deadline);
								resolve();
							}
						});
					});

					const outsider = await server.client(await person(server, { name: "Outsider" }, context), context);
					await assert.rejects(
						outsider.root(async (guestCall) => {
							const uninvited = await guestCall.get(WebtermService, { session });
							const unread = await uninvited.terminals.watch(guestCall);
							await unread.stop();
						}, context),
						/no access to this session/,
					);
					await assert.rejects(
						service.listTerminals({ session: uuidv7() as SessionId }, call),
						/scoped to its session/,
					);

					const paneClosed = await runTools("return await tools.rcarmo__webterm__pane__close({});");
					assert.match(paneClosed, /"closed":true/);
					assert.equal(
						(await service.listTerminals({ session }, call)).terminals.some((row) => row.id === opened.id),
						true,
					);
					assert.equal(attached.readyState, WebSocket.OPEN);
					const closed = await runTools(`return await tools.rcarmo__webterm__terminal__close({
						terminal: ${JSON.stringify(opened.id)}
					});`);
					assert.match(closed, /"closed":true/);
					await until(service.terminals, (rows) => rows.length === 0, within("agent close", call));
				} finally {
					socket?.close();
					await followed.stop();
				}
			}, context);
		} finally {
			await harness.close(context);
		}
	} finally {
		await server.close(context);
	}
});

it("evicts the oldest ended windows per session without closing an unconfirmed exit or a running PTY", async (test) => {
	const stageRoot = await mkdtemp(join(tmpdir(), "rcarmo-webterm-retention-"));
	test.after(() => rm(stageRoot, { recursive: true, force: true }));
	const stagedPlugin = await stagePlugin(stageRoot, "webterm");
	const remotes = remoteMachines();
	const server = await testServer(
		{ plugins: [stageRoot, TEST_MODEL_PROVIDER, TEST_PLACES], facets: [remotes.entry] },
		context,
	);
	test.after(() => server.close(context));
	const admin = await server.client(await owner(server, context), context);
	const pi = await server.host.root(async (call) => (await call.get(Things, {})).pi({}, call), context);
	const machine = await admin.root(async (call) => {
		const root = await call.get(Workspace, { workspace: pi });
		const { thing } = await root.makeThing!({ kind: RemoteMachine.name, name: "fixture machine", input: {} }, call);
		return idOf(Machine, { thing, kind: RemoteMachine.name, implements: Machine.name })!;
	}, context);
	const folder = stageRoot as FolderPath;
	remotes.hosts.set(machine, { home: folder, pty: true });
	const startSession = () =>
		testHarness(server, { plugins: [stagedPlugin, TEST_PLACES], location: { machine, folder } }, context);
	const first = await startSession();
	const second = await startSession();
	try {
		await admin.root(async (call) => {
			const service = await call.get(WebtermService, { session: first.session });
			const other = await call.get(WebtermService, { session: second.session });
			const list = () => service.listTerminals({ session: first.session }, call);
			const open = () => service.openTerminal({ session: first.session, machine }, call);
			const running = await open();
			const elsewhere = await other.openTerminal({ session: second.session, machine }, call);
			remotes.opens[1]!.exit.resolve(0);
			const detached = await open();
			remotes.opens[2]!.exit.reject(new Error("synthetic attachment loss"));
			const oldest = await open();
			const oldestHandle = remotes.opens[3]!;
			oldestHandle.options.onData(new TextEncoder().encode("retained notes\n"), 0);
			oldestHandle.exit.resolve(0);
			const ticket = await service.mintAttachTicket({ session: first.session, terminal: oldest.id }, call);
			assert.equal(
				(await service.readOutput({ session: first.session, terminal: oldest.id }, call)).output,
				"retained notes\n",
			);
			assert.deepEqual(remotes.closes, [], "ordinary exit retains the ring and daemon record at first");

			const attach = await service.mintAttachTicket({ session: first.session, terminal: oldest.id }, call);
			const attached = new WebSocket(`ws://127.0.0.1:${server.port}${attach.socketPath}`);
			test.after(() => attached.close());
			const peerClosed = Promise.withResolvers<CloseEvent>();
			attached.addEventListener("close", (event) => peerClosed.resolve(event), { once: true });
			await new Promise<void>((resolve, reject) => {
				const timer = setTimeout(() => reject(new Error("No ready frame for retained window")), 5000);
				attached.addEventListener("message", ({ data }) => {
					if (typeof data === "string" && data.startsWith('["ready",')) {
						clearTimeout(timer);
						resolve();
					}
				});
			});

			for (let i = 0; i < 12; i += 1) {
				await open();
				remotes.opens.at(-1)!.exit.resolve(0);
			}
			const remaining = (await list()).terminals;
			assert.equal(remaining.filter((row) => row.exitCode !== null).length, 12);
			assert.deepEqual(
				remaining.filter((row) => row.running).map((row) => row.id),
				[running.id],
			);
			assert.equal(
				remaining.some((row) => row.id === detached.id),
				true,
				"uncertain exit remains addressable",
			);
			assert.equal(
				remaining.some((row) => row.id === oldest.id),
				false,
				"confirmed cleanup removes the row",
			);
			assert.equal(remotes.opens[0]!.detached, false);
			assert.equal(remotes.opens[1]!.detached, false);
			assert.equal(remotes.opens[2]!.detached, false);
			assert.equal(oldestHandle.detached, true);
			assert.deepEqual(remotes.closes, [{ machine, scope: "rcarmo.webterm", id: oldestHandle.kept }]);
			assert.deepEqual(
				(await other.listTerminals({ session: second.session }, call)).terminals.map((row) => row.id),
				[elsewhere.id],
			);
			await assert.rejects(service.readOutput({ session: first.session, terminal: oldest.id }, call), /not found/);
			await assert.rejects(
				service.mintAttachTicket({ session: first.session, terminal: oldest.id }, call),
				/not found/,
			);
			const socket = new WebSocket(`ws://127.0.0.1:${server.port}${ticket.socketPath}`);
			const closed = await new Promise<CloseEvent>((resolve, reject) => {
				const timer = setTimeout(() => {
					socket.close();
					reject(new Error("Evicted ticket did not close"));
				}, 5000);
				socket.addEventListener(
					"close",
					(event) => {
						clearTimeout(timer);
						resolve(event);
					},
					{ once: true },
				);
			});
			assert.equal(closed.code, 4003, "eviction invalidates an unused ticket");
			const peerExit = await new Promise<CloseEvent>((resolve, reject) => {
				const timer = setTimeout(() => reject(new Error("Evicted peer did not close")), 5000);
				void peerClosed.promise.then((event) => {
					clearTimeout(timer);
					resolve(event);
				});
			});
			assert.equal(peerExit.code, 1000, "eviction closes an attached peer");
		}, context);
	} finally {
		await second.close(context);
		await first.close(context);
	}
});

it("reserves opens and numbers before connecting and retains a failed close for the exact retry", async (test) => {
	const stageRoot = await mkdtemp(join(tmpdir(), "rcarmo-webterm-limits-"));
	test.after(() => rm(stageRoot, { recursive: true, force: true }));
	const stagedPlugin = await stagePlugin(stageRoot, "webterm");
	const firstOpenGate = Promise.withResolvers<void>();
	const allWaiting = Promise.withResolvers<void>();
	const closing = Promise.withResolvers<void>();
	const failClose = Promise.withResolvers<void>();
	let waits = 0;
	let refuseOpen = true;
	let refuseClose = true;
	const remotes = remoteMachines({
		async beforeOpen() {
			if (refuseOpen) {
				refuseOpen = false;
				throw new Error("Synthetic open refused");
			}
			if (++waits === 12) allWaiting.resolve();
			await firstOpenGate.promise;
		},
		async close() {
			closing.resolve();
			if (refuseClose) {
				await failClose.promise;
				throw new Error("Synthetic close refused");
			}
			throw Object.assign(new Error("Synthetic terminal already absent"), { code: "ENOENT" });
		},
	});
	const server = await testServer(
		{ plugins: [stageRoot, TEST_MODEL_PROVIDER, TEST_PLACES], facets: [remotes.entry] },
		context,
	);
	test.after(() => server.close(context));
	const admin = await server.client(await owner(server, context), context);
	const pi = await server.host.root(async (call) => (await call.get(Things, {})).pi({}, call), context);
	const machine = await admin.root(async (call) => {
		const root = await call.get(Workspace, { workspace: pi });
		const { thing } = await root.makeThing!({ kind: RemoteMachine.name, name: "fixture machine", input: {} }, call);
		return idOf(Machine, { thing, kind: RemoteMachine.name, implements: Machine.name })!;
	}, context);
	const folder = stageRoot as FolderPath;
	remotes.hosts.set(machine, { home: folder, pty: true });
	const harness = await testHarness(
		server,
		{ plugins: [stagedPlugin, TEST_PLACES], location: { machine, folder } },
		context,
	);
	try {
		await admin.root(async (call) => {
			const { session } = harness;
			const service = await call.get(WebtermService, { session });
			const open = () => service.openTerminal({ session, machine }, call);
			await assert.rejects(open(), /Synthetic open refused/);
			const requests = Array.from({ length: 13 }, open);
			const all = Promise.allSettled(requests);
			try {
				let timer: ReturnType<typeof setTimeout> | undefined;
				try {
					await Promise.race([
						allWaiting.promise,
						new Promise<never>((_, reject) => {
							timer = setTimeout(() => reject(new Error("Concurrent opens did not reach the stand-in")), 5000);
						}),
					]);
				} finally {
					clearTimeout(timer);
				}
				assert.equal(remotes.opens.length, 0);
			} finally {
				firstOpenGate.resolve();
			}
			const results = await all;
			const accepted = results.flatMap((result) => (result.status === "fulfilled" ? [result.value] : []));
			assert.equal(accepted.length, 12);
			assert.equal(remotes.opens.length, 12);
			assert.deepEqual(
				accepted.map((row) => row.windowNumber).sort((a, b) => a - b),
				[1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12],
			);
			assert.match(String(results.find((result) => result.status === "rejected")?.reason), /At most 12/);
			const first = accepted.find((row) => row.windowNumber === 1)!;
			const native = remotes.opens.find((row) => row.options.keep?.tag === `${session}:${first.id}`)!;
			const close = () => service.closeTerminal({ session, terminal: first.id }, call);
			const attempt = assert.rejects(close(), /remains listed/);
			await closing.promise;
			assert.equal(native.detached, false);
			assert.ok((await service.listTerminals({ session }, call)).terminals.some((row) => row.id === first.id));
			await assert.rejects(open(), /At most 12/);
			failClose.resolve();
			await attempt;
			assert.equal(native.detached, false);
			refuseClose = false;
			assert.deepEqual(await close(), { closed: true });
			assert.deepEqual(
				remotes.closes.map((entry) => entry.id),
				[native.kept, native.kept],
			);
			assert.ok(native.detached);
			assert.equal((await open()).windowNumber, 1);
		}, context);
	} finally {
		firstOpenGate.resolve();
		failClose.resolve();
		await harness.close(context);
	}
});
