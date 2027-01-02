import type { SessionId } from "@earendil-works/pi-roam/v1";
import { type MachineId, ThisDevice } from "@earendil-works/pi-roam/v1/environments";
import { CloudIcon, ComputerIcon, TerminalIcon, useLocate, useRegistry } from "@earendil-works/pi-roam/v1/web";
import { ThingPages } from "@earendil-works/pi-roam/v1/web/kit";

/** Resolve only a readable machine, at the session where the person sees it. */
export function useMachineIcon(session: SessionId, machine: MachineId | undefined) {
	const located = useLocate(machine ? { kind: "thing", workspace: session, thing: machine } : undefined);
	// useKindIcon returns DescriptionIcon both for a missing page and for an explicit registration.
	const pages = useRegistry(ThingPages);
	const kind =
		located.kind === "ready" &&
		"thing" in located.row &&
		located.row.letIn &&
		!located.row.hidden &&
		located.row.thing === machine
			? located.row.kind
			: undefined;
	const registered = kind && kind !== ThisDevice.name ? pages?.get(kind)?.value.icon : undefined;
	// Pi 1.12 registers Computer for SSH and Radius.
	// Prefer a distinctive registered icon, otherwise use the same cues in the composer and sidebar.
	const Icon =
		registered && registered !== ComputerIcon
			? registered
			: kind === "pi.ssh.host"
				? TerminalIcon
				: kind === "pi.radius.machine"
					? CloudIcon
					: ComputerIcon;
	return { kind, Icon };
}
