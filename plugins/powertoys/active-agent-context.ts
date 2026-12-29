import {
	int,
	method,
	nul,
	obj,
	Server,
	SessionId,
	type Static,
	union,
	whileFollowed,
} from "@earendil-works/pi-roam/v1";
import { ConversationKey, ModelChoice } from "@earendil-works/pi-roam/v1/harness";
import { powertoysPlugin } from "./plugin.ts";

const positive = int({ min: 1, max: Number.MAX_SAFE_INTEGER });
export const ContextSample = obj({
	tokens: positive,
	capacity: positive,
	at: positive,
	model: ModelChoice,
});
export type ContextSample = Static<typeof ContextSample>;

/** A browser holds one numeric snapshot only while showing this conversation's details. */
export const ActiveAgentContext = powertoysPlugin.remote(
	"active-agent-context",
	{
		version: 1,
		params: { session: SessionId, conversation: ConversationKey },
		hostAddress: () => Server(),
		admission: obj({}),
		state: { sample: whileFollowed(union([ContextSample, nul()])) },
	},
	{ linger: false },
);

/** Only the owning worker may publish a sample; merely reading never routes to a worker. */
export const ReportAgentContext = powertoysPlugin.remote("report-agent-context", {
	version: 1,
	params: { session: SessionId },
	hostAddress: () => Server(),
	admission: obj({}),
	state: {},
	methods: {
		publish: method(
			obj({ conversation: ConversationKey, revision: positive, sample: union([ContextSample, nul()]) }),
			nul(),
		),
	},
});

export function sameModel(a: ModelChoice | null, b: ModelChoice | null): boolean {
	return (
		a === b ||
		(a !== null && b !== null && a.provider === b.provider && a.model === b.model && a.thinking === b.thinking)
	);
}

/** Let the session report catch up to a confirmed sample; ordinary later input and tool entries do not hide it. */
export function matchingContext(
	sample: ContextSample | null | undefined,
	model: ModelChoice | null,
	lastActivityAt: number,
	contextAfter: number,
): ContextSample | undefined {
	return sample && sample.at > contextAfter && sample.at <= lastActivityAt && sameModel(sample.model, model)
		? sample
		: undefined;
}
