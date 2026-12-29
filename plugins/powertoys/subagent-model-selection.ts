// Private round trip: the server accepts only a ticket for a live tool invocation on that session's worker.
import {
	arr,
	lit,
	method,
	obj,
	opt,
	PersonId,
	Server,
	Session,
	SessionId,
	type Static,
	str,
	union,
} from "@earendil-works/pi-roam/v1";
import { ConversationKey, ModelChoice } from "@earendil-works/pi-roam/v1/harness";
import { ProviderRows } from "@earendil-works/pi-roam/v1/providers";
import { powertoysPlugin } from "./plugin.ts";

const PersonAuthor = obj({ kind: lit("person"), person: PersonId, name: str() });
export const UnverifiedSelection = { kind: "unverified" } as const;
export const UnfilteredSelection = { kind: "unfiltered" } as const;
export const ExcludedSelection = { kind: "excluded" } as const;
export const UnofferedSelection = { kind: "unoffered" } as const;
export const NoDefaultSelection = { kind: "no-default" } as const;

export const OfferedModelRows = arr(ProviderRows);
const Action = union([
	obj({ kind: lit("choose"), model: opt(ModelChoice) }),
	obj({ kind: lit("deliver"), target: opt(ConversationKey), name: str(), model: opt(ModelChoice) }),
	obj({ kind: lit("list"), rows: OfferedModelRows }),
]);
export type ModelSelectionAction = Static<typeof Action>;

const Evidence = union([
	obj({ kind: lit("unverified") }),
	obj({ kind: lit("autonomous") }),
	obj({ kind: lit("people"), people: arr(PersonAuthor, { min: 1 }), action: Action }),
]);
const Decision = union([
	obj({ kind: lit("unverified") }),
	obj({ kind: lit("unfiltered") }),
	obj({ kind: lit("excluded") }),
	obj({ kind: lit("unoffered") }),
	obj({ kind: lit("no-default") }),
	obj({ kind: lit("checked"), model: ModelChoice }),
	obj({ kind: lit("listed"), rows: OfferedModelRows }),
]);
export type ModelSelectionDecision = Static<typeof Decision>;
const Ticket = obj({ ticket: str({ min: 1, max: 64 }) });

export const SubagentSelectionEvidence = powertoysPlugin.remote("subagent-selection-evidence", {
	version: 1,
	params: { session: SessionId },
	hostAddress: ({ session }) => Session({ session }),
	admission: obj({}),
	state: {},
	methods: { read: method(Ticket, Evidence) },
});
export const CheckSubagentSelection = powertoysPlugin.remote("check-subagent-selection", {
	version: 1,
	params: { session: SessionId },
	hostAddress: () => Server(),
	admission: obj({}),
	state: {},
	methods: { check: method(Ticket, Decision) },
});

export type SubagentSelectionEvidence = Static<typeof Evidence>;
