/** Check reader-facing prose and print typography against the reference's editorial gates. */
import { parseHTML } from "linkedom";
import type { Source } from "./build-book.ts";

const fail = (message: string): never => {
	throw new Error(message);
};

const bannedTropePatterns: readonly [string, RegExp][] = [
	["carries", /\bcarries\b/i],
	["remains", /\bremains\b/i],
	["quietly", /\bquietly\b/i],
	["simply", /\bsimply\b/i],
	["actually", /\bactually\b/i],
	["rather than", /\brather than\b/i],
	["serves as", /\bserves as\b/i],
	["load-bearing", /\bload-bearing\b/i],
	["first-class", /\bfirst-class\b/i],
	["even so", /\beven so\b/i],
	["remarkably", /\bremarkably\b/i],
	["moreover", /\bmoreover\b/i],
	["furthermore", /\bfurthermore\b/i],
	["in order to", /\bin order to\b/i],
	["at its core", /\bat its core\b/i],
	["it is worth noting", /\bit is worth noting\b/i],
	["leverage*", /\bleverag(?:e|es|ed|ing)\b/i],
	["seamless", /\bseamless\b/i],
	["robust", /\brobust\b/i],
	["delve", /\bdelve\b/i],
	["tapestry", /\btapestry\b/i],
	["underscores", /\bunderscores\b/i],
	["prose ellipsis (...)", /\.\.\./],
	["counted teaser (the four X)", /\bthe (?:two|three|four|five|six) [a-z-]+\b/i],
	["negative parallelism", /\bis not [^.;]{1,50};\s*it is\b/i],
	[
		"editorial signpost",
		/\b(?:that said|for context|the key point is|the main takeaway is|what matters is|here is the thing|let us break this down)\b/i,
	],
	[
		"contraction",
		/\b(?:can['’]t|doesn['’]t|don['’]t|isn['’]t|aren['’]t|wasn['’]t|weren['’]t|won['’]t|wouldn['’]t|couldn['’]t|shouldn['’]t|it['’]s|there['’]s|that['’]s)\b/i,
	],
];

const bannedInsideBaseball: readonly [string, RegExp][] = [
	["Rui", /\bRui\b/i],
	["MS-R1", /\bMS-R1\b/i],
	["Plan9", /\bPlan9\b/i],
	["01a2ccfb", /\b01a2ccfb\b/i],
	["Private Plugins", /\bPrivate Plugins\b/i],
	["Memento", /\bMemento\b/i],
	["piclaw", /\bpiclaw\b/i],
	["pasevin", /\bpasevin\b/i],
	["ronsanzone", /\bronsanzone\b/i],
	["LAN IP", /\b192\.168\.\d+\.\d+\b/],
	["BUGS.md", /\bBUGS\.md\b/i],
	["PATCHES.md", /\bPATCHES\.md\b/i],
	["commit hash e5ce1f4", /\be5ce1f4\b/i],
	["issue #11055/#248", /#(?:11055|248)\b/],
	["mcp-http-bearer", /\bmcp-http-bearer\b/i],
	["first-person pronoun", /(?<![/])\b(?:I(?!\/O\b)|we|our|ours|my|us)\b/],
];

function checkTextCorpus(corpusName: string, text: string) {
	for (const [label, re] of [...bannedTropePatterns, ...bannedInsideBaseball]) {
		const m = re.exec(text);
		if (m) {
			const idx = m.index;
			const snippet = text.slice(Math.max(0, idx - 35), Math.min(text.length, idx + 55)).replace(/\s+/g, " ");
			fail(`${corpusName} matched banned rule "${label}": "${m[0]}" near "${snippet}"`);
		}
	}
}

export function verifyBookCopy(
	rawMemo: string,
	claimsData: readonly { id: string; text: string }[],
	sourcesData: readonly Source[],
	rawHtml: string,
) {
	const directiveComments = [...rawMemo.matchAll(/<!--\s*(?:part|sec|fig)\b([\s\S]*?)-->/g)]
		.map((m) => m[1])
		.join("\n");
	const directiveText = [...directiveComments.matchAll(/\b(?:deck|title)="([^"]*)"/g)]
		.map((m) => m[1]!.replace(/`[^`]*`/g, ""))
		.join("\n");
	const proseOnly = rawMemo
		.replace(/^---\n[\s\S]*?\n---\n/, "")
		.replace(/<!--[\s\S]*?-->/g, "")
		.replace(/`[^`]*`/g, "");
	checkTextCorpus("memo.md", `${proseOnly}\n${directiveText}`);
	for (const [label, re] of bannedInsideBaseball) {
		if (re.test(rawMemo.replace(/`[^`]*`/g, ""))) fail(`memo.md raw frontmatter/comments matched "${label}"`);
	}

	// 2b. Check claims.json & sources.json
	for (const c of claimsData) {
		checkTextCorpus(`claims.json (${c.id})`, c.text.replace(/`[^`]*`/g, ""));
	}
	for (const s of sourcesData) {
		for (const [label, re] of bannedInsideBaseball) {
			const combined = `${s.label ?? ""} | ${s.origin} | ${s.revision} | ${s.path}`;
			if (re.test(combined)) fail(`sources.json (${s.id}) matched inside-baseball "${label}": ${combined}`);
		}
	}

	// 2c. Check rendered HTML (all headings, decks, paragraphs, tables, captions, and SVG labels/descriptions)
	const { document } = parseHTML(rawHtml);
	for (const codeEl of document.querySelectorAll("code, pre, style, script")) codeEl.remove();
	const htmlTexts = [...document.querySelectorAll("h1,h2,h3,.deck,p,li,th,td,figcaption,svg text,svg title,svg desc")]
		.map((el) => el.textContent ?? "")
		.join("\n");
	checkTextCorpus("Standalone book HTML", htmlTexts);
	// memo.md types `--` for an em dash; a reader must never see it (decks and attributes included).
	const asciiDash = /(?:^|\s)--(?=\s|$)|[A-Za-z0-9]--[A-Za-z0-9]/m.exec(htmlTexts);
	if (asciiDash)
		fail(
			`Standalone book HTML shows an ASCII "--" near "${htmlTexts.slice(Math.max(0, asciiDash.index - 40), asciiDash.index + 40)}"`,
		);

	// 2d. Niphra Serif stays at book weight 400 (DESIGN.md §2 rule 3): no serif rule may set a heavier weight.
	const styleText = [...parseHTML(rawHtml).document.querySelectorAll("style")]
		.map((el) => el.textContent ?? "")
		.join("\n");
	for (const m of styleText.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
		const decl = m[2]!;
		const serif = /font(?:-family)?:[^;]*(?:var\(--font-serif\)|Niphra Serif)/.test(decl);
		if (serif && (/font-weight:\s*[5-9]00/.test(decl) || /font:\s*(?:italic\s+)?[5-9]00\b/.test(decl))) {
			fail(`serif rule sets a weight above 400: ${m[1]!.trim().slice(0, 80)}`);
		}
	}
}
