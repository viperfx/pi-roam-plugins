import { mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { caseServer } from "@earendil-works/pi-roam/v1/testing";
import { testBrowser } from "../../../shared/test/test-browser.ts";

export { server } from "../../../shared/test/test-browser.ts";

export async function changeScheme(scheme: "dark" | "light") {
	caseServer();
	await testBrowser().colorScheme(scheme);
}

export async function setBrowserViewport(width: number, height: number, scheme: "dark" | "light" = "light") {
	caseServer();
	const browser = testBrowser();
	await browser.call("Emulation.setDeviceMetricsOverride", {
		width,
		height,
		deviceScaleFactor: 2,
		mobile: width <= 480,
	});
	await browser.colorScheme(scheme);
}

export async function captureKanbanShot(fileName: string) {
	caseServer();
	const targetDir = process.env.KANBAN_SHOTS;
	if (!targetDir) return;
	const outPath = join(targetDir, fileName);
	await mkdir(dirname(outPath), { recursive: true });
	await testBrowser().evaluate("document.fonts.ready.then(() => new Promise(resolve => setTimeout(resolve, 160)))");
	await testBrowser().screenshot(outPath);
}
