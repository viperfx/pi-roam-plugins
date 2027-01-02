// A personal reminder that a chat is waiting for an answer to a native Question. Pure: which Inbox rows count, how pages
// are gathered under a cap, and what is claimed about the count. The reminder never stores or answers a request: it points
// at the card the transcript already shows.

/** One Inbox page row, as far as the reminder reads it. */
export interface InboxRow<Id extends string = string> {
	readonly request: Id;
	readonly type: string;
	/** Present only where the reader has transcript Read; the Inbox leaves it out otherwise. */
	readonly conversation?:
		| { readonly session: string; readonly key: string; readonly entry?: string | undefined }
		| undefined;
	readonly outcome?: unknown;
	/** The actual projection for this person, read now: whether they may answer and whether the form is available. */
	readonly canAnswer?: boolean;
	readonly available?: boolean;
}

export interface InboxPage<Id extends string = string> {
	readonly rows: readonly InboxRow<Id>[];
	readonly next?: Id | undefined;
}

/** What the composer needs of one waiting Question. */
export interface Reminder<Id extends string = string> {
	readonly request: Id;
	readonly entry?: string | undefined;
}

export interface ReminderSnapshot<Id extends string = string> {
	/** Waiting Questions by `reminderKey(session, conversation)`. */
	readonly by: ReadonlyMap<string, readonly Reminder<Id>[]>;
	/** Whether every actionable request was read. Without it a count is a lower bound and a missing chat proves nothing. */
	readonly complete: boolean;
}

export const NO_REMINDERS: ReminderSnapshot = { by: new Map(), complete: false };

/** Rows per page (the Inbox allows 1 to 100) and how many pages one refresh reads. */
export const PAGE_LIMIT = 100;
export const MAX_PAGES = 5;

/** A positive integer in its canonical spelling: `"01"`, `"1.0"` and `"+1"` don't name entry 1. Matches the host Inbox's own link guard. */
export const isCanonicalId = (value: string | undefined): value is string =>
	value !== undefined && Number.isSafeInteger(Number(value)) && Number(value) >= 1 && String(Number(value)) === value;

export const reminderKey = (session: string, conversation: string) => `${session}\u0000${conversation}`;

/**
 * Reads actionable pages newest first, keeping only `question`-typed rows that name the conversation they were asked in. A
 * row with no origin (no transcript Read, or asked outside a chat), another type or a settled outcome is ignored. Returns
 * `undefined` when `isCurrent` turned false: a superseded refresh publishes nothing.
 */
export async function gatherQuestions<Id extends string>(
	read: (after: Id | undefined) => Promise<InboxPage<Id>>,
	question: string,
	isCurrent: () => boolean,
	maxPages = MAX_PAGES,
): Promise<ReminderSnapshot<Id> | undefined> {
	const by = new Map<string, Reminder<Id>[]>();
	const seen = new Set<Id>();
	let after: Id | undefined;
	let complete = false;
	for (let page = 0; page < maxPages; page++) {
		const { rows, next } = await read(after);
		if (!isCurrent()) {
			return undefined;
		}
		for (const { request, type, conversation, outcome, canAnswer, available } of rows) {
			if (
				canAnswer !== true ||
				available !== true ||
				type !== question ||
				conversation === undefined ||
				!isCanonicalId(conversation.key) ||
				(outcome !== undefined && outcome !== null) ||
				seen.has(request)
			) {
				continue;
			}
			seen.add(request);
			const key = reminderKey(conversation.session, conversation.key);
			by.set(key, [
				...(by.get(key) ?? []),
				{ request, entry: isCanonicalId(conversation.entry) ? conversation.entry : undefined },
			]);
		}
		if (next === undefined) {
			complete = true;
			break;
		}
		after = next;
	}
	return { by, complete };
}

/** How many are waiting in one chat, and whether that is all of them. `0` and incomplete: say nothing. */
export function waitingIn(snapshot: ReminderSnapshot, session: string, conversation: string) {
	const rows = snapshot.by.get(reminderKey(session, conversation)) ?? [];
	return { rows, count: rows.length, exact: snapshot.complete };
}
