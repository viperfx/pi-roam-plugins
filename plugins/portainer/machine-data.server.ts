import { arr, bool, int, lit, map, nul, obj, oneOf, opt, type Static, str, union } from "@earendil-works/pi-roam/v1";
import { ContainerMachine, SandboxHost, STOCK_BOOTSTRAP } from "./machine-contract.ts";
import { portainerPlugin } from "./plugin.ts";

// Frozen v2 schema. v1 also appeared with and without the optional bootstrap field.
// This is historical data, never an instruction to expire, stop, or delete anything.
export const LegacySandboxRecord = obj({
	machine: str({ min: 1, max: 200 }),
	workspace: str({ min: 1, max: 200 }),
	source: str({ min: 1, max: 200 }),
	environment: int({ min: 1, max: 2147483647 }),
	container: str({ max: 64 }),
	host: opt(SandboxHost),
	bootstrap: opt(lit(STOCK_BOOTSTRAP)),
	workload: str({ min: 36, max: 36 }),
	ownerHash: str({ min: 16, max: 16 }),
	image: str({ min: 1, max: 255 }),
	imageId: str({ max: 71 }),
	preset: oneOf("small", "medium", "large"),
	network: oneOf("none", "egress"),
	storage: oneOf("tmpfs", "layer"),
	docker: bool(),
	user: str({ min: 3, max: 21 }),
	createdBy: str({ min: 1, max: 200 }),
	createdAt: int({ min: 0 }),
	expiresAt: int({ min: 0 }),
	state: oneOf("provisioning", "active", "expired", "teardown-failed", "gone"),
});
export type LegacySandboxRecord = Static<typeof LegacySandboxRecord>;

export const MachineProfile = obj({
	network: oneOf("none", "bridge"),
	privileged: bool(),
	readonlyRootfs: bool(),
	tmpfs: map(str()),
	storageOptSize: opt(str()),
	limits: obj({
		memory: int({ min: 0 }),
		memorySwap: int({ min: 0 }),
		nanoCpus: int({ min: 0 }),
		pids: int({ min: 0 }),
		logMaxSize: str(),
		logMaxFile: str(),
	}),
	labels: map(str()),
	bootstrap: opt(obj({ env: arr(str()), cwd: str() })),
	cmd: arr(str()),
});
export type MachineProfile = Static<typeof MachineProfile>;

const Creation = obj({
	createdAt: int({ min: 0 }),
	createdBy: str({ min: 1, max: 200 }),
	image: str({ min: 1, max: 255 }),
	imageId: str({ max: 71 }),
	manifestDigest: opt(str({ min: 71, max: 71, pattern: "^sha256:[a-f0-9]{64}$" })),
	preset: oneOf("small", "medium", "large"),
	network: oneOf("none", "egress"),
	storage: oneOf("tmpfs", "layer"),
	user: str({ min: 3, max: 21 }),
	bootstrap: opt(lit(STOCK_BOOTSTRAP)),
	profile: MachineProfile,
});
const Metadata = union([obj({ creation: Creation }), obj({ legacy: LegacySandboxRecord }), nul()]);
export type MachineMetadata = Static<typeof Metadata>;

function assertLegacyVersion(from: number) {
	if (from !== 1 && from !== 2) throw new Error(`Unsupported Portainer Machine history version ${from}`);
}

// Keep the stored name for existing Machines. The wrapper distinguishes historical inputs
// from new creation metadata, without inventing fields such as the old manifest digest.
export const MachineMetadataValue = portainerPlugin.thingValue(ContainerMachine, "sandbox", {
	version: 3,
	schema: Metadata,
	empty: null,
	migrate: (old, from) => {
		assertLegacyVersion(from);
		return old === null ? null : { legacy: old as LegacySandboxRecord };
	},
});

const AuditEvent = obj({
	at: int({ min: 0 }),
	event: oneOf("created", "expired", "torn-down", "teardown-failed", "refused", "orphan-reported", "reconciled"),
	machine: str({ max: 200 }),
	source: str({ max: 200 }),
	environment: int({ min: 0 }),
	container: str({ max: 64 }),
	preset: str({ max: 16 }),
	docker: bool(),
	actor: str({ max: 200 }),
	replacement: opt(str({ max: 200 })),
});
const HistoryFields = { records: arr(LegacySandboxRecord), audit: arr(AuditEvent) };
const History = obj({ ...HistoryFields, cutoverAt: opt(int({ min: 0 })) });
export const MachineHistory = portainerPlugin.document("sandboxes", {
	version: 3,
	schema: History,
	initial: () => ({ records: [], audit: [] }),
	migrate: (old, from) => {
		assertLegacyVersion(from);
		if (Object.hasOwn(old, "cutoverAt")) throw new Error("Unexpected legacy Portainer Machine cutover");
		return old as Static<typeof History>;
	},
	persist: true,
	checkpointWhen: () => true,
});

export function legacyAccessHeld(record: LegacySandboxRecord, cutover: number): boolean {
	return record.state !== "active" || record.expiresAt <= cutover;
}

const Setup = obj({
	workspace: str({ min: 1, max: 200 }),
	source: str({ min: 1, max: 200 }),
	environment: int({ min: 1, max: 2147483647 }),
	host: SandboxHost,
	workload: str({ min: 36, max: 36 }),
	ownerHash: str({ min: 16, max: 16 }),
	image: str({ min: 1, max: 255 }),
	requestedAt: int({ min: 0 }),
	container: opt(str({ min: 64, max: 64, pattern: "^[a-f0-9]{64}$" })),
	phase: oneOf("preparing", "sending-create", "created", "awaiting-commit", "needs-inspection"),
});
export type MachineSetupEntry = Static<typeof Setup>;

// Only in-flight writes belong here. Uncertain outcomes remain for operator inspection,
// never read back as rollback authority. A successful made hook retires its own entry.
export const MachineSetup = portainerPlugin.document("machine-setup", {
	version: 1,
	schema: obj({ entry: union([Setup, nul()]) }),
	initial: () => ({ entry: null }),
	keyed: true,
	persist: true,
	checkpointWhen: () => true,
});
