// This native Machine connector implements just the pi-env pipe operations used by provisioning.
// It never starts a shell or contacts the network.
import { appendFileSync, existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { constant, defineFacet, type FolderPath, obj, plugin } from "@earendil-works/pi-roam/v1";
import { Machine } from "@earendil-works/pi-roam/v1/environments";
import { Connection, RemoteExecutionEnv, thingServer } from "@earendil-works/pi-roam/v1/server";
import { MachineHosts } from "@earendil-works/pi-roam/v1/server/environments";

const fixture = plugin("test.hydramachine");
export const Fixture = fixture.thing("machine", { implements: Machine, version: 1, input: obj({}), ticks: {} });

export default defineFacet((host, self) => {
	thingServer(host, Fixture, { implement: () => ({ status: constant("ready" as const) }) });
	self.contribute(MachineHosts, {
		kind: Fixture.name,
		async connect(machine) {
			const dir = process.env.PI_HYDRA_DIR!;
			const connection = new Connection({
				transport: async (token, events) => {
					let processId = 0;
					let record = "";
					let wait: ReturnType<typeof setInterval> | undefined;
					const send = (type: number, id: number, json: object, payload = Buffer.alloc(0)) => {
						const body = Buffer.from(JSON.stringify(json));
						const frame = Buffer.alloc(13);
						frame.writeUInt32BE(9 + body.length + payload.length);
						frame.writeUInt8(type, 4);
						frame.writeUInt32BE(id, 5);
						frame.writeUInt32BE(body.length, 9);
						events.data(Buffer.concat([frame, body, payload]));
					};
					events.data(Buffer.from(`PI-ENV ${token}\n`));
					return {
						write(data) {
							const frame = Buffer.from(data);
							if (frame[4] !== 1) return;
							const id = frame.readUInt32BE(5);
							const len = frame.readUInt32BE(9);
							const req = JSON.parse(frame.subarray(13, 13 + len).toString());
							queueMicrotask(() => {
								if (req.op === "hello") {
									send(2, id, {
										protocol: 1,
										os: readFileSync(join(dir, "mode"), "utf8") === "nonlinux" ? "macos" : "linux",
										arch: "x86_64",
										home: dir,
										separator: "/",
										features: ["process"],
									});
								} else if (req.op === "process") {
									processId = id;
									record = "";
									appendFileSync(join(dir, "trace"), `${JSON.stringify(req)}\n`);
									const mode = readFileSync(join(dir, "mode"), "utf8");
									send(4, id, { kind: "started", pid: 7 });
									const stdout = (text: string) =>
										send(4, id, { kind: "output", stream: "stdout" }, Buffer.from(text));
									const ready = () => {
										// Simulate checksum output on stderr and a split readiness line on stdout.
										send(4, id, { kind: "output", stream: "stderr" }, Buffer.from("bundle: OK\n"));
										stdout("hydra-inst");
										stdout("aller-ready-v1\n");
									};
									if (mode === "paused") {
										wait = setInterval(() => {
											if (!existsSync(join(dir, "resume"))) return;
											clearInterval(wait);
											ready();
										}, 10);
										wait.unref();
									} else if (mode === "nonroot" || mode === "no-ready") {
										send(2, id, { exitCode: mode === "no-ready" ? 0 : 1 });
									} else if (mode === "unexpected") {
										stdout("unexpected output\n");
										ready();
										send(2, id, { exitCode: 0 });
									} else ready();
								} else if (req.op === "processWrite") {
									appendFileSync(join(dir, "writes"), "write\n");
									record += frame.subarray(13 + len).toString();
									send(2, id, {});
								} else if (req.op === "processCloseStdin") {
									const [peer, route, slot, ticket] = record.trimEnd().split(" ");
									const folder = join(dir, slot!);
									const valid =
										peer === "0".repeat(64) &&
										route === "public" &&
										ticket === readFileSync(join(folder, "invite"), "utf8");
									const mode = readFileSync(join(dir, "mode"), "utf8");
									if (mode === "lost") {
										events.end("fixture disconnected after writing stdin");
										return;
									}
									if (valid && mode === "ok") {
										unlinkSync(join(folder, "invite"));
										writeFileSync(join(folder, "peer"), "3".repeat(64), { mode: 0o600 });
									}
									// An untrusted remote could echo the invitation. It must not reach results or logs.
									send(4, processId, { kind: "output", stream: "stderr" }, Buffer.from(record));
									send(2, id, {});
									send(2, processId, { exitCode: valid && ["ok", "unconfirmed"].includes(mode) ? 0 : 1 });
								}
							});
						},
						close() {
							clearInterval(wait);
						},
					};
				},
			});
			const env = new RemoteExecutionEnv({ connection, id: machine, cwd: "/" });
			return {
				host: {
					env,
					home: "/" as FolderPath,
					platform: "posix",
					hidden: [],
					fetch: async () => {
						throw new Error("fixture does not fetch");
					},
					uploads: dir,
				},
				close: () => {
					void connection.close();
				},
			};
		},
	});
});
