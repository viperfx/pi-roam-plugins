import { arr, int, method, obj, oneOf, Server, type Static, str, type WorkspaceId } from "@earendil-works/pi-roam/v1";
import type { ContainerMachineId } from "./machine-contract.ts";
import { portainerPlugin } from "./plugin.ts";

const Machine = obj({ machine: str<ContainerMachineId>({ min: 1, max: 200 }) });
const Receipt = str({ min: 32, max: 32, pattern: "^[a-f0-9]{32}$" });
export const RemovalOutcome = oneOf(
	"removal-unconfirmed",
	"not-detached",
	"container-unconfirmed",
	"container-deleted",
);
export type RemovalOutcome = Static<typeof RemovalOutcome>;
const ReviewedTarget = obj({
	sourceName: str({ max: 200 }),
	environment: int({ min: 1, max: 2147483647 }),
	container: str({ min: 64, max: 64, pattern: "^[a-f0-9]{64}$" }),
});
export type ReviewedTarget = Static<typeof ReviewedTarget>;
const RemovalRecord = obj({
	review: Receipt,
	name: str({ max: 200 }),
	at: int({ min: 0 }),
	target: ReviewedTarget,
	outcome: RemovalOutcome,
});
export const RemovalHistory = arr(RemovalRecord, { max: 12 });
export type RemovalHistory = Static<typeof RemovalHistory>;

// Deliberately independent of the Thing's lifetime, and never registered as an agent tool.
export const MachineRemoval = portainerPlugin.remote("machine-removal", {
	version: 1,
	params: { workspace: str<WorkspaceId>({ min: 1, max: 200 }) },
	hostAddress: () => Server(),
	admission: obj({}),
	methods: {
		detach: method(Machine),
		review: method(Machine, obj({ review: Receipt, target: ReviewedTarget })),
		cancel: method(obj({ review: Receipt })),
		deleteReviewed: method(obj({ review: Receipt }), obj({ outcome: RemovalOutcome })),
	},
});

// Private, durable outcomes remain readable after the owning Settings face closes.
export const MachineRemovalReports = portainerPlugin.remote("machine-removal-reports", {
	version: 1,
	params: {},
	hostAddress: () => Server(),
	admission: obj({}),
	methods: { recent: method(obj({}), RemovalHistory) },
});
