// A controlled form for a decision: question rows, one's own words, suggestions, and an explicit Send.
//
// Kurowire v0.16.1 interaction excerpts and MIT provenance are in upstream/. Pi owns the controlled draft boundary,
// labels and controls. Nothing here opens a request, sends an agent message or writes shared state.

import { Button } from "@earendil-works/elanor-react";
import { type ComponentProps, type FocusEvent, useEffect, useId, useRef, useState } from "react";
import { keepDraft } from "../draft-keys/draft-keys.ts";
import styles from "./decision-form.module.css";
import {
	type Decision,
	type DecisionQuestion,
	EMPTY_REPLY,
	type FormStatus,
	isSaid,
	MAX,
	NOTHING,
	prepareSubmission,
	type Reply,
	type ReplyIssue,
	type Said,
	type SubmittedReply,
	saidAt,
	withSuggested,
} from "./decisions.ts";
import { InlineLabel } from "./inline-label.tsx";
import { focusOn, onKey, questionActions } from "./upstream/forms.ts";
import { Words as UpstreamWords } from "./upstream/words.tsx";

/** Translated text. The caller supplies every word. */
export interface DecisionLabels {
	readonly many: string;
	readonly pickSeveral: string;
	readonly yourWords: string;
	readonly wordsFor: (question: string) => string;
	readonly answerPlaceholder: string;
	readonly orWordsPlaceholder: string;
	readonly toAll: string;
	readonly toAllPlaceholder: string;
	readonly suggested: string;
	readonly send: (answered: number, all: number) => string;
	readonly allAsSuggested: string;
	readonly restAsSuggested: string;
	readonly defer: string;
	readonly deferHint: string;
	readonly decline: string;
	readonly declineHint: string;
	readonly issue: (issue: ReplyIssue) => string;
	readonly readOnly: string;
	readonly replied: string;
	readonly settled: (mine: boolean, outcome: string | undefined) => string;
	readonly stale: string;
}

export interface DecisionFormProps {
	readonly decision: Decision;
	/** The draft. Private to this view: the form never publishes it. */
	readonly reply: Reply;
	readonly onReply: (reply: Reply) => void;
	/** The only way an answer leaves: the person pressed Send or used Ctrl/⌘+Enter with a valid reply. */
	readonly onSubmit: (reply: SubmittedReply, answered: readonly string[]) => void;
	/** Leave it open for later. Shown only if given. Not consent. */
	readonly onDefer?: () => void;
	/** Say that no answer comes. Shown only if given. Not consent either. */
	readonly onDecline?: () => void;
	/** What the owner says: see `formStatus`. */
	readonly status: FormStatus;
	/** Ids of the questions still open. Default: all. */
	readonly left?: readonly string[];
	/** A refusal or failure to show, in words. */
	readonly error?: string;
	/** A short explanation shown above the questions. */
	readonly explanation?: string;
	/** `compact` drops numbers and the "to all of it" field and hides the heading. */
	readonly mode?: "compact" | "full";
	/** A native request already names the decision above the form. Keep the full controls without repeating the heading. */
	readonly hideHeading?: boolean;
	/** Let a native sheet or drawer handle Escape instead of blurring the field. */
	readonly hostEscape?: boolean;
	/** Whether the first question takes the keys as it appears. Default false: never steals focus. */
	readonly autoFocus?: boolean;
	/** For decisions with predefined choices only. Never display or submit free text. */
	readonly choicesOnly?: boolean;
	/** Optional display only. Picks, validation and identity always use the exact original choice. */
	readonly choiceMarkdown?: (id: string, choice: string) => { title: string; lines?: readonly string[] };
	readonly labels: DecisionLabels;
}

export function DecisionForm({
	decision,
	reply,
	onReply,
	onSubmit,
	onDefer,
	onDecline,
	status,
	left: leftIds,
	error,
	explanation,
	mode = "full",
	hideHeading = false,
	hostEscape = false,
	autoFocus = false,
	choicesOnly = false,
	choiceMarkdown,
	labels,
}: DecisionFormProps) {
	const { questions } = decision;
	const left = leftIds ?? questions.map(({ id }) => id);
	const form = useRef<HTMLFormElement>(null);
	const [issue, setIssue] = useState<ReplyIssue>();
	const open = questions.flatMap((one, at) => (left.includes(one.id) ? [{ one, at }] : []));
	const multiple = questions.length > 1;
	const numbered = multiple && mode === "full";
	const showGeneral = !choicesOnly && open.length > 1 && mode === "full";
	// A reply that was accepted is final for this person: a quorum request may stay open, but nothing is sent twice.
	const canWrite = status.kind === "open" || status.kind === "stale";
	const disabled = !canWrite;
	const canSend = status.kind === "open";
	const pending = status.kind === "pending";
	const first = open[0]?.at;
	useEffect(() => {
		if (autoFocus && canWrite && first !== undefined) focusOn(form.current, first);
	}, [autoFocus, canWrite, first]);
	// What was typed here is private: a form that is read-only or settled shows the questions, never a draft.
	const shown = status.kind === "read-only" || status.kind === "settled" ? EMPTY_REPLY : reply;
	const answer = choicesOnly
		? {
				each: Object.fromEntries(
					open.map(({ one }) => [one.id, { picks: saidAt(shown.each, one.id)?.picks ?? [], words: "" }]),
				),
				all: "",
			}
		: shown;
	const answered = open.filter(({ one }) => isSaid(saidAt(answer.each, one.id))).length;
	const say = (id: string, said: Said) => {
		setIssue(undefined);
		onReply({ ...reply, each: { ...reply.each, [id]: said } });
	};
	const send = () => {
		if (!canSend) {
			return;
		}
		const checked = prepareSubmission(decision, answer, left, showGeneral);
		if (!checked.ok) {
			setIssue(checked.issue);
			if (checked.issue === "empty") {
				focusOn(form.current, first);
			}
			return;
		}
		onSubmit(checked.reply, checked.answered);
	};
	const suggested = canSend && open.length > 1 ? withSuggested(decision, answer, left) : answer;
	function applySuggestions() {
		if (!choicesOnly) {
			onReply(suggested);
			return;
		}
		// Only copy the changed picks back. Hidden words remain in the private draft.
		const updates = open.flatMap(({ one: { id } }) => {
			const choice = saidAt(suggested.each, id);
			return choice && choice !== saidAt(answer.each, id)
				? [[id, { ...(saidAt(reply.each, id) ?? NOTHING), picks: choice.picks }] as const]
				: [];
		});
		onReply({ ...reply, each: { ...reply.each, ...Object.fromEntries(updates) } });
	}
	const note = status.kind === "settled" ? labels.settled(status.mine, status.outcome) : statusNote(status, labels);
	return (
		<form
			className={styles.form}
			data-decision-form={status.kind}
			data-many={numbered ? "" : undefined}
			data-mode={mode}
			onBlur={(event: FocusEvent) => {
				// Leaving the form clears a message about what was tried, not what was typed.
				if (!event.currentTarget.contains(event.relatedTarget)) {
					setIssue(undefined);
				}
			}}
			onKeyDown={(event) => {
				if (keepDraft(event.nativeEvent)) return;
				if (hostEscape && event.key === "Escape") return;
				onKey(event, send);
				if (event.defaultPrevented) event.stopPropagation();
			}}
			onSubmit={(event) => {
				event.preventDefault();
				send();
			}}
			ref={form}
		>
			<div className={styles.scroll} data-decision-scroll="">
				{mode === "full" && !hideHeading ? <h3 className={styles.heading}>{decision.about}</h3> : null}
				{explanation === undefined ? null : <p className={styles.quiet}>{explanation}</p>}
				<ol className={styles.questions}>
					{open.map(({ one, at }, n) => (
						<Row
							at={at}
							choicesOnly={choicesOnly}
							choiceMarkdown={choiceMarkdown}
							disabled={disabled}
							key={one.id}
							labels={labels}
							many={numbered}
							one={one}
							onNext={() => (multiple ? focusOn(form.current, open[n + 1]?.at) : send())}
							onSay={(said) => say(one.id, said)}
							said={saidAt(shown.each, one.id) ?? NOTHING}
						/>
					))}
				</ol>
				{showGeneral ? (
					<Words
						disabled={disabled}
						label={labels.toAll}
						general
						onEnter={() => focusOn(form.current, undefined)}
						onWrite={(all) => onReply({ ...reply, all })}
						placeholder={labels.toAllPlaceholder}
						words={shown.all}
					/>
				) : null}
			</div>
			{error === undefined ? null : (
				<p className={styles.error} role="alert">
					{error}
				</p>
			)}
			<output className={styles.note} data-decision-note="">
				{note}
			</output>
			{canSend || pending || status.kind === "stale" ? (
				<footer className={styles.foot}>
					{onDecline === undefined ? null : (
						<Button
							data-decision-decline=""
							disabled={!canSend}
							hierarchy="tertiary"
							onClick={onDecline}
							title={labels.declineHint}
							type="button"
						>
							{labels.decline}
						</Button>
					)}
					{onDefer === undefined ? null : (
						<Button
							data-decision-defer=""
							hierarchy="tertiary"
							onClick={onDefer}
							title={labels.deferHint}
							type="button"
						>
							{labels.defer}
						</Button>
					)}
					<output className={styles.gap}>{issue === undefined ? "" : labels.issue(issue)}</output>
					{suggested !== answer ? (
						<Button data-decision-suggested="" hierarchy="tertiary" onClick={applySuggestions} type="button">
							{answered === 0 ? labels.allAsSuggested : labels.restAsSuggested}
						</Button>
					) : null}
					<Button
						data-kurowire-send=""
						disabled={!canSend && !pending}
						pending={pending}
						hierarchy="primary"
						type="submit"
					>
						{labels.send(answered, open.length)}
					</Button>
				</footer>
			) : null}
		</form>
	);
}

/** What the person is told when the form is not simply open. */
function statusNote(status: FormStatus, labels: DecisionLabels): string {
	switch (status.kind) {
		case "read-only":
			return labels.readOnly;
		case "replied":
			return labels.replied;
		case "stale":
			return labels.stale;
		default:
			return "";
	}
}

function Row({
	at,
	choiceMarkdown,
	choicesOnly,
	one: { id: questionId, question, because, choices, several = false, suggested = [] },
	said,
	many,
	disabled,
	labels,
	onSay,
	onNext,
}: {
	readonly at: number;
	readonly choicesOnly: boolean;
	readonly choiceMarkdown: DecisionFormProps["choiceMarkdown"];
	readonly one: DecisionQuestion;
	readonly said: Said;
	readonly many: boolean;
	readonly disabled: boolean;
	readonly labels: DecisionLabels;
	readonly onSay: (said: Said) => void;
	readonly onNext: () => void;
}) {
	const id = useId();
	const [writing, setWriting] = useState(false);
	const { pick, key } = questionActions(said, choices, several, onSay, onNext, () => setWriting(!choicesOnly));
	return (
		<li className={styles.question} data-question={at} data-question-id={questionId}>
			<fieldset
				aria-labelledby={id}
				onKeyDown={
					disabled
						? undefined
						: (event) => {
								if (!keepDraft(event.nativeEvent)) key(event);
							}
				}
			>
				<p className={styles.words} id={id}>
					{many ? <span className={styles.number}>{at + 1}</span> : null}
					<span>{question}</span>
				</p>
				{because === undefined || because === "" ? null : <p className={styles.because}>{because}</p>}
				{several ? <p className={styles.because}>{labels.pickSeveral}</p> : null}
				<div className={styles.choices}>
					{choices?.map((choice, n) => {
						const markdown = choiceMarkdown?.(questionId, choice);
						const details = markdown?.lines;
						const description = `${id}-option-${n}`;
						return (
							<label
								className={styles.choice}
								data-choice={choice}
								data-rich={details ? "" : undefined}
								key={choice}
							>
								<input
									aria-labelledby={
										details
											? `${description}-title${suggested.includes(choice) ? ` ${description}-hint` : ""}`
											: undefined
									}
									aria-describedby={details ? description : undefined}
									checked={said.picks.includes(choice)}
									disabled={disabled}
									name={id}
									onChange={() => pick(choice)}
									// A picked one can be let go again.
									onClick={() => (!several && said.picks.includes(choice) ? pick(choice) : undefined)}
									type={several ? "checkbox" : "radio"}
								/>
								<span aria-hidden="true" className={styles.mark}>
									{n + 1}
								</span>
								<span>
									{markdown ? (
										<span id={`${description}-title`}>
											<InlineLabel text={markdown.title} />
										</span>
									) : (
										choice
									)}
									{details ? (
										<span id={description} className={styles.detail}>
											{details.slice(0, 6).map((text, line) => (
												// biome-ignore lint/suspicious/noArrayIndexKey: fixed display slots, duplicate lines allowed; no interactive state.
												<span key={`${description}-${line}`}>
													<InlineLabel text={text} />
												</span>
											))}
										</span>
									) : null}
								</span>
								{suggested.includes(choice) ? (
									<span
										className={styles.hint}
										id={details ? `${description}-hint` : undefined}
										data-decision-hint=""
										title={labels.suggested}
									>
										<span aria-hidden="true">★</span>
										<span className={styles.unseen}>, {labels.suggested}</span>
									</span>
								) : null}
							</label>
						);
					})}
					{choicesOnly ? null : writing || choices === undefined || !many || said.words !== "" ? (
						<Words
							disabled={disabled}
							focus={writing}
							label={labels.wordsFor(question)}
							onEnter={onNext}
							onLeave={() => setWriting(false)}
							onWrite={(words) => onSay({ ...said, words })}
							placeholder={choices === undefined ? labels.answerPlaceholder : labels.orWordsPlaceholder}
							words={said.words}
						/>
					) : (
						<button
							className={styles.say}
							data-decision-say=""
							disabled={disabled}
							onClick={() => setWriting(true)}
							type="button"
						>
							{labels.yourWords}
						</button>
					)}
				</div>
			</fieldset>
		</li>
	);
}

/** Bind text length and expose the general field to the local catalogue fixture. */
function Words({ general, onWrite, ...props }: ComponentProps<typeof UpstreamWords> & { general?: boolean }) {
	return general ? (
		<div data-decision-general="">
			<UpstreamWords {...props} onWrite={(words) => onWrite(words.slice(0, MAX.words))} />
		</div>
	) : (
		<UpstreamWords {...props} onWrite={(words) => onWrite(words.slice(0, MAX.words))} />
	);
}
