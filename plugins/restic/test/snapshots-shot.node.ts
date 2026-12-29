import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { testBrowser } from "../../../shared/test/test-browser.ts";

export { server } from "../../../shared/test/test-browser.ts";

export async function captureRestic(scheme: "dark" | "light") {
	const directory = process.env.PI_ROAM_SHOTS;
	if (!directory) return;
	const screenshot = (await testBrowser().call("Page.captureScreenshot", {
		format: "png",
		captureBeyondViewport: false,
	})) as { data: string };
	await writeFile(
		join(directory, scheme === "dark" ? "restic-snapshots-dark.png" : "restic-snapshots.png"),
		Buffer.from(screenshot.data, "base64"),
	);
}
