// One thread in the panel's list: how it stands, its name and line, its time or a dot while it has something new, and,
// joined to it by a line, what it made: its pull requests by their state on GitHub, its files, small pictures.

import type { Context, RequestView, SessionId } from "@earendil-works/pi-roam/v1";
import type { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import {
	CheckIcon,
	CloseSmallIcon,
	ComputerIcon,
	DescriptionIcon,
	Menu,
	useMessages,
} from "@earendil-works/pi-roam/v1/web";
import { SessionMark, TimeAgo, useFailureWords } from "@earendil-works/pi-roam/v1/web/sessions";
import { useState } from "react";
import type { ProjectFile } from "../../contract.ts";
import { messages } from "../../messages.ts";
import { fileKey, fileName } from "../shared/items.ts";
import { PullMark, StandMark } from "../shared/marks.tsx";
import styles from "../shared/projects.module.css";
import { type PullGroup, pullGroups, type Thread, type ThreadPull } from "../shared/threads.ts";
import { useStand } from "../shared/use-quiet.ts";
import { NoSuchFile } from "./machine-files.tsx";
import { StopThread } from "./stop-thread.tsx";
import { ThreadAsks } from "./thread-asks.tsx";
import { isPicture, Thumbnail } from "./thumbnail.tsx";

/** How many of a thread's pictures and other files its row shows: all of them are in Context. */
const PICTURES = 3;
const OTHERS = 2;

export function ThreadRow({
	thread,
	asks,
	isNew,
	machine,
	stops,
	onOpen,
	onFile,
	url,
}: {
	readonly thread: Thread;
	/** What it asks the reader. */
	readonly asks: readonly RequestView[];
	readonly isNew: boolean;
	/** The machine it runs on, when that isn't the project's own. */
	readonly machine: string | undefined;
	/** The session, for a reader who may stop its threads. */
	readonly stops: SessionId | undefined;
	readonly onOpen: (conversation: ConversationKey) => void;
	/** Opens a file it made; left out where the session shows without an area. */
	readonly onFile: ((file: ProjectFile) => void) | undefined;
	/** Where a file's bytes are. */
	readonly url: (file: ProjectFile, ctx: Context) => Promise<string>;
}) {
	const { t } = useMessages(messages);
	const { stand } = useStand();
	const failure = useFailureWords(thread.reason === undefined ? undefined : { reason: thread.reason });
	const asking = thread.group === "needs" && asks.length > 0;
	// Its question stands under the row, whole.
	const line = asking ? undefined : thread.group === "failed" ? (failure ?? thread.line) : thread.line;
	const files = onFile === undefined ? [] : thread.files;
	const pictures = files.filter(({ path }) => isPicture(path)).slice(0, PICTURES);
	const others = files.filter(({ path }) => !isPicture(path)).slice(0, OTHERS);
	const chips = thread.pulls.length + others.length > 0 || machine !== undefined;
	return (
		<div className={styles.threadRow} data-projects-row-of={thread.conversation}>
			<button
				className={styles.thread}
				data-projects-thread={thread.conversation}
				onClick={() => onOpen(thread.conversation)}
				type="button"
			>
				<span className={styles.threadMark}>
					{thread.group === "working" || thread.group === "failed" ? (
						<SessionMark status={thread.group} />
					) : (
						<StandMark stand={thread.group} />
					)}
				</span>
				<span className={styles.threadName}>{thread.name}</span>
				{isNew ? (
					<span aria-label={t("newActivity")} className={styles.newDot} data-projects-new-activity="" role="img" />
				) : thread.quiet !== undefined ? null : (
					<TimeAgo at={thread.at} className={styles.threadTime} />
				)}
				{line === undefined ? null : <span className={styles.threadLine}>{line}</span>}
			</button>
			{asking ? <ThreadAsks asks={asks} /> : null}
			{thread.quiet === undefined ? null : (
				<div className={styles.quiet} data-projects-quiet="">
					<span>{stand(thread)}</span>
					{stops === undefined ? null : (
						<StopThread conversation={thread.conversation} name={thread.name} session={stops} />
					)}
				</div>
			)}
			{chips || pictures.length > 0 ? (
				<div className={styles.outputs} data-projects-outputs="">
					{chips ? (
						<div className={styles.output}>
							{machine === undefined ? null : (
								<span className={styles.machine} data-projects-machine="">
									<ComputerIcon />
									{machine}
								</span>
							)}
							{pullGroups(thread.pulls).map((group) =>
								group.pulls.length === 1 ? (
									<PullLink key={group.pulls[0]!.url} pull={group.pulls[0]!} />
								) : (
									<PullCount group={group} key={group.state} />
								),
							)}
							{others.map((file) => (
								<button
									className={styles.outputChip}
									key={fileKey(file)}
									onClick={() => onFile?.(file)}
									title={file.path}
									type="button"
								>
									<DescriptionIcon />
									<span className={styles.artifactName}>{fileName(file.path)}</span>
								</button>
							))}
						</div>
					) : null}
					{pictures.length > 0 ? (
						<div className={styles.output}>
							{pictures.map((file) => (
								<Picture
									file={file}
									key={fileKey(file)}
									onOpen={() => onFile?.(file)}
									url={(ctx) => url(file, ctx)}
									version={`${fileKey(file)}:${thread.at}`}
								/>
							))}
						</div>
					) : null}
				</div>
			) : null}
		</div>
	);
}

/** A picture the thread made; one its machine doesn't have is named as missing, as in Context. */
function Picture({
	file,
	version,
	url,
	onOpen,
}: {
	readonly file: ProjectFile;
	readonly version: string;
	readonly url: (ctx: Context) => Promise<string>;
	readonly onOpen: () => void;
}) {
	const { t } = useMessages(messages);
	// Of which version it was missing: a thread that ran since may have made it.
	const [missing, setMissing] = useState<string>();
	const name = fileName(file.path);
	if (missing === version)
		return (
			<span className={styles.outputMissing} data-projects-missing="" title={file.path}>
				<DescriptionIcon />
				<span className={styles.artifactName}>{name}</span>
				<span className={styles.hint}>{t("missing")}</span>
			</span>
		);
	return (
		<button aria-label={t("openFile", name)} className={styles.preview} onClick={onOpen} title={name} type="button">
			<Thumbnail
				large
				onFailed={(why) => {
					if (why instanceof NoSuchFile) setMissing(version);
				}}
				url={url}
				version={version}
			/>
		</button>
	);
}

const STATES = {
	open: "pullOpen",
	draft: "pullDraft",
	merged: "pullMerged",
	closed: "pullClosed",
	unknown: "pullUnknown",
} as const satisfies Record<PullGroup["state"], string>;

const COUNTS = {
	open: "pullsOpen",
	draft: "pullsDraft",
	merged: "pullsMerged",
	closed: "pullsClosed",
	unknown: "pullsUnknown",
} as const satisfies Record<PullGroup["state"], string>;

const CHECKS = { running: "checksRunning", passed: "checksPassed", failed: "checksFailed" } as const;

/** How a pull request stands: its state, and its checks while it isn't done. */
function usePullWords() {
	const { t } = useMessages(messages);
	return ({ is }: ThreadPull) => {
		const state = is?.state ?? "unknown";
		const checks = is !== undefined && (state === "open" || state === "draft") ? is.checks : "none";
		return { state, checks, words: [t(STATES[state]), ...(checks === "none" ? [] : [t(CHECKS[checks])])].join(", ") };
	};
}

/** One pull request, a link to it. */
function PullLink({ pull }: { readonly pull: ThreadPull }) {
	const { t } = useMessages(messages);
	const { state, checks, words } = usePullWords()(pull);
	return (
		<a
			aria-label={t("pull", pull.number, words)}
			className={styles.outputChip}
			data-projects-pull={state}
			href={pull.url}
			rel="noreferrer"
			target="_blank"
			title={[pull.is?.title, words].filter(Boolean).join("\n")}
		>
			<PullMark state={state} />
			<span className={styles.pullNumber}>#{pull.number}</span>
			{checks === "failed" ? <CloseSmallIcon className={styles.bad} /> : null}
			{checks === "running" ? <span className={styles.runningDot} /> : null}
		</a>
	);
}

/** Several pull requests of one state as a count, which lists them. */
function PullCount({ group: { state, pulls } }: { readonly group: PullGroup }) {
	const { t } = useMessages(messages);
	const wordsOf = usePullWords();
	return (
		<Menu.Root>
			<Menu.Trigger render={<button className={styles.outputChip} data-projects-pull={state} type="button" />}>
				<PullMark state={state} />
				{t(COUNTS[state], pulls.length)}
				{pulls.some(({ is }) => is?.checks === "failed") && state !== "merged" && state !== "closed" ? (
					<CloseSmallIcon className={styles.bad} />
				) : null}
			</Menu.Trigger>
			<Menu.Portal>
				<Menu.Positioner align="start" sideOffset={4}>
					<Menu.Popup>
						{pulls.map((pull) => {
							const { checks } = wordsOf(pull);
							return (
								<Menu.Item
									closeOnClick
									icon={
										checks === "failed" ? (
											<CloseSmallIcon className={styles.bad} />
										) : checks === "passed" ? (
											<CheckIcon className={styles.ready} />
										) : (
											<PullMark state={state} />
										)
									}
									key={pull.url}
									onClick={() => window.open(pull.url, "_blank", "noopener,noreferrer")}
								>
									{`#${pull.number}${pull.is === undefined || pull.is.title === "" ? "" : ` ${pull.is.title}`}`}
								</Menu.Item>
							);
						})}
					</Menu.Popup>
				</Menu.Positioner>
			</Menu.Portal>
		</Menu.Root>
	);
}
