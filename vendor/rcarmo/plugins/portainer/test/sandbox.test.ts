import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:https";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Duplex } from "node:stream";
import { it, mock, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { getCACertificates, setDefaultCACertificates } from "node:tls";
import {
	type Ctx,
	BACKGROUND_CONTEXT as ctx,
	type PiRoamPrincipal,
	until,
	Workspace,
	withAbortSignal,
} from "@earendil-works/pi-roam/v1";
import { callerKey, Things } from "@earendil-works/pi-roam/v1/server";
import { Secrets } from "@earendil-works/pi-roam/v1/server/secrets";
import {
	builtInPlugin,
	owner,
	person,
	TEST_MODEL_PROVIDER,
	testHarness,
	testServer,
	thingsStore,
} from "@earendil-works/pi-roam/v1/testing";
import { stagePlugin } from "../../../scripts/lib/stage-plugin.ts";
import { createSavedConnectionGate } from "../../../shared/saved-connection/guard.server.ts";
import { type EndpointId, EndpointKind, EndpointKindV1, PortainerDraft, type SecretHandle } from "../contract.ts";
import {
	ContainerMachine,
	type ContainerMachineId,
	MachineDiscovery,
	MachineDraft,
	SandboxBootstrap,
	SandboxDraft,
} from "../machine-contract.ts";
import { assessEndpoint, describeEndpointIssue, inspectContainer, WORKLOAD_LABEL } from "../machine-policy.ts";
import { MachineRemoval, MachineRemovalReports } from "../machine-removal.ts";
import { MachineTargets } from "../machine-targets.ts";
import { rollbackCreatedMachine } from "../sandbox-client.server.ts";
import { PI_ENV_LICENSE, PI_ENV_NOTICES } from "../sandbox-daemon-notices.ts";
import {
	BOOTSTRAP_TMPFS,
	DOCKER_CONFIRM,
	imageProblems,
	MACHINE_OWNER_LABEL,
	matchesCreatedMachine,
	planSandbox,
	SANDBOX_PRESETS,
	type SandboxRequest,
	sandboxCompose,
	sandboxCreateBody,
	sandboxOwnerHash,
	validateSandboxRequest,
} from "../sandbox-policy.ts";
import { inspectStockHost, pullStockImage } from "../sandbox-pull.server.ts";
import { RemovalProbe, stageRemovalGate } from "./fixtures/machine-removal-probe.ts";
import { stageMachineStoreProbe } from "./fixtures/machine-store-stage.ts";
import { SandboxStoreProbe } from "./fixtures/sandbox-store-probe.ts";
import { archivePin, packageWith } from "./fixtures/stock-archive.ts";
import { BASE, baseImage, daemonFixture, RESOLVED, STOCK } from "./fixtures/stock-image.ts";

const KEY = "ptr_only_for_this_loopback_fixture_98441273";
const ENV = 12;
const IMAGE = "sandbox:test";
const IMAGE_ID = `sha256:${"c".repeat(64)}`;
const WHEN = "2026-12-01T04:30:08.001Z";
const ROUTE = `/prefix/api/endpoints/${ENV}/docker`;

const request = (patch: Partial<SandboxRequest> = {}): SandboxRequest => ({
	environment: ENV,
	image: IMAGE,
	preset: "medium",
	network: "none",
	storage: "tmpfs",
	docker: false,
	user: "1000:1000",
	...patch,
});
const plan = (patch: Partial<SandboxRequest> = {}) =>
	planSandbox(request(patch), {
		workload: "01234567-abcd-ffff-0000-0123456789ab",
		ownerHash: sandboxOwnerHash("source-thing", "workspace-thing"),
	});

type CreateBody = {
	Image: string;
	Entrypoint?: string[];
	WorkingDir?: string;
	Healthcheck?: { Test: string[] };
	User: string;
	Env: string[];
	Cmd: string[];
	Labels: Record<string, string>;
	HostConfig: Record<string, unknown>;
};

// Docker's --tmpfs mounts are represented in HostConfig.Tmpfs only. Privileged Docker
// returns null masked/read-only paths and can report unconfined AppArmor/SELinux labels.
function dockerInspect(body: CreateBody, id: string, running: boolean, started = running) {
	const host = structuredClone(body.HostConfig);
	const privileged = host.Privileged === true;
	return {
		Id: id,
		Image: body.Image,
		Platform: "linux",
		Created: WHEN,
		Mounts: [] as Array<Record<string, unknown>>,
		AppArmorProfile: privileged ? "unconfined" : "docker-default",
		ProcessLabel: privileged ? "system_u:system_r:spc_t:s0" : "",
		State: {
			Status: running ? "running" : started ? "exited" : "created",
			Running: running,
			Paused: false,
			Restarting: false,
			Dead: false,
			StartedAt: WHEN,
		},
		Config: {
			User: body.User,
			Labels: { ...body.Labels },
			Env: body.Env,
			Cmd: body.Cmd,
			Entrypoint: body.Entrypoint?.[0] === "" ? null : body.Entrypoint,
			Healthcheck: body.Healthcheck,
			WorkingDir: body.WorkingDir,
		},
		HostConfig: {
			Binds: null,
			VolumesFrom: null,
			Devices: [],
			DeviceRequests: null,
			DeviceCgroupRules: null,
			GroupAdd: null,
			Links: null,
			SecurityOpt: privileged ? ["label=disable"] : null,
			CapAdd: null,
			CapDrop: null,
			CgroupParent: "",
			MaskedPaths: privileged ? null : ["/proc/kcore", "/proc/keys"],
			ReadonlyPaths: privileged ? null : ["/proc/sys", "/proc/sysrq-trigger"],
			...host,
		} as Record<string, unknown>,
		NetworkSettings: { Ports: {}, Networks: { [host.NetworkMode as string]: {} } },
	};
}

const inspected = (p: ReturnType<typeof plan>, id = "a".repeat(64)) =>
	dockerInspect(sandboxCreateBody(p, IMAGE_ID) as CreateBody, id, true);

it("normalises Docker and OCI architecture names without accepting mismatches", () => {
	assert.deepEqual(imageProblems({ Id: IMAGE_ID, Os: "linux", Architecture: "amd64" }, "x86_64"), []);
	assert.deepEqual(imageProblems({ Id: IMAGE_ID, Os: "linux", Architecture: "arm64" }, "aarch64"), []);
	assert.match(imageProblems({ Id: IMAGE_ID, Os: "linux", Architecture: "arm64" }, "x86_64").join(), /Pull or build/);
});

it("refuses image volumes that would create unreviewed anonymous mounts", () => {
	const image = { Id: IMAGE_ID, Os: "linux", Architecture: "amd64", Config: { Volumes: { "/var/lib/docker": {} } } };
	const docker = { docker: true, dockerConfirm: DOCKER_CONFIRM } as const;
	assert.deepEqual(imageProblems(image, "x86_64", plan(docker).profile.tmpfs), []);
	assert.match(
		imageProblems(image, "x86_64", plan({ ...docker, storage: "layer" }).profile.tmpfs).join(),
		/Docker VOLUME/,
	);
	assert.match(imageProblems(image, "x86_64", plan().profile.tmpfs).join(), /Docker VOLUME/);
	assert.match(
		imageProblems({ ...image, Config: { Volumes: { "/outside": {} } } }, "x86_64", plan(docker).profile.tmpfs).join(),
		/Docker VOLUME/,
	);
});

it("plans safe defaults: non-root, no network, capped CPU/RAM/PIDs/storage/logs, no socket or mounts", () => {
	const p = plan();
	const body = sandboxCreateBody(p, IMAGE_ID) as {
		User: string;
		Env: string[];
		Labels: Record<string, string>;
		HostConfig: Record<string, unknown>;
	};
	const host = body.HostConfig;
	assert.equal(body.User, "1000:1000");
	assert.equal(host.NetworkMode, "none");
	assert.equal(host.Privileged, false);
	assert.deepEqual(host.CapDrop, ["ALL"]);
	assert.deepEqual(host.SecurityOpt, ["no-new-privileges"]);
	assert.equal(host.ReadonlyRootfs, true);
	assert.equal(host.Memory, SANDBOX_PRESETS.medium.memory);
	assert.equal(host.MemorySwap, SANDBOX_PRESETS.medium.memory, "swap capped at RAM, no extra swap");
	assert.equal(host.NanoCpus, 2e9);
	assert.equal(host.PidsLimit, SANDBOX_PRESETS.medium.pids);
	assert.deepEqual(host.LogConfig, { Type: "json-file", Config: { "max-size": "10m", "max-file": "3" } });
	assert.equal(host.Binds, undefined);
	assert.equal(host.Devices, undefined);
	assert.equal(host.PortBindings && Object.keys(host.PortBindings as object).length, 0);
	const tmpfs = host.Tmpfs as Record<string, string>;
	assert.match(tmpfs["/home/sandbox"]!, /size=1073741824/);
	assert.match(tmpfs["/tmp"]!, /noexec/);
	assert.equal(body.Labels[MACHINE_OWNER_LABEL], p.ownerHash);
	assert.equal(
		Object.keys(body.Labels).some((label) => label.startsWith("dev.pi-roam.sandbox")),
		false,
	);
	assert.equal(body.Labels[WORKLOAD_LABEL], p.workload);
	assert.ok(!JSON.stringify(body).includes("docker.sock"));
	assert.ok(!JSON.stringify(body).includes(KEY));
	assert.deepEqual(body.Env, ["HOME=/home/sandbox"]);
	// Desired verifies against applied.
	assert.equal(inspectContainer(inspected(p), "a".repeat(64), p.profile).workload, p.workload);
	const compose = sandboxCompose(p, IMAGE_ID);
	assert.match(compose, /network_mode: none/);
	assert.match(compose, /memory: 4294967296/);
	assert.match(compose, /pids: 1024/);
	assert.ok(!compose.includes("privileged"));
	assert.ok(!compose.includes(KEY));
});

it("refuses root, unconfirmed Docker support and invalid image references", () => {
	assert.throws(() => validateSandboxRequest(request({ user: "0:0" })), /non-root/);
	assert.throws(() => validateSandboxRequest(request({ user: "root" })), /non-root/);
	assert.throws(() => validateSandboxRequest(request({ docker: true })), /privileged/);
	assert.throws(() => validateSandboxRequest(request({ docker: true, dockerConfirm: "yes" })), /privileged/);
	assert.throws(() => validateSandboxRequest(request({ dockerConfirm: DOCKER_CONFIRM })), /Docker support is off/);
	assert.throws(() => validateSandboxRequest(request({ image: "bad image; rm -rf" })), /image reference/);
	const docker = plan({ docker: true, dockerConfirm: DOCKER_CONFIRM, network: "egress", storage: "layer" });
	const body = sandboxCreateBody(docker, IMAGE_ID) as { HostConfig: Record<string, unknown> };
	assert.equal(body.HostConfig.Privileged, true);
	assert.equal(body.HostConfig.NetworkMode, "bridge");
	assert.deepEqual(body.HostConfig.StorageOpt, { size: `${SANDBOX_PRESETS.medium.diskBytes}` });
	assert.ok(docker.warnings.some((warning) => warning.includes("negates container isolation")));
	assert.ok(docker.warnings.some((warning) => warning.includes("Egress is on")));
	assert.equal(inspectContainer(inspected(docker), "a".repeat(64), docker.profile).user, "1000:1000");
	assert.match(sandboxCompose(docker, IMAGE_ID), /privileged: true/);
});

it("accepts only Docker's generated SELinux option for an explicitly privileged sandbox", () => {
	const id = "a".repeat(64);
	for (const storage of ["tmpfs", "layer"] as const) {
		const p = plan({ docker: true, dockerConfirm: DOCKER_CONFIRM, storage });
		const inspectedContainer = inspected(p, id);
		assert.deepEqual(inspectedContainer.HostConfig.SecurityOpt, ["label=disable"]);
		assert.equal(inspectContainer(inspectedContainer, id, p.profile).user, p.request.user);
		for (const opts of [["label=disable", "seccomp=unconfined"], ["seccomp=unconfined"]]) {
			inspectedContainer.HostConfig.SecurityOpt = opts;
			assert.throws(
				() => inspectContainer(inspectedContainer, id, p.profile),
				/outside the isolated execution profile/,
			);
		}
	}
	const p = plan();
	const sandbox = inspected(p, id);
	sandbox.HostConfig.SecurityOpt = ["label=disable"];
	assert.throws(() => inspectContainer(sandbox, id, p.profile), /outside the isolated execution profile/);
});

it("verifies Docker tmpfs caps and flags exactly and uses the same options in Compose", () => {
	const id = "a".repeat(64);
	for (const p of [plan({ user: "1200:1300" }), plan({ docker: true, dockerConfirm: DOCKER_CONFIRM })]) {
		const inspect = inspected(p, id);
		assert.equal(inspectContainer(inspect, id, p.profile).user, p.request.user);
		const opts = inspect.HostConfig.Tmpfs as Record<string, string>;
		for (const [path, value] of Object.entries(opts))
			assert.ok(sandboxCompose(p, IMAGE_ID).includes(`- ${path}:${value}\n`));
		assert.match(opts["/home/sandbox"]!, /rw,exec,nosuid,nodev,size=1073741824,uid=\d+,gid=\d+,mode=700/);
		assert.match(opts["/tmp"]!, /rw,noexec,nosuid,nodev,size=536870912/);
		for (const [from, to] of [
			["size=1073741824", "size=2147483648"],
			["exec", "noexec"],
			["nosuid", "suid"],
			["nodev", "dev"],
			["uid=", "gid="],
			["mode=700", "mode=777"],
		]) {
			const drift = inspected(p, id);
			const changed = drift.HostConfig.Tmpfs as Record<string, string>;
			changed["/home/sandbox"] = changed["/home/sandbox"]!.replace(from!, to!);
			assert.throws(() => inspectContainer(drift, id, p.profile), /outside the isolated execution profile/);
		}
	}
	const p = plan({ docker: true, dockerConfirm: DOCKER_CONFIRM });
	const docker = inspected(p, id);
	delete docker.HostConfig.MaskedPaths;
	delete docker.HostConfig.ReadonlyPaths;
	assert.equal(inspectContainer(docker, id, p.profile).user, p.request.user);
	docker.HostConfig.Binds = ["/:/host"];
	assert.throws(() => inspectContainer(docker, id, p.profile), /outside the isolated execution profile/);
	const unprivileged = inspected(plan(), id);
	unprivileged.HostConfig.MaskedPaths = null;
	unprivileged.HostConfig.ReadonlyPaths = [];
	assert.throws(() => inspectContainer(unprivileged, id, plan().profile), /outside the isolated execution profile/);
});

it("fails closed when the applied container drifts from the reviewed plan", () => {
	const p = plan();
	const drift = (patch: (doc: ReturnType<typeof inspected>) => void) => {
		const doc = inspected(p);
		patch(doc);
		assert.throws(() => inspectContainer(doc, "a".repeat(64), p.profile), /outside the isolated execution profile/);
	};
	drift((doc) => {
		doc.HostConfig.Memory = SANDBOX_PRESETS.medium.memory / 2;
	});
	drift((doc) => {
		doc.HostConfig.NanoCpus = 0;
	});
	drift((doc) => {
		doc.HostConfig.PidsLimit = -1;
	});
	drift((doc) => {
		doc.HostConfig.Privileged = true;
	});
	drift((doc) => {
		doc.HostConfig.NetworkMode = "bridge";
	});
	drift((doc) => {
		doc.HostConfig.Binds = ["/var/run/docker.sock:/var/run/docker.sock"];
	});
	drift((doc) => {
		doc.HostConfig.Binds = ["/:/host"];
	});
	drift((doc) => {
		doc.HostConfig.ReadonlyRootfs = false;
	});
	drift((doc) => {
		doc.Config.Labels[MACHINE_OWNER_LABEL] = "0".repeat(16);
	});
	drift((doc) => {
		doc.Mounts = [{ Type: "bind", Source: "/etc", Destination: "/home/sandbox", RW: true }];
	});
	drift((doc) => {
		(doc.HostConfig.LogConfig as { Config: Record<string, string> }).Config["max-size"] = "1g";
	});
	// A foreign container is never deletable, even with copied labels or the same name.
	const record = { container: "a".repeat(64), workload: p.workload, ownerHash: p.ownerHash };
	assert.equal(matchesCreatedMachine(inspected(p), record), true);
	assert.equal(matchesCreatedMachine(inspected(p, "b".repeat(64)), record), false);
	const copied = inspected(p);
	copied.Config.Labels[MACHINE_OWNER_LABEL] = "f".repeat(16);
	assert.equal(matchesCreatedMachine(copied, record), false);
});

it("explains unsupported Docker deployments without changing host requirements", () => {
	const endpoint = (patch: Record<string, unknown>) => ({
		Id: ENV,
		Type: 1,
		Status: 1,
		ContainerEngine: "docker",
		URL: "tcp://engine.invalid:2376",
		TLSConfig: { TLS: true, TLSSkipVerify: false, TLSCACert: "ca", TLSCert: "cert", TLSKey: "key" },
		...patch,
	});
	assert.deepEqual(assessEndpoint(endpoint({}), ENV), { issues: [], backend: "tcp://engine.invalid:2376" });
	const withoutInstructions = /TLS|HTTPS|certificat|verify|verification/i;
	for (const [patch, code, words] of [
		[{ Type: 2 }, "agent", /Portainer Agent/],
		[{ Type: 4 }, "edgeAgent", /Edge Agent/],
		[{ Status: 0 }, "offline", /offline/],
		[{ URL: "unix:///var/run/docker.sock" }, "address", /supported direct address/],
		[
			{ TLSConfig: { TLS: true, TLSSkipVerify: true, TLSCACert: "ca", TLSCert: "c", TLSKey: "k" } },
			"connectionPolicy",
			/connection requirements/,
		],
	] as const) {
		assert.deepEqual(assessEndpoint(endpoint(patch), ENV), { issues: [code] });
		assert.match(describeEndpointIssue(code), words);
		assert.doesNotMatch(describeEndpointIssue(code), withoutInstructions);
	}
});

/** Stateful fake Portainer/Docker. It does not run Docker or start a process. */
async function fakePortainer(t: TestContext, dir: string) {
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
	const containers = new Map<string, { name: string; body: CreateBody; running: boolean; started: boolean }>();
	const execs = new Map<
		string,
		{
			container: string;
			exit: number | null;
			body: {
				Cmd: string[];
				User: string;
				WorkingDir?: string;
				AttachStdin: boolean;
				AttachStdout: boolean;
				AttachStderr: boolean;
				Tty: boolean;
				Privileged: boolean;
			};
		}
	>();
	const record = {
		containers,
		creates: 0,
		deletes: 0,
		requests: 0,
		endpointType: 1,
		endpointStatus: 1,
		skipDockerVerification: false,
		instance: "fixture-portainer",
		engine: "fixture-engine",
		backend: "tcp://engine.invalid:2376",
		containerInspects: 0,
		containerInspectIssue: null as null | "proxy-404" | "unavailable",
		role: 1,
		beforeAdmin: undefined as (() => Promise<void>) | undefined,
		beforeCreate: undefined as (() => Promise<void>) | undefined,
		stopCalls: 0,
		beforeStop: undefined as (() => Promise<void>) | undefined,
		deleteCalls: 0,
		deleteUrls: [] as URL[],
		listReads: 0,
		listStatus: 200,
		beforeOverviewList: undefined as (() => Promise<void>) | undefined,
		volumes: {} as Record<string, object>,
		listMalformed: false,
		createLosesId: false,
		stopFails: false,
		deleteFails: false,
		deleteProxy404: false,
		imageMissing: false,
		architecture: "x86_64",
		stock: {
			pulls: [] as URL[],
			registryReads: 0,
			npmReads: 0,
			archive: undefined as Buffer | undefined,
			consoledBeforeDownload: false,
			wrongDownload: false,
			failDownload: false,
			onDownload: undefined as (() => Promise<void>) | undefined,
			console: [] as { user: string; cwd?: string; stdin: boolean; payload?: Buffer }[],
			base: baseImage() as object,
			pullResponse: '{"status":"Status: Downloaded newer image for alpine@fixture"}\n',
			afterPull: undefined as (() => void) | undefined,
			setupFails: null as null | "interrupt" | "tools" | "readback",
			restarted: false,
			inheritedEntrypoint: false,
		},
		afterDiscoveryRead: undefined as (() => void) | undefined,
		imageRows: [] as unknown[],
		imageReads: 0,
		containerRows: [] as unknown[],
		containerDiscoveryReads: 0,
		startFails: false,
		startCalls: 0,
		probeFails: false,
		driftMemory: false,
	};
	const server = createServer({ cert, key: await readFile(keyPath) }, async (request, res) => {
		record.requests++;
		if (record.stock.archive && request.method === "GET" && request.url === "/prefix/api/fixture-npm") {
			assert.equal(request.headers["x-api-key"], undefined);
			record.stock.npmReads++;
			assert.ok(
				[...containers.values()].some((entry) => entry.running),
				"download is during container setup",
			);
			await record.stock.onDownload?.();
			if (record.stock.failDownload) return void res.writeHead(503).end();
			return void res
				.writeHead(200)
				.end(record.stock.wrongDownload ? Buffer.from("modified archive") : record.stock.archive);
		}
		if (record.stock.archive && request.method === "GET" && request.url === "/prefix/api/fixture-registry") {
			assert.equal(request.headers["x-api-key"], undefined);
			record.stock.registryReads++;
			return void res.writeHead(200).end(JSON.stringify(RESOLVED));
		}
		if (request.headers["x-api-key"] !== KEY) return void res.writeHead(401).end();
		const send = (body: unknown, status = 200) =>
			res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(body));
		const url = new URL(request.url ?? "/", "https://fixture.invalid");
		const path = url.pathname;
		const chunks: Buffer[] = [];
		for await (const chunk of request) chunks.push(chunk as Buffer);
		const bytes = Buffer.concat(chunks);
		if (request.method === "POST" && path === `${ROUTE}/images/create`) {
			if (request.headers["x-registry-auth"] || bytes.length) return void send({}, 400);
			record.stock.pulls.push(url);
			record.stock.afterPull?.();
			return void res.writeHead(200, { "Content-Type": "application/json" }).end(record.stock.pullResponse);
		}
		if (
			request.method === "GET" &&
			(path === `${ROUTE}/images/${RESOLVED.pinned}/json` || path === `${ROUTE}/images/${BASE}/json`)
		)
			return void send(record.stock.base);
		const body = bytes.length ? JSON.parse(bytes.toString()) : undefined;
		if (request.method === "GET" && path === "/prefix/api/users/me") {
			await record.beforeAdmin?.();
			return void send({ Id: 1, Role: record.role });
		}
		if (request.method === "GET" && path === "/prefix/api/status") return void send({ InstanceID: record.instance });
		const endpoint = {
			Id: ENV,
			Name: "Fixture Docker",
			Type: record.endpointType,
			Status: record.endpointStatus,
			ContainerEngine: "docker",
			URL: record.backend,
			TLSConfig: {
				TLS: true,
				TLSSkipVerify: record.skipDockerVerification,
				TLSCACert: "ca",
				TLSCert: "cert",
				TLSKey: "key",
			},
		};
		if (request.method === "GET" && path === `/prefix/api/endpoints/${ENV}`) return void send(endpoint);
		if (request.method === "GET" && path === "/prefix/api/endpoints") {
			if (!url.search) {
				await record.beforeOverviewList?.();
				return void send(
					record.listStatus === 200 ? [endpoint] : { message: `Rejected ${KEY}` },
					record.listStatus,
				);
			}
			if (url.searchParams.get("excludeSnapshots") !== "true" || url.searchParams.get("limit") !== "61")
				return void send({}, 400);
			return void send([
				endpoint,
				{ ...endpoint, Id: 13, Name: "Remote agent", Type: 2, URL: "tcp://secret.invalid:9001" },
			]);
		}
		if (request.method === "GET" && path === `${ROUTE}/info`)
			return void send({
				OSType: "linux",
				ID: record.engine,
				Architecture: record.architecture,
				Driver: "overlay2",
				NCPU: 8,
			});
		if (
			request.method === "GET" &&
			(path === `${ROUTE}/images/${IMAGE}/json` || path === `${ROUTE}/images/${IMAGE_ID}/json`)
		) {
			if (record.imageMissing) return void send({ message: "no such image" }, 404);
			return void send({
				Id: IMAGE_ID,
				Os: "linux",
				Architecture: "amd64",
				Config: { User: "1000:1000", Volumes: record.volumes },
			});
		}
		if (request.method === "GET" && path === `${ROUTE}/images/json`) {
			record.imageReads++;
			record.afterDiscoveryRead?.();
			return void send(record.imageRows);
		}
		if (request.method === "GET" && path === `${ROUTE}/containers/json` && url.searchParams.get("all") === "0") {
			record.containerDiscoveryReads++;
			return void send(record.containerRows);
		}

		if (request.method === "POST" && path === `${ROUTE}/containers/create`) {
			await record.beforeCreate?.();
			const name = url.searchParams.get("name") ?? "";
			if ([...containers.values()].some((entry) => entry.name === name))
				return void send({ message: "name in use" }, 409);
			const id = createHash("sha256").update(`${name}:${record.creates}`).digest("hex");
			record.creates++;
			containers.set(id, { name, body, running: false, started: false });
			return void send(record.createLosesId ? {} : { Id: id }, 201);
		}
		const containerMatch = path.match(new RegExp(`^${ROUTE}/containers/([a-f0-9]{64})/(json|start|stop|exec)$`));
		if (containerMatch) {
			const [, id, action] = containerMatch as unknown as [string, string, string];
			if (request.method === "GET" && action === "json") {
				record.containerInspects++;
				if (record.containerInspectIssue === "proxy-404")
					return void send({ message: "environment not found" }, 404);
				if (record.containerInspectIssue === "unavailable") return void send({}, 503);
			}
			if (request.method === "POST" && action === "stop") record.stopCalls++;
			const entry = containers.get(id);
			if (!entry || record.engine !== "fixture-engine")
				return void send({ message: `No such container: ${id}` }, 404);
			if (request.method === "GET" && action === "json") {
				const inspected = dockerInspect(entry.body, id, entry.running, entry.started);
				if (record.stock.inheritedEntrypoint) inspected.Config.Entrypoint = ["/bin/false"];
				if (record.stock.restarted) inspected.State.StartedAt = "2026-12-01T04:30:09.001Z";
				if (record.driftMemory) inspected.HostConfig.Memory = (inspected.HostConfig.Memory as number) / 2;
				return void send(inspected);
			}
			if (request.method === "POST" && action === "start") {
				record.startCalls++;
				if (record.startFails) return void send({ message: "cannot start" }, 500);
				entry.running = true;
				entry.started = true;
				return void res.writeHead(204).end();
			}
			if (request.method === "POST" && action === "stop") {
				await record.beforeStop?.();
				if (record.stopFails) return void send({ message: "cannot stop" }, 500);
				containers.get(id)!.running = false;
				return void res.writeHead(204).end();
			}
			if (request.method === "POST" && action === "exec") {
				const exec = createHash("sha256").update(randomUUID()).digest("hex");
				const probe = (body.Cmd as string[])[1] === "paths";
				execs.set(exec, {
					container: id,
					exit: body.Cmd[0] === "/bin/sh" ? null : probe && record.probeFails ? 1 : 0,
					body,
				});
				return void send({ Id: exec }, 201);
			}
		}
		const execMatch = path.match(new RegExp(`^${ROUTE}/exec/([a-f0-9]{64})/(json|start)$`));
		if (execMatch) {
			const [, id, action] = execMatch as unknown as [string, string, string];
			const exec = execs.get(id);
			if (!exec) return void send({ message: "no such exec" }, 404);
			if (request.method === "POST" && action === "start") return void res.writeHead(200).end("{}");
			if (request.method === "GET" && action === "json")
				return void send({
					ID: id,
					ContainerID: exec.container,
					Running: false,
					ExitCode: exec.exit,
					OpenStdin: exec.body.AttachStdin,
					OpenStdout: exec.body.AttachStdout,
					OpenStderr: exec.body.AttachStderr,
					ProcessConfig: {
						entrypoint: exec.body.Cmd[0],
						arguments: exec.body.Cmd.slice(1),
						user: exec.body.User,
						tty: exec.body.Tty,
						privileged: exec.body.Privileged,
					},
				});
		}
		if (request.method === "DELETE") {
			record.deleteCalls++;
			record.deleteUrls.push(url);
			if (record.deleteFails) return void send({ message: "cannot delete" }, 500);
			if (record.deleteProxy404) return void send({ message: "proxy route not found" }, 404);
			const id = path.slice(`${ROUTE}/containers/`.length);
			if (!containers.delete(id)) return void send({ message: "no such container" }, 404);
			record.deletes++;
			return void res.writeHead(204).end();
		}
		if (request.method === "GET" && path === `${ROUTE}/containers/json`) {
			record.listReads++;
			if (record.role !== 1) return void send([]); // Portainer may hide otherwise matching containers.
			if (record.listStatus !== 200) return void send({}, record.listStatus);
			if (record.listMalformed) return void send([{}]);
			const { label } = JSON.parse(url.searchParams.get("filters") ?? "{}");
			const matches = [...containers.entries()]
				.map(([Id, entry]) => ({ Id, Labels: entry.body.Labels }))
				.filter(({ Labels }) =>
					(label as string[]).every((filter) => {
						const [key, value] = filter.split("=");
						return Labels[key!] === value;
					}),
				);
			return void send(matches);
		}
		return void res.writeHead(404).end();
	});
	server.on("upgrade", (request, socket) => {
		const match = request.url?.match(/\/exec\/([a-f0-9]{64})\/start$/);
		const exec = match?.[1] ? execs.get(match[1]) : undefined;
		if (!exec || request.headers["x-api-key"] !== KEY || exec.body.Cmd[0] !== "/bin/sh") {
			socket.destroy();
			return;
		}
		const log = {
			user: exec.body.User,
			cwd: exec.body.WorkingDir,
			stdin: exec.body.AttachStdin,
		} as (typeof record.stock.console)[number];
		record.stock.console.push(log);
		if (record.stock.npmReads === 0) record.stock.consoledBeforeDownload = true;
		socket.write(
			"HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: tcp\r\nContent-Type: application/vnd.docker.multiplexed-stream\r\n\r\n",
		);
		const reply = (bytes: Buffer) => {
			const header = Buffer.alloc(8);
			header[0] = 1;
			header.writeUInt32BE(bytes.length, 4);
			socket.end(bytes.length ? Buffer.concat([header, bytes]) : undefined);
		};
		if (exec.body.AttachStdin) {
			const chunks: Buffer[] = [];
			let size = 0;
			const needed = Number(exec.body.Cmd.at(-1));
			socket.on("data", (part: Buffer) => {
				chunks.push(part);
				size += part.length;
				if (record.stock.setupFails === "interrupt") return socket.destroy();
				if (size >= needed) {
					log.payload = Buffer.concat(chunks);
					exec.exit = record.stock.setupFails === "tools" ? 127 : 0;
					reply(Buffer.alloc(0));
				}
			});
		} else {
			exec.exit = 0;
			reply(
				exec.body.User === "0:0"
					? Buffer.concat([
							Buffer.from("0:0:755\n0:0:555\n0:0:444\n0:0:444\n"),
							record.stock.setupFails === "readback" ? Buffer.from("modified") : daemonFixture(),
							Buffer.from(PI_ENV_LICENSE + PI_ENV_NOTICES),
						])
					: Buffer.alloc(0),
			);
		}
	});

	const opened = new Set<Duplex>();
	server.on("connection", (socket) => {
		opened.add(socket);
		socket.once("close", () => opened.delete(socket));
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	t.after(async () => {
		for (const socket of opened) socket.destroy();
		await new Promise<void>((resolve) => server.close(() => resolve()));
		setDefaultCACertificates(ca);
	});
	const at = server.address();
	assert.ok(at && typeof at !== "string");
	return { url: `https://127.0.0.1:${at.port}/prefix/api`, record };
}

it("does not stop or delete on a missing or unverifiable rollback target", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "pm-sandbox-absence-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const fixture = await fakePortainer(t, dir);
	const p = plan();
	const record = {
		container: "a".repeat(64),
		workload: p.workload,
		ownerHash: p.ownerHash,
		host: { instance: fixture.record.instance, engine: fixture.record.engine, backend: fixture.record.backend },
	};
	const auth = { baseUrl: fixture.url, apiKey: KEY, allowInsecureTls: false, readOnly: false, allowDestructive: true };
	const attempt = () => rollbackCreatedMachine(auth, ENV, record, AbortSignal.timeout(10_000));
	await assert.rejects(attempt(), /could not be verified/);
	fixture.record.engine = "different-engine";
	await assert.rejects(attempt(), /Docker Engine changed/);
	assert.equal(fixture.record.stopCalls, 0);
	assert.equal(fixture.record.deleteCalls, 0);
});

it("pulls only the reviewed digest and refuses a late dispatch without making a container", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "pm-stock-pull-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const fixture = await fakePortainer(t, dir);
	const record = fixture.record;
	const auth = { baseUrl: fixture.url, apiKey: KEY, allowInsecureTls: false, readOnly: false, allowDestructive: true };
	const boundary = AbortSignal.timeout(10_000);
	const host = await inspectStockHost(auth, ENV, boundary);
	const pull = () => pullStockImage(auth, ENV, host, STOCK, RESOLVED, boundary, async () => {});
	assert.deepEqual(await pull(), { imageId: BASE, unsetEnvironment: [] });
	assert.deepEqual(Object.fromEntries(record.stock.pulls[0]!.searchParams), {
		fromImage: RESOLVED.pinned,
		platform: "linux/amd64",
	});
	for (const Config of [{ OnBuild: ["RUN invalid"] }, { Volumes: { "/unsafe": {} } }]) {
		record.stock.base = { ...baseImage(), Config };
		await assert.rejects(pull(), /ONBUILD instructions or volumes/);
	}
	record.stock.base = baseImage();
	record.stock.afterPull = () => {
		record.architecture = "aarch64";
	};
	await assert.rejects(pull(), /changed during the pull/);
	record.stock.afterPull = undefined;
	record.architecture = "x86_64";
	record.stock.pullResponse += '{"errorDetail":{"message":"never surface upstream diagnostics"}}\n';
	await assert.rejects(pull(), /could not pull the pinned image/);
	const pushes = record.stock.pulls.length;
	const gate = createSavedConnectionGate<string, string>(
		(a, b) => a === b,
		() => new Error("changed source"),
	);
	const entered = Promise.withResolvers<void>();
	const resume = Promise.withResolvers<void>();
	let live = true;
	const attempted = gate.run(
		"source",
		boundary,
		async () => "saved",
		async () => "saved",
		(_saved, guard) =>
			pullStockImage(
				{
					...auth,
					dispatch: (start, approve) => {
						void gate.edit("source", guard.signal, () => resume.promise);
						const waiting = guard.dispatch(start, approve);
						entered.resolve();
						return waiting;
					},
				},
				ENV,
				host,
				STOCK,
				RESOLVED,
				guard.signal,
				async () => {
					if (!live) throw new Error("Edit revoked");
				},
			),
	);
	const rejected = assert.rejects(attempted, /Edit revoked/);
	await entered.promise;
	live = false;
	resume.resolve();
	await rejected;
	assert.equal(record.stock.pulls.length, pushes);
	assert.equal(record.creates, 0);
	assert.equal(record.deleteCalls, 0);
});

it(
	"bounds guided discovery to a person's editable source and Make workspace and pins the listed host",
	{ timeout: 60_000 },
	async (t) => {
		const dir = await mkdtemp(join(tmpdir(), "pm-sandbox-discover-"));
		t.after(() => rm(dir, { recursive: true, force: true }));
		const fixture = await fakePortainer(t, dir);
		const root = join(dir, "stage");
		const plugin = await stagePlugin(root, "portainer");
		const server = await testServer({ plugins: [root, TEST_MODEL_PROVIDER] }, ctx);
		try {
			const options = { plugins: [plugin, builtInPlugin("environments")] };
			const h = await testHarness(server, options, ctx);
			try {
				const other = await testHarness(server, options, ctx);
				try {
					const by = await owner(server, ctx);
					const viewer = await person(server, { name: "Fixture viewer", in: [h.workspace], role: "viewer" }, ctx);
					const run = <T>(principal: PiRoamPrincipal, call: Parameters<typeof server.host.root<T>>[0]) =>
						server.host.root(call, ctx, { principal });
					const source = await run(by, async (c) => {
						const draft = await c.get(PortainerDraft, {});
						const space = await c.get(Workspace, { workspace: h.workspace });
						const { keyHandle } = await draft.stageKey({ secret: KEY }, c);
						return (
							await space.makeThing!(
								{
									kind: EndpointKind.name,
									name: "Fixture source",
									input: { baseUrl: fixture.url, keyHandle, readOnly: false, allowDestructive: true },
								},
								c,
							)
						).thing as EndpointId;
					});
					const hosts = (principal: PiRoamPrincipal, workspace = h.workspace) =>
						run(principal, async (c) => (await c.get(MachineDiscovery, { workspace })).hosts({ source }, c));
					let choice = "a".repeat(64);
					let enginePin = "b".repeat(64);
					const bind = () =>
						run(by, async (c) =>
							(await c.get(MachineDiscovery, { workspace: h.workspace })).bind(
								{ source, environment: ENV, choice },
								c,
							),
						);
					const targets = (
						mode: "sandbox" | "enrol",
						environment = ENV,
						principal: PiRoamPrincipal = by,
						workspace = h.workspace,
					) =>
						run(principal, async (c) =>
							(await c.get(MachineDiscovery, { workspace })).targets(
								{ source, environment, mode, choice, enginePin },
								c,
							),
						);
					const worker = { kind: "worker", session: other.session } as const;
					await assert.rejects(hosts(worker));
					await assert.rejects(hosts(viewer));
					await assert.rejects(hosts(by, other.workspace));
					const blockedSource = await run(
						by,
						async (c) =>
							(
								await (
									await c.get(Workspace, { workspace: h.workspace })
								).makeThing!(
									{
										kind: EndpointKind.name,
										name: "Blocked fixture source",
										input: {
											baseUrl: fixture.url,
											readOnly: true,
											allowDestructive: false,
											allowInsecureTls: true,
										},
									},
									c,
								)
							).thing as EndpointId,
					);
					const eligibility = (principal: PiRoamPrincipal, workspace = h.workspace, selected = blockedSource) =>
						run(principal, async (c) =>
							(await c.get(MachineDiscovery, { workspace })).eligibility({ source: selected }, c),
						);
					await assert.rejects(eligibility(worker));
					await assert.rejects(eligibility(viewer));
					await assert.rejects(eligibility(by, other.workspace));
					assert.deepEqual((await eligibility(by)).problems, [
						"machineSourceConnection",
						"machineSourceReadOnly",
						"machineSourceDestructive",
						"machineSourceTls",
					]);
					await run(by, async (c) => {
						const picker = await c.get(MachineDiscovery, { workspace: h.workspace });
						await assert.rejects(picker.hosts({ source: blockedSource }, c), /ineligible/);
						const saved = await c.get(EndpointKind.contract, { workspace: h.workspace, thing: blockedSource });
						const { keyHandle } = await (await c.get(PortainerDraft, {})).stageKey({ secret: KEY }, c);
						await saved.setConnection!({ keyHandle, allowInsecureTls: false }, c);
						await saved.setSafety!({ readOnly: false, allowDestructive: true }, c);
					});
					assert.deepEqual(await eligibility(by), { problems: [] });
					assert.equal(fixture.record.requests, 0, "eligibility never contacts Portainer");
					await run(by, async (c) => {
						const picker = await c.get(MachineDiscovery, { workspace: h.workspace });
						assert.equal((await picker.hosts({ source: blockedSource }, c)).items[0]?.id, ENV);
					});
					const readsAfterRecovery = fixture.record.requests;
					await assert.rejects(targets("enrol", ENV, viewer));
					await assert.rejects(targets("enrol", ENV, by, other.workspace));
					const checkStock = (principal: PiRoamPrincipal, workspace = h.workspace, image = STOCK.reference) =>
						run(principal, async (c) =>
							(await c.get(SandboxBootstrap, { workspace })).plan(
								{
									form: "a".repeat(32),
									sequence: 1,
									request: { ...request({ image }), source, discovery: enginePin, verifiedHttp1: true },
								},
								c,
							),
						);
					await assert.rejects(checkStock(worker));
					await assert.rejects(checkStock(viewer));
					await assert.rejects(checkStock(by, other.workspace));
					await assert.rejects(checkStock(by, h.workspace, "private.invalid/base:test"), /recognised Docker Hub/);

					assert.equal(fixture.record.requests, readsAfterRecovery);
					const listed = await hosts(by);
					const selected = listed.items[0];
					assert.ok(selected?.choice);
					assert.equal(selected.id, ENV);
					assert.equal(selected.name, "Fixture Docker");
					assert.match(selected.choice, /^[a-f0-9]{64}$/);
					choice = selected.choice;
					assert.match(listed.items[1]?.issue ?? "", /Portainer Agent/);
					assert.doesNotMatch(JSON.stringify(listed), /secret\.invalid|engine\.invalid|TLS|HTTPS|certificat/i);
					fixture.record.skipDockerVerification = true;
					const policyRefusal = (await hosts(by)).items[0];
					assert.equal(policyRefusal?.choice, undefined);
					assert.match(policyRefusal?.issue ?? "", /connection requirements/);
					assert.doesNotMatch(policyRefusal?.issue ?? "", /TLS|HTTPS|certificat|verification/i);
					fixture.record.skipDockerVerification = false;
					fixture.record.endpointStatus = 0;
					const offline = (await hosts(by)).items[0];
					assert.equal(offline?.choice, undefined);
					assert.match(offline?.issue ?? "", /offline/);
					fixture.record.endpointStatus = 1;
					await assert.rejects(targets("sandbox", ENV + 99));
					const beforeDrift = fixture.record.imageReads;
					fixture.record.backend = "tcp://replacement.invalid:2376";
					await assert.rejects(targets("sandbox"), /host changed.*Refresh Docker hosts/);
					assert.equal(fixture.record.imageReads, beforeDrift, "do not list images on a retargeted environment");
					fixture.record.backend = "tcp://engine.invalid:2376";
					await run(by, async (c) => {
						const saved = await c.get(EndpointKind.contract, { workspace: h.workspace, thing: source });
						await saved.setSafety!({ readOnly: true }, c);
						await saved.setSafety!({ readOnly: false }, c);
					});
					await assert.rejects(targets("sandbox"), /source or Docker host changed/);
					assert.equal(
						fixture.record.imageReads,
						beforeDrift,
						"an old choice cannot cross saved source revisions",
					);
					choice = (await hosts(by)).items[0]!.choice!;
					assert.notEqual(choice, selected.choice);
					enginePin = (await bind()).pin;
					fixture.record.imageRows = [
						{ Id: IMAGE_ID, RepoTags: ["fixtures/base:stable", "<none>:<none>"], Config: { Env: [KEY] } },
						{ Id: "sha256:truncated", RepoTags: ["not-selectable:latest"] },
					];
					const images = await targets("sandbox");
					assert.deepEqual(images.items, [{ id: IMAGE_ID, name: "fixtures/base:stable" }]);
					assert.match(images.pin, /^[a-f0-9]{64}$/);
					fixture.record.imageRows = Array.from({ length: 61 }, (_, n) => ({
						Id: `sha256:${n.toString(16).padStart(64, "0")}`,
						RepoTags: [`fixture:${n}`],
					}));
					const capped = await targets("sandbox");
					assert.equal(capped.items.length, 60);
					assert.equal(capped.limited, true);
					const prepared = {
						Id: "a".repeat(64),
						State: "running",
						Names: ["/prepared"],
						Labels: { [WORKLOAD_LABEL]: plan().workload, secret: KEY },
						NetworkSettings: { Networks: { none: {} } },
						Mounts: [],
					};
					fixture.record.containerRows = [
						prepared,
						{ ...prepared, Id: "b".repeat(64), State: "exited" },
						{ ...prepared, Id: "c".repeat(64), Labels: {} },
						{
							...prepared,
							Id: "d".repeat(64),
							Labels: { ...prepared.Labels, "com.docker.swarm.service.name": "worker" },
						},
						{ ...prepared, Id: "e".repeat(64), Mounts: [{ Type: "bind" }] },
					];
					assert.deepEqual((await targets("enrol")).items, [{ id: prepared.Id, name: "prepared" }]);
					const review = () =>
						run(by, async (c) =>
							(await c.get(SandboxDraft, { workspace: h.workspace })).review(
								{ ...request({ image: IMAGE_ID }), source, verifiedHttp1: true, discovery: images.pin },
								c,
							),
						);
					assert.ok((await review()).review);
					fixture.record.engine = "other-engine";
					await assert.rejects(review(), /changed/);
					const beforeReplacementInventory = fixture.record.containerDiscoveryReads;
					await assert.rejects(targets("enrol"), /Docker Engine changed.*Refresh Docker hosts/);
					assert.equal(
						fixture.record.containerDiscoveryReads,
						beforeReplacementInventory,
						"an Engine replacement at the same backend URL is refused before listing",
					);
					const refreshedChoice = (await hosts(by)).items[0]!.choice!;
					assert.equal(refreshedChoice, choice, "only the underlying Engine changed");
					enginePin = (await bind()).pin;
					assert.notEqual(enginePin, images.pin);
					assert.deepEqual((await targets("enrol")).items, [{ id: prepared.Id, name: "prepared" }]);
					fixture.record.engine = "fixture-engine";
					enginePin = (await bind()).pin;
					fixture.record.afterDiscoveryRead = () => {
						fixture.record.engine = "other-engine";
					};
					await assert.rejects(targets("sandbox"), /host changed/);
					assert.equal(fixture.record.creates + fixture.record.stopCalls + fixture.record.deleteCalls, 0);
				} finally {
					await other.close(ctx);
				}
			} finally {
				await h.close(ctx);
			}
		} finally {
			await server.close(ctx);
		}
	},
);

it(
	"journals and bootstraps the final restricted sandbox only after native Make, and recovers failed installs",
	{ timeout: 90000 },
	async (t) => {
		const dir = await mkdtemp(join(tmpdir(), "pm-stock-make-"));
		t.after(() => rm(dir, { recursive: true, force: true }));
		const fixture = await fakePortainer(t, dir);
		const record = fixture.record;
		record.stock.archive = packageWith(daemonFixture());
		const approved = archivePin(record.stock.archive, daemonFixture());
		const root = join(dir, "stage");
		const plugin = await stagePlugin(root, "portainer");
		await stageMachineStoreProbe(plugin);
		// Substitute only public upstream fixtures in the staged plugin, never the live archive or registry.
		const replace = async (name: string, match: string | RegExp, replacement: string) => {
			const path = join(plugin, name);
			const before = await readFile(path, "utf8");
			const after = before.replace(match, replacement);
			assert.notEqual(before === after, true, name);
			await writeFile(path, after);
		};
		await replace(
			"sandbox-release.ts",
			/export const PI_ENV_ARCHIVE = [^;]+;/,
			`export const PI_ENV_ARCHIVE = ${JSON.stringify(`${fixture.url}/fixture-npm`)};`,
		);
		await replace("sandbox-release.ts", /sha512-[A-Za-z0-9+/=]+/, approved.integrity);
		await replace("sandbox-release.server.ts", /amd64: "sha256:[a-f0-9]+"/, `amd64: "${approved.hashes.amd64}"`);
		await replace(
			"sandbox-registry.server.ts",
			/export async function resolveStockImage[\s\S]+$/,
			`export async function resolveStockImage(_stock, arch, signal) {
		if (arch !== "amd64") throw new Error("fixture architecture drift");
		return json(await get({ method: "GET", url: ${JSON.stringify(`${fixture.url}/fixture-registry`)}, headers: {}, allowInsecureTls: false, timeoutMs: 2000, signal }, 4096));
	}`,
		);
		const server = await testServer({ plugins: [root, TEST_MODEL_PROVIDER] }, ctx);
		try {
			const h = await testHarness(server, { plugins: [plugin, builtInPlugin("environments")] }, ctx);
			try {
				const by = await owner(server, ctx);
				const viewer = await person(server, { name: "Stock viewer", in: [h.workspace], role: "viewer" }, ctx);
				const run = <T>(principal: PiRoamPrincipal, call: Parameters<typeof server.host.root<T>>[0]) =>
					server.host.root(call, ctx, { principal });
				const source = await run(by, async (c) => {
					const draft = await c.get(PortainerDraft, {});
					const { keyHandle } = await draft.stageKey({ secret: KEY }, c);
					const space = await c.get(Workspace, { workspace: h.workspace });
					return (
						await space.makeThing!(
							{
								kind: EndpointKind.name,
								name: "Stock fixture source",
								input: { baseUrl: fixture.url, keyHandle, readOnly: false, allowDestructive: true },
							},
							c,
						)
					).thing as EndpointId;
				});
				let hostPin: string | undefined;
				let sequence = 3;
				const planStock = (form = "a".repeat(32), step = ++sequence, patch: Partial<SandboxRequest> = {}) =>
					run(by, async (c) => {
						if (!hostPin) {
							const picker = await c.get(MachineDiscovery, { workspace: h.workspace });
							const item = (await picker.hosts({ source }, c)).items[0]!;
							hostPin = (await picker.bind({ source, environment: ENV, choice: item.choice! }, c)).pin;
						}
						return (await c.get(SandboxBootstrap, { workspace: h.workspace })).plan(
							{
								form,
								sequence: step,
								request: {
									...request({ image: STOCK.reference, ...patch }),
									source,
									discovery: hostPin,
									verifiedHttp1: true,
								},
							},
							c,
						);
					});
				const make = ({ review }: { review: string }, principal = by) =>
					run(principal, async (c) =>
						(await c.get(Workspace, { workspace: h.workspace })).makeThing!(
							{ kind: ContainerMachine.name, name: "Stock Machine", input: { review } },
							c,
						),
					);
				const progress = ({ review }: { review: string }, principal = by) =>
					run(principal, async (c) =>
						(await c.get(SandboxBootstrap, { workspace: h.workspace })).progress({ review }, c),
					);
				const earlier = await planStock("a".repeat(32), 1);
				const otherTab = await planStock("b".repeat(32), 1, { network: "egress", storage: "layer" });
				const reviewed = await planStock("a".repeat(32), 2);
				await assert.rejects(planStock("a".repeat(32), 1), /changed/);
				await assert.rejects(make({ review: earlier.review }), /authority is missing/);
				assert.match(reviewed.warnings.join(" "), /tmpfs home on|read-only root/);
				assert.match(otherTab.warnings.join(" "), /default bridge/);
				assert.match(otherTab.warnings.join(" "), /writable container layer/);
				assert.equal(
					record.stock.pulls.length + record.creates + record.stock.npmReads + record.stock.registryReads,
					0,
				);
				await assert.rejects(make(reviewed, viewer));
				assert.equal(record.stock.pulls.length + record.creates + record.stock.npmReads, 0);
				const downloading = Promise.withResolvers<void>();
				const resume = Promise.withResolvers<void>();
				record.stock.onDownload = () => {
					downloading.resolve();
					return resume.promise;
				};
				const made = make(reviewed);
				try {
					await Promise.race([downloading.promise, made]);
					assert.deepEqual(await progress(reviewed), { phase: "downloading" });
					assert.deepEqual(await progress(reviewed, viewer), { phase: "waiting" });
					assert.equal(record.stock.console.length, 0);
					assert.equal(record.stock.registryReads, 1);
					assert.equal(record.stock.pulls[0]?.searchParams.get("fromImage"), RESOLVED.pinned);
					assert.equal(record.creates, 1);
					const [, entry] = [...record.containers][0]!;
					assert.equal(entry.body.Image, BASE);
					assert.equal("dev.pi-roam.sandbox.expires" in entry.body.Labels, false);
					const journal = await server.host.root(
						async (c) => (await c.get(SandboxStoreProbe, {})).setup({}, c),
						ctx,
					);
					assert.equal((journal as [string, { phase: string; container?: string }][])?.[0]?.[1]?.phase, "created");
					assert.equal(
						(journal as [string, { phase: string; container?: string }][])?.[0]?.[1]?.container,
						[...record.containers.keys()][0],
					);
					assert.deepEqual(entry.body.Entrypoint, [""]);
					assert.deepEqual(entry.body.Healthcheck, { Test: ["NONE"] });
					assert.equal(entry.body.HostConfig.ReadonlyRootfs, true);
					assert.equal(entry.body.HostConfig.NetworkMode, "none");
					assert.equal(
						(entry.body.HostConfig.Tmpfs as Record<string, string>)["/usr/local/libexec"],
						BOOTSTRAP_TMPFS,
					);
					assert.deepEqual(entry.body.HostConfig.CapDrop, ["ALL"]);
					assert.deepEqual(entry.body.HostConfig.SecurityOpt, ["no-new-privileges"]);
				} finally {
					resume.resolve();
				}
				const machine = await made;
				await server.host.root(async (c) => {
					const probe = await c.get(SandboxStoreProbe, {});
					const { value } = (await probe.getValue({ machine: machine.thing }, c)) as {
						value: { creation: Record<string, unknown> };
					};
					assert.equal(value.creation.image, STOCK.reference);
					assert.equal(value.creation.imageId, BASE);
					assert.equal(value.creation.manifestDigest, RESOLVED.manifestDigest);
					assert.equal(value.creation.bootstrap, "stock-npm-v1");
				}, ctx);
				record.stock.onDownload = undefined;
				assert.deepEqual(
					record.stock.console.map(({ user, cwd, stdin }) => [user, cwd, stdin]),
					[
						["0:0", "/", true],
						["0:0", "/", false],
						["1000:1000", "/", false],
					],
				);
				assert.deepEqual(record.stock.console[0]!.payload, daemonFixture());
				assert.equal(record.stock.consoledBeforeDownload, false);
				await assert.rejects(make(reviewed));
				assert.equal(record.stock.npmReads, 1, "a Make token is single-use");
				const worker = { kind: "worker", session: h.session } as const;
				record.stock.restarted = true;
				const beforeRestart = record.containerInspects;
				await run(worker, async (c) => {
					const target = await c.get(MachineTargets, {
						workspace: h.workspace,
						machine: machine.thing as ContainerMachineId,
						binding: randomUUID(),
					});
					const proof = "0".repeat(32);
					const broker = connect(await target.open(proof, c));
					const closed = once(broker, "close", { signal: AbortSignal.timeout(6000) });
					broker.write(proof);
					await closed;
				});
				assert.ok(
					record.containerInspects > beforeRestart,
					"a worker reconnect checked the live bootstrap profile and start time",
				);
				assert.equal(record.stock.npmReads, 1, "restart never reinstalls pi-env");
				assert.equal(record.stock.console.length, 3);
				record.stock.restarted = false;
				const store = await thingsStore(server.host, ctx);
				const writesBeforeDetach = [record.stopCalls, record.deleteCalls];
				await store.remove({ thing: machine.thing, workspace: h.workspace }, ctx);
				assert.equal(record.containers.size, 1, "detaching leaves the container running");
				assert.deepEqual([record.stopCalls, record.deleteCalls], writesBeforeDetach);
				// Simulate the operator independently removing the container before the fault cases.
				record.containers.clear();

				record.architecture = "aarch64";
				// The other form's token must still be admitted, then fail only on Engine drift.
				await assert.rejects(make(otherTab), /changed/);
				record.architecture = "x86_64";
				assert.equal(record.stock.registryReads, 1);
				record.stock.inheritedEntrypoint = true;
				const starts = record.startCalls;
				await assert.rejects(make(await planStock()), /outside the isolated execution profile/);
				assert.equal(record.startCalls, starts, "never start the container with an inherited entrypoint");
				assert.equal(record.containers.size, 0);
				record.stock.inheritedEntrypoint = false;

				for (const failure of [
					"tools",
					"readback",
					"interrupt",
					"wrong archive",
					"download failed",
					"restarted",
				] as const) {
					record.stock.setupFails =
						failure === "tools" || failure === "readback" || failure === "interrupt" ? failure : null;
					record.stock.wrongDownload = failure === "wrong archive";
					record.stock.failDownload = failure === "download failed";
					record.stock.onDownload = async () => {
						if (failure === "restarted") record.stock.restarted = true;
					};
					const exits: number = record.stock.console.length;
					await assert.rejects(make(await planStock()));
					if (["wrong archive", "download failed", "restarted"].includes(failure))
						assert.equal(record.stock.console.length, exits);
					assert.equal(record.containers.size, 0, failure);
					record.stock.restarted = false;
				}
				const readOnly = (value: boolean) =>
					run(by, async (c) => {
						const endpoint = await c.get(EndpointKind.contract, { workspace: h.workspace, thing: source });
						await endpoint.setSafety!({ readOnly: value }, c);
					});
				record.stock.onDownload = () => readOnly(true);
				const consolesBeforeRevocation: number = record.stock.console.length;
				await assert.rejects(make(await planStock()), /outcome could not be confirmed/);
				assert.equal(record.stock.console.length, consolesBeforeRevocation, "revocation prevents installation");
				assert.equal(record.containers.size, 1);
				const writes = [record.stopCalls, record.deleteCalls];
				await readOnly(false);
				assert.equal(record.containers.size, 1, "restoring access never retries an old rollback");
				assert.deepEqual([record.stopCalls, record.deleteCalls], writes);
			} finally {
				await h.close(ctx);
			}
		} finally {
			await server.close(ctx);
		}
	},
);

it(
	"provisions prepared containers, bounds in-flight Makes and detaches without Docker writes",
	{ timeout: 90000 },
	async (t) => {
		const dir = await mkdtemp(join(tmpdir(), "pm-sandbox-"));
		t.after(() => rm(dir, { recursive: true, force: true }));
		const fixture = await fakePortainer(t, dir);
		const root = join(dir, "stage");
		const plugin = await stagePlugin(root, "portainer");
		await stageMachineStoreProbe(plugin);
		const server = await testServer({ plugins: [root, TEST_MODEL_PROVIDER] }, ctx);
		try {
			const h = await testHarness(server, { plugins: [plugin, builtInPlugin("environments")] }, ctx);
			try {
				const by = await owner(server, ctx);
				const things = await thingsStore(server.host, ctx);
				const viewer = await person(server, { name: "Fixture viewer", in: [h.workspace], role: "viewer" }, ctx);
				const editor = await person(
					server,
					{ name: "Editor through an alias", in: [h.workspace], role: "editor" },
					ctx,
				);
				const run = <T>(principal: PiRoamPrincipal, call: Parameters<typeof server.host.root<T>>[0]) =>
					server.host.root(call, ctx, { principal });
				const makeSource = (name: string) =>
					run(by, async (c) => {
						const stage = await c.get(PortainerDraft, {});
						const space = await c.get(Workspace, { workspace: h.workspace });
						const { keyHandle } = await stage.stageKey({ secret: KEY }, c);
						const { thing } = await space.makeThing!(
							{
								kind: EndpointKind.name,
								name,
								input: { baseUrl: fixture.url, keyHandle, readOnly: false, allowDestructive: true },
							},
							c,
						);
						return thing as EndpointId;
					});
				const source = await makeSource("Fixture source");
				const replacement = await makeSource("Replacement source");
				const review = (principal: PiRoamPrincipal, patch: Record<string, unknown> = {}) =>
					run(principal, async (c) =>
						(await c.get(SandboxDraft, { workspace: h.workspace })).review(
							{
								source,
								environment: ENV,
								image: IMAGE,
								preset: "medium",
								network: "none",
								storage: "tmpfs",
								docker: false,
								user: "1000:1000",
								verifiedHttp1: true,
								...patch,
							} as never,
							c,
						),
					);
				const make = (principal: PiRoamPrincipal, handle: string, name: string) =>
					run(principal, async (c) => {
						const space = await c.get(Workspace, { workspace: h.workspace });
						return (await space.makeThing!({ kind: ContainerMachine.name, name, input: { review: handle } }, c))
							.thing as ContainerMachineId;
					});

				// Agents and viewers cannot create sandboxes; nothing reaches Portainer.
				await assert.rejects(review(viewer));
				await assert.rejects(review({ kind: "worker", session: h.session } as PiRoamPrincipal));
				assert.equal(fixture.record.requests, 0);

				// Preflight explains deployment and image problems without creating anything.
				fixture.record.endpointType = 2;
				const agentEnv = await review(by);
				assert.equal(agentEnv.review, "");
				assert.match(agentEnv.problems.join(" "), /Portainer Agent/);
				assert.doesNotMatch(agentEnv.problems.join(" "), /TLS|HTTPS|certificat|verification/i);
				fixture.record.endpointType = 1;
				fixture.record.skipDockerVerification = true;
				const unacceptableHost = await review(by);
				assert.equal(unacceptableHost.review, "");
				assert.match(unacceptableHost.problems.join(" "), /connection requirements/);
				assert.doesNotMatch(unacceptableHost.problems.join(" "), /TLS|HTTPS|certificat|verification/i);
				const assertNeutralPolicy = (error: unknown) => {
					assert.match(String(error), /connection requirements/);
					assert.doesNotMatch(String(error), /TLS|HTTPS|certificat|verification/i);
					return true;
				};
				await assert.rejects(
					run(by, async (c) =>
						(await c.get(MachineDraft, { workspace: h.workspace })).review(
							{ source, environment: ENV, container: "a".repeat(64), verifiedHttp1: true },
							c,
						),
					),
					assertNeutralPolicy,
				);
				fixture.record.skipDockerVerification = false;
				const beforePolicyChange = await review(by);
				assert.ok(beforePolicyChange.review);
				fixture.record.skipDockerVerification = true;
				const createsBefore = fixture.record.creates;
				await assert.rejects(make(by, beforePolicyChange.review, "Changed host policy"), assertNeutralPolicy);
				assert.equal(fixture.record.creates, createsBefore);
				fixture.record.skipDockerVerification = false;
				fixture.record.imageMissing = true;
				const missing = await review(by);
				assert.match(missing.problems.join(" "), /never pulls images/);
				fixture.record.imageMissing = false;
				assert.equal(fixture.record.containers.size, 0);
				assert.ok(!JSON.stringify(missing).includes(KEY));

				fixture.record.volumes = { "/var/lib/docker": {} };
				const layerVolume = await review(by, { docker: true, dockerConfirm: DOCKER_CONFIRM, storage: "layer" });
				assert.equal(layerVolume.review, "");
				assert.match(layerVolume.problems.join(" "), /Docker VOLUME/);
				const cappedVolume = await review(by, { docker: true, dockerConfirm: DOCKER_CONFIRM });
				assert.ok(cappedVolume.review, "the planned tmpfs covers this declared volume");
				fixture.record.volumes = {};

				// Portainer may retarget an environment without editing the saved Pi Roam source.
				for (const [field, other] of Object.entries({
					instance: "other-portainer",
					engine: "other-engine",
					backend: "tcp://other.invalid:2376",
				}) as Array<["instance" | "engine" | "backend", string]>) {
					const reviewed = await review(by);
					const previous = fixture.record[field];
					fixture.record[field] = other;
					await assert.rejects(make(by, reviewed.review, `Changed ${field}`), /changed/);
					fixture.record[field] = previous;
				}
				assert.equal(fixture.record.creates, 0);

				// A start failure mid-create removes the container again.
				fixture.record.startFails = true;
				const doomed = await review(by);
				await assert.rejects(make(by, doomed.review, "Doomed sandbox"));
				assert.equal(fixture.record.containers.size, 0, "failed provisioning leaves no container");
				fixture.record.startFails = false;

				// Limit drift between desired and applied fails closed and cleans up.
				fixture.record.driftMemory = true;
				const drifted = await review(by);
				await assert.rejects(make(by, drifted.review, "Drifted sandbox"));
				assert.equal(fixture.record.containers.size, 0);
				fixture.record.driftMemory = false;

				const checked = await review(by);
				assert.match(checked.summary, /2 CPU · 4 GiB RAM \(swap capped at RAM\) · 1024 PIDs/);
				assert.match(checked.compose, /network_mode: none/);
				assert.ok(!checked.compose.includes("expires") && !checked.compose.includes(KEY));
				const machine = await make(by, checked.review, "Prepared Machine");
				const readProbe = async () =>
					server.host.root(async (c) => {
						const probe = await c.get(SandboxStoreProbe, {});
						return { metadata: await probe.getValue({ machine }, c), setup: await probe.setup({}, c) };
					}, ctx);
				const stored = (await readProbe()).metadata as { value: { creation: Record<string, unknown> } };
				assert.deepEqual(
					{ ...stored.value.creation, profile: undefined },
					{
						createdAt: Date.parse(WHEN),
						createdBy: by.person,
						image: IMAGE,
						imageId: IMAGE_ID,
						preset: "medium",
						network: "none",
						storage: "tmpfs",
						user: "1000:1000",
						profile: undefined,
					},
				);
				for (let i = 0; i < 20 && ((await readProbe()).setup as unknown[]).length; i++) await delay(50);
				assert.deepEqual((await readProbe()).setup, [], "the native made hook finalizes the journal");

				const dockerOptions = { docker: true, dockerConfirm: DOCKER_CONFIRM, network: "egress" };
				const chosen = await review(by, dockerOptions);
				const alias = await review(editor, { ...dockerOptions, source: replacement });
				const reachedCreate = Promise.withResolvers<void>();
				const resumeCreate = Promise.withResolvers<void>();
				fixture.record.beforeCreate = () => {
					fixture.record.beforeCreate = undefined;
					reachedCreate.resolve();
					return resumeCreate.promise;
				};
				const making = make(by, chosen.review, "Docker machine");
				try {
					await Promise.race([reachedCreate.promise, making.then(() => assert.fail("Make did not reach create"))]);
					await assert.rejects(make(editor, alias.review, "Alias of same Engine"), /setup is busy/);
				} finally {
					resumeCreate.resolve();
				}
				await making;
				assert.equal(fixture.record.containers.size, 2);
				assert.equal([...fixture.record.containers.values()][1]?.body.HostConfig.Privileged, true);
				await make(by, (await review(by)).review, "Third machine");
				assert.equal(fixture.record.containers.size, 3, "completed Makes do not count as a quota");

				const beforeDetach = [fixture.record.stopCalls, fixture.record.deleteCalls];
				mock.timers.enable({ apis: ["Date"], now: Date.now() });
				try {
					mock.timers.tick(8 * 24 * 60 * 60_000);
					await things.remove({ thing: machine, workspace: h.workspace }, ctx);
				} finally {
					mock.timers.reset();
				}
				assert.equal(fixture.record.containers.size, 3);
				assert.deepEqual([fixture.record.stopCalls, fixture.record.deleteCalls], beforeDetach);

				const commitPending = await review(by);
				const asProbe = (action: "pauseBeforeCommit" | "resumeCommit") =>
					server.host.root(async (c) => (await c.get(SandboxStoreProbe, {}))[action]({}, c), ctx);
				await asProbe("pauseBeforeCommit");
				const cancellation = new AbortController();
				const refusedCommit = server.host.root(
					async (c) =>
						(await c.get(Workspace, { workspace: h.workspace })).makeThing!(
							{
								kind: ContainerMachine.name,
								name: "Uncommitted Machine",
								input: { review: commitPending.review },
							},
							c,
						),
					withAbortSignal(cancellation.signal, ctx),
					{ principal: by },
				);
				const refused = assert.rejects(refusedCommit);
				try {
					let awaiting: [string, { phase: string; container: string }][] = [];
					for (let i = 0; i < 80; i++) {
						awaiting = (await readProbe()).setup as typeof awaiting;
						if (awaiting[0]?.[1].phase === "awaiting-commit") break;
						await delay(50);
					}
					assert.equal(awaiting[0]?.[1].phase, "awaiting-commit");
					assert.ok(fixture.record.containers.get(awaiting[0]![1].container)?.running);
				} finally {
					cancellation.abort(new Error("commit cancelled by fixture"));
					await asProbe("resumeCommit");
				}
				await refused;
				assert.deepEqual([fixture.record.stopCalls, fixture.record.deleteCalls], beforeDetach);
				assert.equal(
					fixture.record.containers.size,
					4,
					"native commit cancellation never grants rollback authority",
				);
				const waiting = await review(by);
				fixture.record.createLosesId = true;
				await assert.rejects(make(by, waiting.review, "Lost create response"), /outcome could not be confirmed/);
				const last = [...fixture.record.containers.values()].at(-1);
				assert.equal(last?.running, false);
				assert.deepEqual([fixture.record.stopCalls, fixture.record.deleteCalls], beforeDetach);
				const stalled = (await readProbe()).setup as [string, { phase: string; container?: string }][];
				assert.equal(stalled.length, 2);
				assert.ok(stalled.some(([, entry]) => entry.phase === "awaiting-commit" && entry.container));
				const ambiguous = stalled.find(([, entry]) => entry.phase === "needs-inspection");
				assert.ok(ambiguous);
				assert.equal(ambiguous[1].container, undefined, "no guessed ID when create did not return one");
			} finally {
				await h.close(ctx).catch(() => undefined);
			}
		} finally {
			await server.close(ctx).catch(() => undefined);
		}
	},
);

it(
	"requires a confirmed person-scoped detach and immutable review before explicit container deletion",
	{ timeout: 120_000 },
	async (t) => {
		const dir = await mkdtemp(join(tmpdir(), "pm-removal-"));
		t.after(() => rm(dir, { recursive: true, force: true }));
		const fixture = await fakePortainer(t, dir);
		const root = join(dir, "stage");
		const plugin = await stagePlugin(root, "portainer");
		await stageRemovalGate(plugin);
		let server = await testServer({ plugins: [root, TEST_MODEL_PROVIDER] }, ctx);
		try {
			const h = await testHarness(server, { plugins: [plugin, builtInPlugin("environments")] }, ctx);
			try {
				const by = await owner(server, ctx);
				const outsider = await person(server, { name: "Other viewer", in: [h.workspace], role: "viewer" }, ctx);
				const things = await thingsStore(server.host, ctx);
				const run = <T>(principal: PiRoamPrincipal, fn: Parameters<typeof server.host.root<T>>[0]) =>
					server.host.root(fn, ctx, { principal });
				const source = await run(by, async (c) => {
					const place = await c.get(Workspace, { workspace: h.workspace });
					const { keyHandle } = await (await c.get(PortainerDraft, {})).stageKey({ secret: KEY }, c);
					return (
						await place.makeThing!(
							{
								kind: EndpointKind.name,
								name: "Removal source",
								input: { baseUrl: fixture.url, keyHandle, readOnly: false, allowDestructive: true },
							},
							c,
						)
					).thing as EndpointId;
				});
				const create = (name: string) =>
					run(by, async (c) => {
						const plan = await (await c.get(SandboxDraft, { workspace: h.workspace })).review(
							{ ...request(), source, verifiedHttp1: true },
							c,
						);
						const made = await (await c.get(Workspace, { workspace: h.workspace })).makeThing!(
							{ kind: ContainerMachine.name, name, input: { review: plan.review } },
							c,
						);
						return made.thing as ContainerMachineId;
					});
				const review = (machine: ContainerMachineId, principal: PiRoamPrincipal = by) =>
					run(principal, async (c) =>
						(await c.get(MachineRemoval, { workspace: h.workspace })).review({ machine }, c),
					);
				const confirm = (token: string, principal: PiRoamPrincipal = by) =>
					run(principal, async (c) =>
						(await c.get(MachineRemoval, { workspace: h.workspace })).deleteReviewed({ review: token }, c),
					);
				const detach = (machine: ContainerMachineId) =>
					run(by, async (c) => (await c.get(MachineRemoval, { workspace: h.workspace })).detach({ machine }, c));
				const recent = (principal: PiRoamPrincipal = by) =>
					run(principal, async (c) => (await c.get(MachineRemovalReports, {})).recent({}, c));
				const lookup = (machine: ContainerMachineId) =>
					run(by, async (c) =>
						(await c.get(Things, {})).answerOf(
							{ workspace: h.workspace, thing: machine, callerKey: callerKey(by) },
							c,
						),
					);
				const writeCounts = () => [fixture.record.stopCalls, fixture.record.deleteCalls];
				const probe = async (action: "resume" | "waiting", lost = false) =>
					server.host.root(async (c) => {
						const gate = await c.get(RemovalProbe, {});
						return action === "waiting" ? gate.waiting({}, c) : gate.resume({ lost }, c);
					}, ctx);
				function pause(at: "before" | "after") {
					return server.host.root(async (c) => (await c.get(RemovalProbe, {})).pause({ at }, c), ctx);
				}
				async function reached(pending: Promise<unknown>) {
					for (let i = 0; i < 80; i++) {
						if (await probe("waiting")) return;
						await Promise.race([
							delay(50),
							pending.then(() => assert.fail("Remove did not wait at the tested boundary")),
						]);
					}
					assert.fail("Remove never reached its native commit boundary");
				}

				const kept = await create("Keep Docker");
				await assert.rejects(review(kept, outsider));
				const nothing = await review(kept);
				assert.deepEqual(writeCounts(), [0, 0], "review and cancellation send no Docker writes");
				assert.ok(await lookup(kept));
				await run(by, async (c) =>
					(await c.get(MachineRemoval, { workspace: h.workspace })).cancel({ review: nothing.review }, c),
				);
				await assert.rejects(confirm(nothing.review), /stale/);
				assert.ok(await lookup(kept));
				await detach(kept);
				assert.equal(await lookup(kept), null);
				assert.ok(fixture.record.containers.has(nothing.target.container), "keep detaches without deleting");
				await assert.rejects(confirm(nothing.review));
				assert.deepEqual(writeCounts(), [0, 0]);

				const race = await create("Concurrent native detach");
				const raced = await review(race);
				await pause("before");
				const losing = confirm(raced.review);
				const lost = assert.rejects(losing);
				try {
					await reached(losing);
					assert.deepEqual(writeCounts(), [0, 0]);
					await run(by, async (c) =>
						(await c.get(Workspace, { workspace: h.workspace })).removeThing!({ thing: race }, c),
					);
				} finally {
					await probe("resume");
				}
				await lost;
				assert.ok(fixture.record.containers.has(raced.target.container));
				assert.equal((await recent()).find((r) => r.review === raced.review)?.outcome, "not-detached");

				const moved = await create("Move during deletion");
				const moving = await review(moved);
				await pause("before");
				const beforeMove = confirm(moving.review);
				const missed = assert.rejects(beforeMove);
				try {
					await reached(beforeMove);
					await things.move({ thing: moved, from: h.workspace, workspace: things.pi }, ctx);
				} finally {
					await probe("resume");
				}
				await missed;
				assert.ok(fixture.record.containers.has(moving.target.container));
				assert.deepEqual(writeCounts(), [0, 0]);

				const editor = await person(server, { name: "Move editor", in: [h.workspace], role: "editor" }, ctx);
				const permission = {
					workspace: h.workspace,
					party: { kind: "person", person: editor.person },
					source: { kind: "manual" },
					by: { kind: "person", person: by.person },
				} as const;
				const losingMove = await create("Move withdrawn at native commit");
				const reviewedByEditor = await review(losingMove, editor);
				await pause("before");
				const noMove = confirm(reviewedByEditor.review, editor);
				const deniedMove = assert.rejects(noMove);
				try {
					await reached(noMove);
					await things.setRole({ ...permission, role: "viewer" }, ctx);
				} finally {
					await probe("resume");
				}
				await deniedMove;
				assert.ok(await lookup(losingMove), "native removal rechecks the real caller's Move at commit");
				assert.deepEqual(writeCounts(), [0, 0]);

				const ambiguous = await create("Detach acknowledgment lost");
				const ambiguousReview = await review(ambiguous);
				await pause("after");
				const lostAck = confirm(ambiguousReview.review);
				const rejectedAck = assert.rejects(lostAck);
				try {
					await reached(lostAck);
					assert.equal(await lookup(ambiguous), null);
				} finally {
					await probe("resume", true);
				}
				await rejectedAck;
				assert.ok(fixture.record.containers.has(ambiguousReview.target.container));
				assert.deepEqual(
					writeCounts(),
					[0, 0],
					"a detach without an acknowledgment never authorizes a Docker write",
				);
				assert.equal(
					(await recent()).find((r) => r.review === ambiguousReview.review)?.outcome,
					"removal-unconfirmed",
				);

				const changed = await create("Changed Docker Engine");
				const drifted = await review(changed);
				fixture.record.engine = "different-engine";
				await assert.rejects(confirm(drifted.review), /changed/);
				fixture.record.engine = "fixture-engine";
				assert.ok(await lookup(changed));
				assert.deepEqual(writeCounts(), [0, 0]);

				const revoked = await create("Source revoked after detach");
				const revokedReview = await review(revoked);
				const setReadOnly = (readOnly: boolean) =>
					run(by, async (c) =>
						(await c.get(EndpointKind.contract, { workspace: h.workspace, thing: source })).setSafety!(
							{ readOnly },
							c,
						),
					);
				await pause("after");
				const revokedRequest = confirm(revokedReview.review);
				try {
					await reached(revokedRequest);
					assert.equal(await lookup(revoked), null);
					assert.deepEqual(writeCounts(), [0, 0]);
					await setReadOnly(true);
				} finally {
					await probe("resume");
				}
				assert.deepEqual(await revokedRequest, { outcome: "container-unconfirmed" });
				assert.ok(fixture.record.containers.has(revokedReview.target.container));
				assert.deepEqual(writeCounts(), [0, 0], "post-detach authorization denied every Docker write");
				await setReadOnly(false);

				await things.setRole({ ...permission, role: "editor" }, ctx);
				const revokedEdit = await create("Source Edit withdrawn after detach");
				const editReview = await review(revokedEdit, editor);
				await pause("after");
				const noEdit = confirm(editReview.review, editor);
				try {
					await reached(noEdit);
					await things.setRole({ ...permission, thing: source, role: "viewer" }, ctx);
				} finally {
					await probe("resume");
				}
				assert.deepEqual(await noEdit, { outcome: "container-unconfirmed" });
				assert.deepEqual(writeCounts(), [0, 0]);

				const moveOnly = await create("Detaching with Move only");
				await things.setRole({ ...permission, thing: moveOnly, role: "viewer" }, ctx);
				await assert.rejects(review(moveOnly, editor), /Use on the Machine/);
				await run(editor, async (c) =>
					(await c.get(MachineRemoval, { workspace: h.workspace })).detach({ machine: moveOnly }, c),
				);
				assert.equal(await lookup(moveOnly), null);
				assert.deepEqual(writeCounts(), [0, 0]);

				const restarted = await create("Docker container restarted since review");
				const restartReview = await review(restarted);
				fixture.record.stock.restarted = true;
				await assert.rejects(confirm(restartReview.review), /changed/);
				fixture.record.stock.restarted = false;
				assert.ok(await lookup(restarted));
				assert.deepEqual(writeCounts(), [0, 0]);

				const between = await create("Backend changes after stop");
				const dispatchReview = await review(between);
				fixture.record.beforeStop = async () => {
					fixture.record.backend = "tcp://different.invalid:2376";
				};
				assert.deepEqual(await confirm(dispatchReview.review), { outcome: "container-unconfirmed" });
				fixture.record.beforeStop = undefined;
				fixture.record.backend = "tcp://engine.invalid:2376";
				assert.equal(await lookup(between), null);
				assert.equal(fixture.record.containers.get(dispatchReview.target.container)?.running, false);
				assert.deepEqual(
					writeCounts(),
					[1, 0],
					"DELETE did not follow a changed route even after a confirmed stop",
				);

				const clean = await create("Delete Docker explicitly");
				const first = await review(clean);
				const reviewed = await review(clean);
				await assert.rejects(confirm(first.review));
				await assert.rejects(confirm(reviewed.review, outsider));
				assert.deepEqual(await recent(outsider), []);
				fixture.record.beforeStop = async () => {
					assert.equal(await lookup(clean), null, "Docker receives stop only after native remove commits");
				};
				assert.deepEqual(await confirm(reviewed.review), { outcome: "container-deleted" });
				fixture.record.beforeStop = undefined;
				assert.equal(fixture.record.containers.has(reviewed.target.container), false);
				assert.deepEqual(writeCounts(), [2, 1]);
				assert.equal(fixture.record.deleteUrls[0]?.search, "", "delete is not forced and no volume flag is sent");
				await assert.rejects(confirm(reviewed.review));
				assert.deepEqual(writeCounts(), [2, 1]);

				const partial = await create("Docker refuses after stop");
				const problem = await review(partial);
				fixture.record.deleteFails = true;
				assert.deepEqual(await confirm(problem.review), { outcome: "container-unconfirmed" });
				assert.equal(await lookup(partial), null);
				assert.equal(fixture.record.containers.get(problem.target.container)?.running, false);
				assert.deepEqual(writeCounts(), [3, 2]);
				await h.close(ctx);
				server = await server.restart(ctx);
				assert.deepEqual(writeCounts(), [3, 2], "no rollback or deletion is retried on restart");
				assert.equal((await recent()).find((r) => r.review === problem.review)?.outcome, "container-unconfirmed");
				assert.equal((await recent()).find((r) => r.review === reviewed.review)?.outcome, "container-deleted");
				assert.deepEqual(await recent(outsider), []);
			} finally {
				await server.host
					.root(async (c) => (await c.get(RemovalProbe, {})).resume({ lost: false }, c), ctx)
					.catch(() => undefined);
				await h.close(ctx);
			}
		} finally {
			await server.close(ctx);
		}
	},
);

it(
	"cold-migrates a bound legacy endpoint without editing its credential, and revokes old pins on real edits",
	{ timeout: 120_000 },
	async (t) => {
		const dir = await mkdtemp(join(tmpdir(), "pm-legacy-endpoint-"));
		t.after(() => rm(dir, { recursive: true, force: true }));
		const fixture = await fakePortainer(t, dir);
		const root = join(dir, "stage");
		const plugin = await stagePlugin(root, "portainer");
		const file = join(plugin, "server.ts");
		const modern = await readFile(file, "utf8");
		const contractFile = join(plugin, "contract.ts");
		const modernContract = await readFile(contractFile, "utf8");
		const declaration = /^export const EndpointKind = EndpointKindV2\.evolve\([\s\S]+?^\);/m;
		assert.match(modernContract, declaration);
		await writeFile(contractFile, modernContract.replace(declaration, "export const EndpointKind = EndpointKindV1;"));
		const discoveryFile = join(plugin, "machine-contract.ts");
		const modernDiscovery = await readFile(discoveryFile, "utf8");
		const discoveryV3 = 'remote("machine-discovery", {\n\tversion: 3,';
		assert.ok(modernDiscovery.includes(discoveryV3));
		await writeFile(
			discoveryFile,
			modernDiscovery.replace(discoveryV3, 'remote("machine-discovery", {\n\tversion: 2,'),
		);
		const problemsFile = join(plugin, "machine-source.ts");
		const modernProblems = await readFile(problemsFile, "utf8");
		await writeFile(problemsFile, modernProblems.replace('\t"machineSourceVault",\n', ""));
		// The legacy record really has the old schema and is migrated when the fixed server opens it.
		const legacy = modern
			.replace("\t\taccepts: { 1: acceptsPreviousConnection, 2: acceptsPreviousConnection },\n", "")
			.replace(/\t{4}\/\/ Only a random saved edit ID[\s\S]+?(?=\t{4}config:)/, "")
			.replace(
				/\t{4}config: [\s\S]+?(?=\n\t{4}overview:)/,
				"\t\t\t\tconfig: () => objSelf.derive([record.value], ([stored]) => toEndpointConfig(stored)),\n\n",
			)
			.replace(
				"import { Secrets, valueUnavailable, withSecret }",
				"import { Sealed as SealedSchema, Secrets, valueUnavailable, withSecret }",
			)
			.replace(
				"connectionRevision: union([str(), nul()]),\n\tcredentialWriteFence: union([str(), nul()]),\n\tbaseUrl: str(),\n\torigin: str(),\n\tsecretToken: union([str(), nul()]),",
				"baseUrl: str(),\n\torigin: str(),\n\tsecretToken: union([str(), nul()]),\n\tpendingSealed: union([SealedSchema, nul()]),",
			)
			.replace('"record", {\n\tversion: 3,', '"record", {\n\tversion: 1,')
			.replace("empty: EMPTY_STORED_ENDPOINT,", "empty: legacyRecord(EMPTY_STORED_ENDPOINT),")
			.replace(
				"await EndpointRecord.start(thing, initial, ctx);",
				"await EndpointRecord.start(thing, legacyRecord(initial), ctx);",
			);
		assert.ok(legacy.includes("version: 1,\n\tschema: StoredEndpointRecordSchema"));
		assert.ok(legacy.includes("pendingSealed: union([SealedSchema, nul()])"));
		await writeFile(
			file,
			`${legacy}\nfunction legacyRecord({ connectionRevision, credentialWriteFence, ...stored }) { return { ...stored, pendingSealed: null }; }\n`,
		);
		let server = await testServer({ plugins: [root, TEST_MODEL_PROVIDER] }, ctx);
		try {
			const h = await testHarness(server, { plugins: [plugin, builtInPlugin("environments")] }, ctx);
			const { workspace } = h;
			try {
				const by = await owner(server, ctx);
				const run = <T>(call: Parameters<typeof server.host.root<T>>[0]) =>
					server.host.root(call, ctx, { principal: by });
				const source = await run(async (c) => {
					const { keyHandle } = await (await c.get(PortainerDraft, {})).stageKey({ secret: KEY }, c);
					const space = await c.get(Workspace, { workspace });
					return (
						await space.makeThing!(
							{
								kind: EndpointKind.name,
								name: "Legacy connection",
								input: { baseUrl: fixture.url, keyHandle, readOnly: false, allowDestructive: true },
							},
							c,
						)
					).thing as EndpointId;
				});
				await h.close(ctx);
				const endpointVersion = () =>
					run(
						async (c) =>
							(
								await (
									await c.get(Things, {})
								).answerOf({ workspace, thing: source, callerKey: callerKey(by) }, c)
							)?.version,
					);
				assert.equal(await endpointVersion(), 1);
				const openedOld = Promise.withResolvers<void>();
				const tryOld = Promise.withResolvers<void>();
				const liveOld = run(async (c) => {
					const held = await c.get(EndpointKindV1.contract, { workspace, thing: source });
					assert.equal((await until(held.summary!, () => true, c)).keyConfigured, true);
					openedOld.resolve();
					await tryOld.promise;
					const overview = await held.overview!({}, c);
					assert.equal(overview.summary.status.state, "connected");
					assert.equal("connectionStamp" in overview.summary, false);
					const config = await until(held.config!, () => true, c);
					assert.equal("connectionStamp" in config, false);
					assert.equal((await held.setConnection!({ baseUrl: fixture.url }, c)).keyConfigured, true);
				});
				try {
					await Promise.race([openedOld.promise, liveOld]);
					await Promise.all([
						writeFile(file, modern),
						writeFile(contractFile, modernContract),
						writeFile(discoveryFile, modernDiscovery),
						writeFile(problemsFile, modernProblems),
					]);
					const applied = await server.apply(ctx);
					const loaded = applied.steps
						.find((step) => step.name === "server")
						?.hosts.find((host) => host.kind === "reloaded");
					assert.ok(loaded?.kind === "reloaded", JSON.stringify(applied));
					assert.deepEqual(loaded.report.failed, []);
					assert.equal(await endpointVersion(), EndpointKind.contract.version);
				} finally {
					tryOld.resolve();
					await liveOld;
				}
				server = await server.restart(ctx);

				const endpoint = (c: Ctx<PiRoamPrincipal>) => c.get(EndpointKind.contract, { workspace, thing: source });
				const summary = () => run(async (c) => until((await endpoint(c)).summary!, () => true, c));
				const stamp = () => run(async (c) => until((await endpoint(c)).connectionStamp!, () => true, c));
				const legacyEndpoint = (c: Ctx<PiRoamPrincipal>) =>
					c.get(EndpointKindV1.contract, { workspace, thing: source });
				assert.deepEqual(
					await run(async (c) => until((await legacyEndpoint(c)).summary!, () => true, c)),
					await summary(),
				);
				const eligibility = () =>
					run(async (c) => (await c.get(MachineDiscovery, { workspace })).eligibility({ source }, c));
				const hostChoice = () =>
					run(async (c) => {
						const result = await (await c.get(MachineDiscovery, { workspace })).hosts({ source }, c);
						assert.equal(result.items[0]?.id, ENV);
						const choice = result.items[0]?.choice;
						assert.ok(choice);
						return choice;
					});
				const bind = (choice: string) =>
					run(async (c) =>
						(await c.get(MachineDiscovery, { workspace })).bind({ source, environment: ENV, choice }, c),
					);
				const review = () =>
					run(async (c) =>
						(await c.get(SandboxDraft, { workspace })).review({ ...request(), source, verifiedHttp1: true }, c),
					);
				const make = (review: string) =>
					run(async (c) =>
						(await c.get(Workspace, { workspace })).makeThing!(
							{ kind: ContainerMachine.name, name: "Must not make", input: { review } },
							c,
						),
					);
				const save = (allowInsecureTls: boolean, keyHandle?: SecretHandle) =>
					run(async (c) =>
						(await endpoint(c)).setConnection!(
							{ baseUrl: fixture.url, allowInsecureTls, ...(keyHandle ? { keyHandle } : {}) },
							c,
						),
					);
				assert.equal(await stamp(), null, "the legacy digest stays server-only");
				const beforeEligibility = fixture.record.requests;
				assert.deepEqual(await eligibility(), { problems: [] });
				assert.equal(fixture.record.requests, beforeEligibility, "eligibility only opens the saved key locally");
				const legacyChoice = await hostChoice();
				const legacyPin = (await bind(legacyChoice)).pin;
				await save(false);
				assert.deepEqual(await eligibility(), { problems: [] });
				assert.equal(await stamp(), null, "no-op Save leaves the legacy record untouched");
				server = await server.restart(ctx);
				assert.equal(await hostChoice(), legacyChoice, "legacy connection identity survives a second cold start");
				assert.equal((await bind(legacyChoice)).pin, legacyPin, "a no-op Save does not rotate a legacy pin");
				const legacyReview = (await review()).review;
				assert.ok(legacyReview);
				await save(true);
				const b = await stamp();
				assert.match(b ?? "", /^[0-9a-f-]{36}$/);
				assert.deepEqual(await eligibility(), { problems: ["machineSourceTls"] });
				await save(false);
				const a = await stamp();
				assert.match(a ?? "", /^[0-9a-f-]{36}$/);
				assert.notEqual(a, b, "A→B→A creates two different saved revisions");
				await assert.rejects(bind(legacyChoice), /changed/);
				await assert.rejects(make(legacyReview), /changed|review/);
				const currentChoice = await hostChoice();
				const currentReview = (await review()).review;
				assert.ok(currentReview);
				const { keyHandle } = await run(async (c) =>
					(await c.get(PortainerDraft, {})).stageKey({ secret: KEY }, c),
				);
				await save(false, keyHandle);
				assert.notEqual(await stamp(), a, "replacing even a same-hint key rotates the revision");
				await assert.rejects(bind(currentChoice), /changed/);
				await assert.rejects(make(currentReview), /changed|review/);
				assert.equal(fixture.record.creates, 0);

				const overview = (refresh = false) => run(async (c) => (await endpoint(c)).overview!({ refresh }, c));
				const v1Overview = await run(async (c) => (await legacyEndpoint(c)).overview!({}, c));
				assert.equal(v1Overview.summary.status.state, "connected");
				assert.equal("connectionStamp" in v1Overview.summary, false);
				assert.deepEqual((await overview()).summary, v1Overview.summary);
				fixture.record.listStatus = 503;
				await assert.rejects(overview(true), /HTTP 503/);
				assert.equal((await summary()).status.state, "error");
				assert.equal((await summary()).status.lastError, "Portainer API GET failed with HTTP 503.");
				fixture.record.listStatus = 401;
				await assert.rejects(overview(true), /HTTP 401/);
				assert.equal((await summary()).status.lastError, "Portainer API GET failed with HTTP 401.");
				fixture.record.listStatus = 200;
				const entered = Promise.withResolvers<void>();
				const release = Promise.withResolvers<void>();
				fixture.record.beforeOverviewList = async () => {
					entered.resolve();
					await release.promise;
				};
				const pending = assert.rejects(overview(true), /changed/);
				try {
					await entered.promise;
					await save(true);
					await pending;
					assert.equal(
						(await summary()).status.state,
						"unknown",
						"a retired connection cannot publish error health",
					);
				} finally {
					fixture.record.beforeOverviewList = undefined;
					release.resolve();
				}
				await save(false);
				assert.equal((await overview(true)).summary.status.state, "connected");
				await server.host.root(async (c) => (await c.get(Secrets, {})).keepOnly({ thing: source }, c), ctx);
				const count = fixture.record.requests;
				assert.deepEqual(await eligibility(), { problems: ["machineSourceVault"] });
				await assert.rejects(hostChoice(), /Check the vault or replace the key/);
				await assert.rejects(overview(), /Check the vault or replace the key/);
				assert.equal(
					fixture.record.requests,
					count,
					"the lost vault binding blocks even cached overview and never dispatches",
				);
				const after = await summary();
				assert.equal(after.status.state, "error");
				assert.equal(JSON.stringify(after).includes(KEY), false);
			} finally {
				await h.close(ctx);
			}
		} finally {
			await server.close(ctx);
		}
	},
);
