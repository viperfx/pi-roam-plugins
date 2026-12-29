// Open a channel only after the server authorises a driver. Observers neither announce
// nor listen. The server still owns the driver slot, including cross-browser takeovers.
export class TerminalDriverCoordinator {
	readonly #channel: BroadcastChannel | undefined;

	constructor(key: string, onPaused: () => void) {
		if (typeof BroadcastChannel === "undefined") return;
		const channel = new BroadcastChannel(`rcarmo.webterm:driver:${key}`);
		this.#channel = channel;
		const id = Array.from(crypto.getRandomValues(new Uint32Array(4)), (n) => n.toString(16)).join("-");
		const at = Date.now();
		const announce = () => channel.postMessage({ type: "claim", id, at });
		channel.onmessage = ({ data }) => {
			if (
				data?.type !== "claim" ||
				typeof data.id !== "string" ||
				!Number.isSafeInteger(data.at) ||
				data.at < 0 ||
				data.id === id
			)
				return;
			if (data.at > at || (data.at === at && data.id > id)) onPaused();
			else announce();
		};
		announce();
	}

	dispose(): void {
		this.#channel?.close();
	}
}
