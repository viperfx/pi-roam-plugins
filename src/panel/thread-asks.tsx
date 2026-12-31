// What a thread asks the reader, answered in its row: Pi's own form of each question, so an answer here is the one given in
// the thread. A long question or many choices are cut until asked for whole, and an answer waits until they were. Any other request (access, something to
// make) is Pi's card, which has a sheet for what doesn't fit.

import { Button, Text } from "@earendil-works/elanor-react";
import { Question, type RequestView } from "@earendil-works/pi-roam/v1";
import { ErrorLine, RequestCard, useMessages, useRequest } from "@earendil-works/pi-roam/v1/web";
import { useId, useLayoutEffect, useRef, useState } from "react";
import { messages } from "../../messages.ts";
import styles from "../shared/projects.module.css";

/** How many questions of one thread its row shows before it asks. */
const ASKS = 2;

/** The questions of one thread, the oldest first. */
export function ThreadAsks({ asks }: { readonly asks: readonly RequestView[] }) {
	const { t } = useMessages(messages);
	const [all, setAll] = useState(false);
	const shown = all ? asks : asks.slice(0, ASKS);
	return (
		<div className={styles.asks}>
			{shown.map((ask) =>
				ask.type === Question.name ? <Ask ask={ask} key={ask.request} /> : <Other ask={ask} key={ask.request} />,
			)}
			{asks.length > shown.length ? (
				<Button
					className={styles.askMore}
					data-projects-asks-more=""
					density="compact"
					hierarchy="tertiary"
					onClick={() => setAll(true)}
				>
					{t("moreQuestions", asks.length - shown.length)}
				</Button>
			) : null}
		</div>
	);
}

/** Its question and its form, both cut where they are long. */
function Ask({ ask }: { readonly ask: RequestView }) {
	const { t } = useMessages(messages);
	const state = useRequest(ask.request);
	const [whole, setWhole] = useState(false);
	const [cut, setCut] = useState({ words: false, choices: false });
	/** Whether all of it was shown once, and whether an answer was tried before that. */
	const [seen, setSeen] = useState(false);
	const [early, setEarly] = useState(false);
	const box = useRef<HTMLDivElement>(null);
	const more = useRef<HTMLButtonElement>(null);
	const show = (all: boolean) => {
		setWhole(all);
		if (all) setSeen(true);
	};
	const id = useId();
	const view = state.shown ?? ask;
	useLayoutEffect(() => {
		const element = box.current;
		if (element === null || whole) return;
		const measure = () => {
			const { words, choices } = cutIn(element);
			setCut((now) => (now.words === words && now.choices === choices ? now : { words, choices }));
		};
		measure();
		// The form comes once the question is read, and the panel's width changes what is cut.
		const sizes = new ResizeObserver(measure);
		sizes.observe(element);
		return () => sizes.disconnect();
	}, [whole]);
	return (
		<section
			aria-labelledby={id}
			className={styles.ask}
			data-cut={cut.choices && !whole ? "" : undefined}
			data-projects-ask={ask.request}
			data-whole={whole ? "" : undefined}
			// The arrow keys reach a choice that is cut off: then all of them show.
			onFocus={({ target }) => {
				const list = target.closest<HTMLElement>("[role=radiogroup]");
				if (list === null || whole) return;
				if (target.getBoundingClientRect().bottom > list.getBoundingClientRect().bottom || list.scrollTop > 0) {
					list.scrollTop = 0;
					show(true);
				}
			}}
			// What is cut off may change what an answer means.
			onSubmitCapture={(event) => {
				if (seen) return;
				const { words, choices } = cutIn(event.currentTarget);
				if (!words && !choices) return;
				event.preventDefault();
				event.stopPropagation();
				setCut({ words, choices });
				setEarly(true);
				more.current?.focus();
			}}
			ref={box}
		>
			<div className={styles.askWords} data-projects-ask-words="">
				<Text className={styles.askQuestion} id={id}>
					{state.shown === undefined ? ask.description : state.renderDescription(state.shown)}
				</Text>
				{view.why === "" ? null : <Text className={styles.askWhy}>{view.why}</Text>}
			</div>
			{/* Compact, as in the transcript; a question's form never asks for the sheet. */}
			{state.renderForm(() => {})}
			{state.failed ? <ErrorLine text={t("askFailed")} /> : null}
			{early && !seen ? (
				<Text className={styles.askWhy} role="status">
					{t("readFirst")}
				</Text>
			) : null}
			{cut.words || cut.choices || whole ? (
				<Button
					aria-expanded={whole}
					className={styles.askMore}
					data-projects-ask-more=""
					density="compact"
					hierarchy="tertiary"
					onClick={() => show(!whole)}
					ref={more}
				>
					{t(whole ? "less" : "more")}
				</Button>
			) : null}
		</section>
	);
}

/** What of a question's words and of its choices is cut off. */
function cutIn(ask: HTMLElement): { readonly words: boolean; readonly choices: boolean } {
	const isCut = (part: HTMLElement) => part.scrollHeight > part.clientHeight + 1;
	const list = ask.querySelector<HTMLElement>("[role=radiogroup]");
	return {
		words: [...ask.querySelectorAll<HTMLElement>("[data-projects-ask-words] > *")].some(isCut),
		choices: list !== null && isCut(list),
	};
}

/** Another request, as the thread shows it; one with no place there yet is only named. */
function Other({ ask }: { readonly ask: RequestView }) {
	const from = ask.conversation;
	if (from?.entry === undefined) return <Text className={styles.askQuestion}>{ask.description}</Text>;
	return (
		<div data-projects-ask={ask.request}>
			<RequestCard at={{ session: from.session, conversation: from.key, entry: from.entry }} request={ask.request} />
		</div>
	);
}
