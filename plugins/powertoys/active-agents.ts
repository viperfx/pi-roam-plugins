import { attention, type SelectionRow, type SessionId, sessionOf, type WorkspaceId } from "@earendil-works/pi-roam/v1";
import type { ConversationKey, Location, ModelChoice } from "@earendil-works/pi-roam/v1/harness";
import { type ConversationInfo, SessionSummary, SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import { sameModel } from "./active-agent-context.ts";
import { powertoysPlugin } from "./plugin.ts";

// A failed main chat can coexist with a working subagent. Sort busy first so the client never has to page past a
// session with no foreground work. SelectionList evaluates visibility as the signed-in person.
export const ActiveAgentSessions = powertoysPlugin.selection("active-agent-sessions", {
	kinds: [SessionWorkspace],
	depth: "below",
	where: attention("working", "failed"),
	sort: [{ by: "summary", field: SessionSummary.field("busy").field, dir: "desc" }],
});

export type ActiveSession = {
	readonly session: SessionId;
	readonly name: string;
	readonly main: ConversationKey;
};

export type ActiveAgent = ActiveSession & {
	readonly conversation: ConversationKey;
	readonly agentName: string;
	readonly location: Location | null;
	readonly model: ModelChoice | null;
	readonly lastActivityAt: number;
};

export function activeSessions(rows: readonly SelectionRow<WorkspaceId>[]): readonly ActiveSession[] {
	return rows.flatMap(({ row, name, summary }) => {
		// The Selection contains only SessionWorkspace rows; the host checks each summary's schema.
		const facts = summary as SessionSummary | null;
		return facts && facts.busy > 0 ? [{ session: sessionOf(row), name, main: facts.main }] : [];
	});
}

type AgentRow = Pick<ConversationInfo, "conversation" | "name" | "run" | "location" | "model" | "lastActivityAt">;

type ReadableSession = {
	readonly main: ConversationKey | null;
	readonly conversations: readonly AgentRow[];
	readonly subagents: readonly AgentRow[];
};

/** An unreadable or still-loading agent thing yields neither a label nor a count. */
export function activeAgents(session: ActiveSession, readable: ReadableSession | undefined): readonly ActiveAgent[] {
	if (!readable) return [];
	// Use the real main conversation from A and agree with the session row that Coding opens; a concurrent setMain
	// can change the two reads on different commits. Only registered, non-archived subagents have an openable tab.
	const main =
		readable.main === session.main && readable.conversations.find((row) => row.conversation === session.main);
	const agents: ActiveAgent[] = [];
	const add = ({ conversation, location, model, lastActivityAt }: AgentRow, agentName: string) => {
		agents.push({ ...session, conversation, agentName, location, model, lastActivityAt });
	};
	if (main && main.run.kind === "busy") add(main, session.name);
	if (readable.main !== null) {
		for (const row of readable.subagents) {
			if (row.conversation === readable.main || row.conversation === session.main || row.run.kind !== "busy")
				continue;
			add(row, row.name);
		}
	}
	return agents;
}

/** Ignore tool/streaming progress updates that keep the same agents and labels. */
export function sameActiveAgents(a: readonly ActiveAgent[], b: readonly ActiveAgent[]): boolean {
	return (
		a.length === b.length &&
		a.every((row, i) => {
			const other = b[i];
			return (
				row.conversation === other?.conversation &&
				row.main === other.main &&
				row.name === other.name &&
				row.agentName === other.agentName &&
				row.location?.machine === other.location?.machine &&
				row.location?.folder === other.location?.folder &&
				row.lastActivityAt === other.lastActivityAt &&
				sameModel(row.model, other.model)
			);
		})
	);
}
