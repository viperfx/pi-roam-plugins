import { join } from "node:path";
import {
	allow,
	type Ctx,
	checkValue,
	constant,
	contribute,
	deny,
	type FacetHost,
	type FacetSelf,
	invalid,
	type PiRoamPrincipal,
	Request,
	RequestInbox,
	until,
	withAbortSignal,
} from "@earendil-works/pi-roam/v1";
import type { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import {
	callerKey,
	PersonsRemoved,
	RequestOutcomeOf,
	ServerRuntime,
	SessionAccess,
	serveRequestTypes,
} from "@earendil-works/pi-roam/v1/server";
import { ConversationChoice } from "@earendil-works/pi-roam/v1/sessions";
import { runDeliveries } from "./delivery.server.ts";
import { checkNativeInput, DecisionId, type Protocol, type SendResult, safeId, type Versions } from "./protocol.ts";
import { attested, bindingFor, DecisionStore, denied, inputFingerprint } from "./store.server.ts";

const APP_DENIED = deny("This decision is not available to answer here.");
const APP_ALLOWED = allow({ granted: ["answer"] as const });
const canSend = (access: { ticks: string[] } | null) => access?.ticks.includes("read") && access.ticks.includes("send");

export function serveDecisions(
	host: FacetHost<PiRoamPrincipal>,
	self: FacetSelf,
	protocol: Protocol,
	lifetimeName: string,
) {
	let service: { store: DecisionStore; jobs: ReturnType<typeof runDeliveries> } | undefined;
	const active = new Map<string, { correlation: string; fingerprint: string; validate(): void }>();
	contribute(host, lifetimeName, (part) => {
		const runtime = part.registry(ServerRuntime);
		part.open(
			async () => {
				const store = new DecisionStore(join(runtime.value.dataDir, protocol.type.name, "requests.sqlite"));
				service = { store, jobs: runDeliveries(runtime.value, store, protocol, (receipt) => active.has(receipt)) };
				return service;
			},
			(ending) => {
				if (service === ending) service = undefined;
				ending.jobs.stop();
				ending.store.close();
			},
		);
	});
	self.contribute(PersonsRemoved, (people) => {
		for (const person of people) service?.store.removePerson(person);
		return Promise.resolve();
	});
	serveRequestTypes(self, [
		{
			...protocol.type,
			validateAnswer: (rawInput, rawAnswer) => {
				const input = checkNativeInput(rawInput);
				const { receipt } = protocol.type.answerAt(rawAnswer) as { receipt: string };
				const attempt = active.get(receipt);
				if (!attempt || !service) throw invalid("args", "Use the decision form to answer this request.");
				// This hook receives neither request id nor caller. The receipt is private until settlement.
				// Tie the in-flight answer to the stored input and recheck the intent and responder.
				if (input.correlation !== attempt.correlation || inputFingerprint(input) !== attempt.fingerprint)
					throw denied();
				attempt.validate();
			},
		},
	]);
	host.serve(
		protocol.desk,
		({ session, conversation, request }, principal, _admitted, ref) => {
			if (principal.kind !== "person") throw denied();
			const { person, name } = principal;
			const native = ref.get(Request, { request });
			const access = ref.get(SessionAccess, { session, callerKey: callerKey(principal) });
			const origin = ref.get(ConversationChoice, { session, conversation: conversation as ConversationKey });
			const outcome = ref.get(RequestOutcomeOf, { request });
			const inbox = ref.get(RequestInbox, {});
			const signal = ref.writable<Versions | null>(null);
			let verified = false;
			const current = () => {
				if (!service) throw denied();
				return service;
			};
			function changed(affected?: typeof person) {
				if (verified && (affected === undefined || affected === person))
					signal.set(current().store.versions(request, person));
			}
			ref.open(
				async () => current().store.on(request, changed),
				(unsubscribe) => unsubscribe(),
			);
			const versions = ref.derive([signal, outcome.outcome, origin.archived], ([value, state, archived]) =>
				state.kind === "open" && !archived ? value : null,
			);
			async function withOpen<T>(
				ctx: Ctx<PiRoamPrincipal>,
				fn: (granted: {
					nativeCtx: ReturnType<typeof withAbortSignal>;
					answer: NonNullable<typeof native.answer>;
					decline: NonNullable<typeof native.decline>;
					current: ReturnType<typeof current>;
					binding: ReturnType<typeof bindingFor>;
					input: ReturnType<typeof checkNativeInput>;
					fence: () => void;
				}) => Promise<T> | T,
			): Promise<T> {
				const service = current();
				const running = ctx.principal;
				if (running?.kind !== "person" || running.person !== person) throw denied();
				const { read, answer, decline } = native;
				if (!read || !answer || !decline) throw denied();
				const invalidated = new AbortController();
				const context = withAbortSignal(
					AbortSignal.any([
						invalidated.signal,
						AbortSignal.timeout(8_000),
						...(ctx.abortSignal ? [ctx.abortSignal] : []),
					]),
					ctx,
				);
				const watch = await inbox.revision.watch(context);
				const base = watch.value;
				let deadline = Number.POSITIVE_INFINITY;
				const fence = () => {
					context.abortSignal?.throwIfAborted();
					if (
						service !== current() ||
						Date.now() >= deadline ||
						native.state.value.kind !== "live" ||
						!native.read ||
						!native.answer ||
						!native.decline ||
						access.state.value.kind !== "live" ||
						!canSend(access.answer.value) ||
						origin.state.value.kind !== "live" ||
						origin.archived.value ||
						outcome.state.value.kind !== "live" ||
						outcome.outcome.value.kind !== "open" ||
						inbox.state.value.kind !== "live" ||
						inbox.revision.value !== base
					)
						throw denied();
				};
				// Losing authority or observing a host write invalidates in-flight work. The fence is also checked
				// synchronously in the SQLite commit and in the native validateAnswer hook.
				watch.start(async (change) => {
					if (change.kind !== "value" || change.value !== base) invalidated.abort(denied());
				});
				void watch.closed.then(() => {
					if (!context.abortSignal?.aborted) invalidated.abort(denied());
				});
				void until(access.answer, (value) => !canSend(value), context).then(
					() => invalidated.abort(denied()),
					() => {},
				);
				void until(origin.archived, Boolean, context).then(
					() => invalidated.abort(denied()),
					() => {},
				);
				try {
					fence();
					const view = await read({}, context);
					if (
						view.request !== request ||
						view.type !== protocol.type.name ||
						view.workspace !== session ||
						!view.available ||
						view.outcome !== null ||
						!view.canAnswer ||
						view.youAnswered ||
						view.conversation?.session !== session ||
						view.conversation.key !== conversation ||
						!view.conversation.toolCall ||
						view.rule.kind !== "first"
					)
						throw denied();
					deadline = view.expiresAt;
					const input = checkNativeInput(view.input);
					// Bind only from the recipient's fresh authorized native origin. A worker need not register
					// after raising; Things already keeps the input and origin together across retries.
					const binding = bindingFor(
						view.request,
						input,
						{
							session: view.conversation.session,
							conversation: view.conversation.key,
							toolCall: view.conversation.toolCall,
						},
						deadline,
					);
					service.store.bind(binding, input, fence);
					service.jobs.wake();
					verified = true;
					changed();
					return await fn({ nativeCtx: context, answer, decline, current: service, binding, input, fence });
				} finally {
					invalidated.abort();
					await watch.stop();
				}
			}
			return {
				versions: () => versions,
				read: (_args, ctx) =>
					withOpen(ctx, ({ current, binding, input, fence }) =>
						current.store.snapshot(binding, input, person, fence),
					),
				save: (args, ctx) =>
					withOpen(ctx, ({ current, binding, input, fence }) =>
						current.store.save(binding, input, person, args, fence),
					),
				send: (args, ctx) =>
					withOpen<SendResult>(ctx, async ({ answer, decline, nativeCtx, current, binding, input, fence }) => {
						const result = current.store.prepare(binding, input, { person, name }, args, fence);
						current.jobs.wake();
						if (result.kind !== "reserve") return result;
						const { intent } = result;
						active.set(intent.receipt, {
							correlation: binding.correlation,
							fingerprint: binding.fingerprint,
							validate() {
								fence();
								const stored = current.store.intent(request);
								if (stored?.receipt !== intent.receipt || stored.person !== person || stored.kind !== "send")
									throw denied();
							},
						});
						try {
							fence();
							// These are the signed-in caller's held Request methods. No server-person impersonation on retries.
							const closed =
								intent.kind === "skip"
									? await decline({ why: intent.receipt }, nativeCtx)
									: await answer({ answer: { receipt: intent.receipt } }, nativeCtx);
							if (service === current && closed && attested(request, intent, closed)) {
								current.store.settle(request, closed);
								return { kind: "settled" };
							}
						} catch {
							/* The write may have committed; reconcile the native outcome before changing the intent. */
						} finally {
							active.delete(intent.receipt);
							if (service === current) current.jobs.wake();
						}
						return { kind: "confirming" };
					}),
			};
		},
		{
			admit: ({ session, conversation, request }, p, admission) => {
				if (p.kind !== "person" || !safeId(conversation) || checkValue(DecisionId, request) !== undefined)
					return constant(APP_DENIED);
				const { answer } = admission.get(SessionAccess, { session, callerKey: callerKey(p) });
				const native = admission.get(Request, { request });
				const { archived } = admission.get(ConversationChoice, {
					session,
					conversation: conversation as ConversationKey,
				});
				return admission.derive([answer, native.state, archived], ([given, state, gone]) =>
					canSend(given) && state.kind === "live" && native.read && native.answer && native.decline && !gone
						? APP_ALLOWED
						: APP_DENIED,
				);
			},
		},
	);
}
