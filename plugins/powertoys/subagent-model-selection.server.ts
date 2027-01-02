// A private model decision using live preferences. The worker request cannot name people or a candidate pair.
import {
	allow,
	type Context,
	checkValue,
	constant,
	deny,
	type FacetHost,
	type PiRoamPrincipal,
	type Watchable,
} from "@earendil-works/pi-roam/v1";
import { MyPreferences } from "@earendil-works/pi-roam/v1/preferences";
import { type ModelId, type ProviderId, SessionModels } from "@earendil-works/pi-roam/v1/providers";
import { callerKey, ServerRuntime, SessionAccess } from "@earendil-works/pi-roam/v1/server";
import { listOffers } from "@earendil-works/pi-roam/v1/server/providers";
import { AgentKind, type AgentThingId } from "@earendil-works/pi-roam/v1/sessions";
import { modelAllowlistKey, normalizeModelAllowlistConfig } from "../../shared/model-allowlist/model-allowlist.ts";
import { ModelAllowlistPreference } from "./contract.ts";
import {
	CheckSubagentSelection,
	ExcludedSelection,
	NoDefaultSelection,
	SubagentSelectionEvidence,
	UnfilteredSelection,
	UnofferedSelection,
	UnverifiedSelection,
} from "./subagent-model-selection.ts";

export function serveSubagentModelSelection(host: FacetHost<PiRoamPrincipal>): void {
	const allowed = allow({});
	const denied = deny("PowerToys subagent model checks require the session's worker");
	host.serve(
		CheckSubagentSelection,
		({ session }, _principal, _admitted, self) => {
			const runtime = self.registry(ServerRuntime);
			return {
				check: ({ ticket }, ctx) =>
					runtime.value.host.root(async (server) => {
						// Only the matching worker can request a decision. A separate server-only call binds it to a pending hook.
						const evidence = await (await server.get(SubagentSelectionEvidence, { session })).read(
							{ ticket },
							server,
						);
						if (evidence.kind === "unverified") return UnverifiedSelection;
						if (evidence.kind === "autonomous") return UnfilteredSelection;
						let agentThing: AgentThingId | undefined;
						let intersection: Set<string> | undefined;
						for (const principal of evidence.people) {
							const access = await server.get(SessionAccess, { session, callerKey: callerKey(principal) });
							const answer = await readOnce(access.answer, server);
							if (answer === null || !answer.ticks.includes("send")) return UnverifiedSelection;
							// SessionAccess found the id on this session's AgentKind.
							agentThing = answer.agentThing as AgentThingId;
							const current = await runtime.value.host.root(
								async (person) => {
									const preference = await person.get(MyPreferences, { key: ModelAllowlistPreference.name });
									return readOnce(preference.current, person);
								},
								server,
								{ principal },
							);
							if (
								current.version !== ModelAllowlistPreference.version ||
								checkValue(ModelAllowlistPreference.schema, current.value) !== undefined
							)
								return UnverifiedSelection;
							const value = normalizeModelAllowlistConfig(current.value);
							if (!value.enabled || value.models.length === 0) continue;
							const keys = new Set(
								value.models.map(({ provider, model }) => modelAllowlistKey(provider, model)),
							);
							if (intersection === undefined) intersection = keys;
							else for (const key of intersection) if (!keys.has(key)) intersection.delete(key);
						}
						if (intersection === undefined) return UnfilteredSelection;
						if (agentThing === undefined) return UnverifiedSelection;
						const selected = intersection;
						const permits = (pair: { provider: ProviderId; model: ModelId }) =>
							selected.has(modelAllowlistKey(pair.provider, pair.model));
						if (evidence.action.kind === "list") {
							const rows = evidence.action.rows.flatMap((row) => {
								const models = row.models.filter(({ model }) => permits({ provider: row.provider, model }));
								return models.length === 0 ? [] : [{ ...row, models }];
							});
							return { kind: "listed", rows };
						}
						const agent = await server.get(AgentKind.contract, { workspace: session, thing: agentThing });
						let model = evidence.action.model;
						if (evidence.action.kind === "deliver") {
							const { name, target } = evidence.action;
							if (model === undefined || target === undefined) return UnverifiedSelection;
							// Check current registration as well as settings: a live namesake takes over an archived name.
							const live = (await readOnce(agent.subagents, server)).rows.find((row) => row.name === name);
							if (live !== undefined) {
								if (live.conversation !== target) return UnverifiedSelection;
							} else {
								const archived = (await readOnce(agent.archivedSubagents, server)).rows.filter(
									(row) => row.name === name,
								);
								if (archived.length !== 1 || archived[0]?.conversation !== target) return UnverifiedSelection;
							}
							const row = (await readOnce(agent.settings, server)).rows.find(
								(row) => row.conversation === target,
							);
							if (
								row?.name !== name ||
								row.model?.provider !== model.provider ||
								row.model?.model !== model.model
							)
								return UnverifiedSelection;
						} else {
							model ??= (await readOnce(agent.model, server)) ?? undefined;
							if (model === undefined) return NoDefaultSelection;
						}
						if (!permits(model)) return ExcludedSelection;
						const offers = await server.get(SessionModels, { workspace: session, agents: "own" });
						return (await listOffers(offers, model, server)) ? { kind: "checked", model } : UnofferedSelection;
					}, ctx),
			};
		},
		{
			admit: ({ session }, principal) =>
				constant(principal.kind === "worker" && principal.session === session ? allowed : denied),
		},
	);
}

async function readOnce<T>(member: Watchable<T>, context: Context): Promise<T> {
	const watch = await member.watch(context);
	try {
		return watch.value;
	} finally {
		await watch.stop();
	}
}
