// The panel's head: its tabs (Threads, Context, Machines, then the custom views), + for another view, what can be done
// with the view that shows, and the settings' gear. In a narrow panel the tabs scroll sideways; the buttons stay.

import { Button, IconButton } from "@earendil-works/elanor-react";
import type { SessionId } from "@earendil-works/pi-roam/v1";
import { AddIcon, Menu, MoreHorizIcon, SettingsIcon, ShapesIcon, useMessages } from "@earendil-works/pi-roam/v1/web";
import { type ReactNode, useEffect, useRef } from "react";
import { VIEWS_KEPT, type View } from "../../contract.ts";
import type { ThreadsSpot } from "../../contract.web.ts";
import { messages } from "../../messages.ts";
import styles from "../shared/projects.module.css";
import { useViewName } from "./custom-view.tsx";

/** What the panel shows besides a thread: a tab, or the settings. */
export type PanelSpot = Exclude<ThreadsSpot, { readonly kind: "thread" }>;

export function PanelTabs({
	session,
	spot,
	needs,
	views,
	onGo,
	onAdd,
	acts,
}: {
	readonly session: SessionId;
	readonly spot: PanelSpot;
	/** How many threads wait for the person. */
	readonly needs: number;
	readonly views: readonly View[];
	readonly onGo: (spot: PanelSpot) => void;
	/** Adds a custom view; left out for a reader. */
	readonly onAdd: (() => void) | undefined;
	/** What can be done with the view that shows; left out for a reader, and while none shows. */
	readonly acts: { readonly rename: () => void; readonly pick: () => void; readonly remove: () => void } | undefined;
}) {
	const { t } = useMessages(messages);
	const shown = spot?.kind ?? "threads";
	return (
		<div className={styles.panelHead}>
			<div className={styles.tabs} data-projects-tabs="">
				<Tab name="threads" on={shown === "threads"} onGo={() => onGo(undefined)}>
					{t("threads")}
					{needs === 0 ? null : (
						<span aria-label={t("needsCount", needs)} className={styles.badge} role="img">
							{needs}
						</span>
					)}
				</Tab>
				<Tab name="context" on={shown === "context"} onGo={() => onGo({ kind: "context" })}>
					{t("context")}
				</Tab>
				<Tab name="machines" on={shown === "machines"} onGo={() => onGo({ kind: "machines" })}>
					{t("machines")}
				</Tab>
				{views.map((view) => (
					<ViewTab
						key={view.id}
						on={spot?.kind === "view" && spot.view === view.id}
						onGo={() => onGo({ kind: "view", view: view.id })}
						session={session}
						view={view}
					/>
				))}
			</div>
			{onAdd === undefined ? null : (
				<Menu.Root>
					<Menu.Trigger
						render={
							<IconButton
								aria-label={t("addTab")}
								data-projects-add-tab=""
								density="compact"
								hierarchy="tertiary"
							/>
						}
					>
						<AddIcon />
					</Menu.Trigger>
					<Menu.Portal>
						<Menu.Positioner align="start" sideOffset={4}>
							<Menu.Popup>
								<Menu.Item
									closeOnClick
									data-projects-add-view=""
									disabled={views.length >= VIEWS_KEPT}
									icon={<ShapesIcon />}
									onClick={onAdd}
								>
									{t("customView")}
								</Menu.Item>
							</Menu.Popup>
						</Menu.Positioner>
					</Menu.Portal>
				</Menu.Root>
			)}
			<span className={styles.headEnd}>
				{acts === undefined ? null : (
					<Menu.Root>
						<Menu.Trigger
							render={
								<IconButton
									aria-label={t("viewOptions")}
									data-projects-view-options=""
									density="compact"
									hierarchy="tertiary"
								/>
							}
						>
							<MoreHorizIcon />
						</Menu.Trigger>
						<Menu.Portal>
							<Menu.Positioner align="end" sideOffset={4}>
								<Menu.Popup>
									<Menu.Item closeOnClick data-projects-view-act="rename" onClick={acts.rename}>
										{t("renameView")}
									</Menu.Item>
									<Menu.Item closeOnClick data-projects-view-act="pick" onClick={acts.pick}>
										{t("changeArtifact")}
									</Menu.Item>
									<Menu.Item closeOnClick data-projects-view-act="remove" onClick={acts.remove}>
										{t("removeView")}
									</Menu.Item>
								</Menu.Popup>
							</Menu.Positioner>
						</Menu.Portal>
					</Menu.Root>
				)}
				<IconButton
					aria-label={t("settings")}
					aria-pressed={shown === "settings"}
					className={styles.gear}
					data-projects-gear=""
					density="compact"
					hierarchy="tertiary"
					onClick={() => onGo(shown === "settings" ? undefined : { kind: "settings" })}
				>
					<SettingsIcon />
				</IconButton>
			</span>
		</div>
	);
}

function ViewTab({
	session,
	view,
	on,
	onGo,
}: {
	readonly session: SessionId;
	readonly view: View;
	readonly on: boolean;
	readonly onGo: () => void;
}) {
	const name = useViewName(session, view);
	return (
		<Tab name="view" on={on} onGo={onGo} title={name}>
			<span className={styles.tabName}>{name}</span>
		</Tab>
	);
}

function Tab({
	name,
	on,
	onGo,
	title,
	children,
}: {
	readonly name: string;
	readonly on: boolean;
	readonly onGo: () => void;
	readonly title?: string;
	readonly children: ReactNode;
}) {
	const tab = useRef<HTMLButtonElement>(null);
	// The chosen tab stays in sight, also when the room changes or a tab before it grows (a badge, a name).
	useEffect(() => {
		const button = tab.current;
		if (!on || button === null || button.parentElement === null) return;
		const observer = new ResizeObserver(() => button.scrollIntoView({ block: "nearest", inline: "nearest" }));
		for (const each of [button.parentElement, ...button.parentElement.children]) observer.observe(each);
		return () => observer.disconnect();
	}, [on]);
	return (
		<Button
			aria-pressed={on}
			className={styles.tab}
			data-projects-tab={name}
			density="compact"
			hierarchy="tertiary"
			onClick={onGo}
			ref={tab}
			title={title}
		>
			{children}
		</Button>
	);
}
