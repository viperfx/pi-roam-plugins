import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { createServer } from "node:https";
import { connect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { it, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { getCACertificates, setDefaultCACertificates } from "node:tls";
import {
	BACKGROUND_CONTEXT as ctx,
	type PiRoamPrincipal,
	type SessionId,
	until,
	type Watchable,
	Workspace,
	withAbortSignal,
} from "@earendil-works/pi-roam/v1";
import { Files } from "@earendil-works/pi-roam/v1/files";
import { callerKey, SessionAccess, Things } from "@earendil-works/pi-roam/v1/server";
import {
	MachineConnections,
	MachineHosts,
	machineAnswer,
	machineAvailable,
	placedLocation,
	reachMachine,
} from "@earendil-works/pi-roam/v1/server/environments";
import { AgentKind } from "@earendil-works/pi-roam/v1/sessions";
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
import { type EndpointId, EndpointKind, PortainerDraft } from "../contract.ts";
import { brokerGrant } from "../machine-broker.server.ts";
import {
	ContainerMachine,
	type ContainerMachineId,
	MachineDraft,
	PORTAINER_MACHINE_RELEASED,
} from "../machine-contract.ts";
import {
	daemonArgs,
	inspectContainer,
	inspectEndpoint,
	MachineConnectionError,
	machineConnectionFailure,
	PI_ENV,
	WORKLOAD_LABEL,
} from "../machine-policy.ts";
import { watchStanding } from "../machine-standing.server.ts";
import { MachineTargets } from "../machine-targets.ts";
import { DockerStdout, dockerChannel } from "../machine-wire.server.ts";

it("presents only recognised saved connection failures as neutral Machine refusals", () => {
	for (const [code, message] of [
		["DEPTH_ZERO_SELF_SIGNED_CERT", "self-signed certificate"],
		["ERR_TLS_CERT_ALTNAME_INVALID", "incorrect certificate name"],
		["ECONNRESET", "Client network socket disconnected before secure TLS connection was established"],
	]) {
		const transport = Object.assign(new Error(message), { code });
		const result = machineConnectionFailure(transport);
		assert.ok(result instanceof MachineConnectionError);
		assert.equal(result.cause, transport);
		assert.match(result.message, /Check Endpoint Settings or choose another source/);
		assert.doesNotMatch(result.message, /TLS|certificate|HTTPS/i);
	}
	const unrelated = Object.assign(new Error("Docker socket reset after a reply"), { code: "ECONNRESET" });
	assert.equal(machineConnectionFailure(unrelated), unrelated);
});

const CONTAINER = "a".repeat(64);
const EXEC = "b".repeat(64);
const IMAGE = `sha256:${"c".repeat(64)}`;
const KEY = "ptr_only_for_this_loopback_fixture_98441273";
const WORKLOAD = "01234567-abcd-ffff-0000-0123456789ab";
const HOME = "/home/fixture";
const DOCUMENT = `${HOME}/fixture.txt`;
const OUTSIDE = "/outside/fixture.txt";
const ENV = 12;
const WHEN = "2026-12-01T04:30:08.001Z";
const ROUTE = `/prefix/api/endpoints/${ENV}/docker`;
const DAEMON_HELLO = {
	protocol: 1,
	version: "fixture",
	os: "linux",
	arch: "aarch64",
	home: HOME,
	tmpdir: "/tmp",
	separator: "/",
	cwd: HOME,
	driveCwds: {},
	pid: 12,
	exe: PI_ENV,
};
const fixtureEndpoint = () => ({
	Id: ENV,
	Type: 1,
	Status: 1,
	ContainerEngine: "docker",
	URL: "tcp://engine.invalid:2376",
	TLSConfig: {
		TLS: true,
		TLSSkipVerify: false,
		TLSCACert: "fixture-ca-path",
		TLSCert: "fixture-cert-path",
		TLSKey: "fixture-key-path",
	},
});
const fixtureContainer = () => ({
	Id: CONTAINER,
	Image: IMAGE,
	Platform: "linux",
	Created: WHEN,
	Mounts: [],
	AppArmorProfile: "",
	ProcessLabel: "",
	State: { Status: "running", Running: true, Paused: false, Restarting: false, Dead: false, StartedAt: WHEN },
	Config: { User: "1000:1000", Labels: { [WORKLOAD_LABEL]: WORKLOAD }, Env: ["PRIVATE=do-not-return"] },
	HostConfig: {
		Privileged: false,
		NetworkMode: "none",
		PublishAllPorts: false,
		PortBindings: {},
		Binds: null,
		VolumesFrom: null,
		Devices: [],
		DeviceRequests: null,
		DeviceCgroupRules: null,
		CapAdd: null,
		CapDrop: ["ALL"],
		SecurityOpt: ["no-new-privileges"],
		PidMode: "",
		IpcMode: "private",
		UsernsMode: "",
		UTSMode: "",
		CgroupnsMode: "private",
		CgroupParent: "",
		Runtime: "runc",
		MaskedPaths: ["/proc/kcore"],
		ReadonlyPaths: ["/proc/sys"],
	},
	NetworkSettings: { Ports: {}, Networks: { none: {} } },
});

it("fails closed on missing identity, unverified transport, root and dangerous Docker profiles", () => {
	assert.equal(inspectEndpoint(fixtureEndpoint(), ENV), "tcp://engine.invalid:2376");
	for (const unsafe of [
		{ Type: 2 },
		{ Type: 4 },
		{ Type: 7 },
		{ URL: "unix:///var/run/docker.sock" },
		{ URL: "http://host:2376" },
		{ TLSConfig: { ...fixtureEndpoint().TLSConfig, TLS: false } },
		{ TLSConfig: { ...fixtureEndpoint().TLSConfig, TLSSkipVerify: true } },
		{ TLSConfig: { ...fixtureEndpoint().TLSConfig, TLSSkipClientVerify: true } },
		{ TLSConfig: { ...fixtureEndpoint().TLSConfig, TLSKey: undefined } },
	])
		assert.throws(() => inspectEndpoint({ ...fixtureEndpoint(), ...unsafe }, ENV));
	const c = fixtureContainer();
	assert.equal(inspectContainer(c, CONTAINER).user, "1000:1000");
	assert.throws(() => inspectContainer(c, CONTAINER.slice(0, 12)));
	for (const override of [
		{ Config: { ...c.Config, User: "root" } },
		{ Config: { ...c.Config, User: "0:1000" } },
		{ Config: { ...c.Config, User: "1000:0" } },
		{ Config: { ...c.Config, Labels: {} } },
		{ Mounts: [{ Source: "/var/run/docker.sock" }] },
		{ Platform: "windows" },
		{ Image: "latest" },
		{ State: { ...c.State, Restarting: true } },
		{ NetworkSettings: { ...c.NetworkSettings, Networks: { bridge: {} } } },
		{ AppArmorProfile: "unconfined" },
	])
		assert.throws(() => inspectContainer({ ...c, ...override }, CONTAINER));
	for (const override of [
		{ Privileged: true },
		{ PidMode: "host" },
		{ IpcMode: "host" },
		{ NetworkMode: "host" },
		{ CgroupnsMode: "host" },
		{ Binds: ["/dev:/dev"] },
		{ PortBindings: { "80/tcp": [{}] } },
		{ CapAdd: ["SYS_ADMIN"] },
		{ CapDrop: [] },
		{ SecurityOpt: ["seccomp=unconfined"] },
		{ Devices: [{ PathOnHost: "/dev/kvm" }] },
	])
		assert.throws(() => inspectContainer({ ...c, HostConfig: { ...c.HostConfig, ...override } }, CONTAINER));
	assert.throws(() => daemonArgs("x; command", "1000:1000"));
	assert.throws(() => daemonArgs("0".repeat(32), "0:0"));
});

function mux(data: Buffer, kind = 1) {
	const header = Buffer.alloc(8);
	header[0] = kind;
	header.writeUInt32BE(data.length, 4);
	return Buffer.concat([header, data]);
}

it("decodes binary mux at every split, drops stderr and refuses malformed or truncated streams", async () => {
	const bytes = Buffer.from([0, 0x80, 0xff, 0xc3, 0x28, 0x0d, 0x0a]);
	const block = Buffer.concat([mux(bytes.subarray(0, 3)), mux(Buffer.from(KEY), 2), mux(bytes.subarray(3))]);
	for (let i = 0; i <= block.length; i++) {
		const pieces: Buffer[] = [];
		await pipeline(Readable.from([block.subarray(0, i), block.subarray(i)]), new DockerStdout(), async (body) => {
			for await (const chunk of body) pieces.push(chunk);
		});
		assert.deepEqual(Buffer.concat(pieces), bytes);
	}
	const goodSink = async (body: AsyncIterable<unknown>) => {
		for await (const _chunk of body) {
		}
	};
	for (const data of [block.subarray(0, -1), block.subarray(0, 3), mux(bytes, 3)])
		await assert.rejects(pipeline(Readable.from([data]), new DockerStdout(), goodSink), /Docker stream/);
});

it("places the worker grant in a private directory, authenticates once, and retires it", async () => {
	const token = "0".repeat(32);
	const life = new AbortController();
	let calls = 0;
	const grant = await brokerGrant(token, life.signal, async (signal) => {
		calls++;
		return dockerChannel(new PassThrough(), signal);
	});
	assert.equal((await stat(dirname(grant.path))).mode & 0o777, 0o700);
	const wrong = connect(grant.path);
	wrong.on("error", () => undefined);
	const closed = once(wrong, "close");
	wrong.write("1".repeat(32));
	await closed;
	await grant.closed;
	assert.equal(calls, 0);
	await assert.rejects(stat(dirname(grant.path)), { code: "ENOENT" });
	const unused = await brokerGrant(token, life.signal, async () => {
		throw new Error("must not start");
	});
	life.abort();
	await unused.closed;
	await assert.rejects(stat(dirname(unused.path)), { code: "ENOENT" });
});

it("retires an admitted stream when its standing watch closes without a callback or delivers retirement", async () => {
	for (const terminal of ["closed", "retired"] as const) {
		type Handle = Awaited<ReturnType<Watchable<boolean>["watch"]>>;
		const closed = Promise.withResolvers<Awaited<Handle["closed"]>>();
		const ready = Promise.withResolvers<void>();
		const retired = Promise.withResolvers<void>();
		let emit: Parameters<Handle["start"]>[0] | undefined;
		let stopped = 0;
		const source: Watchable<boolean> = {
			value: true,
			watch: async () => ({
				value: true,
				closed: closed.promise,
				start(listener) {
					emit = listener;
				},
				async stop() {
					stopped++;
					return { kind: "stopped" };
				},
			}),
		};
		const active = watchStanding(source, ctx, ready.resolve, retired.resolve);
		await ready.promise;
		if (terminal === "closed") closed.resolve({ kind: "ended" });
		else await emit?.({ kind: "value", value: true, ops: [], retired: true }, ctx);
		await retired.promise;
		await active;
		assert.equal(stopped, 1);
	}
});

function frame(kind: number, id: number, value: Record<string, unknown>, payload: Buffer = Buffer.alloc(0)) {
	const json = Buffer.from(JSON.stringify(value));
	const header = Buffer.alloc(13);
	header.writeUInt32BE(9 + json.length + payload.length);
	header[4] = kind;
	header.writeUInt32BE(id, 5);
	header.writeUInt32BE(json.length, 9);
	return Buffer.concat([header, json, payload]);
}

/** Fixed HTTPS fixture only. It does not run Docker or start an exec process. */
async function portainer(t: TestContext, dir: string) {
	const keyPath = join(dir, "key.pem");
	const certPath = join(dir, "cert.pem");
	execFileSync(
		"openssl",
		[
			"req",
			"-x509",
			"-newkey",
			"rsa:2048",
			"-nodes",
			"-keyout",
			keyPath,
			"-out",
			certPath,
			"-days",
			"1",
			"-subj",
			"/CN=127.0.0.1",
			"-addext",
			"subjectAltName=IP:127.0.0.1",
		],
		{ stdio: "ignore" },
	);
	const cert = await readFile(certPath, "utf8");
	const ca = getCACertificates("default");
	setDefaultCACertificates([...ca, cert]);
	const opened = new Set<Socket>();
	const record = {
		creates: 0,
		streams: 0,
		engine: "disposable-engine",
		token: "",
		requests: 0,
		gateway: false,
		dropStart: false,
		attempts: 0,
		outsideInfo: 0,
		holdHello: undefined as (() => Promise<void>) | undefined,
		holdCreate: undefined as ((closed: Promise<unknown>) => Promise<void>) | undefined,
	};
	const server = createServer({ cert, key: await readFile(keyPath) }, async (request, res) => {
		record.requests++;
		if (request.headers["x-api-key"] !== KEY) {
			res.writeHead(401).end();
			return;
		}
		const { method, url } = request;
		const send = (body: unknown, status = 200) =>
			res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(body));
		if (method === "GET") {
			switch (url) {
				case "/prefix/api/status":
					return void send({ InstanceID: "disposable-portainer" });
				case `/prefix/api/endpoints/${ENV}`:
					return void send(fixtureEndpoint());
				case `${ROUTE}/info`:
					return void send({ OSType: "linux", ID: record.engine });
				case `${ROUTE}/containers/${CONTAINER}/json`:
					return void send(fixtureContainer());
				case `${ROUTE}/exec/${EXEC}/json`:
					return void send({
						ID: EXEC,
						ContainerID: CONTAINER,
						Running: false,
						OpenStdin: true,
						OpenStdout: true,
						OpenStderr: true,
						ProcessConfig: {
							tty: false,
							entrypoint: PI_ENV,
							arguments: ["serve", "--token", record.token],
							user: "1000:1000",
							privileged: false,
						},
					});
			}
		} else if (method === "POST" && url === `${ROUTE}/containers/${CONTAINER}/exec`) {
			const bytes: Buffer[] = [];
			for await (const chunk of request) bytes.push(chunk);
			const body = JSON.parse(Buffer.concat(bytes).toString());
			const token = body.Cmd?.[3];
			assert.match(token, /^[a-f0-9]{32}$/);
			assert.deepEqual(body, daemonArgs(token, "1000:1000"));
			record.token = token;
			record.creates++;
			if (record.holdCreate) await record.holdCreate(once(res, "close"));
			if (!res.destroyed) send({ Id: EXEC }, 201);
			return;
		}
		res.writeHead(404).end();
	});
	server.on("upgrade", async (request, socket: Socket, head) => {
		assert.equal(request.headers["x-api-key"], KEY);
		assert.equal(request.method, "POST");
		assert.equal(request.url, `${ROUTE}/exec/${EXEC}/start`);
		assert.equal(request.headers.upgrade, "tcp");
		assert.equal(request.headers.connection, "Upgrade");
		opened.add(socket);
		socket.on("error", () => socket.destroy());
		socket.once("close", () => opened.delete(socket));
		assert.equal(head.length, 0);
		const body: Buffer[] = [];
		for await (const chunk of request) body.push(chunk);
		assert.deepEqual(JSON.parse(Buffer.concat(body).toString()), { Detach: false, Tty: false });
		record.attempts++;
		if (record.dropStart) {
			socket.destroy(); // The full fixed start request arrived. Its outcome is now unknown to the client.
			return;
		}
		if (record.gateway) {
			socket.end(`HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Length: ${KEY.length}\r\n\r\n${KEY}`);
			return;
		}
		let pending = Buffer.alloc(0);
		record.streams++;
		socket.write(
			Buffer.concat([
				Buffer.from(
					"HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: tcp\r\nContent-Type: application/vnd.docker.multiplexed-stream\r\n\r\n",
				),
				mux(Buffer.from("ignored fixture stderr"), 2),
				mux(Buffer.from(`PI-ENV ${record.token}\n`)),
			]),
		);
		function consume() {
			while (pending.length >= 13) {
				const length = 4 + pending.readUInt32BE(0);
				if (pending.length < length) return;
				const id = pending.readUInt32BE(5);
				const size = pending.readUInt32BE(9);
				const args = JSON.parse(pending.subarray(13, 13 + size).toString());
				const kind = pending[4];
				pending = pending.subarray(length);
				if (kind === 6) {
					socket.write(mux(frame(6, 0, {})));
					continue;
				}
				assert.equal(kind, 1);
				switch (args.op) {
					case "hello": {
						const answer = () => {
							if (!socket.destroyed) socket.write(mux(frame(2, id, DAEMON_HELLO)));
						};
						if (record.holdHello) void record.holdHello().then(answer);
						else answer();
						break;
					}
					case "realpath":
					case "lstat": {
						const path = args.path;
						const file = path === DOCUMENT || path === OUTSIDE;
						if (args.op === "lstat" && path === OUTSIDE) record.outsideInfo++;
						assert.ok(
							file ||
								path === HOME ||
								/^\/home\/fixture\/\.local\/share\/pi\/(?:uploads|scratch)(?:\/[a-zA-Z0-9._-]+)?$/.test(path),
						);
						socket.write(
							mux(
								frame(
									2,
									id,
									args.op === "realpath"
										? { path }
										: { kind: file ? "file" : "directory", size: file ? 7 : 0, mtimeSec: 1, mtimeNsec: 0 },
								),
							),
						);
						break;
					}
					case "exec":
						assert.deepEqual(args.argv, ["fixture-command"]);
						assert.equal(args.cwd, HOME);
						socket.write(
							mux(frame(4, id, { kind: "output", stream: "stdout" }, Buffer.from("from the container"))),
						);
						socket.write(mux(frame(2, id, { exitCode: 0 })));
						break;
					default:
						assert.fail("fixture has no other pi-env operations");
				}
			}
		}
		socket.on("data", (chunk: Buffer) => {
			pending = Buffer.concat([pending, chunk]);
			consume();
		});
		consume();
		socket.resume();
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	t.after(async () => {
		for (const stream of opened) stream.destroy();
		await new Promise<void>((resolve) => server.close(() => resolve()));
		setDefaultCACertificates(ca);
	});
	const at = server.address();
	assert.ok(at && typeof at !== "string");
	return { url: `https://127.0.0.1:${at.port}/prefix/api`, record, opened };
}

async function waitForEmpty(sockets: ReadonlySet<Socket>) {
	for (let i = 0; i < 100 && sockets.size > 0; i++) await delay(50);
	assert.equal(sockets.size, 0);
}

it(
	"uses native Machine admission and pi-env; a saved source edit closes both live channels",
	{ timeout: 60000 },
	async (t) => {
		const dir = await mkdtemp(join(tmpdir(), "pm-test-"));
		t.after(() => rm(dir, { recursive: true, force: true }));
		const fixture = await portainer(t, dir);
		const root = join(dir, "stage");
		const plugin = await stagePlugin(root, "portainer");
		assert.equal(PORTAINER_MACHINE_RELEASED, true, "exercise the unmodified shipped Machine registration");
		const server = await testServer({ plugins: [root, TEST_MODEL_PROVIDER] }, ctx);
		try {
			const h = await testHarness(server, { plugins: [plugin, builtInPlugin("environments")] }, ctx);
			try {
				const by = await owner(server, ctx);
				const things = await thingsStore(server.host, ctx);
				const viewer = await person(server, { name: "Fixture viewer", in: [h.workspace], role: "viewer" }, ctx);
				const run = <T>(principal: PiRoamPrincipal, call: Parameters<typeof server.host.root<T>>[0]) =>
					server.host.root(call, ctx, { principal });
				const source = await run(by, async (c) => {
					const stage = await c.get(PortainerDraft, {});
					const space = await c.get(Workspace, { workspace: h.workspace });
					const { keyHandle } = await stage.stageKey({ secret: KEY }, c);
					const { thing } = await space.makeThing!(
						{
							kind: EndpointKind.name,
							name: "Fixture source",
							input: { baseUrl: fixture.url, keyHandle, readOnly: false, allowDestructive: true },
						},
						c,
					);
					return thing as EndpointId;
				});
				const review = (principal: PiRoamPrincipal, container: string = CONTAINER) =>
					run(principal, async (c) =>
						(await c.get(MachineDraft, { workspace: h.workspace })).review(
							{ source, environment: ENV, container, verifiedHttp1: true },
							c,
						),
					);
				const agent = { kind: "worker", session: h.session } as const;
				await assert.rejects(review(viewer));
				await assert.rejects(review(agent));
				await assert.rejects(review(by, CONTAINER.slice(0, 12)));
				assert.equal(fixture.record.requests, 0);
				const checked = await review(by);
				assert.deepEqual(Object.keys(checked).sort(), [
					"engine",
					"image",
					"instance",
					"review",
					"user",
					"workload",
				]);
				assert.equal(checked.workload, WORKLOAD);
				assert.equal(fixture.record.creates, 0);
				const make = (principal: PiRoamPrincipal, review: string) =>
					run(principal, async (c) => {
						const space = await c.get(Workspace, { workspace: h.workspace });
						return (
							await space.makeThing!(
								{ kind: ContainerMachine.name, name: "Fixture machine", input: { review } },
								c,
							)
						).thing as ContainerMachineId;
					});
				await assert.rejects(make(viewer, checked.review));
				const machine = await make(by, checked.review);
				await assert.rejects(make(by, checked.review));
				assert.equal(fixture.record.creates, 0);
				const location = { machine, folder: HOME };
				const ms = withAbortSignal(AbortSignal.timeout(7000), ctx);
				const envs = (await h.host.registry(MachineEnvs, ms)).value.get(ContainerMachine.name);
				assert.ok(envs);
				const targets = { machine, workspace: h.workspace, binding: crypto.randomUUID() };
				for (const principal of [
					viewer,
					by,
					{ kind: "server" },
					{ kind: "worker", session: "wrong" as SessionId },
				] as const) {
					await assert.rejects(
						run(principal, async (c) => (await c.get(MachineTargets, targets)).open("0".repeat(32), c)),
					);
				}
				await assert.rejects(envs.env(machine, things.pi, location, ctx));
				await assert.rejects(
					envs.env(machine, h.workspace, { ...location, machine: "different" as ContainerMachineId }, ctx),
				);
				assert.equal(fixture.record.streams, 0);
				await run({ kind: "server" }, async (c) => {
					const store = await c.get(Things, {});
					assert.equal(
						machineAvailable(viewer, await machineAnswer(store, h.workspace, machine, viewer, c)),
						false,
					);
					assert.equal(machineAvailable(by, await machineAnswer(store, h.workspace, machine, by, c)), true);
				});
				const hosts = (await server.host.registry(MachineHosts, ms)).value.get(ContainerMachine.name);
				assert.ok(hosts);
				fixture.record.engine = "wrong-engine";
				await assert.rejects(hosts.connect(machine, ctx));
				assert.equal(fixture.record.creates, 0);
				fixture.record.engine = "disposable-engine";
				fixture.record.gateway = true;
				await assert.rejects(
					hosts.connect(machine, ctx),
					(e: Error) => e.message.includes("HTTP 502") && !e.message.includes(KEY),
				);
				fixture.record.gateway = false;
				assert.equal(fixture.record.creates, 1, "no retry or fallback after an upgrade failure");
				assert.equal(fixture.record.attempts, 1);
				fixture.record.dropStart = true;
				await assert.rejects(hosts.connect(machine, ctx));
				fixture.record.dropStart = false;
				assert.equal(fixture.record.creates, 2, "ambiguous exec start does not replay create");
				assert.equal(fixture.record.attempts, 2, "ambiguous exec start has no second start or fallback");
				assert.equal(fixture.record.streams, 0);
				const keep = (await server.host.registry(MachineConnections, ms)).value;
				const configureOnly = await person(
					server,
					{ name: "Fixture Configure only", in: [h.workspace], role: "editor" },
					ctx,
				);
				const personRole = {
					workspace: h.workspace,
					thing: machine,
					party: { kind: "person", person: configureOnly.person },
					source: { kind: "manual" },
					by: { kind: "person", person: by.person },
				} as const;
				await things.setRole({ ...personRole, role: "viewer" }, ctx);
				const move = (user: typeof by) =>
					run(user, async (c) => {
						const access = await c.get(SessionAccess, { session: h.session, callerKey: callerKey(user) });
						const answer = await until(access.answer, (value) => value !== undefined, c);
						assert.ok(answer);
						const state = await c.get(AgentKind.contract, { workspace: h.workspace, thing: answer.agentThing });
						assert.ok(state.moveLocation, "the person can Configure this session");
						return state.moveLocation({ location }, c);
					});
				await assert.rejects(move(configureOnly), /noUse|does not let|not available|Use/);
				assert.equal(fixture.record.streams, 0);
				assert.deepEqual(await move(by), location);
				await run(by, async (c) => {
					const files = await c.get(Files, { workspace: h.workspace, machine });
					assert.equal((await until(files.access, () => true, c)).kind, "use");
					assert.equal((await files.info({ path: OUTSIDE }, c)).kind, "file");
				});
				await run(configureOnly, async (c) => {
					const files = await c.get(Files, { workspace: h.workspace, machine });
					const access = await until(
						files.access,
						(value) => value.kind === "read" && value.folders.includes(HOME),
						c,
					);
					assert.equal(access.kind, "read");
					assert.equal((await files.info({ path: DOCUMENT }, c)).kind, "file");
					await assert.rejects(files.info({ path: OUTSIDE }, c), /outside this place's folders/);
					await assert.rejects(files.makeFolder({ path: `${HOME}/new` }, c));
				});
				await things.setRole({ ...personRole, role: "none" }, ctx);
				await assert.rejects(
					run(configureOnly, async (c) =>
						(await c.get(Files, { workspace: h.workspace, machine })).info({ path: DOCUMENT }, c),
					),
				);
				assert.equal(fixture.record.streams, 1, "one shared native Files channel; denied access opens none");
				assert.equal(fixture.record.outsideInfo, 1, "only Use can inspect the out-of-place entry");
				const native = await run({ kind: "server" }, async (c) => {
					assert.equal((await placedLocation(h.workspace, location, c)).folder, HOME);
					return reachMachine(await c.get(Things, {}), keep, h.workspace, machine, c);
				});
				assert.ok(native);
				assert.equal(native.home, HOME);
				assert.equal(native.terminals, undefined);
				await assert.rejects(native.fetch("http://fixture.invalid"));
				await h.held(machine, () => true, ctx);
				const helloEntered = Promise.withResolvers<void>();
				const sendHello = Promise.withResolvers<void>();
				fixture.record.holdHello = () => {
					helloEntered.resolve();
					return sendHello.promise;
				};
				const cancelled = new AbortController();
				const caller = envs.env(machine, h.workspace, location, withAbortSignal(cancelled.signal, ctx));
				const callerRefused = assert.rejects(caller);
				const harness = await h.harness(ctx);
				const next = harness.env(location, ctx);
				await helloEntered.promise;
				cancelled.abort();
				await callerRefused;
				fixture.record.holdHello = undefined;
				sendHello.resolve();
				const worker = await next;
				assert.ok(worker);
				let output = "";
				assert.ok(
					(
						await worker.exec(
							["fixture-command"],
							{
								onOutput: (s) => {
									output += s;
								},
							},
							ctx,
						)
					).ok,
				);
				assert.equal(output, "from the container");
				assert.equal(fixture.record.streams, 2);
				const permission = {
					workspace: h.workspace,
					thing: machine,
					party: { kind: "agent", session: h.session },
					source: { kind: "manual" },
					by: { kind: "person", person: by.person },
				} as const;
				await things.setRole({ ...permission, role: "none" }, ctx);
				await assert.rejects(envs.env(machine, h.workspace, location, ctx));
				for (let i = 0; i < 50 && fixture.opened.size !== 1; i++) await delay(30);
				assert.equal(fixture.opened.size, 1);
				assert.equal((await worker.fileInfo(HOME, ctx)).ok, false);
				assert.equal((await native.env.fileInfo(HOME, ctx)).ok, true);
				await things.setRole({ ...permission, role: "editor" }, ctx);
				const fresh = await envs.env(machine, h.workspace, location, ctx);
				assert.equal((await fresh.fileInfo(HOME, ctx)).ok, true);
				assert.equal((await worker.fileInfo(HOME, ctx)).ok, false);
				await run(by, async (c) => {
					const endpoint = await c.get(EndpointKind.contract, { workspace: h.workspace, thing: source });
					await endpoint.setSafety!({ allowDestructive: false }, c);
					await endpoint.setSafety!({ allowDestructive: true }, c);
				});
				await waitForEmpty(fixture.opened);
				assert.equal((await fresh.fileInfo(HOME, ctx)).ok, false);
				assert.equal((await native.env.fileInfo(HOME, ctx)).ok, false);
				await assert.rejects(hosts.connect(machine, ctx));
				assert.equal(fixture.record.creates, 5);

				const second = await make(by, (await review(by)).review);
				const entered = Promise.withResolvers<void>();
				const closed = Promise.withResolvers<void>();
				fixture.record.holdCreate = async (socket) => {
					entered.resolve();
					await socket;
					closed.resolve();
				};
				const start = assert.rejects(hosts.connect(second, ctx));
				await entered.promise;
				await run(by, async (c) => {
					const above = await c.get(Workspace, { workspace: things.pi });
					await above.moveThing!({ thing: second, from: h.workspace }, c);
				});
				// The effective standing change cancels a held HTTP POST before its usual request deadline.
				await Promise.race([
					closed.promise,
					delay(2500, undefined, { ref: false }).then(() => assert.fail("held create did not abort")),
				]);
				await start;
				fixture.record.holdCreate = undefined;
				await assert.rejects(hosts.connect(second, ctx));
				assert.equal(fixture.record.streams, 3);
			} finally {
				await h.close(ctx);
			}
		} finally {
			await server.close(ctx);
		}
	},
);
