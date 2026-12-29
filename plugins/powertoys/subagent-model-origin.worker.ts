// A conversation's private delivery ledger. IDs are Durable's session-global creation order, including across reopen.
import { type Context, checkValue } from "@earendil-works/pi-roam/v1";
import {
	conversationId,
	conversationKey,
	INPUT_ENTRY,
	InputAuthor,
	inputAuthor,
} from "@earendil-works/pi-roam/v1/harness";
import {
	type ConversationId,
	type ConversationRecord,
	defineDoc,
	InboxDoc,
	LiveDoc,
	type SubmissionId,
	type SubmissionRecord,
	type TaskId,
	ToolTask,
	type Tx,
	type Wrap,
} from "@earendil-works/pi-roam/v1/worker";
import type { OpenHarness } from "@earendil-works/pi-roam/v1/worker/harness";

export const SPAWN = "pi__subagents__tools__spawn";
export const SEND = "pi__subagents__tools__send";
const REPORTER = "pi.subagents.reporter";
const VERSION = 1;
const HISTORY_COMPACT_AT = 16;
const HISTORY_PAGE = 64;

type Person = Extract<InputAuthor, { kind: "person" }>;
type AgentAuthor = Extract<InputAuthor, { kind: "conversation" }>;
type ReportAuthor = Extract<InputAuthor, { kind: "subagent" }>;
// [] is positively verified autonomous work. null is missing or unsupported evidence.
type Origin = Person[] | null;
type Invocation = { conversationId: ConversationId; taskId: TaskId };
type PlacedInput = Extract<SubmissionRecord, { type: "input"; status: "placed" }>;
type AnswerWitness = { submission: SubmissionId; generation: TaskId; people: Origin };
type Delivery = {
	id: TaskId;
	author: AgentAuthor;
	people: Origin;
	first?: AnswerWitness;
};
type Period = { since: TaskId; until?: TaskId; complete: boolean; deliveries: Delivery[] };
type DirectReply = { task: TaskId; to: ConversationId; people: Origin };
type Ledger = {
	owner: NonNullable<ConversationRecord["owner"]> | null;
	periods: Period[];
	direct: DirectReply[];
};
const ChildScope = defineDoc<Ledger>({
	kind: "rcarmo.powertoys.subagent-model-scope",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({ owner: null, periods: [], direct: [] }),
	checkpointWhen: (_state, _ops, info) => info.deltasSinceBase >= 32,
});

// Capture at the native commit, before the carrier can admit a child input. Explicit replies use the actual native
// destination handle; the exact ToolTask and destination-scoped requestId bind them to the receipt after a restart.
export const subagentModelOriginWraps: Wrap[] = [SPAWN, SEND].map((name) => ({
	kind: "tool",
	tool: name,
	wrap: (tool) => ({
		...tool,
		execute(args, api, ctx) {
			if (name === SEND && args !== null && typeof args === "object" && "to" in args && args.to === "main") {
				return tool.execute(
					args,
					withMethod(api, "conversation", async (target, context) => {
						const handle = await api.conversation(target, context);
						return handle === undefined
							? undefined
							: withMethod(handle, "submit", async (draft, callContext) => {
									if (draft.type === "input" && draft.requestId === `subagent:${api.taskId}`) {
										await api.commit(async (tx) => {
											const source = await tx.conversation(api.conversationId);
											if (source?.owner === undefined) return;
											const people = await activeModelOrigin(tx, api);
											const scope = await tx.doc(ChildScope, source.id);
											if (!bind(scope, source.owner)) return;
											if (scope.direct.length >= HISTORY_COMPACT_AT) {
												for (let i = scope.direct.length - 1; i >= 0; --i) {
													const old = scope.direct[i]!;
													const task = await tx.task(old.task);
													const input = await tx.submissionByRequest(old.to, `subagent:${old.task}`);
													if (
														task?.state.status === "terminal" &&
														input?.status !== "queued" &&
														input?.status !== "placed"
													)
														scope.direct.splice(i, 1);
												}
											}
											scope.direct.push({ task: api.taskId, to: target, people });
										}, callContext);
									}
									return handle.submit(draft, callContext);
								});
					}),
					ctx,
				);
			}
			return tool.execute(
				args,
				withMethod(api, "commit", (change, context, options) =>
					api.commit(
						async (tx) => {
							const people = await activeModelOrigin(tx, api);
							return change(
								withMethod(tx, "createTask", async (task, input, taskOptions) => {
									const carrier =
										task.definition.name === REPORTER && task.definition.version === VERSION
											? carrierTarget(input, api.conversationId)
											: null;
									if (carrier === null || carrier.first !== (name === SPAWN))
										return tx.createTask(task, input, taskOptions);
									// send creates its carrier directly; read prior state before that table write. Spawn's child and
									// anchor are staged in this transaction, and no older state can exist for the newly minted child.
									const owner =
										carrier.first && taskOptions.ownership.kind === "task"
											? { conversationId: api.conversationId, taskId: taskOptions.ownership.taskId }
											: (await tx.conversation(carrier.to))?.owner;
									if (owner === undefined) return tx.createTask(task, input, taskOptions);
									const scope = await tx.doc(ChildScope, carrier.to);
									if (!bind(scope, owner)) return tx.createTask(task, input, taskOptions);
									const previous = scope.periods.at(-1);
									const rebind = previous === undefined || (await periodEnded(tx, carrier.to, previous));
									const active = carrier.first ? undefined : (await tx.doc(LiveDoc, carrier.to)).run;
									// A direct human turn can be in flight now without belonging to the former carrier's work.
									// Join that turn's actors to the new delivery, without resurrecting its older delegation.
									let initiating = people;
									if (rebind && active !== undefined && active.inputs.length > 0) {
										const placed = await activeInputs(tx, {
											conversationId: carrier.to,
											taskId: active.taskId,
										});
										initiating = mergePeople(people, placed === null ? null : await peopleFor(tx, placed));
									}
									const complete =
										carrier.first ||
										previous?.complete === true ||
										(rebind &&
											active === undefined &&
											(await tx.doc(InboxDoc, carrier.to)).items.length === 0 &&
											!(await missingCarriers(tx, carrier.to, undefined, undefined, true)));
									if (rebind && scope.periods.length >= HISTORY_COMPACT_AT) await compactHistory(tx, scope);
									const last = scope.periods.at(-1);
									const id = await tx.createTask(task, input, taskOptions);
									const delivery = { id, author: carrier.author, people: initiating };
									if (last === undefined || rebind) {
										if (last !== undefined) last.until = id;
										scope.periods.push({ since: id, complete, deliveries: [delivery] });
									} else last.deliveries.push(delivery);
									return id;
								}),
							);
						},
						context,
						options,
					),
				),
				ctx,
			);
		},
	}),
}));

function bind(scope: Ledger, owner: NonNullable<ConversationRecord["owner"]>): boolean {
	if (scope.owner === null) scope.owner = { ...owner };
	return scope.owner.taskId === owner.taskId && scope.owner.conversationId === owner.conversationId;
}

// Forward methods with their original receiver and keep live getters such as api.models live.
function withMethod<T extends object, K extends keyof T>(source: T, key: K, replacement: T[K]): T {
	return new Proxy(source, {
		get(target, property) {
			if (property === key) return replacement;
			const value = Reflect.get(target, property, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
}

async function periodEnded(tx: Tx, to: ConversationId, period: Period): Promise<boolean> {
	for (const delivery of period.deliveries)
		if ((await tx.task(delivery.id))?.state.status !== "terminal") return false;
	// Aborting a carrier can leave a submission in the child. Keep its scope until that input too has ended.
	for (const id of (await tx.doc(LiveDoc, to)).run?.inputs ?? []) {
		const input = await tx.submission(id);
		const delivery = input === undefined ? undefined : marker(input);
		if (delivery !== undefined && (!period.complete || delivery.id >= period.since)) return false;
	}
	for (const item of (await tx.doc(InboxDoc, to)).items) {
		if (item.mode === "write") continue;
		const input = await tx.submission(item.id);
		const delivery = input === undefined ? undefined : marker(input);
		if (delivery !== undefined && (!period.complete || delivery.id >= period.since)) return false;
	}
	// A send while PowerToys was off can still admit work or report back after a later send.
	return !(await missingCarriers(tx, to, period, undefined, true));
}

// The native task table proves continuity, not the fact that PowerToys saw this child's first spawn.
// A report without a direct writer link may not borrow a previous, unrelated tracked carrier's selection.
async function missingCarriers(
	tx: Tx,
	child: ConversationId,
	period: Period | undefined,
	before: number | undefined,
	liveOnly: boolean,
): Promise<boolean> {
	const known = new Set(period?.deliveries.map((row) => row.id));
	let cursor: Parameters<Tx["scanTasks"]>[2];
	do {
		const page = await tx.scanTasks({ kind: REPORTER, order: "descending" }, HISTORY_PAGE, cursor);
		for (const task of page.items) {
			if (period?.complete === true && task.id < period.since) return false;
			if (
				(before !== undefined && task.id >= before) ||
				known.has(task.id) ||
				(liveOnly && task.state.status === "terminal")
			)
				continue;
			// Check the target even if a future version changes the rest of the carrier's shape.
			if (
				task.input !== null &&
				typeof task.input === "object" &&
				!Array.isArray(task.input) &&
				task.input.to === child
			)
				return true;
		}
		cursor = page.next;
	} while (cursor !== undefined);
	return false;
}

/** A closed period cannot admit any more reports. Keep it as long as any admission in its interval might be live. */
async function compactHistory(tx: Tx, scope: Ledger): Promise<void> {
	const pending: number[] = [];
	let cursor: Parameters<Tx["scanConversations"]>[2];
	do {
		const page = await tx.scanConversations({}, HISTORY_PAGE, cursor);
		for (const { id } of page.items) {
			for (const input of (await tx.doc(LiveDoc, id)).run?.inputs ?? []) pending.push(input);
			for (const item of (await tx.doc(InboxDoc, id)).items) if (item.mode !== "write") pending.push(item.id);
		}
		cursor = page.next;
	} while (cursor !== undefined);
	for (let i = scope.periods.length - 2; i >= 0; --i) {
		const period = scope.periods[i]!;
		const until = period.until;
		if (until !== undefined && !pending.some((id) => period.since <= id && id < until)) scope.periods.splice(i, 1);
	}
}

function carrierTarget(input: unknown, from: ConversationId) {
	if (
		input === null ||
		typeof input !== "object" ||
		!("to" in input) ||
		!("author" in input) ||
		!("name" in input) ||
		!("first" in input)
	)
		return null;
	const { to, author, first, name } = input;
	if (
		typeof to !== "number" ||
		!Number.isSafeInteger(to) ||
		to <= 0 ||
		typeof first !== "boolean" ||
		typeof name !== "string" ||
		checkValue(InputAuthor, author) !== undefined
	)
		return null;
	const sender = author as InputAuthor;
	return sender.kind === "conversation" && sender.conversation === conversationKey(from)
		? {
				to: to as ConversationId,
				author: sender,
				name,
				first,
				waits: "waits" in input,
				from: "from" in input ? input.from : undefined,
			}
		: null;
}

function marker(input: SubmissionRecord): { id: TaskId; attempt: 1 | 2 } | undefined {
	const notify = input.notify;
	if (notify === undefined) return;
	const attempt = notify.key === "settled-1" ? 1 : notify.key === "settled-2" ? 2 : undefined;
	if (attempt !== undefined && input.requestId === `subagent:${notify.taskId}:${attempt}`)
		return { id: notify.taskId, attempt };
}

function sameAuthor(a: AgentAuthor, b: AgentAuthor): boolean {
	return a.conversation === b.conversation && a.name === b.name && a.main === b.main;
}

function detached(people: Origin): Origin {
	return people?.map(({ kind, person, name }) => ({ kind, person, name })) ?? null;
}

function mergePeople(a: Origin, b: Origin): Origin {
	if (a === null || b === null) return null;
	return [...new Map([...a, ...b].map((person) => [person.person, person])).values()];
}

async function ledger(tx: Tx, id: ConversationId) {
	const record = await tx.conversation(id);
	if (record?.owner === undefined) return;
	const scope = await tx.doc(ChildScope, id);
	if (scope.owner?.taskId !== record.owner.taskId || scope.owner.conversationId !== record.owner.conversationId)
		return;
	return scope;
}

function periodAt(scope: Ledger, id: number): Period | undefined {
	return scope.periods.findLast((period) => period.since <= id && (period.until === undefined || id < period.until));
}

async function deliveryFor(tx: Tx, input: PlacedInput, author: AgentAuthor) {
	const here = marker(input);
	if (here === undefined) return;
	const task = await tx.task(here.id);
	if (task?.kind !== REPORTER || task.version !== VERSION) return;
	const carrier = carrierTarget(task.input, task.conversationId);
	if (carrier?.to !== input.conversationId || !sameAuthor(carrier.author, author)) return;
	const scope = await ledger(tx, input.conversationId);
	const row = scope === undefined ? undefined : periodAt(scope, here.id)?.deliveries.find((d) => d.id === here.id);
	if (row === undefined || !sameAuthor(row.author, author)) return;
	return { row, attempt: here.attempt };
}

async function directOrigin(tx: Tx, input: PlacedInput, author: AgentAuthor): Promise<Origin> {
	const token = /^subagent:([1-9][0-9]*)$/.exec(input.requestId ?? "")?.[1];
	if (token === undefined || input.notify !== undefined) return null;
	const id = Number(token) as TaskId;
	if (!Number.isSafeInteger(id) || id >= input.id) return null;
	const from = conversationId(author.conversation);
	const task = await tx.task(id);
	if (task?.kind !== ToolTask.definition.name || task.conversationId !== from) return null;
	const scope = await ledger(tx, from);
	const receipt = scope?.direct.find((r) => r.task === id && r.to === input.conversationId);
	return receipt === undefined ? null : detached(receipt.people);
}

/** A host-authored automatic reply does not carry its carrier ID when queued. Its admission ID picks the old period. */
async function reportOrigin(
	tx: Tx,
	input: PlacedInput,
	author: ReportAuthor,
	writer: TaskId | undefined,
): Promise<Origin> {
	if (author.outcome !== "answered" || input.requestId !== undefined || input.notify !== undefined) return null;
	const from = conversationId(author.conversation);
	const scope = await ledger(tx, from);
	if (scope === undefined) return null;
	const period = periodAt(scope, input.id);
	if (period === undefined) return null;
	// With an empty inbox native appends the entry and then mints its admission ID. Queued work mints
	// the admission first; its later entry could have been placed by an unrelated reporter.
	const exact =
		input.entry < input.id && writer !== undefined && (await tx.task(writer))?.kind === REPORTER ? writer : undefined;
	if (exact === undefined && (!period.complete || (await missingCarriers(tx, from, period, input.id, false))))
		return null;
	const recipient = await tx.conversation(input.conversationId);
	if (recipient === undefined) return null;
	const people = new Map<string, Person>();
	let newestAnswer = 0;
	for (const row of period.deliveries) {
		if (row.id >= input.id || (exact !== undefined && row.id !== exact)) continue;
		const reporter = await tx.task(row.id);
		if (reporter?.kind !== REPORTER || reporter.version !== VERSION) return null;
		if (
			reporter.state.status !== "terminal" ||
			reporter.state.outcome.status !== "completed" ||
			reporter.state.outcome.result !== null
		)
			continue;
		const delivery = carrierTarget(reporter.input, reporter.conversationId);
		if (delivery?.to !== from || !sameAuthor(delivery.author, row.author)) return null;
		if (
			delivery.waits ||
			delivery.name !== author.name ||
			(delivery.from === undefined ? recipient.owner !== undefined : delivery.from !== recipient.id)
		)
			continue;
		const settled = await tx.submissionByRequest(from, `subagent:${row.id}:1`);
		if (
			settled?.type !== "input" ||
			settled.status !== "done" ||
			settled.answer >= input.id ||
			marker(settled)?.id !== row.id
		)
			continue;
		const answer = await tx.entry(settled.answer);
		const witness = row.first;
		if (
			answer?.conversationId !== from ||
			answer.model?.[0]?.role !== "assistant" ||
			witness?.generation !== answer.byTaskId ||
			witness?.submission !== settled.id ||
			witness.people === null
		)
			return null;
		newestAnswer = Math.max(newestAnswer, settled.answer);
		for (const person of detached(witness.people) ?? []) people.set(person.person, person);
	}
	if (newestAnswer === 0) return null;
	// A carrier created during the request, before the answer was committed, overlaps this answer even
	// if its steer reached the child's inbox only after its last request hook ran.
	for (const overlapping of period.deliveries) {
		if (overlapping.id >= newestAnswer) continue;
		const participants = detached(overlapping.people);
		if (participants === null) return null;
		for (const person of participants) people.set(person.person, person);
	}
	return [...people.values()];
}

async function originOf(tx: Tx, input: PlacedInput): Promise<Origin> {
	const entry = await tx.entry(input.entry);
	if (entry?.conversationId !== input.conversationId || entry.model?.[0]?.role !== "user") return null;
	const author = inputAuthor(entry);
	if (author === undefined || checkValue(InputAuthor, author) !== undefined) return null;
	if (author.kind === "person" && marked(input.requestId, `sessions:${author.person}:`)) return [author];
	if (author.kind === "plugin" && marked(input.requestId, `inputs:plugin:${author.plugin}:`)) return [];
	if (entry.kind !== INPUT_ENTRY) return null;
	if (author.kind === "subagent") return reportOrigin(tx, input, author, entry.byTaskId);
	if (author.kind !== "conversation") return null;
	if (input.notify === undefined) return directOrigin(tx, input, author);
	return detached((await deliveryFor(tx, input, author))?.row.people ?? null);
}

async function activeInputs(tx: Tx, api: Invocation): Promise<PlacedInput[] | null> {
	const run = (await tx.doc(LiveDoc, api.conversationId)).run;
	if (!run || run.inputs.length === 0) return null;
	// Direct and nested tools must belong to this exact generation, never a later run in the same conversation.
	let taskId: TaskId | undefined = api.taskId;
	while (taskId !== undefined && taskId !== run.taskId) {
		const task = await tx.task(taskId);
		if (task?.conversationId !== api.conversationId) return null;
		taskId = task.owner;
	}
	if (taskId !== run.taskId) return null;
	const placed: PlacedInput[] = [];
	for (const id of run.inputs) {
		const input = await tx.submission(id);
		if (input?.type !== "input" || input.status !== "placed" || input.conversationId !== api.conversationId)
			return null;
		placed.push(input);
	}
	return placed;
}

async function peopleFor(tx: Tx, placed: PlacedInput[]): Promise<Origin> {
	const people = new Map<string, Person>();
	for (const input of placed) {
		const origin = await originOf(tx, input);
		if (origin === null) return null;
		for (const person of origin) people.set(person.person, person);
	}
	// While any carrier from this child period is still in flight, it is the same work scope.
	// A human-only new turn on an idle child does not borrow the previous user's policy.
	const child = placed[0]?.conversationId;
	const scope = child === undefined ? undefined : await ledger(tx, child);
	const period = scope?.periods.at(-1);
	if (child !== undefined && period !== undefined) {
		let overlaps = placed.some((input) => period.deliveries.some((row) => row.id === marker(input)?.id));
		if (!overlaps)
			for (const delivery of period.deliveries) {
				if ((await tx.task(delivery.id))?.state.status !== "terminal") {
					overlaps = true;
					break;
				}
			}
		if (overlaps) {
			if (await missingCarriers(tx, child, period, undefined, true)) return null;
			for (const delivery of period.deliveries) {
				const participants = detached(delivery.people);
				if (participants === null) return null;
				for (const person of participants) people.set(person.person, person);
			}
		}
	}
	return [...people.values()];
}

export async function activeModelOrigin(tx: Tx, api: Invocation): Promise<Origin> {
	const inputs = await activeInputs(tx, api);
	return inputs === null ? null : peopleFor(tx, inputs);
}

/** Persist the actual generation's complete scope before it can settle a native carrier and cause an answer report. */
export async function witnessSubagentAnswer(
	open: OpenHarness | undefined,
	api: Invocation,
	context: Context,
): Promise<void> {
	if (open === undefined || open.closing) return;
	await open.durable.commit(async (tx) => {
		const run = (await tx.doc(LiveDoc, api.conversationId)).run;
		if (run?.taskId !== api.taskId || (await ledger(tx, api.conversationId)) === undefined) return;
		const placed = await activeInputs(tx, api);
		if (placed === null) return;
		const people = await peopleFor(tx, placed);
		for (const input of placed) {
			if (marker(input) === undefined) continue;
			const author = inputAuthor(await tx.entry(input.entry));
			if (author?.kind !== "conversation" || checkValue(InputAuthor, author) !== undefined) continue;
			const delivery = await deliveryFor(tx, input, author);
			if (delivery === undefined || delivery.attempt !== 1) continue; // Only the first admission can produce a report.
			const prior = delivery.row.first;
			if (
				prior?.generation !== api.taskId ||
				prior.submission !== input.id ||
				JSON.stringify(prior.people) !== JSON.stringify(people)
			) {
				delivery.row.first = { submission: input.id, generation: api.taskId, people };
			}
		}
	}, context);
}

function marked(id: string | undefined, prefix: string): boolean {
	return id?.startsWith(prefix) === true && id.length > prefix.length;
}
