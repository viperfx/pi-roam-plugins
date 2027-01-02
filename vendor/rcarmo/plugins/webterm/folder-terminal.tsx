import { ErrorLine, TerminalIcon, useAction, useHeld, useMessages } from "@earendil-works/pi-roam/v1/web";
import { useMachines } from "@earendil-works/pi-roam/v1/web/environments";
import { useSessionSide } from "@earendil-works/pi-roam/v1/web/transcript";
import { type ComponentProps, useLayoutEffect, useRef } from "react";
import type { FolderTerminalAction } from "../../shared/folder-terminal.web.ts";
import { DashboardAction } from "../../shared/resource-dashboard/dashboard-action.tsx";
import { WebtermService } from "./contract.ts";
import { WebtermPane } from "./contract.web.ts";
import { isDarkTerminal } from "./ghostty-client.ts";
import { messages } from "./messages.ts";

const NO_READ = [] as const;

export function WebtermFolderAction({ session, machine, folder }: ComponentProps<typeof FolderTerminalAction>) {
	const side = useSessionSide();
	const machines = useMachines(session);
	const usable =
		machines.kind === "ready" && machines.rows.some((row) => row.machine === machine && row.access === "use");
	if (!usable || !side) return null;
	return (
		<OpenFolderButton
			key={JSON.stringify([session, machine, folder])}
			session={session}
			machine={machine}
			folder={folder}
		/>
	);
}

function OpenFolderButton({ session, machine, folder }: ComponentProps<typeof FolderTerminalAction>) {
	const { t } = useMessages(messages);
	const side = useSessionSide();
	const hold = useHeld(WebtermService, { session }, NO_READ);
	const service = hold.kind === "ready" ? hold.held.plain : undefined;
	const action = useAction(service);
	const live = useRef(false);
	const pressed = useRef(false);
	useLayoutEffect(() => {
		live.current = true;
		return () => {
			live.current = false;
		};
	}, []);
	const error =
		action.error ?? (hold.kind === "failed" ? hold.error : hold.kind === "unavailable" ? hold.why : undefined);
	return (
		<>
			<DashboardAction
				label={t("openFolderInTerminal", folder)}
				disabled={!service || action.pending}
				focusableWhenDisabled={action.pending}
				aria-busy={action.pending || undefined}
				onClick={async (event) => {
					if (!service || !side || pressed.current) return;
					pressed.current = true;
					try {
						const scheme = isDarkTerminal(event.currentTarget) ? "dark" : "light";
						const request = await action.run((ctx) =>
							service.openTerminal({ session, machine, cwd: folder, scheme }, ctx),
						);
						if (request.kind === "done" && live.current) side.open(WebtermPane, request.value.id);
					} finally {
						pressed.current = false;
					}
				}}
			>
				<TerminalIcon />
			</DashboardAction>
			{error ? (
				<div className="rcarmo-webterm-folder-error">
					<ErrorLine text={error} />
				</div>
			) : null}
		</>
	);
}
