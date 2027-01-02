import type { SessionId } from "@earendil-works/pi-roam/v1";
import type { MachineId } from "@earendil-works/pi-roam/v1/environments";
import { plugin } from "@earendil-works/pi-roam/v1/web";

/** Optional Webterm action; renders nothing when the provider is off. No command or default target. */
export const FolderTerminalAction = plugin("rcarmo.webterm").component<{
	readonly session: SessionId;
	readonly machine: MachineId;
	readonly folder: string;
}>("folder-terminal-action");
