import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import { WEBTERM_RUNTIME_WASM_PATH } from "../contract.ts";
import type { GhosttyRuntimeGlobal } from "../ghostty-client.ts";

/** A local renderer/PTY boundary. Exercises browser focus and the real pane controller, without a daemon or WASM. */
export function terminalFixture(test: TestContext, access: "use" | "read", stream?: Promise<void>, inputs?: string[]) {
	class Terminal {
		readonly input = document.createElement("textarea");
		readonly options: { theme?: unknown } = {};
		constructor(options: { disableStdin: boolean }) {
			this.input.setAttribute("aria-label", "Webterm input");
			this.input.readOnly = options.disableStdin;
		}
		loadAddon() {}
		async openAsync(target: HTMLElement) {
			target.append(this.input);
		}
		onData(send: (text: string) => void) {
			this.input.addEventListener("input", () => send(this.input.value));
		}
		onResize() {}
		resize() {}
		getSelectionPosition() {
			return undefined;
		}
		focus() {
			this.input.focus();
		}
		dispose() {
			this.input.remove();
		}
	}
	class SearchAddon {
		#report?: (result: { resultIndex: number; resultCount: number }) => void;
		onDidChangeResults(report: (result: { resultIndex: number; resultCount: number }) => void) {
			this.#report = report;
		}
		refresh(query: string) {
			this.#report?.({ resultIndex: query ? 0 : -1, resultCount: query ? 1 : 0 });
		}
		findNext(query: string) {
			this.refresh(query);
		}
		findPrevious(query: string) {
			this.refresh(query);
		}
		clearDecorations() {
			this.refresh("");
		}
		dispose() {
			this.#report = undefined;
		}
	}
	window.__rcarmoGhosttyWeb = {
		Ghostty: { loadFromBytes: async () => ({}) },
		Terminal,
		FitAddon: class {
			fit() {}
		},
		SearchAddon,
	} as unknown as GhosttyRuntimeGlobal;
	test.after(() => {
		delete window.__rcarmoGhosttyWeb;
	});
	const fetch = globalThis.fetch;
	test.mock.method(globalThis, "fetch", (input: RequestInfo | URL, init?: RequestInit) =>
		input === WEBTERM_RUNTIME_WASM_PATH ? Promise.resolve(new Response()) : fetch(input, init),
	);

	const NativeSocket = WebSocket;
	const Socket = new Proxy(NativeSocket, {
		construct(target, args: ConstructorParameters<typeof WebSocket>, newTarget) {
			const url = new URL(args[0]);
			if (!url.pathname.startsWith("/x/rcarmo.webterm/pty/")) return Reflect.construct(target, args, newTarget);
			assert.equal(url.host, location.host);
			assert.match(url.pathname, /^\/x\/rcarmo\.webterm\/pty\/fixture_\d+$/);
			const socket = {
				readyState: NativeSocket.OPEN as number,
				bufferedAmount: 0,
				onmessage: undefined as ((event: MessageEvent<string>) => void) | undefined,
				send(text: string) {
					const [kind, value] = JSON.parse(text) as [string, string];
					if (kind === "stdin" && inputs) inputs.push(value);
					else assert.equal(kind, "resize", "the pane must not send terminal input in these cases");
				},
				close() {
					socket.readyState = NativeSocket.CLOSED;
				},
			};
			queueMicrotask(async () => {
				await stream;
				if (socket.readyState !== NativeSocket.OPEN) return;
				socket.onmessage?.(
					new MessageEvent("message", { data: JSON.stringify(["stream", { access, cols: 100, rows: 30 }]) }),
				);
				socket.onmessage?.(new MessageEvent("message", { data: '["ready",{}]' }));
			});
			return socket;
		},
	});
	test.mock.method(globalThis, "WebSocket", Socket);
}
