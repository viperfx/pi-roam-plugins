// The page's clock for quiet threads, and how a thread's state is said.

import type { SessionId } from "@earendil-works/pi-roam/v1";
import type { SubagentRow } from "@earendil-works/pi-roam/v1/sessions";
import { useMessages } from "@earendil-works/pi-roam/v1/web";
import { useEffect, useMemo, useState } from "react";
import { messages } from "../../messages.ts";
import { type Clock, noteUnheard, seenIn } from "./quiet.ts";
import type { Group, Thread } from "./threads.ts";

/** How often the time is read while a thread works. */
const EVERY_MS = 10_000;

/** The time for the threads in `rows`, read again while one of them works. */
export function useClock(session: SessionId, rows: readonly SubagentRow[]): Clock {
	const [now, setNow] = useState(() => Date.now());
	const works = rows.some(({ run, lastActivityAt }) => run.kind === "busy" || lastActivityAt === 0);
	useEffect(() => noteUnheard(session, rows, Date.now()), [session, rows]);
	useEffect(() => {
		if (!works) return;
		const read = () => setNow(Date.now());
		read();
		const timer = setInterval(read, EVERY_MS);
		// A page in the background, or a computer that slept, reads it late: at once when the reader is back.
		document.addEventListener("visibilitychange", read);
		return () => {
			clearInterval(timer);
			document.removeEventListener("visibilitychange", read);
		};
	}, [works]);
	return useMemo(() => ({ now, seen: seenIn(session) }), [now, session]);
}

const STANDS = {
	needs: "standNeeds",
	ready: "standReady",
	waiting: "standWaiting",
	failed: "standFailed",
	working: "working",
	idle: "standIdle",
	resolved: "standResolved",
} as const satisfies Record<Group, string>;

/** Says how a thread stands: its group, and that nothing was heard of it for long. */
export function useStand() {
	const { t } = useMessages(messages);
	const quietFor = (minutes: number) =>
		minutes < 60
			? t("minutes", minutes)
			: minutes < 24 * 60
				? t("hours", Math.floor(minutes / 60), minutes % 60)
				: t("days", Math.floor(minutes / (24 * 60)));
	return {
		quietFor: (minutes: number) => t("quietFor", quietFor(minutes)),
		stand: ({ group, quiet }: Pick<Thread, "group" | "quiet">) =>
			quiet === "unheard"
				? t("noNews")
				: quiet === undefined
					? t(STANDS[group])
					: `${t(STANDS[group])}, ${t("quietFor", quietFor(quiet))}`,
	};
}
