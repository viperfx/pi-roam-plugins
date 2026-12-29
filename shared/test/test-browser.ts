// Opt in with `// roam-test: server shared/test/scheme.node.ts` in a component file.
// componentPage exposes an initial scheme; only Browser supports changing it in place.
import { Browser } from "@earendil-works/pi-roam/v1/testing";

let browser: Browser | undefined;

export function server() {
	const original = Browser.prototype.open;
	function restore() {
		if (Browser.prototype.open === capture) Browser.prototype.open = original;
	}
	async function capture(this: Browser, ...args: Parameters<Browser["open"]>) {
		try {
			await original.apply(this, args);
			browser = this;
		} finally {
			restore();
		}
	}
	Browser.prototype.open = capture;
	return {
		reset: async () => browser?.colorScheme("light"),
		close() {
			restore();
			browser = undefined;
		},
	};
}

export function testBrowser() {
	if (!browser) throw new Error("Add // roam-test: server shared/test/scheme.node.ts to this file");
	return browser;
}
