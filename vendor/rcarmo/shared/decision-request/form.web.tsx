import { Button, Stack } from "@earendil-works/elanor-react";
import { type MessagesOf, type Translator, withAbortSignal } from "@earendil-works/pi-roam/v1";
import {
	type Access,
	ErrorLine,
	type RequestFormProps,
	useAction,
	useHeld,
	useMessages,
	useRequest,
} from "@earendil-works/pi-roam/v1/web";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { DecisionForm, type DecisionLabels } from "../decision-form/decision-form.tsx";
import { EMPTY_REPLY, type Reply, type SubmittedReply } from "../decision-form/decisions.ts";
import { LoadingStatus } from "../loading-status/loading-status.tsx";
import styles from "./form.module.css";
import { openRows, toDecision, visibleDraft } from "./matter.ts";
import type { decisionRequestMessages } from "./messages.ts";
import type { NativeInput, Protocol, Send, Snapshot, TerminalAnswer, Versions } from "./protocol.ts";

type Messages = ReturnType<typeof decisionRequestMessages>;
type Props = RequestFormProps<NativeInput, TerminalAnswer>;
type Desk = Access<Protocol["desk"], "answer">;
type Work = "read" | "save" | "send" | "open";
type ExplicitAction = { mode: "send" | "open"; reply?: SubmittedReply };
type Edit = {
	base?: Snapshot;
	draft: Reply;
	local: number;
	dirty?: boolean;
	conflict?: Snapshot;
	error?: boolean;
	partial?: boolean;
	confirming?: boolean;
};

const READ = ["versions"] as const;
const same = (a: Versions, b: Versions) => a.revision === b.revision && a.draftRevision === b.draftRevision;
const readKey = (versions: Versions | null) =>
	versions && `${versions.revision}/${versions.draftRevision}/${versions.busy}`;

/** A native compact card and the same form in the sheet and Inbox. No page injection or polling. */
export function decisionRequestForm(protocol: Protocol, messages: Messages) {
	return function Form(props: Props) {
		const { request, workspace, session, input, status, refreshing } = props;
		const locate = status === "open" && session !== undefined && workspace === session;
		// Form props give the authorized session, but not the conversation key. Use the native read's
		// authorized projection and let the desk recheck it at every operation.
		const { shown, failed, unavailable } = useRequest(locate ? request : undefined);
		const origin = shown?.conversation;
		const scope =
			locate && origin && origin.session === session ? { request, session, conversation: origin.key } : undefined;
		const hold = useHeld(protocol.desk, scope, READ);
		const loading = locate && ((!shown && !failed && !unavailable) || hold.kind === "loading" || refreshing);
		const { t } = useMessages(messages);
		if (status !== "open") return null;
		const desk = hold.kind === "ready" ? hold.held.can.answer : undefined;
		return (
			<div className={styles.request} data-decision-native={props.compact ? "compact" : "full"}>
				{desk && hold.kind === "ready" ? (
					<Editor {...props} desk={desk} versions={hold.held.data.versions} messages={messages} />
				) : loading ? (
					<LoadingStatus label={t("loading")} />
				) : (
					<>
						<DecisionForm
							decision={toDecision(input)}
							reply={EMPTY_REPLY}
							onReply={() => {}}
							onSubmit={() => {}}
							mode={props.compact ? "compact" : "full"}
							status={{ kind: "read-only" }}
							labels={labels(t)}
							hideHeading
							hostEscape={!props.compact}
							{...(input.summary === undefined ? {} : { explanation: input.summary })}
						/>
						{props.compact && (
							<Button data-decision-open-full="" hierarchy="tertiary" onClick={props.openSheet}>
								{t("open")}
							</Button>
						)}
					</>
				)}
				{!props.compact && input.look?.length ? (
					<section className={styles.references} data-selectable="">
						<strong>{t("refs")}</strong>
						<dl>
							{input.look.map(({ name, at }, index) => (
								<div key={`${index}:${name}`}>
									<dt>{name}</dt>
									<dd>{at}</dd>
								</div>
							))}
						</dl>
					</section>
				) : null}
			</div>
		);
	};
}

function labels(t: Translator<Messages["namespace"], MessagesOf<Messages>>): DecisionLabels {
	return {
		many: t("questions"),
		pickSeveral: t("many"),
		yourWords: t("words"),
		wordsFor: (q) => t("wordsFor", q),
		answerPlaceholder: t("typeAnswer"),
		orWordsPlaceholder: t("orWords"),
		toAll: t("note"),
		toAllPlaceholder: t("notePlaceholder"),
		suggested: t("suggested"),
		send: (answered, left) => (answered > 0 && answered < left ? t("sendSome", answered, left) : t("send")),
		allAsSuggested: t("fill"),
		restAsSuggested: t("fillRest"),
		defer: t("later"),
		deferHint: t("laterTip"),
		decline: t("skip"),
		declineHint: t("skipTip"),
		issue: (issue) =>
			t(
				(
					{
						empty: "needAnswer",
						"too-long": "long",
						"unknown-choice": "unknown",
						"choice-count": "count",
					} as const
				)[issue],
			),
		readOnly: t("readonly"),
		replied: t("replied"),
		settled: () => t("settled"),
		stale: t("stale"),
	};
}

function Editor({
	desk,
	versions,
	input,
	compact,
	refreshing,
	canAnswer,
	openSheet,
	messages,
}: Props & {
	readonly desk: Desk;
	readonly versions: Versions | null;
	readonly messages: Messages;
}) {
	const { t } = useMessages(messages);
	const { run } = useAction(desk);
	const [edit, update] = useState<Edit>({ draft: EMPTY_REPLY, local: 0 });
	const [work, showWork] = useState<Work>();
	const [requested, queueAction] = useState<ExplicitAction>();
	const [showFull, openAfterSave] = useState(false);
	const opener = useRef<HTMLButtonElement>(null);
	const last = useRef(edit);
	const inFlight = useRef<Work>(undefined);
	const loadedVersion = useRef<string | null | undefined>(undefined);
	const life = useRef<AbortController>(undefined);
	const full = !compact;
	const allowed = canAnswer && !refreshing;
	useEffect(() => {
		const controller = new AbortController();
		life.current = controller;
		return () => controller.abort();
	}, []);
	const change = useCallback((edit: Edit) => {
		last.current = edit;
		update(edit);
	}, []);
	const start = useCallback(
		async (mode: Work, reply?: SubmittedReply) => {
			const lifetime = life.current;
			const start = last.current;
			if (!allowed || inFlight.current || !lifetime || lifetime.signal.aborted) return;
			if (mode !== "read" && (!start.base || start.conflict || versions?.busy || start.base.busy)) return;
			inFlight.current = mode;
			showWork(mode);
			try {
				if (mode === "read") {
					loadedVersion.current = readKey(versions);
					const result = await run((ctx) => desk.read({}, withAbortSignal(lifetime.signal, ctx)));
					if (lifetime.signal.aborted) return;
					const current = last.current;
					if (result.kind !== "done") {
						change({ ...current, error: true });
						return;
					}
					const saved = result.value;
					loadedVersion.current = readKey(saved);
					if (!current.dirty && !current.conflict)
						change({ ...current, base: saved, draft: saved.draft, error: false, confirming: saved.busy });
					else if (current.base && same(current.base, saved) && !current.conflict)
						change({ ...current, base: saved, error: false, confirming: saved.busy });
					else change({ ...current, conflict: saved, error: false });
					return;
				}
				let base = start.base!;
				if (start.dirty && (mode !== "send" || reply !== undefined)) {
					const draft = visibleDraft(input, start.draft, base.left, full) as Snapshot["draft"];
					const result = await run((ctx) =>
						desk.save(
							{ full, draft, revision: base.revision, draftRevision: base.draftRevision },
							withAbortSignal(lifetime.signal, ctx),
						),
					);
					if (lifetime.signal.aborted) return;
					const current = last.current;
					if (result.kind !== "done") {
						change({ ...current, error: true });
						return;
					}
					base = result.value.snapshot;
					loadedVersion.current = readKey(base);
					if (result.value.kind === "conflict") {
						change({ ...current, conflict: base, error: false });
						return;
					}
					// A delayed save must not overwrite edits typed while it was in flight.
					const newer = current.local !== start.local;
					change({ ...current, base, draft: newer ? current.draft : base.draft, dirty: newer, error: false });
				}
				if (mode === "open") {
					openAfterSave(true);
					return;
				}
				if (mode !== "send") return;
				const guard = { revision: base.revision, draftRevision: base.draftRevision };
				const args: Send =
					reply === undefined
						? { ...guard, kind: "skip" }
						: { ...guard, kind: "send", full, reply: reply as Extract<Send, { kind: "send" }>["reply"] };
				const result = await run((ctx) => desk.send(args, withAbortSignal(lifetime.signal, ctx)));
				if (lifetime.signal.aborted) return;
				const current = last.current;
				if (result.kind !== "done") {
					change({ ...current, error: true });
					return;
				}
				const sent = result.value;
				if (sent.kind === "conflict") change({ ...current, conflict: sent.snapshot, error: false });
				else if (sent.kind === "sent") {
					loadedVersion.current = readKey(sent.snapshot);
					change({ base: sent.snapshot, draft: sent.snapshot.draft, local: current.local, partial: true });
				} else change({ ...current, error: false, confirming: true });
			} finally {
				inFlight.current = undefined;
				if (!lifetime.signal.aborted) showWork(undefined);
			}
		},
		[allowed, change, desk, full, input, run, versions],
	);

	useLayoutEffect(() => {
		if (!showFull || work || !allowed) return;
		openAfterSave(false);
		// The native sheet restores the focus it found when it opened.
		opener.current?.focus({ preventScroll: true });
		openSheet();
	}, [allowed, openSheet, showFull, work]);
	useEffect(() => {
		if (!requested || work) return;
		queueAction(undefined);
		if (allowed && !last.current.conflict && !last.current.error) void start(requested.mode, requested.reply);
	}, [allowed, requested, start, work]);
	const actAfterSave = (mode: ExplicitAction["mode"], reply?: SubmittedReply) => {
		if (inFlight.current === "save")
			queueAction((existing) => existing ?? { mode, ...(reply === undefined ? {} : { reply }) });
		else if (!inFlight.current) void start(mode, reply);
	};

	const version = readKey(versions);
	useEffect(() => {
		if (!allowed || work) return;
		const base = last.current.conflict ?? last.current.base;
		if (
			base &&
			(version === null ||
				(versions && base.revision >= versions.revision && base.draftRevision > versions.draftRevision))
		)
			return;
		if (loadedVersion.current !== version) void start("read");
	}, [allowed, version, versions, work, start]);
	useEffect(() => {
		if (
			!allowed ||
			!edit.base ||
			!edit.dirty ||
			edit.conflict ||
			edit.error ||
			work ||
			versions?.busy ||
			edit.base.busy
		)
			return;
		const timer = setTimeout(() => void start("save"), 300);
		return () => clearTimeout(timer);
	}, [allowed, edit, start, versions?.busy, work]);

	const base = edit.base;
	const readonly = !canAnswer && !refreshing;
	const pending =
		refreshing ||
		work === "send" ||
		work === "open" ||
		requested !== undefined ||
		edit.confirming ||
		versions?.busy === true;
	const conflict = edit.conflict;
	const status = readonly
		? ({ kind: "read-only" } as const)
		: pending
			? ({ kind: "pending" } as const)
			: conflict
				? ({ kind: "stale" } as const)
				: ({ kind: "open" } as const);
	return (
		<Stack gap="small">
			{!base ? (
				edit.error ? (
					<ErrorLine text={t("refused")} />
				) : (
					<LoadingStatus label={t("loading")} />
				)
			) : (
				<DecisionForm
					decision={toDecision(input)}
					left={openRows(base.left)}
					mode={compact ? "compact" : "full"}
					status={status}
					reply={edit.draft}
					labels={labels(t)}
					hideHeading
					hostEscape={full}
					onReply={(draft) => {
						const current = last.current;
						change({ ...current, draft, local: current.local + 1, partial: false, dirty: true, error: false });
					}}
					onSubmit={(reply) => actAfterSave("send", reply)}
					onDecline={() => actAfterSave("send")}
					{...(input.summary === undefined ? {} : { explanation: input.summary })}
				/>
			)}
			{base && edit.error ? <ErrorLine text={t("refused")} /> : null}
			{edit.error && !conflict && (
				<Button
					hierarchy="tertiary"
					disabled={!allowed || !!work}
					onClick={() => {
						void start("read");
					}}
				>
					{t("retry")}
				</Button>
			)}
			{conflict && !readonly && (
				<div className={styles.actions}>
					<Button
						hierarchy="secondary"
						disabled={!!work || pending || conflict.busy}
						onClick={() => change({ base: conflict, draft: conflict.draft, local: edit.local })}
					>
						{t("reload")}
					</Button>
					<Button
						hierarchy="tertiary"
						disabled={!!work || pending || conflict.busy}
						onClick={() =>
							change({
								base: conflict,
								draft: visibleDraft(input, edit.draft, conflict.left, full),
								local: edit.local + 1,
								dirty: true,
							})
						}
					>
						{t("keep")}
					</Button>
				</div>
			)}
			<div className={styles.actions}>
				{compact && (
					<Button
						data-decision-open-full=""
						hierarchy="tertiary"
						ref={opener}
						disabled={(work !== undefined && work !== "save") || pending || !!conflict || !base}
						onClick={() => actAfterSave("open")}
					>
						{t("open")}
					</Button>
				)}
				<span className={styles.quiet}>{t("privacy")}</span>
			</div>
			<output className={styles.quiet} data-decision-progress="">
				{edit.confirming || versions?.busy
					? t("confirming")
					: work === "save"
						? t("saving")
						: edit.partial
							? t("partial")
							: ""}
			</output>
		</Stack>
	);
}
