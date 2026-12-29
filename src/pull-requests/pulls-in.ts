// Which pull requests a tool call opened: the addresses the GitHub CLI's `gh pr create` printed.

import { PULL_PATTERN } from "../../contract.ts";

/** The pull requests call `name` with `args` opened, by what it answered; none for any other call. */
export function pullsIn(name: string, args: Readonly<Record<string, unknown>>, result: unknown): string[] {
	if (name !== "bash" || typeof args.command !== "string" || !/\bgh\s+pr\s+create\b/.test(args.command)) return [];
	const text = JSON.stringify(result) ?? "";
	return [...new Set(text.match(new RegExp(PULL_PATTERN, "g")) ?? [])];
}
