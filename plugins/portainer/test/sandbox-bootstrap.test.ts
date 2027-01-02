import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { chmod, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { connect, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { setTimeout as pause } from "node:timers/promises";
import { gzipSync } from "node:zlib";
import { createSavedConnectionGate } from "../../../shared/saved-connection/guard.server.ts";
import { CHECK_MS } from "../machine-client.server.ts";
import { bootstrapExec, transferConsole, verifyReadback } from "../sandbox-console.server.ts";
import { PI_ENV_LICENSE, PI_ENV_NOTICES } from "../sandbox-daemon-notices.ts";
import { inspectBeforeMachineWrite } from "../sandbox-dispatch.server.ts";
import { readPullProgress, reviewedBase } from "../sandbox-pull.server.ts";
import { digestOf, resolveStockImage } from "../sandbox-registry.server.ts";
import { daemonFromArchive, downloadStockDaemon } from "../sandbox-release.server.ts";
import { PI_ENV_ARCHIVE } from "../sandbox-release.ts";
import { stockTemplate } from "../sandbox-templates.ts";
import { archivePin, packageWith, tarEntry } from "./fixtures/stock-archive.ts";
import { BASE, baseImage, daemonFixture, LAYER, MANIFEST, RESOLVED, STOCK } from "./fixtures/stock-image.ts";

const manifestType = "application/vnd.oci.image.manifest.v1+json";
const config = { mediaType: "application/vnd.oci.image.config.v1+json", digest: BASE, size: 900 };
const layer = { mediaType: "application/vnd.oci.image.layer.v1.tar+gzip", digest: LAYER, size: 3000 };
const doc = (value: unknown) => Buffer.from(JSON.stringify(value));
const manifest = doc({ schemaVersion: 2, mediaType: manifestType, config, layers: [layer] });
const platform = { os: "linux", architecture: "amd64" };
const member = { mediaType: manifestType, digest: digestOf(manifest), size: manifest.length, platform };
const index = (manifests = [member]) =>
	doc({ schemaVersion: 2, mediaType: "application/vnd.oci.image.index.v1+json", manifests });
const signal = new AbortController().signal;

it("binds Docker Hub resolution to a verified platform manifest with no extra tag reads", async () => {
	const paths: string[] = [];
	const result = await resolveStockImage(STOCK, "amd64", signal, async (request, limit) => {
		const url = new URL(request.url);
		assert.equal(url.protocol, "https:");
		assert.equal(request.method, "GET");
		assert.equal(request.allowInsecureTls, false);
		assert.equal(request.headers["X-API-Key"], undefined);
		assert.equal(request.body, undefined);
		if (paths.length === 0) {
			assert.equal(url.hostname, "auth.docker.io");
			assert.equal(url.searchParams.get("scope"), "repository:library/alpine:pull");
			assert.equal(request.headers.Authorization, undefined);
			assert.equal(limit, 32 * 1024);
			paths.push(url.pathname);
			return doc({ token: "public-fixture-token" });
		}
		assert.equal(url.hostname, "registry-1.docker.io");
		assert.equal(request.headers.Authorization, "Bearer public-fixture-token");
		assert.equal(limit, 1024 * 1024);
		const path = decodeURIComponent(url.pathname);
		paths.push(path);
		return path.endsWith("/latest") ? index() : manifest;
	});
	assert.deepEqual(paths, [
		"/token",
		"/v2/library/alpine/manifests/latest",
		`/v2/library/alpine/manifests/${member.digest}`,
	]);
	assert.deepEqual(result, {
		manifestDigest: member.digest,
		baseId: BASE,
		pinned: `${STOCK.repository}@${member.digest}`,
		downloadBytes: layer.size,
	});
	for (const reference of [
		"alpine:latest",
		"docker.io/library/busybox:latest",
		"docker.io/nixos/nixos:latest",
		"registry.invalid/library/alpine:latest",
		"docker.io/library/alpine:latest\n",
		"docker.io/library/alpine:latest?redirect=1",
	]) {
		assert.equal(stockTemplate(reference), undefined, reference);
	}
});

it("refuses registry mismatches, unsupported architectures and external or oversized descriptors", async () => {
	const resolve = (root: Buffer, child = manifest, template = STOCK) => {
		const data = [doc({ token: "public-token" }), root, child];
		return resolveStockImage(template, "amd64", signal, async () => data.shift()!);
	};
	await assert.rejects(
		resolve(index([{ ...member, platform: { os: "linux", architecture: "arm64" } }])),
		/no unique manifest/,
	);
	await assert.rejects(resolve(index([member, member])), /no unique manifest/);
	await assert.rejects(resolve(index(), Buffer.from(manifest.toString().replace("3000", "3001"))), /did not match/);
	await assert.rejects(
		resolve(manifest, undefined, stockTemplate(`${STOCK.repository}@${MANIFEST}`)!),
		/different digest/,
	);
	await assert.rejects(
		resolve(
			doc({
				schemaVersion: 2,
				mediaType: manifestType,
				config,
				layers: [{ ...layer, urls: ["https://elsewhere.invalid/"] }],
			}),
		),
		/external layer/,
	);
	await assert.rejects(
		resolve(doc({ schemaVersion: 2, mediaType: manifestType, config, layers: [{ ...layer, size: 3 * 1024 ** 3 }] })),
		/size limit/,
	);
});

it("selects only the correct binary after bounded archive integrity and notices verification", async () => {
	const bin = daemonFixture();
	const archive = packageWith(bin);
	assert.deepEqual(await daemonFromArchive(archive, "amd64", signal, archivePin(archive, bin)), bin);
	await assert.rejects(daemonFromArchive(archive, "amd64", signal), /approved release integrity/);
	const changed = Buffer.from(bin);
	changed[changed.length - 1] = 4;
	const wrong = packageWith(changed);
	await assert.rejects(daemonFromArchive(wrong, "amd64", signal, archivePin(wrong, bin)), /architecture hash/);
	await assert.rejects(daemonFromArchive(archive, "arm64", signal, archivePin(archive, bin)), /regular release files/);
	const badNotice = packageWith(bin, "different notice text");
	await assert.rejects(daemonFromArchive(badNotice, "amd64", signal, archivePin(badNotice, bin)), /notices/);
	const duplicate = packageWith(bin, PI_ENV_NOTICES, tarEntry("package/bin/pi-env-linux-x64/pi-env", bin));
	await assert.rejects(
		daemonFromArchive(duplicate, "amd64", signal, archivePin(duplicate, bin)),
		/regular release files/,
	);
	const gzipBomb = gzipSync(Buffer.alloc(81 * 1024 * 1024));
	await assert.rejects(
		daemonFromArchive(gzipBomb, "amd64", signal, archivePin(gzipBomb, bin)),
		/within the setup limit/,
	);
	const canceled = AbortSignal.abort(new Error("setup canceled"));
	await assert.rejects(daemonFromArchive(archive, "amd64", canceled, archivePin(archive, bin)), /setup canceled/);
});

it("downloads by one fixed verified HTTPS request without credentials and gives it a finite bound", async () => {
	const attempted: string[] = [];
	await assert.rejects(
		downloadStockDaemon("amd64", signal, async (request, limit) => {
			attempted.push(request.url);
			assert.equal(request.method, "GET");
			assert.equal(request.allowInsecureTls, false);
			assert.equal(request.timeoutMs, 35000);
			assert.equal(limit, 48 * 1024 * 1024);
			assert.deepEqual(request.headers, { Accept: "application/octet-stream" });
			throw new Error("fixture deadline");
		}),
		/fixture deadline/,
	);
	assert.deepEqual(attempted, [PI_ENV_ARCHIVE]);
});

it("checks the pulled immutable digest, config ID, platform and traps and unsets inherited environment", () => {
	assert.deepEqual(
		reviewedBase(
			{ ...baseImage(), Config: { Env: ["PATH=/untrusted", "BASH_ENV=/root/init", "LD_PRELOAD=/lib/foreign"] } },
			STOCK,
			RESOLVED,
			"amd64",
		),
		{ imageId: BASE, unsetEnvironment: ["BASH_ENV", "LD_PRELOAD"] },
	);
	for (const patch of [
		{ Id: MANIFEST },
		{ Architecture: "arm64" },
		{ Os: "windows" },
		{ RepoDigests: [`nix@${MANIFEST}`] },
		{ Config: { OnBuild: ["RUN invalid"] } },
		{ Config: { Volumes: { "/unsafe": {} } } },
		{ Config: { Env: ["PATH:invalid"] } },
	])
		assert.throws(() => reviewedBase({ ...baseImage(), ...patch }, STOCK, RESOLVED, "amd64"));
	readPullProgress(Buffer.from('{"status":"Status: Image is up to date for fixture"}\n'));
	for (const body of [
		'{"status":"Pull complete"}\n',
		'{"status":"Status: Image is up to date for fixture"}',
		'{"errorDetail":{"message":"hidden"}}\n',
	])
		assert.throws(
			() => readPullProgress(Buffer.from(body)),
			(error: Error) => !error.message.includes("hidden"),
		);
});

function mux(data: Buffer, kind = 1) {
	const prefix = Buffer.alloc(8);
	prefix[0] = kind;
	prefix.writeUInt32BE(data.length, 4);
	return Buffer.concat([prefix, data]);
}

it("keeps the fixed root console separate and verifies exact readback, file modes and ownership", () => {
	const binary = daemonFixture();
	const install = bootstrapExec("install", binary.length, "1000:1000");
	assert.deepEqual(
		{ ...install, Cmd: [] },
		{
			AttachStdin: true,
			AttachStdout: true,
			AttachStderr: true,
			Privileged: false,
			User: "0:0",
			WorkingDir: "/",
			Tty: false,
			Cmd: [],
			Env: ["PATH=/usr/bin:/bin:/usr/sbin:/sbin:/nix/var/nix/profiles/default/bin"],
		},
	);
	assert.deepEqual(install.Cmd.slice(0, 3), ["/bin/sh", "-eu", "-c"]);
	assert.match(install.Cmd[3]!, /^head -c "\$1" > \/usr\/local\/libexec\/\.pi-env-setup$/m);
	assert.doesNotMatch(install.Cmd[3]!, /\b(curl|wget|gzip|tar|sudo)\b/);
	assert.equal(install.Cmd.at(-1), String(binary.length));
	assert.throws(() => bootstrapExec("install", 17 * 1024 * 1024, "1000:1000"));
	assert.throws(() => bootstrapExec("install", binary.length, "0:0"));
	assert.equal(bootstrapExec("home", 0, "1000:1000").User, "1000:1000");
	const output = Buffer.concat([
		Buffer.from("0:0:755\n0:0:555\n0:0:444\n0:0:444\n"),
		binary,
		Buffer.from(PI_ENV_LICENSE + PI_ENV_NOTICES),
	]);
	verifyReadback(output, binary);
	for (const at of [0, 24, output.length - 1]) {
		const corrupted = Buffer.from(output);
		corrupted[at] = corrupted[at]! ^ 1;
		assert.throws(() => verifyReadback(corrupted, binary), /did not match/);
	}
});

it(
	"the fixed installer finishes on exact stdin length without EOF on a Linux userland",
	{ skip: process.platform !== "linux" },
	async (t) => {
		const dir = await mkdtemp(join(tmpdir(), "pm-console-command-"));
		t.after(() => rm(dir, { recursive: true, force: true }));
		await chmod(dir, 0o755);
		const owner = await stat(dir);
		const bytes = Buffer.alloc(140 * 1024, 0xac);
		const args = bootstrapExec("install", bytes.length, "1000:1000").Cmd.slice();
		// Adapt only the fixed mount path and its owner for this non-container test.
		args[3] = args[3]!
			.replaceAll("/usr/local/libexec", `'${dir.replaceAll("'", "'\\''")}'`)
			.replace("= 0:0:755", `= ${owner.uid}:${owner.gid}:755`);
		const child = spawn(args[0]!, args.slice(1), { stdio: ["pipe", "ignore", "ignore"] });
		try {
			child.stdin.on("error", () => {});
			child.stdin.write(bytes); // Deliberately keep stdin open until the process exits.
			assert.deepEqual(await once(child, "exit", { signal: AbortSignal.timeout(2000) }), [0, null]);
			assert.deepEqual(await readFile(join(dir, "pi-env")), bytes);
			assert.equal((await stat(join(dir, "pi-env"))).mode & 0o777, 0o555);
			assert.equal(await readFile(join(dir, "LICENSE.pi-env"), "utf8"), PI_ENV_LICENSE);
			assert.equal(await readFile(join(dir, "THIRD_PARTY_NOTICES.pi-env.md"), "utf8"), PI_ENV_NOTICES);
		} finally {
			child.kill();
		}
	},
);

it("streams exact bytes with backpressure and no client EOF; refuses truncated, oversized or cancelled output", async (t) => {
	const binary = Buffer.alloc(600 * 1024, 0xad);
	let behavior: (socket: Socket) => void = () => {};
	const server = createServer((socket) => behavior(socket));
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	t.after(() => server.close());
	const address = server.address();
	assert.ok(address && typeof address !== "string");
	const call = async (input?: Buffer, active = AbortSignal.timeout(2000)) => {
		const client = connect(address.port, "127.0.0.1");
		await once(client, "connect");
		return transferConsole(client, input, 32, active);
	};
	let bytes = 0;
	behavior = (socket) => {
		socket.on("data", (part) => {
			assert.ok(part.every((byte) => byte === 0xad));
			bytes += part.length;
			if (bytes === binary.length)
				socket.end(Buffer.concat([mux(Buffer.from("ignored"), 2), mux(Buffer.from("done"))]));
		});
	};
	assert.equal((await call(binary)).toString(), "done");
	assert.equal(bytes, binary.length);
	behavior = (socket) => socket.end(mux(Buffer.from("truncated")).subarray(0, 12));
	await assert.rejects(call(), /incomplete/);
	behavior = (socket) => socket.end(mux(Buffer.alloc(33)));
	await assert.rejects(call(), /exceeded/);
	behavior = () => {};
	await assert.rejects(call(undefined, AbortSignal.timeout(100)), /aborted/);
});

const savedAuth = { apiKey: "synthetic", baseUrl: "https://fixture.invalid/api", allowInsecureTls: false };
const changed = () => new Error("saved source changed");

it("runs a 4-second same-source heartbeat while slower stock inspections are outstanding", async () => {
	const gate = createSavedConnectionGate<string, string>((a, b) => a === b, changed);
	const firstRead = Promise.withResolvers<void>();
	const releaseSlowReads = Promise.withResolvers<void>();
	const saved = async () => "saved";
	const source = "shared-source";
	let inspected = false;
	let sent = false;
	const making = gate.run(source, AbortSignal.timeout(10000), saved, saved, async (_state, guard) => {
		const writes = inspectBeforeMachineWrite(
			{ ...savedAuth, dispatch: guard.dispatch },
			async () => {
				for (let i = 0; i < 4; i++)
					await guard.dispatch(async () => {
						if (i === 0) firstRead.resolve();
						await Promise.all([pause(1100, undefined, { signal: guard.signal }), releaseSlowReads.promise]);
					});
				inspected = true;
			},
			async () => {},
			guard.signal,
		);
		return writes.dispatch!(
			async () => {
				sent = true;
				return "created";
			},
			async () => {},
		);
	});
	try {
		await firstRead.promise;
		const heartbeat = await gate.run(source, AbortSignal.timeout(CHECK_MS), saved, saved, (_state, guard) =>
			guard.dispatch(async () => "live"),
		);
		assert.equal(heartbeat, "live");
		assert.equal(inspected, false);
		assert.equal(sent, false);
	} finally {
		releaseSlowReads.resolve();
	}
	assert.equal(await making, "created");
});

it("refuses stale inspections, revoked permissions and changed revisions at queued dispatch", async () => {
	for (const drift of ["inspection age", "authority", "revision", "plan expiry"] as const) {
		const gate = createSavedConnectionGate<string, string>((a, b) => a === b, changed);
		const queued = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let time = 0;
		let allowed = true;
		let expired = false;
		let revision = "first";
		let writes = 0;
		const result = gate.run(
			"source",
			AbortSignal.timeout(4000),
			async () => revision,
			async () => revision,
			async (_state, guard) => {
				const checked = inspectBeforeMachineWrite(
					{
						...savedAuth,
						dispatch: (start, approve) => {
							const waiting = guard.dispatch(start, approve);
							queued.resolve();
							return waiting;
						},
					},
					async () => {
						void gate.edit("source", guard.signal, () => release.promise);
					},
					async () => {
						if (!allowed) throw new Error("permissions revoked");
					},
					guard.signal,
					() => time,
				);
				return checked.dispatch!(
					async () => {
						writes++;
					},
					async () => {
						if (expired) throw new Error("plan expired");
					},
				);
			},
		);
		const refused = assert.rejects(
			result,
			/inspection became stale|permissions revoked|saved source changed|plan expired/,
		);
		await queued.promise;
		if (drift === "inspection age") time = 2000;
		if (drift === "authority") allowed = false;
		if (drift === "revision") revision = "replacement";
		if (drift === "plan expiry") expired = true;
		release.resolve();
		await refused;
		assert.equal(writes, 0, drift);
	}
});
