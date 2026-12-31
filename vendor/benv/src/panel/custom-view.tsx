// A custom view: a tab of the panel that shows one artifact of the project, whole, with everything it can do. Pi Roam
// draws it (`HostedView`), and says when the reader can't have it: deleted, moved away, or not theirs to see. Without
// an artifact the tab says how to get one there. What may do more than show itself (`isPlain`) waits until they opened it.

import { Button, Input, Text } from "@earendil-works/elanor-react";
import { type KindName, matchesWords, type SessionId, type ThingId } from "@earendil-works/pi-roam/v1";
import { WidgetKind } from "@earendil-works/pi-roam/v1/html-widgets";
import {
	ErrorLine,
	HostedView,
	locatedThing,
	RowSheet,
	ShapesIcon,
	SheetFrame,
	useAction,
	useKindIcon,
	useLocate,
	useMessages,
	useNames,
	useThing,
} from "@earendil-works/pi-roam/v1/web";
import { TimeAgo } from "@earendil-works/pi-roam/v1/web/sessions";
import { type ComponentProps, useEffect, useMemo, useState } from "react";
import type { View, ViewArtifact } from "../../contract.ts";
import { messages } from "../../messages.ts";
import { useAskPi } from "../chat/ask-pi.tsx";
import styles from "../shared/projects.module.css";
import { isPlain, widgetOf } from "./artifact-kinds.ts";
import { useOpenedVersions, usePressed } from "./opened.ts";
import { useSeeShown } from "./seen.ts";
import { useArtifacts } from "./use-artifacts.ts";

/** An artifact as the reader has it in the session: its row, or why there is none. */
function useArtifact(session: SessionId, artifact: ViewArtifact | undefined) {
	const target = useMemo(
		() =>
			artifact === undefined ? undefined : ({ kind: "thing", workspace: session, thing: artifact.thing } as const),
		[session, artifact],
	);
	const at = useLocate(target);
	if (at.kind !== "ready") return at;
	const row = locatedThing(at);
	return row?.letIn === true && !row.hidden ? { kind: "ready" as const, row } : { kind: "unavailable" as const };
}

/** What a view's tab is called: the name a person gave it, else its artifact's, where the reader may see it. */
export function useViewName(session: SessionId, { name, artifact }: View): string {
	const { t } = useMessages(messages);
	const now = useArtifact(session, artifact);
	return name ?? ((now.kind === "ready" ? now.row.name : artifact?.name) || t("customView"));
}

export function CustomView({
	session,
	view,
	onPick,
}: {
	readonly session: SessionId;
	readonly view: View;
	/** Opens the choice of an artifact; left out for a reader. */
	readonly onPick: (() => void) | undefined;
}) {
	const { t } = useMessages(messages);
	const now = useArtifact(session, view.artifact);
	if (view.artifact === undefined)
		return (
			<Nothing onPick={onPick} session={session} state="empty" text={t("viewEmptyText")} title={t("viewEmpty")} />
		);
	switch (now.kind) {
		case "loading":
			return null;
		case "failed":
			return <ErrorLine text={now.error} />;
		case "unavailable":
			return (
				<Nothing onPick={onPick} session={session} state="gone" text={t("viewGoneText")} title={t("viewGone")} />
			);
		case "ready":
			return <Opened key={view.artifact.thing} kind={now.row.kind} session={session} thing={view.artifact.thing} />;
	}
}

type ShownProps = { readonly session: SessionId; readonly thing: ThingId };

/** The artifact's own view, for one that may act only once the reader opened it. */
function Opened({ kind, ...props }: ShownProps & { readonly kind: KindName }) {
	if (isPlain(kind)) return <Shown {...props} />;
	return kind === WidgetKind.name ? <OpenedWidget {...props} /> : <OpenedOther kind={kind} {...props} />;
}

const NEWEST = ["newest"] as const;

/** A widget: shown in the version the reader opened last; one written since waits for a press. */
function OpenedWidget(props: ShownProps) {
	const { session, thing } = props;
	const { t } = useMessages(messages);
	const hold = useThing(WidgetKind, session, widgetOf(thing), NEWEST);
	const newest = hold.kind === "ready" ? hold.held.data.newest.version : undefined;
	const { pressed, press, used } = usePressed(session);
	const { versions, keep } = useOpenedVersions(session);
	// Once open it stays so while it shows: the reader sees it change, as in Pi's own view.
	const [open, setOpen] = useState(false);
	const opens = pressed[thing] === true || (newest !== undefined && versions[thing] === newest);
	useEffect(() => {
		if (newest === undefined || !(open || opens)) return;
		setOpen(true);
		keep(thing, newest);
		if (pressed[thing] === true) used(thing);
	}, [newest, open, opens, keep, used, pressed, thing]);
	if (newest === undefined) return null;
	if (open || opens) return <Shown {...props} />;
	return (
		<Closed
			kind={WidgetKind.name}
			onOpen={() => press(thing)}
			text={t(versions[thing] === undefined ? "viewUnopened" : "viewNew")}
		/>
	);
}

/** Another plugin's artifact, which has no version to go by: opened anew after each load of the page. */
function OpenedOther({ kind, ...props }: ShownProps & { readonly kind: KindName }) {
	const { t } = useMessages(messages);
	const { pressed, press } = usePressed(props.session);
	return pressed[props.thing] === true ? (
		<Shown {...props} />
	) : (
		<Closed kind={kind} onOpen={() => press(props.thing)} text={t("viewUnopened")} />
	);
}

/** An artifact that waits to be opened: what it is, and nothing of what is in it. */
function Closed({
	kind,
	text,
	onOpen,
}: {
	readonly kind: KindName;
	readonly text: string;
	readonly onOpen: () => void;
}) {
	const { t } = useMessages(messages);
	const names = useNames();
	const Icon = useKindIcon()(kind);
	return (
		<div className={styles.viewNothing} data-projects-view="closed">
			<div className={styles.viewWords}>
				<span className={styles.viewKind}>
					<Icon />
				</span>
				<h3 className={styles.viewTitle}>{names.kind(kind)}</h3>
				<Text className={styles.hint}>{text}</Text>
				<div className={styles.viewActs}>
					<Button data-projects-view-open="" hierarchy="secondary" onClick={onOpen}>
						{t("viewOpen")}
					</Button>
				</div>
			</div>
		</div>
	);
}

/** The artifact's own view. Where the reader is in it (its piece) is kept while the tab shows. */
function Shown({ session, thing }: ShownProps) {
	const [piece, setPiece] = useState<readonly string[]>([]);
	useSeeShown(session, thing);
	return (
		<div className={styles.customView} data-projects-view="shown">
			<HostedView onPiece={setPiece} piece={piece} target={{ kind: "thing", workspace: session, thing }} />
		</div>
	);
}

/** A view with nothing to show: why, and how to fill it. What agents show goes to an empty view, so only that asks. */
function Nothing({
	session,
	state,
	title,
	text,
	onPick,
}: {
	readonly session: SessionId;
	readonly state: "empty" | "gone";
	readonly title: string;
	readonly text: string;
	readonly onPick: (() => void) | undefined;
}) {
	const { t } = useMessages(messages);
	const ask = useAskPi(session);
	return (
		<div className={styles.viewNothing} data-projects-view={state}>
			<div className={styles.viewWords}>
				<ShapesIcon className={styles.viewIcon} />
				<h3 className={styles.viewTitle}>{title}</h3>
				<Text className={styles.hint}>{text}</Text>
				{onPick === undefined ? null : (
					<div className={styles.viewActs}>
						<Button data-projects-view-pick="" hierarchy="secondary" onClick={onPick}>
							{t("pinArtifact")}
						</Button>
						{ask === undefined || state === "gone" ? null : (
							<Button data-projects-view-ask="" hierarchy="secondary" onClick={() => ask(t("askPiText"))}>
								{t("askPi")}
							</Button>
						)}
					</div>
				)}
			</div>
		</div>
	);
}

/** The choice of the artifact a view shows, from those of the session. */
export function PickArtifact({
	session,
	chosen,
	onPick,
	onClose,
}: {
	readonly session: SessionId;
	readonly chosen: ThingId | undefined;
	readonly onPick: (artifact: ViewArtifact) => void;
	readonly onClose: () => void;
}) {
	const { t } = useMessages(messages);
	const names = useNames();
	const iconOf = useKindIcon();
	const artifacts = useArtifacts(session);
	const more = useAction();
	const [query, setQuery] = useState("");
	const rows = artifacts.kind === "ready" ? artifacts.rows.filter(({ name }) => matchesWords(name, query)) : [];
	return (
		<SheetFrame onClose={onClose} title={t("pinArtifact")}>
			<div className={styles.picker} data-projects-pick-artifact="">
				{artifacts.kind === "failed" ? <ErrorLine text={artifacts.error} /> : null}
				{artifacts.kind === "ready" && artifacts.rows.length > 0 ? (
					<Input
						aria-label={t("searchArtifacts")}
						onChange={(event) => setQuery(event.currentTarget.value)}
						placeholder={t("searchArtifacts")}
						value={query}
					/>
				) : null}
				{artifacts.kind === "ready" && rows.length === 0 ? (
					<Text className={styles.hint}>{t(query.trim() === "" ? "noArtifacts" : "noArtifactMatch")}</Text>
				) : null}
				<ul className={styles.items}>
					{rows.map((row) => {
						const Icon = iconOf(row.kind);
						// Every row of this list has a thing's page, so it is a thing.
						const thing = row.row as ThingId;
						return (
							<li className={styles.item} key={thing}>
								<button
									aria-current={thing === chosen || undefined}
									className={styles.itemOpen}
									data-projects-pick={row.name}
									onClick={() => onPick({ thing, name: row.name.slice(0, 200) })}
									type="button"
								>
									<span className={styles.thumbnail}>
										<Icon />
									</span>
									<span className={styles.itemName}>{row.name}</span>
									<span className={styles.itemAbout}>{names.kind(row.kind)}</span>
									<TimeAgo at={row.touchedAt} className={styles.itemTime} />
								</button>
							</li>
						);
					})}
				</ul>
				{artifacts.kind === "ready" && artifacts.moreAfter ? (
					<Button
						hierarchy="tertiary"
						onClick={() => void more.run((ctx) => artifacts.more(ctx))}
						pending={more.pending}
					>
						{t("more")}
					</Button>
				) : null}
				<ErrorLine text={more.error} />
			</div>
		</SheetFrame>
	);
}

/** Renames a view's tab, not its artifact; its artifact's own name makes the tab follow that name again. */
export function RenameView({
	session,
	view,
	onRename,
	onClose,
}: {
	readonly session: SessionId;
	readonly view: View;
	readonly onRename: (name: string, ctx: Parameters<NonNullable<RowSheetProps["onRename"]>>[1]) => Promise<unknown>;
	readonly onClose: () => void;
}) {
	const { t } = useMessages(messages);
	const title = useViewName(session, view);
	const own = useViewName(session, { ...view, name: undefined });
	return (
		<RowSheet
			data={{ "data-projects-rename-view": "" }}
			Icon={ShapesIcon}
			line={t("customView")}
			onClose={onClose}
			onRename={(name, ctx) => onRename(name === own ? "" : name.slice(0, 200), ctx)}
			rename="only"
			title={title}
		>
			{() => null}
		</RowSheet>
	);
}

type RowSheetProps = ComponentProps<typeof RowSheet>;
