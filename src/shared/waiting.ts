// What waits for the reader, by session and conversation: the open requests they may answer (an agent's question, an
// approval), read again whenever their inbox says it changed.

import { RequestInbox, type RequestView } from "@earendil-works/pi-roam/v1";
import { useAction, useHeld } from "@earendil-works/pi-roam/v1/web";
import { useEffect, useState } from "react";

/** The questions waiting for the reader: by session, then by the conversation that asked. */
export type Waiting = ReadonlyMap<string, ReadonlyMap<string, string>>;

/** The requests themselves, by the same keys, the oldest first. */
export type Asks = ReadonlyMap<string, ReadonlyMap<string, readonly RequestView[]>>;

const NONE: Waiting = new Map();
const NO_ASKS: Asks = new Map();
const PAGE = 25;
const READ = ["revision"] as const;

/** What waits for the reader now; while a read is out, what the one before said. `known`: one was answered. */
export function useWaiting(): {
	readonly waiting: Waiting;
	readonly asks: Asks;
	readonly failed: boolean;
	readonly known: boolean;
} {
	const hold = useHeld(RequestInbox, {}, READ);
	const held = hold.kind === "ready" ? hold.held : undefined;
	const revision = held?.data.revision;
	const { overlap } = useAction(held);
	const [state, setState] = useState({ waiting: NONE, asks: NO_ASKS, failed: false, known: false });
	// biome-ignore lint/correctness/useExhaustiveDependencies: a new revision is what asks for a new read.
	useEffect(() => {
		if (held === undefined) return;
		let current = true;
		void overlap(async (ctx) => {
			const waiting = new Map<string, Map<string, string>>();
			const asks = new Map<string, Map<string, RequestView[]>>();
			let after: Parameters<typeof held.plain.actionablePage>[0]["after"];
			do {
				const page = await held.plain.actionablePage(
					{ limit: PAGE, ...(after === undefined ? {} : { after }) },
					ctx,
				);
				for (const request of page.rows) {
					const { conversation, description } = request;
					if (conversation === undefined) continue;
					const session = waiting.get(conversation.session) ?? new Map<string, string>();
					const asked = asks.get(conversation.session) ?? new Map<string, RequestView[]>();
					// Rows come newest first: the newest question is the one a thread shows.
					if (!session.has(conversation.key)) session.set(conversation.key, description);
					waiting.set(conversation.session, session);
					asked.set(conversation.key, [request, ...(asked.get(conversation.key) ?? [])]);
					asks.set(conversation.session, asked);
				}
				after = page.next;
			} while (after !== undefined && current);
			return { waiting, asks };
		}).then((result) => {
			if (!current) return;
			setState((before) =>
				result.kind === "done"
					? { ...result.value, failed: false, known: true }
					: { ...before, failed: true, known: true },
			);
		});
		return () => {
			current = false;
		};
	}, [held, revision, overlap]);
	return state;
}
