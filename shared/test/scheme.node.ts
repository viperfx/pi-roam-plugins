// The SDK loads each .node.ts again per case. Keep the captured instance in the setup's shared module.
import { caseServer } from "@earendil-works/pi-roam/v1/testing";
import { testBrowser } from "./test-browser.ts";

export { server } from "./test-browser.ts";

export async function changeScheme(scheme: "dark" | "light") {
	caseServer(); // only in the lifetime of the calling test
	await testBrowser().colorScheme(scheme);
}
