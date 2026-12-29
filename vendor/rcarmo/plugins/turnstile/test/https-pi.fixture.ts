import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { request as upstream } from "node:http";
import { createServer, request } from "node:https";
import { connect } from "node:net";
import { join } from "node:path";
import type { Duplex } from "node:stream";
import { promisify } from "node:util";

const exec = promisify(execFile);
const first = "first.pi.test";
const second = "second.pi.test";
const unlisted = "unlisted.pi.test";

/** A test-only TLS terminator, keeping Host and Origin intact on the loopback hop to the disposable Pi. */
export async function httpsPi(root: string, upstreamPort: number) {
	const keyPath = join(root, "test-key.pem");
	const certPath = join(root, "test-cert.pem");
	await exec("openssl", [
		"req",
		"-x509",
		"-newkey",
		"rsa:2048",
		"-nodes",
		"-days",
		"1",
		"-subj",
		`/CN=${first}`,
		"-addext",
		`subjectAltName=DNS:${first},DNS:${second},DNS:${unlisted}`,
		"-keyout",
		keyPath,
		"-out",
		certPath,
	]);
	const cert = await readFile(certPath);
	const forwarded = new Set<Duplex>();
	const proxy = createServer({ cert, key: await readFile(keyPath) }, (incoming, response) => {
		const line = upstream(
			{
				hostname: "127.0.0.1",
				port: upstreamPort,
				method: incoming.method,
				path: incoming.url,
				headers: incoming.headers,
			},
			(r) => {
				response.writeHead(r.statusCode ?? 502, r.headers);
				r.pipe(response);
			},
		);
		line.on("error", () => {
			if (!response.headersSent) response.writeHead(502);
			response.end();
		});
		incoming.pipe(line);
	});
	proxy.on("upgrade", (incoming, socket, head) => {
		const link = connect(upstreamPort, "127.0.0.1");
		forwarded.add(socket);
		forwarded.add(link);
		socket.on("close", () => {
			forwarded.delete(socket);
			link.destroy();
		});
		link.on("close", () => {
			forwarded.delete(link);
			socket.destroy();
		});
		socket.on("error", () => link.destroy());
		link.on("error", () => socket.destroy());
		link.once("connect", () => {
			link.write(`${incoming.method} ${incoming.url} HTTP/${incoming.httpVersion}\r\n`);
			for (let i = 0; i < incoming.rawHeaders.length; i += 2)
				link.write(`${incoming.rawHeaders[i]}: ${incoming.rawHeaders[i + 1]}\r\n`);
			link.write("\r\n");
			if (head.length) link.write(head);
			socket.pipe(link).pipe(socket);
		});
	});
	await new Promise<void>((ok) => proxy.listen(0, "127.0.0.1", ok));
	const address = proxy.address();
	if (!address || typeof address === "string") throw new Error("TLS fixture did not listen");
	const port = address.port;
	const origin = (host: string) => `https://${host}:${port}`;
	const remove = randomBytes(32).toString("base64url");
	const fixture = join(root, "address-fixture");
	await mkdir(fixture);
	await writeFile(
		join(fixture, "plugin.json"),
		JSON.stringify({
			name: "test.local-addresses",
			title: "Disposable address fixture",
			description: "Registers test-only Pi addresses.",
			version: "0.1.0",
		}),
	);
	await writeFile(
		join(fixture, "server.ts"),
		`import { contribute, defineFacet, plugin } from "@earendil-works/pi-roam/v1";
import { Http } from "@earendil-works/pi-roam/v1/server";
const fixture = plugin("test.local-addresses");
export default defineFacet(host=>{
 contribute(host,fixture.id("addresses"),self=>{
  const addresses=self.writable(${JSON.stringify([`${first}:${port}`, `${second}:${port}`])});
  const routes={"POST /x/local-auth-test/drop-second":{public:true,handler:async req=>{
   if(req.provenance.kind!=="local" || req.headers.get("X-Local-Test-Key")!==${JSON.stringify(remove)}) return {kind:"error",status:403};
   addresses.set(${JSON.stringify([`${first}:${port}`])});
   return {kind:"json",value:{ok:true}};
  }}};
  self.contribute(Http,self.derive([addresses],([hosts])=>({hosts,routes})));
 });
});`,
	);
	function exchange(host: string, path: string, init?: { headers?: Record<string, string>; json?: unknown }) {
		return new Promise<{ status: number; headers: import("node:http").IncomingHttpHeaders; text: string }>(
			(ok, fail) => {
				const body = init?.json === undefined ? undefined : JSON.stringify(init.json);
				const req = request(
					{
						hostname: "127.0.0.1",
						servername: host,
						port,
						path,
						method: body === undefined ? "GET" : "POST",
						ca: cert,
						agent: false,
						headers: {
							Host: `${host}:${port}`,
							...(body === undefined
								? {}
								: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) }),
							...init?.headers,
						},
					},
					async (res) => {
						try {
							const chunks: Uint8Array[] = [];
							for await (const chunk of res) chunks.push(chunk);
							ok({
								status: res.statusCode ?? 0,
								headers: res.headers,
								text: Buffer.concat(chunks).toString("utf8"),
							});
						} catch (error) {
							fail(error);
						}
					},
				);
				req.setTimeout(5000, () => req.destroy(new Error("TLS test request timed out")));
				req.once("error", fail);
				req.end(body);
			},
		);
	}
	return {
		fixture,
		first: origin(first),
		second: origin(second),
		firstRp: first,
		secondRp: second,
		unlisted,
		chromiumResolver: `--host-resolver-rules=MAP ${first} 127.0.0.1, MAP ${second} 127.0.0.1`,
		exchange,
		status: async (host: string, path: string) => (await exchange(host, path)).status,
		async dropSecond() {
			return (
				await fetch(`http://localhost:${upstreamPort}/x/local-auth-test/drop-second`, {
					method: "POST",
					headers: { "X-Local-Test-Key": remove },
				})
			).status;
		},
		async close() {
			for (const socket of forwarded) socket.destroy();
			await new Promise<void>((ok) => proxy.close(() => ok()));
		},
	};
}
