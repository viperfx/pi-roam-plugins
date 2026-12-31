// Stop on a quiet thread's row: the Stop its own composer has, one press, for a run that seems to hang. What the thread
// did stays as it is.

import { Button } from "@earendil-works/elanor-react";
import type { SessionId } from "@earendil-works/pi-roam/v1";
import type { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import { AgentConversation } from "@earendil-works/pi-roam/v1/sessions";
import { ErrorLine, useAction, useHeld, useMessages } from "@earendil-works/pi-roam/v1/web";
import { useEffect, useState } from "react";
import { messages } from "../../messages.ts";
import styles from "../shared/projects.module.css";

const NO_READ = [] as const;

export function StopThread({
	session,
	conversation,
	name,
}: {
	readonly session: SessionId;
	readonly conversation: ConversationKey;
	readonly name: string;
}) {
	const { t } = useMessages(messages);
	// Reached once pressed: the list alone never wakes the session's worker.
	const [pressed, setPressed] = useState(false);
	const hold = useHeld(AgentConversation, pressed ? { session, conversation } : undefined, NO_READ);
	const held = hold.kind === "ready" ? hold.held : undefined;
	const stop = held?.can.stop;
	const { run, error } = useAction(held);
	const [done, setDone] = useState(false);
	useEffect(() => {
		if (stop === undefined || done) return;
		setDone(true);
		void run((ctx) => stop.abort(ctx)).then((result) => {
			// Refused: the button is there again, with why beside it.
			if (result.kind !== "done") setPressed(false);
			setDone(result.kind === "done");
		});
	}, [stop, done, run]);
	const lost = pressed && (hold.kind === "unavailable" || hold.kind === "failed");
	return (
		<>
			<Button
				aria-label={t("stopThread", name)}
				className={styles.quietStop}
				data-projects-stop=""
				density="compact"
				hierarchy="tertiary"
				onClick={() => {
					setDone(false);
					setPressed(true);
				}}
				pending={pressed && !lost}
			>
				{t("stop")}
			</Button>
			<ErrorLine text={hold.kind === "failed" ? hold.error : error} />
		</>
	);
}
