import { join } from "node:path";
import { testBrowser } from "../../../shared/test/test-browser.ts";

export async function saveSnapshot(view: "pane" | "details", width: number, scheme: "light" | "dark") {
	const dir = process.env.GITEA_SCREENSHOTS;
	if (dir) await testBrowser().screenshot(join(dir, `gitea-${view}-${width}-${scheme}.png`));
}

export async function pressRight() {
	const key = { key: "ArrowRight", code: "ArrowRight", windowsVirtualKeyCode: 39 };
	await testBrowser().call("Input.dispatchKeyEvent", { type: "keyDown", ...key });
	await testBrowser().call("Input.dispatchKeyEvent", { type: "keyUp", ...key });
}
