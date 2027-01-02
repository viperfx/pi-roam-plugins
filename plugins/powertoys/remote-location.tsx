import { ComputerIcon, createPortal } from "@earendil-works/pi-roam/v1/web";
import { useMachines } from "@earendil-works/pi-roam/v1/web/environments";
import { usePreference } from "@earendil-works/pi-roam/v1/web/preferences";
import { SessionLocation, useConversationLocation } from "@earendil-works/pi-roam/v1/web/sessions";
import type { ComposerFooterViewProps } from "@earendil-works/pi-roam/v1/web/transcript";
import { type ComponentProps, type ComponentType, isValidElement, useLayoutEffect, useRef, useState } from "react";
import { MachineLocationIconPreference } from "./contract.ts";
import { useMachineIcon } from "./machine-icon.ts";

type NativeLocationProps = ComponentProps<typeof SessionLocation>;

/** Leave both the footer layout and native location element mounted, including across preference changes. */
export function PowertoysComposerFooter(props: ComposerFooterViewProps) {
	const [enabled] = usePreference(MachineLocationIconPreference);
	const { BuiltIn, location } = props;
	// The native token has a separate function instance in Transcripts' web bundle. Its name is its stable key.
	if (
		!isValidElement<Partial<NativeLocationProps>>(location) ||
		typeof location.type !== "function" ||
		location.type.name !== SessionLocation.name
	) {
		return <BuiltIn {...props} />;
	}
	const { session, conversation, look } = location.props;
	if (
		look !== "icon" ||
		typeof session !== "string" ||
		(conversation !== undefined && typeof conversation !== "string")
	) {
		return <BuiltIn {...props} />;
	}

	return (
		<BuiltIn
			{...props}
			location={
				<>
					{enabled ? <MachineGlyph session={session} conversation={conversation} /> : null}
					{location}
				</>
			}
		/>
	);
}

function MachineGlyph({ session, conversation }: Pick<NativeLocationProps, "session" | "conversation">) {
	const where = useConversationLocation(session, conversation);
	const machines = useMachines(session);
	const machine = where.kind === "ready" ? where.chosen?.machine : undefined;
	const readable =
		machines.kind === "ready" && machines.rows.some((row) => row.machine === machine && row.access !== "none");
	const { kind, Icon } = useMachineIcon(session, readable ? machine : undefined);
	return kind && Icon !== ComputerIcon ? <LocationGlyph kind={kind} Icon={Icon} /> : null;
}

// SessionLocation has no icon prop. Only follow the adjacent native trigger: it can appear late or be
// replaced when Configure changes. Don't wrap the button or its error line: both are footer flex items.
function LocationGlyph({ kind, Icon }: { kind: string; Icon: ComponentType }) {
	const anchor = useRef<HTMLSpanElement>(null);
	const [button, setButton] = useState<Element | null>(null);
	useLayoutEffect(() => {
		const marker = anchor.current;
		if (!marker?.parentElement) return;
		const sync = () => {
			const next = marker.nextElementSibling;
			setButton(
				next?.matches("button[data-icon-button]:is([data-sessions-location], [data-sessions-where])") ? next : null,
			);
		};
		sync();
		const observer = new MutationObserver(sync);
		observer.observe(marker.parentElement, { childList: true });
		return () => observer.disconnect();
	}, []);
	return (
		<>
			<span hidden ref={anchor} />
			{button &&
				createPortal(
					<span aria-hidden="true" inert data-powertoys-machine-icon={kind}>
						<Icon />
					</span>,
					button,
				)}
		</>
	);
}
