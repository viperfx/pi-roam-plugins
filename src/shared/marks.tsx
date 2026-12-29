// The panel's small drawings Pi Roam's icons lack: how a thread stands, and a pull request by its state.

import type { PullState } from "../../contract.ts";
import styles from "./projects.module.css";

/** A circle that fills as a thread nears its end: dotted while it rests, half while it waits, nearly whole when ready. */
export function StandMark({ stand }: { readonly stand: "ready" | "needs" | "waiting" | "idle" | "resolved" }) {
	return (
		<svg aria-hidden="true" className={styles.mark} data-stand={stand} viewBox="0 0 16 16">
			<circle
				cx="8"
				cy="8"
				fill="none"
				r="6.25"
				stroke="currentColor"
				strokeDasharray={stand === "idle" ? "1.5 2.42" : undefined}
				strokeWidth="1.5"
			/>
			{stand === "needs" || stand === "waiting" ? (
				<path d="M8 4.5a3.500 3.500 0 0 1 0 7Z" fill="currentColor" />
			) : null}
			{stand === "ready" ? <path d="M8 4.500A3.500 3.500 0 1 1 4.500 8H8Z" fill="currentColor" /> : null}
			{stand === "resolved" ? (
				<path d="m5.250 8.250 1.900 1.900 3.600-4" fill="none" stroke="currentColor" strokeWidth="1.500" />
			) : null}
		</svg>
	);
}

/** A pull request: two branches, joined once merged, the second dotted for a draft and crossed out when closed. */
export function PullMark({ state }: { readonly state: PullState["state"] }) {
	return (
		<svg
			aria-hidden="true"
			className={styles.pullMark}
			data-pull={state}
			fill="none"
			stroke="currentColor"
			strokeWidth="1.500"
			viewBox="0 0 16 16"
		>
			<circle cx="4" cy="3.500" r="1.750" />
			<circle cx="4" cy="12.500" r="1.750" />
			<path d="M4 5.250v5.500" />
			{state === "merged" ? (
				<>
					<circle cx="12" cy="9" r="1.750" />
					<path d="M4 5.500c.500 2.500 3 3.500 6.250 3.500" />
				</>
			) : (
				<circle cx="12" cy="12.500" r="1.750" />
			)}
			{state === "open" || state === "unknown" ? (
				<path d="M12 10.750V5.500q0-2-2-2H8m1.750-1.750L8 3.500l1.750 1.750" />
			) : null}
			{state === "draft" ? <path d="M12 9V7.500M12 5V3.500" /> : null}
			{state === "closed" ? <path d="M12 10.750V7.500M10.250 2l3.500 3.500m0-3.500-3.500 3.500" /> : null}
		</svg>
	);
}
