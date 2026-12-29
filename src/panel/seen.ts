// Which threads have something the person hasn't seen: each thread's last activity as it was when they last had it open,
// kept per session on this device.

import { type EpochMs, int, map, type SessionId, type ThingId } from "@earendil-works/pi-roam/v1";
import type { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import { usePageSlot } from "@earendil-works/pi-roam/v1/web";
import { useCallback, useEffect } from "react";
import { projectsWeb } from "../../contract.web.ts";
import type { Thread } from "../shared/threads.ts";

type Seen = Readonly<Record<string, number>>;

const SeenThreads = projectsWeb.pageSlot<Seen>("threads-seen", {
	initial: {},
	stored: { version: 1, schema: map(int({ min: 0 })) },
});

const SeenItems = projectsWeb.pageSlot<Seen>("artifacts-seen", {
	initial: {},
	stored: { version: 1, schema: map(int({ min: 0 })) },
});

/** Whether a thread came to rest after the person last had it open. A resolved one is dealt with. */
export function useIsNew(session: SessionId): (thread: Thread) => boolean {
	const [seen] = usePageSlot(SeenThreads, session);
	return useCallback(
		({ conversation, group, at }) =>
			group !== "working" && group !== "resolved" && at > 0 && at > (seen[conversation] ?? 0),
		[seen],
	);
}

/** Marks a thread seen up to `at`, as long as it is open. */
export function useSee(session: SessionId, conversation: ConversationKey, at: EpochMs | undefined): void {
	const [seen, setSeen] = usePageSlot(SeenThreads, session);
	const due = at !== undefined && at > (seen[conversation] ?? 0);
	useEffect(() => {
		if (due) setSeen({ ...seen, [conversation]: at });
	}, [due, seen, setSeen, conversation, at]);
}

/** When the person last opened each of the session's artifacts as it was, and the mark that they did. */
export function useSeenItems(session: SessionId): readonly [Seen, (item: string, at: EpochMs) => void] {
	const [seen, setSeen] = usePageSlot(SeenItems, session);
	return [seen, (item, at) => setSeen({ ...seen, [item]: at })];
}

/** Marks an artifact seen while a custom view shows it: as it was when the view opened, and when it closed. */
export function useSeeShown(session: SessionId, thing: ThingId): void {
	const [, setSeen] = usePageSlot(SeenItems, session);
	useEffect(() => {
		const see = () => setSeen((before) => ({ ...before, [thing]: Date.now() }));
		see();
		return see;
	}, [setSeen, thing]);
}
