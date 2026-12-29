// Which thread a call of the subagent tools was about, from what the transcript keeps of the call. No page code.

import type { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import type { ItemCall, NestedCall } from "@earendil-works/pi-roam/v1/web/transcript";

/** The main agent's name in the subagent tools: a message to it is no work for a thread. */
const MAIN = "main";

/** A string field at its place in a call's JSON, which is kept cut when long. */
const NAMED = { name: /"name":"((?:[^"\\]|\\.)*)"/, to: /"to":"((?:[^"\\]|\\.)*)"/ };

/** The thread a start (`name`) or a message (`to`) names; none for the main agent, or where a cut call lost it. */
export function threadNamed({ args }: Pick<ItemCall, "args">, field: keyof typeof NAMED): string | undefined {
	const name = args.kind === "object" ? args.value[field] : unquoted(NAMED[field].exec(args.text)?.[1]);
	return typeof name === "string" && name !== "" && name !== MAIN ? name : undefined;
}

/** A piece of JSON's string as its words. */
function unquoted(piece: string | undefined): string | undefined {
	if (piece === undefined) return undefined;
	try {
		return JSON.parse(`"${piece}"`) as string;
	} catch {
		return piece;
	}
}

/** The conversation a start made: what the call says it acted on, else a running call's details. */
export function threadStarted({
	subject,
	details,
}: Pick<ItemCall, "subject" | "details">): ConversationKey | undefined {
	const kept =
		subject?.conversation ?? (details as { readonly conversation?: unknown } | null | undefined)?.conversation;
	// The subagent tools' own field, stored with the call.
	return typeof kept === "string" ? (kept as ConversationKey) : undefined;
}

/** A thread as a call named it. */
export type NamedThread = { readonly name: string; readonly conversation: ConversationKey | undefined };

/**
 * The threads a script gave work to, each once, in the order it first did: those its done calls started (`spawn`) or
 * wrote to (`send`, which keeps only the name).
 */
export function threadsOf(
	calls: readonly Pick<NestedCall, "name" | "args" | "status" | "subject" | "details">[] | undefined,
	{ spawn, send }: { readonly spawn: string; readonly send: string },
): readonly NamedThread[] {
	const threads = new Map<string, NamedThread>();
	for (const call of calls ?? []) {
		if (call.status !== "done" || (call.name !== spawn && call.name !== send)) continue;
		const name = threadNamed(call, call.name === spawn ? "name" : "to");
		// Names are unique among open threads, so a script that starts one and writes to it means the same.
		if (name !== undefined && !threads.has(name)) threads.set(name, { name, conversation: threadStarted(call) });
	}
	return [...threads.values()];
}

/** Whether a script made `call`, also while it runs: only a script's call has a place in one. */
export const isScripts = (call: ItemCall): boolean => call.subject !== undefined || "depth" in call;
