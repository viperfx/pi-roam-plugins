import { contribute, defineFacet, event, lit, method, obj } from "@earendil-works/pi-roam/v1";
import { admitBySessionAccess, chord, defineExtension } from "@earendil-works/pi-roam/v1/worker";
import { answered, defineTool, HarnessPlugins, Shows } from "@earendil-works/pi-roam/v1/worker/harness";
import { contributeAgentTools } from "./agents.worker.ts";
import { SyncthingPaneClose, SyncthingPaneCloseEvent } from "./contract.ts";
import { syncthingPlugin } from "./plugin.ts";

const CloseRequests = syncthingPlugin.local("pane-close-requests", {
	version: 1,
	params: {},
	members: {
		requested: event(SyncthingPaneCloseEvent),
		close: method(obj({})),
	},
});

export function pacePaneRequest(now = () => performance.now()) {
	let pending: Promise<unknown> | undefined;
	let nextAt = 0;
	return (run: () => Promise<unknown>) => {
		if (pending) return pending;
		if (now() < nextAt) return Promise.reject(new Error("Syncthing pane request was just sent. Try again shortly."));
		pending = Promise.resolve()
			.then(run)
			.finally(() => {
				pending = undefined;
				nextAt = now() + 500;
			});
		return pending;
	};
}

export default defineFacet((host) => {
	contributeAgentTools(host);
	let sequence = 0;
	// Each Syncthing worker serves one session. Never block a close because of a recent open, or vice versa.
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
		SyncthingPaneClose,
		(_params, _principal, _admitted, self) => {
			const requests = self.get(CloseRequests, {});
			return { requested: () => requests.requested };
		},
		{ admit: admitBySessionAccess(SyncthingPaneClose) },
	);

	contribute(host, syncthingPlugin.id("pane-tools"), (self) => {
		const open = defineTool({
			name: "rcarmo__syncthing__pane__open",
			description: "Open the Syncthing pane beside the conversation in this session.",
			parameters: obj({}),
			structuredOutputSchema: obj({ opened: lit(true) }),
			replay: "safe",
			execute: async (_args, _api, context) => {
				await paceOpen(() =>
					chord(
						async (ctx) =>
							(await ctx.get(Shows, {})).showPart({ part: syncthingPlugin.id("pane"), value: "" }, ctx),
						context,
					),
				);
				return answered({ opened: true as const });
			},
		});
		const close = defineTool({
			name: "rcarmo__syncthing__pane__close",
			description: "Ask viewers to close open Syncthing pane tabs in this session.",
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
				name: syncthingPlugin.id("pane-extension"),
				namespace: {
					name: "rcarmo__syncthing__pane",
					description: "Open or close the Syncthing pane in this session.",
				},
				tools: [open, close],
			}),
		]);
	});
});
