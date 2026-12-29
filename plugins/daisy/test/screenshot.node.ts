import { join } from "node:path";
import { testBrowser } from "../../../shared/test/test-browser.ts";

export async function captureDaisyPane() {
	const directory = process.env.DAISY_SHOTS;
	if (!directory) return;
	const browser = testBrowser();
	for (const [width, height, suffix] of [
		[760, 630, ""],
		[390, 950, "-narrow"],
	] as const) {
		await browser.call("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
		await browser.evaluate("document.fonts.ready");
		for (const scheme of ["light", "dark"] as const) {
			await browser.colorScheme(scheme);
			await browser.evaluate("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))");
			await browser.screenshot(join(directory, `daisy-pane${suffix}${scheme === "dark" ? "-dark" : ""}.png`));
		}
	}
}
