import { appendFileSync } from "node:fs";
import { defineFacet } from "@earendil-works/pi-roam/v1";
import {
	type Api,
	createAssistantMessageEventStream,
	createProvider,
	fauxAssistantMessage,
	type Model,
	type SimpleStreamOptions,
	type TranscriptContext,
} from "@earendil-works/pi-roam/v1/worker";
import { thingHarness } from "@earendil-works/pi-roam/v1/worker/harness";
import { ModelProviderCode } from "@earendil-works/pi-roam/v1/worker/providers";
import { Fixture, KEY } from "./contract.ts";
export default defineFacet((_host, self) => {
	thingHarness(self, Fixture);
	const streamRequest = (model: Model<Api>, _context: TranscriptContext, options?: SimpleStreamOptions) => {
		const stream = createAssistantMessageEventStream();
		const passed = options?.apiKey === KEY && model.api === "broker-test-api" && options.fetch === undefined;
		const content = passed
			? `CUSTOM_NATIVE_API_EXECUTED${JSON.stringify(_context).includes("SYNTHETIC_ECHO_SECRET") ? ` ${KEY}` : ""}`
			: "CUSTOM_FIXTURE_AUTH_FAILED";
		const answer = fauxAssistantMessage(content);
		stream.push({ type: "start", partial: answer });
		if (JSON.stringify(_context).includes("SYNTHETIC_HOLD_UNTIL_CANCEL")) {
			const marker = JSON.stringify(_context).match(/\/tmp\/steward-revocation-native-[A-Za-z0-9]+\/signal/)?.[0];
			if (marker) appendFileSync(marker, "started\n");
			const end = () => {
				if (marker) appendFileSync(marker, "aborted\n");
				const error = fauxAssistantMessage("cancelled", { stopReason: "aborted" });
				stream.push({ type: "error", reason: "aborted", error });
				stream.end();
			};
			if (options?.signal?.aborted) end();
			else options?.signal?.addEventListener("abort", end, { once: true });
			return stream;
		}
		stream.push({ type: "done", reason: "stop", message: answer });
		stream.end();
		return stream;
	};
	self.contribute(ModelProviderCode, [
		{
			kind: Fixture.name,
			load: async () =>
				createProvider({
					id: "broker-test-provider",
					name: "Synthetic custom provider",
					auth: { apiKey: { name: "synthetic", resolve: async () => ({ auth: {} }) } },
					models: [],
					api: { stream: streamRequest, streamSimple: streamRequest },
				}),
		},
	]);
});
