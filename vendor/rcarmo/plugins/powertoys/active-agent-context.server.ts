import {
	allow,
	type Context,
	constant,
	deny,
	type FacetHost,
	type FollowObserver,
	type PiRoamPrincipal,
} from "@earendil-works/pi-roam/v1";
import { callerKey, SessionAccess } from "@earendil-works/pi-roam/v1/server";
import { ActiveAgentContext, type ContextSample, ReportAgentContext } from "./active-agent-context.ts";

const MAX_SAMPLES = 512;
const DENIED = deny("powertoys: context samples require the session's Read tick");
const ALLOWED = allow({});

export function serveAgentContext(host: FacetHost<PiRoamPrincipal>) {
	// One latest value per conversation, capped globally for this server facet. It is not a usage ledger.
	const samples = new Map<string, { readonly revision: number; readonly sample: ContextSample | null }>();
	const followers = new Map<string, Set<FollowObserver<ContextSample | null>>>();
	const keyOf = (session: string, conversation: string) => JSON.stringify([session, conversation]);
	function changed(key: string, value: ContextSample | null, ctx: Context) {
		for (const observer of followers.get(key) ?? []) {
			void observer.advance({ kind: "value", value, ops: [["r", value]], retired: false }, ctx);
		}
	}

	host.serve(
		ReportAgentContext,
		({ session }) => ({
			publish: async ({ conversation, revision, sample }, ctx) => {
				const key = keyOf(session, conversation);
				const before = samples.get(key);
				if (before && revision <= before.revision) return null;
				// Keep the fence even when a model switch or a context boundary has cleared the sample.
				samples.delete(key);
				samples.set(key, { revision, sample });
				if (samples.size > MAX_SAMPLES) {
					const oldest = samples.keys().next().value!;
					samples.delete(oldest);
					changed(oldest, null, ctx);
				}
				changed(key, sample, ctx);
				return null;
			},
		}),
		{
			admit: ({ session }, principal) =>
				constant(principal.kind === "worker" && principal.session === session ? ALLOWED : DENIED),
		},
	);

	host.serve(
		ActiveAgentContext,
		({ session, conversation }, _principal, _admitted, self) => ({
			sample: self.follow<ContextSample | null>(async (observer) => {
				const key = keyOf(session, conversation);
				const following = followers.get(key) ?? new Set();
				followers.set(key, following);
				following.add(observer);
				return {
					value: samples.get(key)?.sample ?? null,
					detach: () => {
						following.delete(observer);
						if (following.size === 0) followers.delete(key);
					},
				};
			}),
		}),
		{
			admit: ({ session }, principal, self) => {
				if (principal.kind !== "person") return constant(DENIED);
				const { answer } = self.get(SessionAccess, { session, callerKey: callerKey(principal) });
				return self.derive([answer], ([access]) => (access?.ticks.includes("read") ? ALLOWED : DENIED));
			},
		},
	);
}
