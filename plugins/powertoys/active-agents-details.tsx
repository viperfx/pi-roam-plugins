import { IconButton, Meter, Tooltip } from "@earendil-works/elanor-react";
import type { Static } from "@earendil-works/pi-roam/v1";
import { type MachineRow, ThisDevice } from "@earendil-works/pi-roam/v1/environments";
import {
	CloudIcon,
	ComputerIcon,
	TerminalIcon,
	useHeld,
	useKindIcon,
	useLocate,
	useMessages,
} from "@earendil-works/pi-roam/v1/web";
import { type ComponentType, useEffect, useId, useState } from "react";
import { ActiveAgentContext, matchingContext } from "./active-agent-context.ts";
import styles from "./active-agents.module.css";
import type { ActiveAgent } from "./active-agents.ts";
import { messages } from "./messages.ts";

const SAMPLE = ["sample"] as const;

export function ActiveAgentLocation({
	row,
	machines,
	drawer,
}: {
	readonly row: ActiveAgent;
	readonly machines: readonly Static<typeof MachineRow>[];
	readonly drawer: HTMLElement | null;
}) {
	const { t } = useMessages(messages);
	const location = row.location;
	const machine = machines.find((entry) => entry.machine === location?.machine && entry.access !== "none");
	// Use the kind of this admitted machine at the session, not a name heuristic or a worker call.
	const located = useLocate(machine ? { kind: "thing", workspace: row.session, thing: machine.machine } : undefined);
	const iconOf = useKindIcon();
	const kind =
		located.kind === "ready" && "thing" in located.row && located.row.letIn && located.row.thing === machine?.machine
			? located.row.kind
			: undefined;

	const Icon =
		kind === "pi.ssh.host"
			? TerminalIcon
			: kind === "pi.radius.machine"
				? CloudIcon
				: kind && kind !== ThisDevice.name
					? iconOf(kind)
					: ComputerIcon;
	return (
		<LocationTip
			Icon={Icon}
			kind={kind}
			label={machine && location ? t("activeAgentLocationFor", row.agentName) : t("activeAgentLocationUnavailable")}
			detail={machine && location ? t("activeAgentLocation", location.folder, machine.name) : undefined}
			drawer={drawer}
		/>
	);
}

function LocationTip({
	Icon,
	kind,
	label,
	detail,
	drawer,
}: {
	readonly Icon: ComponentType;
	readonly kind: string | undefined;
	readonly label: string;
	readonly detail: string | undefined;
	readonly drawer: HTMLElement | null;
}) {
	const id = useId();
	const tipId = `${id}-location`;
	const [open, setOpen] = useState(false);
	useEffect(() => {
		if (detail === undefined) setOpen(false);
	}, [detail]);
	const shown = detail !== undefined && open;
	return (
		<Tooltip.Root open={shown} onOpenChange={setOpen} triggerId={id} disableHoverablePopup>
			<Tooltip.Trigger
				id={id}
				closeOnClick={false}
				disabled={detail === undefined}
				onClick={() => {
					if (detail !== undefined) setOpen(true);
				}}
				render={
					<IconButton
						className={styles.locationButton}
						density="compact"
						hierarchy="tertiary"
						aria-label={label}
						aria-disabled={detail === undefined || undefined}
						tabIndex={detail === undefined ? -1 : undefined}
						aria-describedby={shown ? tipId : undefined}
						data-powertoys-location-kind={kind}
					/>
				}
			>
				<Icon />
			</Tooltip.Trigger>
			{detail === undefined ? null : (
				<Tooltip.Portal container={drawer ?? undefined}>
					<Tooltip.Positioner side="top" align="start" className={styles.locationPositioner}>
						<Tooltip.Popup id={tipId} role="tooltip" className={styles.locationTip}>
							{detail}
						</Tooltip.Popup>
					</Tooltip.Positioner>
				</Tooltip.Portal>
			)}
		</Tooltip.Root>
	);
}

/** Mounted only inside the open agents Popover; matching reads share the page's held store. */
export function ActiveAgentContextMeter({ row }: { readonly row: ActiveAgent & { readonly contextAfter: number } }) {
	const { t } = useMessages(messages);
	const hold = useHeld(
		ActiveAgentContext,
		row.model === null ? undefined : { session: row.session, conversation: row.conversation },
		SAMPLE,
	);
	const sample = matchingContext(
		hold.kind === "ready" ? hold.held.data.sample : undefined,
		row.model,
		row.lastActivityAt,
		row.contextAfter,
	);
	if (!sample) return <span className={styles.contextUnavailable}>{t("activeAgentContextUnavailable")}</span>;
	const tokenText = t("activeAgentTokens", sample.tokens.toLocaleString(), sample.capacity.toLocaleString());
	const share = sample.tokens / sample.capacity;
	const semantic = share < 0.8 ? "neutral" : share < 0.95 ? "warning" : "negative";
	return (
		<Meter.Root
			className={styles.context}
			semantic={semantic}
			min={0}
			max={sample.capacity}
			value={Math.min(sample.tokens, sample.capacity)}
			aria-label={t("activeAgentContext")}
			aria-valuetext={tokenText}
			title={t("activeAgentContextReading", tokenText)}
		>
			<Meter.Track className={styles.contextTrack} data-powertoys-context-track="">
				<Meter.Indicator className={semantic === "neutral" ? styles.contextNeutral : undefined} />
			</Meter.Track>
		</Meter.Root>
	);
}
