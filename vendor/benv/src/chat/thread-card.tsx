// How one thread stands, as pointing at its name shows it: its name, its steps as it gave them, its line where the steps
// don't tell what goes on, and its state.

import { Popover } from "@earendil-works/elanor-react";
import type { SessionId } from "@earendil-works/pi-roam/v1";
import type { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import { CheckIcon, ErrorLine, NotAvailable, useMessages } from "@earendil-works/pi-roam/v1/web";
import { SessionMark, TimeAgo, useFailureWords, useSessionAgent } from "@earendil-works/pi-roam/v1/web/sessions";
import type { ReactNode } from "react";
import { messages } from "../../messages.ts";
import { StandMark } from "../shared/marks.tsx";
import { saysLine, standing } from "../shared/plan.ts";
import { useProject } from "../shared/project-hold.ts";
import { type Group, type Thread, type ThreadSource, threadIn } from "../shared/threads.ts";
import { useClock, useStand } from "../shared/use-quiet.ts";
import { useWaiting } from "../shared/waiting.ts";
import styles from "./thread-lines.module.css";

const AGENT_READ = ["subagents", "archivedSubagents"] as const;
const READ = ["notes", "plans", "outputs", "pulls"] as const;
const NOTHING = { notes: {}, plans: {}, outputs: {}, pulls: {} };
const NO_THREADS = { subagents: { rows: [] }, archivedSubagents: { rows: [] } };
const NO_QUESTIONS: ReadonlyMap<string, string> = new Map();

/** What cards are drawn from: the session's threads, or what stands in for them until it is there. */
export function useThreadSource(
	session: SessionId,
): { readonly source: ThreadSource } | { readonly instead: ReactNode } {
	const agent = useSessionAgent(session, AGENT_READ);
	const project = useProject(session, READ);
	const { waiting, known } = useWaiting();
	// Each taken as soon as it is there: Pi reports what a part reads and never uses, also one gone while it loads.
	const { subagents, archivedSubagents } = agent.kind === "ready" ? agent.held.data : NO_THREADS;
	const { notes, plans, outputs, pulls } = project.kind === "ready" ? project.held.data : NOTHING;
	const clock = useClock(session, subagents.rows);
	if (agent.kind === "failed") return { instead: <ErrorLine text={agent.error} /> };
	if (agent.kind === "unavailable") return { instead: <NotAvailable /> };
	if (agent.kind === "loading" || project.kind === "loading" || !known)
		return { instead: <span className={styles.wait} /> };
	const questions = waiting.get(session) ?? NO_QUESTIONS;
	return {
		source: {
			open: subagents.rows,
			archived: archivedSubagents.rows,
			notes,
			plans,
			outputs,
			pulls,
			questions,
			clock,
		},
	};
}

export function ThreadCard({
	session,
	conversation,
}: {
	readonly session: SessionId;
	readonly conversation: ConversationKey;
}) {
	const read = useThreadSource(session);
	if ("instead" in read) return read.instead;
	const thread = threadIn(read.source, conversation);
	return thread === undefined ? <NotAvailable /> : <Standing thread={thread} />;
}

/** How a thread stands, as a mark. */
export function GroupMark({ group }: { readonly group: Group }) {
	return group === "working" || group === "failed" ? (
		<SessionMark status={group} />
	) : (
		<StandMark stand={group === "idle" ? "resolved" : group} />
	);
}

const STEPS = { done: "stepDone", now: "stepNow", next: "stepNext" } as const;

function Standing({ thread }: { readonly thread: Thread }) {
	const { name, group, plan, line, reason, at, quiet } = thread;
	const { stand: standOf } = useStand();
	const { t } = useMessages(messages);
	const failure = useFailureWords(reason === undefined ? undefined : { reason });
	const words = group === "failed" ? (failure ?? line) : line;
	return (
		<>
			<Popover.Title className={styles.title}>{name}</Popover.Title>
			{plan === undefined ? null : (
				<ol className={styles.steps}>
					{standing(plan).map(({ step, stand }, index) => (
						// biome-ignore lint/suspicious/noArrayIndexKey: a step is its place in the plan.
						<li className={styles.step} data-projects-step={stand} key={index}>
							<StepMark stand={stand === "now" && group !== "working" ? "next" : stand} />
							<span>
								<span className={styles.unseen}>{t(STEPS[stand])}: </span>
								{step}
							</span>
						</li>
					))}
				</ol>
			)}
			{words !== undefined && saysLine(plan, group) ? <span className={styles.says}>{words}</span> : null}
			<span className={styles.foot} data-projects-stand={group}>
				<GroupMark group={group} />
				<span>
					{standOf(thread)}
					{plan === undefined ? null : ` · ${t("stepsDone", plan.done, plan.steps.length)}`}
				</span>
				{quiet !== undefined ? null : at === 0 ? (
					<span className={styles.when}>{t("starting")}</span>
				) : (
					<span className={styles.when}>
						{plan === undefined && line === undefined ? `${t("lastActive")} ` : null}
						<TimeAgo at={at} />
					</span>
				)}
			</span>
		</>
	);
}

/** A step's mark: ticked, turning, or a dotted circle. */
function StepMark({ stand }: { readonly stand: "done" | "now" | "next" }) {
	if (stand === "done") return <CheckIcon />;
	if (stand === "next") return <StandMark stand="idle" />;
	return (
		<svg aria-hidden="true" className={styles.turning} viewBox="0 0 16 16">
			<circle cx="8" cy="8" fill="none" opacity="0.25" r="6.25" stroke="currentColor" strokeWidth="1.5" />
			<path d="M8 1.75A6.25 6.25 0 0 1 14.25 8" fill="none" stroke="currentColor" strokeWidth="1.5" />
		</svg>
	);
}
