import { defineFacet, int, lit, obj, until } from "@earendil-works/pi-roam/v1";
import { chord } from "@earendil-works/pi-roam/v1/worker";
import { answered, defineTool, getThingWith, thingTools } from "@earendil-works/pi-roam/v1/worker/harness";
import { CounterId, CounterKind } from "./contract.ts";
import { closeTab, serveTabClose } from "./tab-close.worker.ts";

const input = obj({ thing: CounterId });
const subject = ({ thing }: { thing: CounterId }) => ({ thing });

export default defineFacet((host, self) => {
	serveTabClose(host);
	thingTools(self, CounterKind, {
		description:
			"Read or increment a shared counter. Open it with pi__things__workspace__open; close only its own session tab.",
		tools: () => [
			defineTool({
				name: "read",
				description:
					"Read the saved count of a counter visible from this session. Requires Read on the counter Thing.",
				parameters: input,
				structuredOutputSchema: obj({ count: int() }),
				subject,
				replay: "safe",
				execute: async ({ thing }, _api, context) =>
					answered(
						await chord(async (ctx) => {
							const counter = await getThingWith(CounterKind, thing, "read", ctx);
							return { count: await until(counter.count, () => true, ctx) };
						}, context),
					),
			}),
			defineTool({
				name: "increment",
				description:
					"Add exactly one to a counter. Requires Write on the counter Thing. Do not retry an uncertain call; read the counter first.",
				parameters: input,
				structuredOutputSchema: obj({ incremented: lit(true) }),
				subject,
				replay: "unsafe",
				execute: async ({ thing }, _api, context) => {
					await chord(async (ctx) => {
						const counter = await getThingWith(CounterKind, thing, "write", ctx);
						await counter.increment(ctx);
					}, context);
					return answered({ incremented: true as const });
				},
			}),
			closeTab(),
		],
	});
});
