import { useTargetNames } from "@earendil-works/pi-roam/v1/web";
import { useMachines } from "@earendil-works/pi-roam/v1/web/environments";
import { usePreference } from "@earendil-works/pi-roam/v1/web/preferences";
import { SessionLocation, useConversationLocation } from "@earendil-works/pi-roam/v1/web/sessions";
import type { ComposerFooterViewProps } from "@earendil-works/pi-roam/v1/web/transcript";
import { type ComponentProps, isValidElement } from "react";
import { HydraLocationIconPreference } from "./contract.ts";

type NativeLocationProps = ComponentProps<typeof SessionLocation>;
const HYDRA_KIND = "rcarmo.hydra.machine";

/** Leave both the footer layout and native location element mounted. Only its adjacent hidden marker can change. */
export function PowertoysComposerFooter(props: ComposerFooterViewProps) {
	const [enabled] = usePreference(HydraLocationIconPreference);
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
					{enabled ? <HydraGlyphMarker session={session} conversation={conversation} /> : null}
					{location}
				</>
			}
		/>
	);
}

function HydraGlyphMarker({ session, conversation }: Pick<NativeLocationProps, "session" | "conversation">) {
	const where = useConversationLocation(session, conversation);
	const machines = useMachines(session);
	const machine = where.kind === "ready" ? where.chosen?.machine : undefined;
	const readable =
		machine !== undefined &&
		machines.kind === "ready" &&
		machines.rows.some((row) => row.machine === machine && row.access !== "none");
	const names = useTargetNames({ at: session, things: readable ? [machine] : [] });
	if (!readable || names.things.get(machine)?.kind !== HYDRA_KIND) return null;
	return <span hidden data-powertoys-hydra-glyph="" />;
}
