// Internal Daisy worker-to-server RPC. The worker never execs or reaches a machine
// itself; it asks the server facet, which enforces the machine rule per call.

import { arr, bool, int, method, nul, obj, Server, str, union } from "@earendil-works/pi-roam/v1";
import {
	DaisyTargetSchema,
	ScanArgsSchema,
	ScanSummarySchema,
	SegmentDetailQuerySchema,
	SegmentDetailSchema,
	SegmentPageSchema,
	SegmentQuerySchema,
} from "./contract.ts";
import { daisyPlugin } from "./plugin.ts";

export const DaisyService = daisyPlugin.remote("service", {
	version: 1,
	params: {},
	hostAddress: () => Server({}),
	admission: obj({ session: str() }),
	state: {
		epoch: int({ min: 0 }),
	},
	methods: {
		targets: method(obj({ workspace: str({ min: 1, max: 200 }) }), arr(DaisyTargetSchema, { max: 500 })),
		scanSummary: method(ScanArgsSchema, ScanSummarySchema),
		segments: method(SegmentQuerySchema, union([SegmentPageSchema, nul()])),
		segment: method(SegmentDetailQuerySchema, union([SegmentDetailSchema, nul()])),
		cancel: method(obj({ scanId: str({ min: 1, max: 100 }) }), obj({ cancelled: bool() })),
	},
});
