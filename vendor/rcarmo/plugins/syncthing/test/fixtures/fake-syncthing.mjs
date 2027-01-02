#!/usr/bin/env node
// A stand-in for the Syncthing 2 binary: `generate` writes a profile, `serve` answers the REST
// endpoints this plugin uses on the given Unix socket. Its state lives in `state.json` beside
// this script, so a test can add pending requests or change configuration between calls.

import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const stateFile = join(here, "state.json");
const MY_ID = "PIPIPIP-PIPIPIP-PIPIPIP-PIPIPIP-PIPIPIP-PIPIPIP-PIPIPIP-PIPIPIP";
const arg = (name) => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);

function initial() {
	const device = {
		deviceID: "",
		name: "",
		addresses: ["dynamic"],
		paused: false,
		autoAcceptFolders: false,
		introducer: false,
	};
	return {
		config: {
			devices: [{ ...device, deviceID: MY_ID, name: "pi" }],
			folders: [],
			options: {
				listenAddresses: ["default"],
				globalAnnounceEnabled: false,
				localAnnounceEnabled: true,
				relaysEnabled: false,
				natEnabled: false,
				maxSendKbps: 0,
				maxRecvKbps: 0,
			},
			defaults: {
				device,
				folder: {
					id: "",
					label: "",
					path: "",
					type: "sendreceive",
					paused: false,
					devices: [],
					versioning: { type: "", params: {} },
				},
			},
		},
		pendingDevices: {},
		pendingFolders: {},
		folderErrors: {},
	};
}
const load = () => {
	try {
		return JSON.parse(readFileSync(stateFile, "utf8"));
	} catch {
		const state = initial();
		writeFileSync(stateFile, JSON.stringify(state));
		return state;
	}
};
const save = (state) => writeFileSync(stateFile, JSON.stringify(state));

const command = process.argv[2];
const home = arg("home");
if (command === "generate") {
	mkdirSync(home, { recursive: true });
	writeFileSync(
		join(home, "config.xml"),
		`<configuration version="52">
    <gui enabled="true" tls="false">
        <apikey>fakeKey123</apikey>
    </gui>
    <options>
        <globalAnnounceEnabled>true</globalAnnounceEnabled>
        <relaysEnabled>true</relaysEnabled>
        <natEnabled>true</natEnabled>
        <crashReportingEnabled>true</crashReportingEnabled>
    </options>
</configuration>
`,
	);
	process.exit(0);
}
if (command !== "serve") process.exit(2);
const socket = arg("gui-address")?.replace(/^unix:\/\//, "");
const key = /<apikey>([^<]+)<\/apikey>/.exec(readFileSync(join(home, "config.xml"), "utf8"))?.[1];
load();
const server = createServer((req, res) => {
	const send = (status, body) => {
		res.writeHead(status, { "Content-Type": "application/json" });
		res.end(body === undefined ? "" : JSON.stringify(body));
	};
	if (req.headers["x-api-key"] !== key) return send(403, { error: "forbidden" });
	const url = new URL(req.url, "http://localhost");
	const path = url.pathname.replace(/^\/rest\//, "");
	let body = "";
	req.on("data", (chunk) => {
		body += chunk;
	});
	req.on("end", () => {
		const state = load();
		const { config } = state;
		if (req.method === "GET" && path === "system/ping") return send(200, { ping: "pong" });
		if (req.method === "GET" && path === "system/status") return send(200, { myID: MY_ID });
		if (req.method === "GET" && path === "system/version") return send(200, { version: "v2.2.0-fake" });
		if (req.method === "GET" && path === "system/connections")
			return send(200, {
				connections: Object.fromEntries(
					config.devices.map((d) => [d.deviceID, { connected: d.deviceID !== MY_ID }]),
				),
			});
		if (req.method === "GET" && path === "config") return send(200, config);
		if (req.method === "PUT" && path === "config") {
			state.config = JSON.parse(body);
			save(state);
			return send(200);
		}
		if (path === "cluster/pending/devices") {
			if (req.method === "DELETE") {
				delete state.pendingDevices[url.searchParams.get("device")];
				save(state);
				return send(200);
			}
			// A device that paired is no longer pending, as in Syncthing.
			for (const d of config.devices) delete state.pendingDevices[d.deviceID];
			return send(200, state.pendingDevices);
		}
		if (path === "cluster/pending/folders") {
			if (req.method === "DELETE") {
				const folder = url.searchParams.get("folder");
				delete state.pendingFolders[folder]?.offeredBy?.[url.searchParams.get("device")];
				save(state);
				return send(200);
			}
			// An offer stays pending until the folder is shared with the offering device, as in Syncthing.
			for (const f of config.folders)
				for (const d of f.devices) delete state.pendingFolders[f.id]?.offeredBy?.[d.deviceID];
			return send(200, state.pendingFolders);
		}
		if (path === "db/status")
			return send(200, {
				state: "idle",
				needTotalItems: 0,
				errors: 0,
				error: state.folderErrors[url.searchParams.get("folder")] ?? "",
			});
		if (path === "db/completion") return send(200, { remoteState: "valid", completion: 100 });
		return send(404, { error: "unknown endpoint" });
	});
});
rmSync(socket, { force: true });
server.listen(socket);
const stop = () => server.close(() => process.exit(0));
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
