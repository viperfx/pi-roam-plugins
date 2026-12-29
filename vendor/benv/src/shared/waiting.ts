// What waits for the reader, by session and conversation: the open requests they may answer (an agent's question, an
// approval), read again whenever their inbox says it changed.

import { RequestInbox } from "@earendil-works/pi-roam/v1";
import { useAction, useHeld } from "@earendil-works/pi-roam/v1/web";
import { useEffect, useState } from "react";

/** The questions waiting for the reader: by session, then by the conversation that asked. */
export type Waiting = ReadonlyMap<string, ReadonlyMap<string, string>>;

const NONE: Waiting = new Map();
const PAGE = 25;
const READ = ["revision"] as const;

/** What waits for the reader now; while a read is out, what the one before said. `known`: one was answered. */
export function useWaiting(): { readonly waiting: Waiting; readonly failed: boolean; readonly known: boolean } {
	const hold = useHeld(RequestInbox, {}, READ);
	const held = hold.kind === "ready" ? hold.held : undefined;
	const revision = held?.data.revision;
	const { overlap } = useAction(held);
	const [state, setState] = useState({ waiting: NONE, failed: false, known: false });
	// biome-ignore lint/correctness/useExhaustiveDependencies: a new revision is what asks for a new read.
	useEffect(() => {
		if (held === undefined) return;
		let current = true;
		void overlap(async (ctx) => {
			const found = new Map<string, Map<string, string>>();
			let after: Parameters<typeof held.plain.actionablePage>[0]["after"];
			do {
				const page = await held.plain.actionablePage(
					{ limit: PAGE, ...(after === undefined ? {} : { after }) },
					ctx,
				);
				for (const { conversation, description } of page.rows) {
					if (conversation === undefined) continue;
					const session = found.get(conversation.session) ?? new Map<string, string>();
					// Rows come newest first: the newest question is the one a thread shows.
					if (!session.has(conversation.key)) session.set(conversation.key, description);
					found.set(conversation.session, session);
				}
				after = page.next;
			} while (after !== undefined && current);
			return found;
		}).then((result) => {
			if (!current) return;
			setState((before) =>
				result.kind === "done"
					? { waiting: result.value, failed: false, known: true }
					: { ...before, failed: true, known: true },
			);
		});
		return () => {
			current = false;
		};
	}, [held, revision, overlap]);
	return state;
}
