// Which threads work now, above the project's composer in the place of Pi's count of subagents: each by its name while
// there is room, the others as a number that opens the list. At rest Pi's own line is there again.

import { Chip } from "@earendil-works/elanor-react";
import type { SessionId } from "@earendil-works/pi-roam/v1";
import type { SubagentRow } from "@earendil-works/pi-roam/v1/sessions";
import { useMessages } from "@earendil-works/pi-roam/v1/web";
import { useSessionAgent } from "@earendil-works/pi-roam/v1/web/sessions";
import { useSessionSide, WorkingMark } from "@earendil-works/pi-roam/v1/web/transcript";
import { type ComponentType, useCallback, useEffect, useState } from "react";
import { ThreadsPane } from "../../contract.web.ts";
import { messages } from "../../messages.ts";
import { isUnheard, quietMinutes } from "../shared/quiet.ts";
import { isWorking } from "../shared/threads.ts";
import { useClock, useStand } from "../shared/use-quiet.ts";
import { useKnownProjects } from "./known-projects.ts";
import styles from "./thread-lines.module.css";
import { ThreadLink } from "./thread-link.tsx";

const OPEN = ["subagents"] as const;
const NONE: readonly SubagentRow[] = [];

/** How many show by name, and from which width of the line on more than one does. */
const NAMED = 2;
const WIDE_PX = 420;

/** How long the line stays after the last thread rested: a message often sets one to work again at once. */
const LINGER_MS = 1_500;

type Props = {
	readonly session: SessionId;
	readonly BuiltIn: ComponentType<{ readonly session: SessionId }>;
};

export function WorkingThreads(props: Props) {
	const project = useKnownProjects().has(props.session);
	return project ? <InProject {...props} /> : <props.BuiltIn session={props.session} />;
}

function InProject({ session, BuiltIn }: Props) {
	const { t } = useMessages(messages);
	const agent = useSessionAgent(session, OPEN);
	const side = useSessionSide();
	const [wide, setWide] = useState(true);
	const measure = useCallback((line: HTMLDivElement) => {
		const observer = new ResizeObserver(() => setWide(line.clientWidth >= WIDE_PX));
		observer.observe(line);
		return () => observer.disconnect();
	}, []);
	const rows = agent.kind === "ready" ? agent.held.data.subagents.rows : NONE;
	const clock = useClock(session, rows);
	const { quietFor } = useStand();
	const working = useLingering(rows.filter((row) => isWorking(row, clock)));
	if (working.length === 0)
		// Pi's line counts a thread nobody heard of as running, against what the list says of it.
		return rows.some((row) => isUnheard(row, clock)) ? null : <BuiltIn session={session} />;
	const named = working.slice(0, wide ? NAMED : 1);
	const quiet = working.map((row) => quietMinutes(row, clock));
	const more = working.length - named.length;
	return (
		// The session's frame keeps room for what carries Pi's own mark here.
		<div className={styles.working} data-projects-working={working.length} data-subagents-bar="" ref={measure}>
			{/* The conversation scrolls on under the line: a filled chip, as Pi's own there, keeps its words apart. */}
			<Chip.Root className={styles.workingChip} data-projects-working-chip="" variant="soft">
				<Chip.Icon>
					{/* Still once all of them are quiet. */}
					<WorkingMark working={quiet.some((minutes) => minutes === undefined)} />
				</Chip.Icon>
				<span>{t("working")}</span>
				{named.map(({ conversation, name }, index) => (
					<ThreadLink
						className={styles.workingName}
						conversation={conversation}
						key={conversation}
						label={t("openThreadNamed", name)}
						session={session}
					>
						<span className={styles.name}>{name}</span>
						{quiet[index] === undefined ? null : (
							<span className={styles.workingQuiet} data-projects-working-quiet="">
								· {quietFor(quiet[index])}
							</span>
						)}
					</ThreadLink>
				))}
				{more === 0 ? null : (
					<button
						aria-label={t("alsoWorkingLabel", more)}
						className={styles.workingMore}
						data-projects-working-more=""
						onClick={() => side?.open(ThreadsPane, undefined)}
						type="button"
					>
						{t("alsoWorking", more)}
					</button>
				)}
			</Chip.Root>
		</div>
	);
}

/** `rows`, or for a moment after they are gone the last ones there were. */
function useLingering(rows: readonly SubagentRow[]): readonly SubagentRow[] {
	const [last, setLast] = useState(rows);
	const same = rows.length === last.length && rows.every((row, at) => row === last[at]);
	useEffect(() => {
		if (same) return;
		if (rows.length > 0) {
			setLast(rows);
			return;
		}
		const timer = setTimeout(() => setLast(rows), LINGER_MS);
		return () => clearTimeout(timer);
	});
	return rows.length > 0 ? rows : last;
}
