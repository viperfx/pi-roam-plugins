import type { SessionId } from "@earendil-works/pi-roam/v1";
import type { MachineId } from "@earendil-works/pi-roam/v1/environments";
import type { ConversationKey, Location } from "@earendil-works/pi-roam/v1/harness";
import { ComputerIcon, ErrorLine, useMessages } from "@earendil-works/pi-roam/v1/web";
import { CommandGroup, CommandItem, useCommandMenuQuery } from "@earendil-works/pi-roam/v1/web/commands";
import { useMachines } from "@earendil-works/pi-roam/v1/web/environments";
import { useConversationLocation } from "@earendil-works/pi-roam/v1/web/sessions";
import { LoadingStatus } from "../../shared/loading-status/loading-status.tsx";
import { messages } from "./messages.ts";

export type TerminalTarget = { readonly machine: MachineId; readonly cwd?: string };

/** Like Terminals' New menu: the working folder, then each usable machine's home. */
export function NewTerminalPlaces({
	session,
	conversation,
	open,
}: {
	readonly session: SessionId;
	readonly conversation: ConversationKey;
	readonly open: (target: TerminalTarget) => Promise<void>;
}) {
	const { t } = useMessages(messages);
	const where = useConversationLocation(session, conversation);
	const machines = useMachines(session);
	const query = useCommandMenuQuery().trim().toLocaleLowerCase();
	if (machines.kind === "loading") return <LoadingStatus label={t("loadingMachines")} />;
	if (machines.kind !== "ready")
		return <ErrorLine text={(machines.kind === "failed" ? machines.error : machines.why) ?? t("noMachines")} />;

	const here = where.kind === "ready" ? where.chosen : null;
	const usable = machines.rows.filter((row) => row.access === "use");
	const place = (row: (typeof usable)[number], at?: Location) => {
		const label = t("machineFolder", row.name, at?.folder ?? "~");
		return label.toLocaleLowerCase().includes(query) ? (
			<CommandItem
				disabled={row.status === "unavailable"}
				hint={row.status === "unavailable" ? t("machineUnavailable") : undefined}
				icon={ComputerIcon}
				key={at === undefined ? row.machine : `current:${row.machine}`}
				onPick={() => open({ machine: row.machine, ...(at ? { cwd: at.folder } : {}) })}
				title={label}
			/>
		) : null;
	};
	const current = usable.find((row) => row.machine === here?.machine);
	return (
		<CommandGroup title={messages.message("newTerminalPlaces")}>
			{usable.length === 0 ? <ErrorLine text={t("noMachines")} /> : null}
			{current && here ? place(current, here) : null}
			{usable.map((row) => place(row))}
		</CommandGroup>
	);
}
