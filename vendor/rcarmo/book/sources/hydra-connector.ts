import { join } from "node:path";
import {
	Connection,
	connectionFetch,
	placedFolder,
	RemoteExecutionEnv,
	remoteUploadsDir,
} from "@earendil-works/pi-roam/v1/server";
import { keptTerminals, type MachineConnector } from "@earendil-works/pi-roam/v1/server/environments";
import { Hydra } from "./contract.ts";
import { slotOf } from "./invite.ts";
import { stream } from "./transport.ts";
export function connector(directory: () => string): MachineConnector {
	return {
		kind: Hydra.name,
		async connect(machine, ctx) {
			const socket = join(directory(), "connect");
			const connection = new Connection({
				transport: (token, events, signal) => stream(socket, slotOf(machine), token, events, signal),
			});
			try {
				const info = await connection.info(ctx.abortSignal);
				const env = new RemoteExecutionEnv({ connection, id: `rcarmo.hydra:${machine}`, cwd: "/" });
				const home = await placedFolder(env, info.home, ctx);
				if (!home.ok) throw home.error;
				const http = connectionFetch(connection);
				return {
					host: {
						env,
						hidden: [],
						platform: "posix",
						home: home.value,
						uploads: remoteUploadsDir(info),
						terminals: keptTerminals(connection),
						fetch: http.fetch,
					},
					close: () => {
						http.close();
						connection.close();
					},
				};
			} catch (error) {
				connection.close();
				throw error;
			}
		},
	};
}
