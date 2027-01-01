// The Repositories section of the coding app's sidebar: the coding-project workspaces right below the rail root, each
// the sidebar's own row (its link, its status, its menu), and each hidden from the tree below so it shows only once.
// Each project folds open to the sessions and sub-places living directly under it (so a session made under a folder is
// never lost), the same rows the coding tree draws, read through the rail model's level API and indented one rail
// level; a sub-place folds the same way (the recursion runs as deep as the tree). The per-project fold is the coding
// row view's own disclosure (over the rail model's open state, kept per person on this device), so it looks and
// behaves exactly as an expandable place in the tree. The section itself folds too; its open state is a stored page
// slot, per rail root, so it sticks across reloads. Its head is a quiet fold line, as the coding rail's Archive and
// badlogic.automation's Automations are: a folder icon, the label in the rows' own weight, the count of repositories,
// and a caret at its end (› folded, ⌄ open).

import { Button, SideNavigation, Text } from "@earendil-works/elanor-react";
import { bool, type WorkspaceId } from "@earendil-works/pi-roam/v1";
import { CodingApp } from "@earendil-works/pi-roam/v1/coding";
import {
	ErrorLine,
	FolderIcon,
	KeyboardArrowDownIcon,
	useMessages,
	usePageSlot,
	useSelection,
} from "@earendil-works/pi-roam/v1/web";
import { type RailModel, type RailRow, RailRowView } from "@earendil-works/pi-roam/v1/web/coding";
import { type CSSProperties, memo, type ReactNode, useId, useLayoutEffect, useMemo } from "react";
import { GridsBelow } from "../contract.ts";
import { messages } from "../messages.ts";
import { reposWeb } from "../web-plugin.ts";
import { gridRow } from "./grids.ts";
import styles from "./repos.module.css";
import { childRows, hideCss, isCodingProjectRow, isExpandablePlaceRow, rowKey } from "./repos.ts";

/** Whether the Repositories section stands open, kept per person and device, per rail root; open until folded. */
const Open = reposWeb.pageSlot<boolean>("section-open", {
	initial: true,
	stored: { version: 1, schema: bool() },
});

/** Whether the Grids section stands open, kept per person and device, per rail root; open until folded. */
const GridsOpen = reposWeb.pageSlot<boolean>("grids-open", {
	initial: true,
	stored: { version: 1, schema: bool() },
});

/**
 * The Grids section of the coding rail: every Kurowire grid anywhere below the root, each the coding row view (its
 * link opens the grid, Kurowire's grid icon). It stands above the Repositories/tree and below Pinned, and draws its
 * own rows, so the tree's hiding (which the project folders are under) never reaches the grids nested within them —
 * the reason the section exists. Nothing where there are no grids below the root (Kurowire not installed, or none).
 */
export function GridsSection({ root, model }: { readonly root: WorkspaceId; readonly model: RailModel }) {
	const { t } = useMessages(messages);
	const label = useId();
	const [open, setOpen] = usePageSlot(GridsOpen, root);
	// One list for the app's life, as the sidebar's own Pinned: a per-page hold would drop the section while the next
	// page loads.
	const grids = useSelection(GridsBelow, { workspace: root, screen: CodingApp });
	if (grids.kind === "loading" || grids.kind === "unavailable") return null;
	if (grids.kind === "ready" && grids.rows.length === 0) return null;
	const rows = grids.kind === "ready" ? grids.rows : [];
	return (
		<SideNavigation.Root aria-labelledby={label} data-grids-section={open ? "open" : "folded"}>
			{/* The fold line and the rows share one list (the rail's rows gap: `styles.rows`, 0), as the Repositories
			 * section does, so the line sits flush with the first row and the section keeps the rail's rhythm. */}
			<SideNavigation.List className={styles.rows}>
				<SideNavigation.Item>
					<FoldLine
						count={`${rows.length}`}
						labelId={label}
						onToggle={setOpen}
						open={open}
						title={t("grids")}
						toggleLabel={open ? t("collapseGrids") : t("expandGrids")}
					/>
				</SideNavigation.Item>
				{open ? rows.map((row) => <GridRow key={row.row} model={model} row={row} />) : null}
			</SideNavigation.List>
			{grids.kind === "failed" ? <ErrorLine text={grids.error} /> : null}
		</SideNavigation.Root>
	);
}

/** One grid: the coding row view over the rail row its Selection row becomes (its link opens the grid). A leaf here. */
const GridRow = memo(function GridRow({
	row,
	model,
}: {
	readonly row: Parameters<typeof gridRow>[0];
	readonly model: RailModel;
}) {
	const railRow = useMemo<RailRow>(() => gridRow(row), [row]);
	return (
		<SideNavigation.Item data-grids-row={row.row}>
			<RailRowView model={model} row={railRow} />
		</SideNavigation.Item>
	);
});

/** The section; nothing where there are no coding projects right below the root. */
export function ReposSection({ root, model }: { readonly root: WorkspaceId; readonly model: RailModel }) {
	const { t } = useMessages(messages);
	const label = useId();
	const [open, setOpen] = usePageSlot(Open, root);
	const level = model.source.useLevel(root, model.rootPath);
	// The coding projects right below the root, in the rail's own order; the same objects while the level is unchanged.
	const rows = useMemo<readonly RailRow[]>(
		() => (level.kind === "ready" ? model.level(level.value).places.filter(isCodingProjectRow) : []),
		[level, model],
	);
	if (level.kind === "loading" || level.kind === "unavailable") return null;
	if (level.kind === "ready" && rows.length === 0) return null;
	return (
		<SideNavigation.Root aria-labelledby={label} data-repos-section={open ? "open" : "folded"}>
			{level.kind === "ready" ? <HiddenInTree rows={rows} /> : null}
			{/* The fold line and the rows share one list, as the Automations section does: the coding rail's rows gap
			 * (`styles.rows`: 0), so the line sits flush with the first row and the whole section keeps the rail's
			 * rhythm. A separate list per part would take `SideNavigation.Root`'s own gap between them — the gap this
			 * section used to show. */}
			<SideNavigation.List className={styles.rows}>
				<SideNavigation.Item>
					<FoldLine
						count={`${rows.length}`}
						labelId={label}
						onToggle={setOpen}
						open={open}
						title={t("repositories")}
						toggleLabel={open ? t("collapse") : t("expand")}
					/>
				</SideNavigation.Item>
				{level.kind === "ready" && open
					? rows.map((row) => <RepoRow depth={0} key={row.workspace} model={model} row={row} top />)
					: null}
			</SideNavigation.List>
			{level.kind === "failed" ? <ErrorLine text={level.error} /> : null}
		</SideNavigation.Root>
	);
}

/**
 * The section's one line, a quiet fold control over its whole width, as the coding rail's Archive and the Automations
 * section are: a folder icon, the label in the rows' own weight, the count, and a caret (› folded, ⌄ open) at its end.
 * The whole line toggles the fold; it keeps `aria-expanded` and names the action it does.
 */
function FoldLine({
	title,
	count,
	open,
	onToggle,
	labelId,
	toggleLabel,
}: {
	readonly title: string;
	readonly count: string;
	readonly open: boolean;
	readonly onToggle: (open: boolean) => void;
	readonly labelId: string;
	readonly toggleLabel: string;
}) {
	return (
		<Button
			aria-expanded={open}
			aria-label={toggleLabel}
			className={styles.fold}
			hierarchy="tertiary"
			onClick={() => onToggle(!open)}
			type="button"
		>
			<span className={styles.lead}>
				<FolderIcon />
			</span>
			<span className={styles.name} id={labelId}>
				{title}
			</span>
			<span className={styles.foldEnd}>
				<span className={styles.count}>{count}</span>
				<span aria-hidden className={styles.chevron}>
					<KeyboardArrowDownIcon />
				</span>
			</span>
		</Button>
	);
}

/**
 * Leaves the coding projects listed here out of the tree below, as the Projects section does with its sessions. The
 * sidebar offers plugins no way to say so, so this hides those rows by the ids the tree marks them with; if a later Pi
 * Roam changes the marks, a project shows in both places again and nothing else breaks. Cleaned up on unmount.
 */
function HiddenInTree({ rows }: { readonly rows: readonly RailRow[] }) {
	const css = useMemo(() => hideCss(rows.map((row) => row.workspace)), [rows]);
	useLayoutEffect(() => {
		if (css === "") return;
		// The page's content policy takes no style element.
		const sheet = new CSSStyleSheet();
		sheet.replaceSync(css);
		document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
		return () => {
			document.adoptedStyleSheets = document.adoptedStyleSheets.filter((each) => each !== sheet);
		};
	}, [css]);
	return null;
}

/**
 * One workspace row in the section: a coding project at the top (`top`), or a session or sub-place shown below an open
 * project (its `depth` its rail indent). Its line is the coding row view, so it opens, has the row menu and — for a
 * place — the view's own disclosure control (its chevron, its `aria-expanded` and its "Show/Hide what is in …" label).
 * A place that folds draws its own children below it, one rail level in, while it stands open; a session is a leaf.
 */
const RepoRow = memo(function RepoRow({
	row,
	model,
	depth,
	top = false,
}: {
	readonly row: RailRow;
	readonly model: RailModel;
	readonly depth: number;
	readonly top?: boolean;
}) {
	// The row view's disclosure toggles this same open state (`model.toggle`); folded until the person opens it.
	// Called unconditionally for every row (a thing row carries its level as `workspace`); only a place ever opens.
	const open = model.state.useOpening(row.workspace) !== "folded";
	// Only a place opens to its children here; a session is a leaf (its own things fold stays the coding tree's).
	const expandable = model.folds(row) && isExpandablePlaceRow(row);
	const marker = top ? { "data-repos-row": row.workspace } : { "data-repos-child": rowKey(row) };
	return (
		<SideNavigation.Item {...marker}>
			<RailRowView model={model} row={row} />
			{expandable && open && row.kind === "workspace" ? (
				<RepoChildren depth={depth + 1} model={model} path={row.path} workspace={row.workspace} />
			) : null}
		</SideNavigation.Item>
	);
});

/**
 * The sessions and sub-places living directly under an open place, one rail level in (`depth`), read through the rail
 * model's level API — the same rows the coding tree draws, so none of a folder's children are lost. Mounted only while
 * its place stands open, so a folded project reads nothing. Each child is a `RepoRow`: a session a leaf, a sub-place a
 * fold of its own (the recursion runs as deep as the tree).
 */
function RepoChildren({
	workspace,
	path,
	depth,
	model,
}: {
	readonly workspace: WorkspaceId;
	readonly path: readonly WorkspaceId[];
	readonly depth: number;
	readonly model: RailModel;
}) {
	const { t } = useMessages(messages);
	const answer = model.source.useLevel(workspace, path);
	// A row's content indents by `--rail-depth` levels (the coding rail's own custom property, read by its row lines);
	// set here so the children start under their place's name, as the tree's nested rows do.
	const style = { "--rail-depth": depth } as CSSProperties;
	if (answer.kind === "loading") return null;
	if (answer.kind === "unavailable")
		return (
			<Nested style={style}>
				<Text className={styles.note}>{t("notAvailable")}</Text>
			</Nested>
		);
	if (answer.kind === "failed")
		return (
			<Nested style={style}>
				<ErrorLine text={answer.error} />
			</Nested>
		);
	const children = childRows(model.level(answer.value));
	if (children.length === 0)
		return (
			<Nested style={style}>
				<Text className={styles.note}>{t("empty")}</Text>
			</Nested>
		);
	return (
		<Nested style={style}>
			<SideNavigation.Root className={styles.rows}>
				<SideNavigation.List className={styles.rows}>
					{children.map((child) => (
						<RepoRow depth={depth} key={rowKey(child)} model={model} row={child} />
					))}
				</SideNavigation.List>
			</SideNavigation.Root>
		</Nested>
	);
}

/** One rail level in: the block the children (or a note) sit in, carrying their `--rail-depth` indent. */
function Nested({ children, style }: { readonly children: ReactNode; readonly style: CSSProperties }) {
	return (
		<div className={styles.nested} style={style}>
			{children}
		</div>
	);
}
