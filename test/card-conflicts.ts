// Pi logs an error in the browser's console where two plugins give one tool a card, also where that is meant, as with
// the two subagent tools and code mode's (`thread-lines.tsx`). The tests take those three lines for what they are, and no other.
import type { OpenedPage } from "@earendil-works/pi-roam/v1/testing";

const TOOLS = ["pi__subagents__tools__spawn", "pi__subagents__tools__send", "codemode"];

/** Leaves the known lines out of `browser`'s errors; before the page opens. */
export async function knownConflicts(browser: OpenedPage["browser"]): Promise<void> {
	await browser.call("Page.addScriptToEvaluateOnNewDocument", {
		source: `(() => {
			const known = ${JSON.stringify(TOOLS.map((tool) => `"${tool}" is contributed twice`))};
			const error = console.error;
			console.error = (...said) => {
				const conflict = said[1]?.error;
				if (conflict?.kind === "registry_conflict" && known.includes(conflict.message)) return;
				error(...said);
			};
		})()`,
	});
}
