// What the panel says in a session that is no project: the offer to make it one.

import { Button, Text } from "@earendil-works/elanor-react";
import type { SessionId } from "@earendil-works/pi-roam/v1";
import { ErrorLine, useAction, useMessages, useWorkspace } from "@earendil-works/pi-roam/v1/web";
import { messages } from "../../messages.ts";
import { useMakeProject } from "../shared/project-hold.ts";
import styles from "../shared/projects.module.css";

const INFO = ["info"] as const;

/** Offers to turn a plain session into a project. */
export function NotProject({ session }: { readonly session: SessionId }) {
	const { t } = useMessages(messages);
	const place = useWorkspace(session, INFO);
	const makeProject = useMakeProject();
	const action = useAction();
	const name = place.kind === "ready" ? place.held.data.info.name : undefined;
	return (
		<div className={styles.notProject}>
			<Text>{t("notProject")}</Text>
			<Button
				disabled={name === undefined || makeProject === undefined}
				onClick={() => {
					if (name !== undefined && makeProject !== undefined)
						void action.run((ctx) => makeProject(session, name, ctx));
				}}
				pending={action.pending}
			>
				{t("makeProject")}
			</Button>
			<ErrorLine text={action.error} />
		</div>
	);
}
