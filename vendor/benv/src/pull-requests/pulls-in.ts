// Which pull requests a tool call opened: the addresses the GitHub CLI's `gh pr create` printed. What else the same command
// printed may name others, so an address found here is followed only once GitHub says that the signed-in account wrote it
// (`pulls.ts`).

import { PULL_PATTERN } from "../../contract.ts";
import { fewPulls, pullAddresses } from "./address.ts";

/** Words in quotes on one line: what a command searches or writes, not what it runs; `"$(…)"` runs. */
const QUOTED = /'[^'\n]*'|"(?:\\.|(?!\$\()[^"\\\n])*"/g;

/** `gh pr create` prints the address alone on a line; a script may put words before it. */
const PRINTED = new RegExp(`(?:^|\\s)(${PULL_PATTERN})$`);

/** The pull requests call `name` with `args` opened, by what it answered; none for any other call. */
export function pullsIn(name: string, args: Readonly<Record<string, unknown>>, result: unknown): string[] {
	if (name !== "bash" || typeof args.command !== "string") return [];
	if (!/\bgh\s+pr\s+create\b/.test(args.command.replace(QUOTED, '""'))) return [];
	const lines = textsIn(result).flatMap((text) => text.split(/\r?\n/));
	return fewPulls(pullAddresses(lines.flatMap((line) => PRINTED.exec(line.trim())?.[1] ?? [])));
}

/** Every text in a tool's answer. */
function textsIn(value: unknown): string[] {
	if (typeof value === "string") return [value];
	return typeof value === "object" && value !== null ? Object.values(value).flatMap(textsIn) : [];
}
