import { testBrowser } from "../../../shared/test/test-browser.ts";

export async function tap(x: number, y: number) {
	const browser = testBrowser();
	await browser.call("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
	await browser.call("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
}
