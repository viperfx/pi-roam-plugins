import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { createServer as createTlsServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import { parseReleaseBase, verifiedBundleCommand } from "../release-download.ts";

it("validates the parsed release base and restricts fixture HTTP to literal loopback with a port", () => {
	assert.deepEqual(
		parseReleaseBase("https://github.com/rcarmo/pi-roam-plugins/releases/download/pi-roam-hydra-v0.3.0/"),
		{
			base: "https://github.com/rcarmo/pi-roam-plugins/releases/download/pi-roam-hydra-v0.3.0",
			protocol: "https",
		},
	);
	const loopback = "http://127.0.0.1:8080/release";
	assert.equal(parseReleaseBase(loopback), undefined);
	assert.deepEqual(parseReleaseBase(loopback, true), { base: loopback, protocol: "loopback" });
	for (const base of [
		"http://release.invalid:8080/release",
		"http://localhost:8080/release",
		"http://127.1:8080/release",
		"http://127.0.0.1",
		"http://127.0.0.1:0/release",
		"https://mirror.invalid:65536/release",
		"https:///mirror.invalid/release",
		"https://user@mirror.invalid/release",
		"https://mirror.invalid/release?x=1",
		"https://mirror.invalid/release#anchor",
		"https://mirror.invalid/release\n",
	]) {
		assert.equal(parseReleaseBase(base, true), undefined, base);
	}
});

const asset = "pi-roam-hydra-linux-x64.tar.gz";
async function fixture(t: TestContext) {
	const dir = await mkdtemp(join(tmpdir(), "hydra-release-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	await writeFile(join(dir, "marker"), "fixture archive\n");
	assert.equal(spawnSync("tar", ["-czf", "fixture.tar.gz", "marker"], { cwd: dir }).status, 0);
	const archive = await readFile(join(dir, "fixture.tar.gz"));
	const hash = createHash("sha256").update(archive).digest("hex");
	// curl must ignore root's configuration, even if it would otherwise fail to run.
	await writeFile(join(dir, ".curlrc"), "invalid-fixture-option\n");
	return {
		dir,
		archive,
		async run(name: string, url: string, limits?: { bytes: number; seconds: number }) {
			const release = parseReleaseBase(url, true);
			assert.ok(release);
			const cwd = join(dir, name);
			await mkdir(cwd);
			const script = [
				`base=$1 a=x64 h=$2`,
				...verifiedBundleCommand(release.protocol, limits),
				// Like the native provisioning transport, stdin is already queued. Only the installer should read it.
				`IFS= read -r line && [ "$line" = 'synthetic input' ]`,
			].join("\n");
			const status = await new Promise<number | null>((resolve, reject) => {
				const child = spawn("sh", ["-eu", "-c", script, "fixture", release.base, hash], {
					cwd,
					stdio: ["pipe", "ignore", "ignore"],
					timeout: 8000,
					env: {
						PATH: "/usr/bin:/bin",
						HOME: dir,
						CURL_HOME: dir,
						CURL_CA_BUNDLE: join(dir, "cert.pem"),
						http_proxy: "http://127.0.0.1:0", // Loopback fixture mode must bypass configured proxies.
					},
				});
				child.on("error", reject);
				child.on("close", resolve);
				child.stdin.on("error", reject);
				child.stdin.end("synthetic input\n");
			});
			return { status, marker: join(cwd, "marker"), bundle: join(cwd, "bundle") };
		},
	};
}

async function listen(t: TestContext, server: Server) {
	t.after(() => {
		server.closeAllConnections();
		return new Promise<void>((resolve) => server.close(() => resolve()));
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	assert.ok(address && typeof address !== "string");
	return address.port;
}

it("follows a release-to-asset HTTPS redirect, refuses downgrade and stops redirect loops", async (t) => {
	const { dir, archive, run } = await fixture(t);
	const keys = spawnSync(
		"openssl",
		[
			"req",
			"-x509",
			"-nodes",
			"-newkey",
			"rsa:2048",
			"-subj",
			"/CN=localhost",
			"-addext",
			"subjectAltName=DNS:localhost,IP:127.0.0.1",
			"-days",
			"1",
			"-keyout",
			"key.pem",
			"-out",
			"cert.pem",
		],
		{ cwd: dir },
	);
	assert.equal(keys.status, 0, "the offline TLS fixture needs OpenSSL");
	const tls = { key: await readFile(join(dir, "key.pem")), cert: await readFile(join(dir, "cert.pem")) };
	let httpRequests = 0;
	const httpPort = await listen(
		t,
		createServer((_req, res) => {
			httpRequests++;
			res.end(archive);
		}),
	);
	const requests: string[] = [];
	const assetPort = await listen(
		t,
		createTlsServer(tls, (req, res) => {
			requests.push(req.url ?? "");
			res.end(archive);
		}),
	);
	let loops = 0;
	const releasePort = await listen(
		t,
		createTlsServer(tls, (req, res) => {
			const path = req.url ?? "";
			requests.push(path);
			if (path.startsWith("/release/")) {
				res.writeHead(302, { Location: `https://localhost:${assetPort}/asset?variant=fixture&tag=release` });
			} else if (path.startsWith("/downgrade/")) {
				res.writeHead(302, { Location: `http://127.0.0.1:${httpPort}/asset` });
			} else {
				loops++;
				res.writeHead(302, { Location: path });
			}
			// A redirect with an otherwise valid bundle must still satisfy the scheme policy.
			res.end(archive);
		}),
	);
	const base = `https://127.0.0.1:${releasePort}`;
	const success = await run("ok", `${base}/release`);
	assert.equal(success.status, 0);
	assert.equal(await readFile(success.marker, "utf8"), "fixture archive\n");
	assert.deepEqual(requests, [`/release/${asset}`, "/asset?variant=fixture&tag=release"]);
	for (const name of ["downgrade", "loop"]) {
		const failure = await run(name, `${base}/${name}`);
		assert.equal(failure.status, 1);
		await assert.rejects(stat(failure.marker), { code: "ENOENT" });
	}
	assert.equal(httpRequests, 0);
	assert.equal(loops, 6);
});

it("caps lengthless bundles and stalled bodies before extraction, and checks curl's exit status", async (t) => {
	const { archive, run } = await fixture(t);
	const bytes = 4096;
	let redirected = 0;
	const port = await listen(
		t,
		createServer((req, res) => {
			const mode = req.url?.split("/")[1];
			if (mode === "redirect") {
				res.writeHead(302, { Location: `/target/${asset}` });
				res.end(archive);
			} else if (mode === "chunked") {
				res.write(Buffer.alloc(bytes * 2));
				res.end();
			} else if (mode === "declared") {
				res.writeHead(200, { "Content-Length": bytes * 2 });
				res.end(Buffer.alloc(bytes * 2));
			} else if (mode === "truncated") {
				res.writeHead(200, { "Content-Length": archive.length + 1, Connection: "close" });
				res.end(archive); // Exact hash, but curl must reject the incomplete response.
			} else if (mode === "stall") {
				res.writeHead(200, { "Content-Length": archive.length });
				res.write(archive.subarray(0, 1));
			} else {
				if (mode === "target") redirected++;
				res.end(archive);
			}
		}),
	);
	const base = `http://127.0.0.1:${port}`;
	const limits = { bytes, seconds: 1 };
	assert.equal((await run("loopback", `${base}/valid`, limits)).status, 0);
	for (const mode of ["redirect", "chunked", "declared", "truncated", "stall"]) {
		const failure = await run(mode, `${base}/${mode}`, limits);
		assert.equal(failure.status, 1, mode);
		await assert.rejects(stat(failure.marker), { code: "ENOENT" });
		const bundle = await stat(failure.bundle).catch((error: NodeJS.ErrnoException) => {
			if (error.code !== "ENOENT") throw error;
		});
		assert.ok((bundle?.size ?? 0) <= bytes, mode);
	}
	assert.equal(redirected, 0);
});
