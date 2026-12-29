import { createConnection } from "node:net";
import { join } from "node:path";
import type { LinkPath } from "./contract.ts";
import { slotOf } from "./grants.ts";

// A '?' frame is never a valid open frame, including on an older daemon.
// This query cannot start pi-env, and returns only a fixed path category.
export async function readPath(dir: string, machine: string, signal: AbortSignal): Promise<LinkPath> {
	const client = createConnection({ path: join(dir, "connect"), signal });
	const timer = setTimeout(() => client.destroy(new Error("Hydra parent timeout")), 1500);
	try {
		client.write(`?${slotOf(machine)}`);
		let data = "";
		for await (const chunk of client) {
			data += chunk.toString("utf8");
			if (data.length > 11) return "unavailable";
		}
		switch (data) {
			case "direct\n":
				return "direct";
			case "relay\n":
				return "relay";
			case "offline\n":
				return "offline";
			case "connecting\n":
				return "connecting";
			default:
				return "unavailable";
		}
	} catch {
		return "unavailable";
	} finally {
		clearTimeout(timer);
		client.destroy();
	}
}
