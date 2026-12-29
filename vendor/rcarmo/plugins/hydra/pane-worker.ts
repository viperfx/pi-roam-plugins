import { contribute, event, type FacetHost, lit, method, obj, type PiRoamPrincipal } from "@earendil-works/pi-roam/v1";
import { admitBySessionAccess, chord, defineExtension } from "@earendil-works/pi-roam/v1/worker";
import { answered, defineTool, HarnessPlugins, Shows } from "@earendil-works/pi-roam/v1/worker/harness";
import { HYDRA_PANE_KEY, HydraPaneClose, HydraPaneCloseEvent } from "./pane-contract.ts";
import { hydraPlugin } from "./plugin.ts";

const CloseRequests = hydraPlugin.local("pane-close-requests", {
	version: 1,
	params: {},
	members: {
		requested: event(HydraPaneCloseEvent),
		close: method(obj({})),
	},
});

export function pacePaneRequest(now = () => performance.now()) {
	let pending: Promise<unknown> | undefined;
	let nextAt = 0;
	return (run: () => Promise<unknown>) => {
		if (pending) return pending;
		if (now() < nextAt) return Promise.reject(new Error("Hydra pane request was just sent. Try again shortly."));
		pending = Promise.resolve()
			.then(run)
			.finally(() => {
				pending = undefined;
				nextAt = now() + 500;
			});
		return pending;
	};
}

export function serveHydraPane(host: FacetHost<PiRoamPrincipal>): void {
	let sequence = 0;
	// Each Hydra worker serves one session. Never block a close because of a recent open, or vice versa.
	const paceOpen = pacePaneRequest();
	const paceClose = pacePaneRequest();
	host.serve(CloseRequests, (_params, self) => {
		const requested = self.events<{ id: number }>();
		return {
			requested,
			close: async () => {
				requested.emit({ id: ++sequence });
				return null;
			},
		};
	});
	host.serve(
		HydraPaneClose,
		(_params, _principal, _admitted, self) => {
			const requests = self.get(CloseRequests, {});
			return { requested: () => requests.requested };
		},
		{ admit: admitBySessionAccess(HydraPaneClose) },
	);

	contribute(host, hydraPlugin.id("pane-tools"), (self) => {
		const open = defineTool({
			name: "rcarmo__hydra__pane__open",
			description: "Open the Hydra dashboard beside the conversation in this session.",
			parameters: obj({}),
			structuredOutputSchema: obj({ opened: lit(true) }),
			replay: "safe",
			execute: async (_args, _api, context) => {
				await paceOpen(() =>
					chord(
						async (ctx) =>
							(await ctx.get(Shows, {})).showPart({ part: hydraPlugin.id(HYDRA_PANE_KEY), value: "" }, ctx),
						context,
					),
				);
				return answered({ opened: true as const });
			},
		});
		const close = defineTool({
			name: "rcarmo__hydra__pane__close",
			description: "Ask viewers to close open Hydra dashboard tabs in this session.",
			parameters: obj({}),
			structuredOutputSchema: obj({ requested: lit(true) }),
			replay: "unsafe",
			execute: async (_args, _api, context) => {
				await paceClose(() => chord(async (ctx) => (await ctx.get(CloseRequests, {})).close({}, ctx), context));
				return answered({ requested: true as const });
			},
		});
		self.contribute(HarnessPlugins, [
			defineExtension({
				name: hydraPlugin.id("pane-extension"),
				namespace: {
					name: "rcarmo__hydra__pane",
					description: "Open or close the Hydra dashboard in this session.",
				},
				tools: [open, close],
			}),
		]);
	});
}
