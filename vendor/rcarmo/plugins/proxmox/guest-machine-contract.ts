import {
	bool,
	editor,
	type IdOf,
	int,
	lit,
	method,
	nul,
	obj,
	oneOf,
	opt,
	type PersonId,
	Server,
	type Static,
	str,
	union,
	type WorkspaceId,
} from "@earendil-works/pi-roam/v1";
import { Machine } from "@earendil-works/pi-roam/v1/environments";
import type { ClusterId } from "./contract.ts";
import { messages } from "./messages.ts";
import { proxmoxPlugin } from "./plugin.ts";

const source = str<ClusterId>({ min: 1, max: 200 });
const workspace = str<WorkspaceId>({ min: 1, max: 200 });
const handle = str({ min: 36, max: 36 });
const account = str({ min: 1, max: 31, pattern: "^[a-z_][a-z0-9_-]*$" });
const GuestVm = obj({
	type: lit("qemu"),
	vmid: int({ min: 100, max: 999_999_999 }),
	name: str({ min: 1, max: 255 }),
	node: str({ min: 1, max: 63 }),
});
const uid = int({ min: 1, max: 2_147_483_647 });
const registration = union([
	obj({ uid: str({ min: 20, max: 20 }), rtime: int({ min: 1, max: 999_999_999_999_999 }) }),
	nul(),
]);

export const GuestMachineSelection = obj({ source, guest: GuestVm, account, standingDelegation: lit(true) });
export type GuestMachineSelection = Static<typeof GuestMachineSelection>;
export const GuestMachineReview = obj({
	review: handle,
	guest: GuestVm,
	account,
	uid,
	gid: uid,
	home: str({ min: 1, max: 1024 }),
	registration,
});
export type GuestMachineReview = Static<typeof GuestMachineReview>;
export const GuestMachine = proxmoxPlugin.thing("guest-machine", {
	implements: Machine,
	version: 1,
	make: { atLeast: editor, for: "people" },
	input: obj({ review: handle }),
	state: { revoked: bool() },
	methods: { disconnect: method(obj({ mode: oneOf("disconnect", "revoke") }), bool()) },
	ticks: {
		manage: {
			label: messages.message("guestMachineManage"),
			for: "people",
			atLeast: editor,
			gives: ["disconnect", "revoked"],
		},
	},
});
export type GuestMachineId = IdOf<typeof GuestMachine>;

export const GuestMachineDraft = proxmoxPlugin.remote("guest-machine-draft", {
	version: 1,
	params: { workspace },
	hostAddress: () => Server(),
	admission: obj({}),
	state: {},
	methods: { review: method(GuestMachineSelection, GuestMachineReview) },
});

export const GuestMachineBinding = obj({
	workspace,
	sourceParent: workspace,
	owner: str<PersonId>(),
	source,
	revision: union([str({ min: 1, max: 128 }), nul()]),
	epoch: opt(union([handle, nul()])),
	guest: GuestVm,
	registration,
	hostPid: uid,
	identity: obj({
		account,
		uid,
		gid: uid,
		home: str({ min: 1, max: 1024 }),
		boot: str({ min: 36, max: 36 }),
		switcher: union([lit("sudo"), lit("runuser"), lit("su")]),
	}),
});
export type GuestMachineBinding = Static<typeof GuestMachineBinding>;

// Only the session worker can hold this. Every operation rechecks machine Work and source Use.
const machine = str<GuestMachineId>({ min: 1, max: 200 });
const Script = obj({ script: str({ min: 1, max: 49_152 }), seconds: int({ min: 1, max: 120 }) });
const TimedScript = obj({
	script: str({ min: 1, max: 49_152 }),
	seconds: int({ min: 1, max: 120 }),
	timeoutMs: opt(int({ min: 1, max: 120_000 })),
});
export const GuestMachineWork = proxmoxPlugin.remote("guest-machine-work", {
	version: 1,
	params: { workspace, machine, binding: handle },
	hostAddress: () => Server(),
	admission: obj({}),
	state: {},
	methods: {
		info: method(undefined, obj({ home: str({ min: 1, max: 1024 }), uploads: str({ min: 1, max: 1100 }) })),
		run: method(
			TimedScript,
			obj({ exitCode: int({ min: 0, max: 255 }), stdout: str({ max: 524_288 }), stderr: str({ max: 65_536 }) }),
		),
		hold: method(Script, handle),
		close: method(obj({ lease: handle }), bool()),
	},
});
