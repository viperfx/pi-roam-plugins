import type { EntryId } from "@earendil-works/pi-durable";
import {
	BACKGROUND_CONTEXT,
	contribute,
	type FacetHost,
	type FacetSelf,
	type PiRoamPrincipal,
	Question,
	type RequestId,
	RequestInbox,
	withAbortSignal,
} from "@earendil-works/pi-roam/v1";
import {
	PageConnection,
	pageHold,
	useComponent,
	useHeld,
	useMe,
	useMessages,
	useRegistry,
} from "@earendil-works/pi-roam/v1/web";
import { usePreference } from "@earendil-works/pi-roam/v1/web/preferences";
import {
	type ComposerButtonProps,
	type ComposerPart,
	ComposerParts,
	TranscriptEntryLink,
} from "@earendil-works/pi-roam/v1/web/transcript";
import { useLayoutEffect, useSyncExternalStore } from "react";
import { QuestionReminderPreference } from "./contract.ts";
import { messages } from "./messages.ts";
import { powertoysPlugin } from "./plugin.ts";
import {
	gatherQuestions,
	isCanonicalId,
	NO_REMINDERS,
	PAGE_LIMIT,
	type ReminderSnapshot,
	waitingIn,
} from "./question-reminder.ts";

/**
 * What the one page controller publishes to the composers of this page. One store per page facet: nothing is shared across
 * pages, and nothing outlives the controller.
 */
function createReminderStore() {
	let snapshot: ReminderSnapshot = NO_REMINDERS;
	const listeners = new Set<() => void>();
	const set = (next: ReminderSnapshot) => {
		if (next === snapshot) return;
		snapshot = next;
		for (const listener of [...listeners]) listener();
	};
	return {
		subscribe(listener: () => void) {
			listeners.add(listener);
			return () => void listeners.delete(listener);
		},
		get: () => snapshot,
		set,
		/** Fail closed: no hold, no connection, a new revision or a lost Read leaves nothing to show. */
		clear: () => set(NO_REMINDERS),
	};
}
type ReminderStore = ReturnType<typeof createReminderStore>;

const REVISION = ["revision"] as const;

const NO_PARTS: readonly ComposerPart[] = [];
export const questionReminderSlot = powertoysPlugin.id("question-reminder");

/** Contribute nothing to composers until the signed-in person enables reminders. */
export function contributeQuestionReminder(host: FacetHost<PiRoamPrincipal>, self: FacetSelf) {
	const store = createReminderStore();
	const enabledParts = [questionReminderPart(store)];
	let setParts: ((value: readonly ComposerPart[]) => void) | undefined;
	contribute(host, powertoysPlugin.id("question-reminder-parts"), (source) => {
		const parts = source.writable(NO_PARTS);
		setParts = (value) => parts.set(value);
		source.contribute(ComposerParts, parts);
	});

	function ReminderPreference() {
		const [enabled] = usePreference(QuestionReminderPreference);
		useLayoutEffect(() => {
			if (!enabled) return;
			setParts?.(enabledParts);
			return () => setParts?.(NO_PARTS);
		}, [enabled]);
		return enabled ? <ReminderFeed store={store} /> : null;
	}

	pageHold(self, function SignedInQuestionReminder() {
		const me = useMe();
		return me?.kind === "person" ? <ReminderPreference key={me.person} /> : null;
	});
}

function ReminderFeed({ store }: { readonly store: ReminderStore }) {
	const connection = useRegistry(PageConnection);
	const hold = useHeld(RequestInbox, {}, REVISION);
	const client = hold.kind === "ready" ? hold.held.plain : undefined;
	const revision = hold.kind === "ready" ? hold.held.data.revision : undefined;
	// Every change of the Inbox's revision (rows, types or access) reads again. There is no timer. A layout effect clears
	// before paint, so a lost admission, a disconnect or a new revision never leaves a stale link on screen, and the
	// in-flight read is aborted with the effect.
	useLayoutEffect(() => {
		// An absent connection state follows the hold: the Inbox itself is the signal that the page is admitted.
		if (client === undefined || revision === undefined || (connection !== undefined && connection !== "connected")) {
			store.clear();
			return;
		}
		const abort = new AbortController();
		const context = withAbortSignal(abort.signal, BACKGROUND_CONTEXT);
		store.clear();
		gatherQuestions<RequestId>(
			(after) => client.actionablePage({ ...(after === undefined ? {} : { after }), limit: PAGE_LIMIT }, context),
			Question.name,
			() => !abort.signal.aborted,
		).then(
			(snapshot) => {
				if (!abort.signal.aborted && snapshot !== undefined) store.set(snapshot);
			},
			() => {
				if (!abort.signal.aborted) store.clear();
			},
		);
		return () => {
			abort.abort();
			store.clear();
		};
	}, [client, revision, connection, store]);
	return null;
}

/** The composer's `below` part: a note and a link to the native card. It holds nothing and mounts no form. */
function questionReminderPart(store: ReminderStore): ComposerPart {
	return {
		slot: "below",
		part: questionReminderSlot,
		component: (props: ComposerButtonProps) => <QuestionReminder store={store} where={props.where} />,
	};
}

function QuestionReminder({
	store,
	where: { session, conversation },
}: {
	readonly store: ReminderStore;
	readonly where: ComposerButtonProps["where"];
}) {
	const { t } = useMessages(messages);
	const Link = useComponent(TranscriptEntryLink);
	const snapshot = useSyncExternalStore(store.subscribe, store.get, store.get);
	if (session === undefined || conversation === undefined) return null;
	const { rows, count, exact } = waitingIn(snapshot, session, conversation);
	if (count === 0) return null;
	// Only a committed entry the reader can see, linked by the host's own provider; with none there is no link.
	const target = rows.find((row) => isCanonicalId(row.entry));
	const text = !exact
		? t("questionReminderAtLeast", count)
		: count === 1
			? t("questionReminderOne")
			: t("questionReminderCount", count);
	return (
		<section
			aria-label={t("questionReminderRegion")}
			data-powertoys-question-reminder=""
			data-complete={exact ? "" : undefined}
		>
			<output>{text}</output>
			{Link === undefined || target?.entry === undefined ? null : (
				<Link conversation={conversation} entry={Number(target.entry) as unknown as EntryId} session={session}>
					{(href) => (
						<a href={href}>
							{target === rows[0] && count > 1 ? t("questionReminderShowNewest") : t("questionReminderShow")}
						</a>
					)}
				</Link>
			)}
		</section>
	);
}
