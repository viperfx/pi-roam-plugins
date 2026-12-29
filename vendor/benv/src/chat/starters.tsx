// Ways to begin a new project, in its empty conversation: a greeting and a few first messages, each put in the composer
// for the person to change and send. Gone once the orchestrator has something to do.
//
// Pi Roam gives plugins a place under the composer but none in the conversation, so this is drawn from there into the
// conversation's column (`useEmptyChat`). Where that isn't found, it stays under the composer.

import { Text } from "@earendil-works/elanor-react";
import type { SessionId } from "@earendil-works/pi-roam/v1";
import type { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import type { SessionSummary } from "@earendil-works/pi-roam/v1/sessions";
import {
	AppsIcon,
	CallSplitIcon,
	ErrorLine,
	HistoryIcon,
	TaskAltIcon,
	useAction,
	useMe,
	useMessages,
	useSheet,
	useWorkspace,
} from "@earendil-works/pi-roam/v1/web";
import { FolderPicker } from "@earendil-works/pi-roam/v1/web/files";
import { useConversationLocation } from "@earendil-works/pi-roam/v1/web/sessions";
import type { ComposerButtonProps } from "@earendil-works/pi-roam/v1/web/transcript";
import { type ComponentType, useRef } from "react";
import { createPortal } from "react-dom";
import { messages } from "../../messages.ts";
import { useProject } from "../shared/project-hold.ts";
import styles from "../shared/projects.module.css";
import { useEmptyChat } from "./empty-chat.ts";

const ACTIVITY = ["activity"] as const;
const INFO = ["info"] as const;
const NO_READ = [] as const;
const SHEET = "start-with-repo";

export function Starters({ where, insert, focus }: ComposerButtonProps) {
	return where.session === undefined ? null : (
		<ForSession conversation={where.conversation} focus={focus} insert={insert} session={where.session} />
	);
}

function ForSession({
	session,
	conversation,
	insert,
	focus,
}: Pick<ComposerButtonProps, "insert" | "focus"> & {
	readonly session: SessionId;
	readonly conversation: ConversationKey | undefined;
}) {
	const { t } = useMessages(messages);
	const project = useProject(session, NO_READ);
	const place = useWorkspace(session, ACTIVITY);
	const location = useConversationLocation(session, undefined);
	const sheet = useSheet();
	const held = project.kind === "ready" ? project.held : undefined;
	const action = useAction(held);
	const activity = place.kind === "ready" ? place.held.data.activity : undefined;
	// Cast: a session's summary is checked against its kind's. None yet: nothing ever ran.
	const summary = (activity?.summary ?? null) as SessionSummary | null;
	const fresh =
		held !== undefined &&
		activity !== undefined &&
		(summary === null || (summary.answeredAt === 0 && summary.run === "idle"));
	const anchor = useRef<HTMLSpanElement>(null);
	const chat = useEmptyChat(anchor, fresh ? conversation : undefined);
	if (!fresh) return null;
	const begin = (text: string) => {
		insert(text);
		focus();
	};
	const edit = held.can.edit;
	const machine = location.kind === "ready" ? location.chosen?.machine : undefined;
	const starters = (
		<section className={styles.starters} data-projects-starters="">
			<Greeting session={session} />
			<div className={styles.starterRow}>
				<Starter Icon={HistoryIcon} label={t("startRecent")} onPick={() => begin(t("startRecentText"))} />
				{edit === undefined || machine === undefined ? null : (
					<Starter Icon={CallSplitIcon} label={t("startRepo")} onPick={() => sheet.open(SHEET)} />
				)}
				<Starter Icon={TaskAltIcon} label={t("startPlan")} onPick={() => begin(t("startPlanText"))} />
				<Starter Icon={AppsIcon} label={t("startTools")} onPick={() => begin(t("startToolsText"))} />
			</div>
			<ErrorLine text={action.error} />
		</section>
	);
	return (
		<>
			<span hidden ref={anchor} />
			{chat === undefined ? null : chat === "none" ? starters : createPortal(starters, chat)}
			{edit !== undefined && machine !== undefined && sheet.isOpen(SHEET) ? (
				<FolderPicker
					machine={machine}
					onClose={sheet.close}
					onPick={(path) => {
						void action.run((ctx) => edit.addFiles({ files: [{ machine, path }] }, ctx));
						sheet.close();
						begin(t("startRepoText", path));
					}}
					workspace={session}
				/>
			) : null}
		</>
	);
}

function Greeting({ session }: { readonly session: SessionId }) {
	const { t } = useMessages(messages);
	const place = useWorkspace(session, INFO);
	const me = useMe();
	const first = (me?.kind === "person" ? me.name : undefined)?.trim().split(/\s+/)[0];
	if (place.kind !== "ready") return null;
	const { name } = place.held.data.info;
	return <Text>{first === undefined || first === "" ? t("greetingPlain", name) : t("greeting", first, name)}</Text>;
}

function Starter({
	Icon,
	label,
	onPick,
}: {
	readonly Icon: ComponentType;
	readonly label: string;
	readonly onPick: () => void;
}) {
	return (
		<button className={styles.starter} onClick={onPick} type="button">
			<Icon />
			{label}
		</button>
	);
}
