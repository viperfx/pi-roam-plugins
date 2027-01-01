// The NATIVE result-callback half, pure and injectable so it unit-tests without a live Pi HTTP front or session. This
// is the SOLE delivery path in the native-only board: an external Grok bot POSTs its result straight back to Pi at a
// `crossSite` route `POST /x/viperfx.board/result/:id`.
//
// The route is anonymous (admits a foreign webhook), so it is guarded by a single-use per-task nonce: `delegate` mints
// a random nonce, persists it in the store, and sends it — with the callback URL and the task text — in the bot's wake
// body. A callback is accepted only when it carries the exact nonce issued for a still-unused, tracked task; on success
// the result is delivered into the ORIGIN session via `SessionControl.send`. The delivery `requestId` is derived from
// the round's nonce, so a follow-up round (`reply_to_task` mints a fresh nonce) delivers a distinct message while a
// replayed callback within one round is deduplicated by the session.
//
// Everything here is pure: the store, the nonce compare, and the decision are parameters, so the server facet is a
// thin wiring layer over `decideNativeResult`.

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { NativeTask } from "../store.ts";

/** Mints a single-use native-callback nonce: 32 random bytes, URL-safe base64 (no padding, safe in a JSON body/URL). */
export function mintNonce(): string {
	return randomBytes(32).toString("base64url");
}

/**
 * Constant-time compare of a presented nonce against the one issued for a task. `false` when none was issued, the
 * lengths differ, or the bytes differ — never throws, never short-circuits on content (only on length, which leaks
 * nothing about a secret-length nonce).
 */
export function nonceMatches(expected: string | null, given: string): boolean {
	if (!expected || typeof given !== "string" || given.length === 0) return false;
	const a = Buffer.from(expected, "utf8");
	const b = Buffer.from(given, "utf8");
	if (a.length !== b.length) return false;
	return timingSafeEqual(a, b);
}

/** Builds the callback URL a bot POSTs its result to: `<base>/x/viperfx.board/result/<taskId>` (base trailing-slash trimmed). */
export function callbackUrlFor(base: string, taskId: string): string {
	return `${base.replace(/\/+$/, "")}/x/viperfx.board/result/${encodeURIComponent(taskId)}`;
}

/**
 * The idempotency key for delivering a task's result into its origin session: `board-result-<taskId>-<h>`, where `h`
 * is a short hash of the ROUND's nonce. A follow-up round (`reply_to_task` mints a fresh nonce) gets a distinct key,
 * so its answer is delivered and not suppressed as a duplicate; a replayed callback within one round reuses the same
 * key (and is also refused by single-use), so the session never double-posts one round's result.
 */
export function deliveryRequestId(taskId: string, nonce: string): string {
	const h = createHash("sha256").update(nonce).digest("hex").slice(0, 12);
	return `board-result-${taskId}-${h}`;
}

/** The result payload a bot POSTs: the issued nonce, and either a `result` (success) or an `error` (failure) string. */
export interface NativeResultBody {
	readonly nonce?: unknown;
	readonly taskId?: unknown;
	readonly result?: unknown;
	readonly error?: unknown;
}

/**
 * The decision for a native callback, decoupled from any I/O:
 *   - `deliver` — the nonce is valid and unused: deliver `text` into `session` (requestId reused so it is idempotent),
 *     then the caller atomically consumes the nonce and marks the task delivered;
 *   - `refuse` — reject with `status` (400 malformed body, 401 bad/used nonce, 404 unknown task) and a neutral message,
 *     leaking nothing about which of task-existence / nonce-validity failed beyond the status itself.
 */
export type NativeDecision =
	| {
			readonly kind: "deliver";
			readonly session: string;
			readonly text: string;
			readonly requestId: string;
			readonly state: "completed" | "failed";
			readonly resultText: string;
	  }
	| { readonly kind: "refuse"; readonly status: 400 | 401 | 404 };

/** Whether a value is a non-empty string once trimmed. */
function nonEmptyString(value: unknown): value is string {
	return typeof value === "string" && value.trim().length > 0;
}

/**
 * The in-session message delivered back when a bot returns a result natively. Plain, framed as a board report so the
 * agent can act on it — the same shape the board deliver-back builds (`src/deliver.ts`), minus board replies. The task
 * text and the bot's result/error are quoted verbatim (capped).
 */
export function buildNativeDeliveryMessage(args: {
	readonly taskId: string;
	readonly bot: string | null;
	readonly taskText: string;
	readonly state: "completed" | "failed";
	readonly resultText: string;
}): string {
	const { taskId, bot, taskText, state, resultText } = args;
	const lines: string[] = [];
	lines.push(`Board task #${taskId}${bot ? ` (bot=${bot})` : ""} ${state === "completed" ? "completed" : "failed"}.`);
	lines.push("");
	lines.push(`Task: ${taskText}`);
	lines.push("");
	lines.push(`${state === "completed" ? "Result" : "Reason"}: ${resultText}`);
	return lines.join("\n").slice(0, 20_000);
}

/**
 * Decides what a native callback for `taskId` should do, purely. Validation order (each refusal is neutral):
 *   1. unknown/untracked task -> 404 (this plugin never delegated it, or no nonce was ever issued);
 *   2. malformed body (no nonce string, or neither a `result` nor an `error` string) -> 400;
 *   3. nonce already consumed, or it does not match the issued one (constant-time) -> 401;
 *   4. otherwise -> deliver, with the message pre-built and the idempotent `board-result-<taskId>` requestId.
 *
 * The caller still atomically consumes the nonce (`store.consumeNativeNonce`) after a successful send to enforce
 * single-use against a concurrent duplicate; the session de-duplicates the requestId, so a benign double is harmless.
 */
export function decideNativeResult(args: {
	readonly taskId: string;
	readonly body: NativeResultBody;
	readonly tracked: NativeTask | undefined;
}): NativeDecision {
	const { taskId, body, tracked } = args;
	// 1. The task must be tracked AND have had a nonce issued (native mode on at delegate time). Otherwise it is as if
	//    the task does not exist for this route.
	if (!tracked || !tracked.nonce) return { kind: "refuse", status: 404 };
	// 2. The body must carry a nonce string and exactly one of result/error.
	if (!nonEmptyString(body.nonce)) return { kind: "refuse", status: 400 };
	const hasResult = nonEmptyString(body.result);
	const hasError = nonEmptyString(body.error);
	if (hasResult === hasError) return { kind: "refuse", status: 400 };
	// 3. Single-use: a consumed nonce, or a mismatch, is refused without saying which.
	if (tracked.used || !nonceMatches(tracked.nonce, body.nonce)) return { kind: "refuse", status: 401 };
	// 4. Deliver.
	const state: "completed" | "failed" = hasResult ? "completed" : "failed";
	const resultText = (hasResult ? (body.result as string) : (body.error as string)).trim();
	const text = buildNativeDeliveryMessage({
		taskId,
		bot: tracked.bot,
		taskText: tracked.text,
		state,
		resultText,
	});
	return {
		kind: "deliver",
		session: tracked.session,
		text,
		requestId: deliveryRequestId(taskId, tracked.nonce),
		state,
		resultText,
	};
}

/** The injectable store/deliver seams the result orchestrator needs (wired to `BoardStore` + `SessionControl.send`). */
export interface NativeResultDeps {
	/** The native view of a tracked task, or `undefined` when this plugin never delegated it. */
	readonly lookup: (taskId: string) => NativeTask | undefined;
	/** Delivers the result into the origin session (idempotent on `requestId`). May throw (then nothing is consumed). */
	readonly send: (args: { session: string; text: string; requestId: string }) => Promise<void>;
	/** Atomically consumes the task's nonce (single-use); reports whether this call consumed it. */
	readonly consume: (taskId: string) => boolean;
	/** Records the task's outcome (state + text) and marks it delivered back to its origin session (idempotent). */
	readonly record: (taskId: string, state: "completed" | "failed", resultText: string) => void;
}

/** The outcome of a native callback: the HTTP status to answer, and (on delivery) the state/result for doc-building. */
export interface NativeResultOutcome {
	readonly status: 200 | 400 | 401 | 404;
	readonly delivered: boolean;
	readonly state?: "completed" | "failed";
	readonly resultText?: string;
}

/**
 * Orchestrates one native callback over injected seams, so it unit-tests without a live Pi HTTP front or session:
 * decide; on refusal answer its status and deliver nothing; on a valid, unused nonce deliver via `send` (if that
 * throws, nothing is consumed and the error propagates so the caller answers 5xx and the bot may retry), then consume
 * the nonce and mark the task delivered. Single-use + idempotent: a replayed callback is refused 401 once consumed,
 * and the reused `board-result-<taskId>` requestId makes any benign double-delivery a no-op at the session.
 */
export async function processNativeResult(args: {
	readonly taskId: string;
	readonly body: NativeResultBody;
	readonly deps: NativeResultDeps;
}): Promise<NativeResultOutcome> {
	const { taskId, body, deps } = args;
	const decision = decideNativeResult({ taskId, body, tracked: deps.lookup(taskId) });
	if (decision.kind === "refuse") return { status: decision.status, delivered: false };
	await deps.send({ session: decision.session, text: decision.text, requestId: decision.requestId });
	deps.consume(taskId);
	deps.record(taskId, decision.state, decision.resultText);
	return { status: 200, delivered: true, state: decision.state, resultText: decision.resultText };
}
