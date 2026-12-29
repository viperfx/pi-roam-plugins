import { join } from "node:path";
import { testBrowser } from "../../../shared/test/test-browser.ts";

export async function tap(x: number, y: number) {
	const browser = testBrowser();
	await browser.call("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
	await browser.call("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
}

export async function emulateForcedColors() {
	await testBrowser().call("Emulation.setEmulatedMedia", { features: [{ name: "forced-colors", value: "active" }] });
}

export async function capture(name: string) {
	const target = process.env.SUBSCRIPTIONS_BAR_SHOTS;
	if (target) {
		await testBrowser().evaluate("document.fonts.ready.then(() => new Promise(resolve => setTimeout(resolve, 180)))");
		await testBrowser().screenshot(join(target, `subscriptions-bars-${name}.png`));
	}
}
