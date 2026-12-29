import { Button, Checkbox, Stack } from "@earendil-works/elanor-react";
import { ErrorLine, RowHeading, RowNote, useAction, useMessages } from "@earendil-works/pi-roam/v1/web";
import { useEffect, useRef, useState } from "react";
import { TargetPicker } from "../../shared/target-picker/target-picker.tsx";
import type { SnapshotDiff, SnapshotListing, SnapshotRow } from "./contract.ts";
import { messages } from "./messages.ts";
import styles from "./restic.module.css";
import { canSelectSnapshotPath, MAX_RESTORE_SELECTION } from "./validate.ts";

type ActionContext = Parameters<Parameters<ReturnType<typeof useAction>["run"]>[0]>[0];

export function SnapshotBrowser({
	directory,
	listing,
	navigate,
	close,
	review,
	busy,
}: {
	readonly directory: string;
	readonly listing: SnapshotListing;
	readonly navigate: (directory: string) => void;
	readonly close: () => void;
	readonly review?: ((paths: string[]) => void) | undefined;
	readonly busy: boolean;
}) {
	const { t } = useMessages(messages);
	const [selected, setSelected] = useState<string[]>([]);
	const bytes = new Intl.NumberFormat(undefined, {
		style: "unit",
		unit: "byte",
		unitDisplay: "narrow",
		notation: "compact",
	});
	const area = useRef<HTMLElement>(null);
	useEffect(() => {
		area.current?.focus();
	}, []);
	return (
		<section className={styles.inspectPanel} ref={area} tabIndex={-1} aria-label={t("browseFolderTitle", directory)}>
			<Stack gap="small">
				<RowHeading>
					<code>{directory}</code>
				</RowHeading>
				<div className={styles.actions}>
					{directory !== "/" ? (
						<Button
							density="compact"
							hierarchy="secondary"
							disabled={busy}
							onClick={() => navigate(directory.slice(0, directory.lastIndexOf("/")) || "/")}
						>
							{t("parentFolder")}
						</Button>
					) : null}
					<Button density="compact" hierarchy="tertiary" onClick={close} disabled={busy}>
						{t("closeBrowse")}
					</Button>
				</div>
				{listing.partial ? <RowNote>{t("partialListing")}</RowNote> : null}
				{review ? <RowNote>{t("selectionHelp")}</RowNote> : null}
				{listing.entries.length ? (
					<ul className={styles.inspectionRows}>
						{listing.entries.map(({ path, kind, size }) => {
							const label = path.slice(path.lastIndexOf("/") + 1);
							const checked = selected.includes(path);
							return (
								<li key={path}>
									{review && (kind === "file" || kind === "directory") && canSelectSnapshotPath(path) ? (
										<Checkbox.Root
											aria-label={t("selectPath", path)}
											checked={checked}
											disabled={busy || (!checked && selected.length >= MAX_RESTORE_SELECTION)}
											onCheckedChange={(on) =>
												setSelected((prev) =>
													on ? [...new Set([...prev, path])] : prev.filter((item) => item !== path),
												)
											}
										>
											<Checkbox.Indicator />
										</Checkbox.Root>
									) : null}
									{kind === "directory" ? (
										<Button
											density="compact"
											hierarchy="tertiary"
											aria-label={t("openFolder", path)}
											disabled={busy}
											onClick={() => navigate(path)}
										>
											<code>{label}</code>
										</Button>
									) : (
										<code>{label}</code>
									)}
									<RowNote>
										{t(`entry_${kind}`)}
										{size !== null ? ` · ${bytes.format(size)}` : ""}
									</RowNote>
								</li>
							);
						})}
					</ul>
				) : (
					<RowNote>{t("emptyFolder")}</RowNote>
				)}
				{review ? (
					<Button hierarchy="secondary" disabled={busy || !selected.length} onClick={() => review([...selected])}>
						{t("reviewSelection")}
					</Button>
				) : null}
			</Stack>
		</section>
	);
}

export function SnapshotComparison({
	snapshots,
	ready,
	compare,
}: {
	readonly snapshots: readonly SnapshotRow[];
	readonly ready: boolean;
	readonly compare: (first: string, second: string, ctx: ActionContext) => Promise<SnapshotDiff>;
}) {
	const { t } = useMessages(messages);
	const action = useAction();
	const [before, setBefore] = useState<string | null>(null);
	const [after, setAfter] = useState<string | null>(null);
	const [result, setResult] = useState<{ before: string; after: string; diff: SnapshotDiff } | null>(null);
	const items = snapshots.map(({ id, shortId, hostname, time }) => ({
		value: id,
		label: [shortId, hostname, time].filter(Boolean).join(" · "),
	}));
	const busy = action.pending || !ready;
	const pair = useRef(0);
	return (
		<Stack gap="small">
			<div className={styles.actions}>
				<TargetPicker
					items={items}
					label={t("diffBefore")}
					value={before}
					onChange={(id) => {
						pair.current++;
						setBefore(id);
						setResult(null);
					}}
					placeholder={t("diffBefore")}
				/>
				<TargetPicker
					items={items}
					label={t("diffAfter")}
					value={after}
					onChange={(id) => {
						pair.current++;
						setAfter(id);
						setResult(null);
					}}
					placeholder={t("diffAfter")}
				/>
				<Button
					hierarchy="secondary"
					pending={action.pending}
					disabled={busy || !before || !after || before === after}
					onClick={() =>
						void action.run(async (ctx) => {
							if (!before || !after || before === after) return;
							setResult(null);
							const request = pair.current;
							const diff = await compare(before, after, ctx);
							if (pair.current === request) setResult({ before, after, diff });
						})
					}
				>
					{t("compareSnapshots")}
				</Button>
			</div>
			<ErrorLine text={action.error} />
			{result ? (
				<section
					className={styles.inspectPanel}
					aria-label={t("diffResults", result.before.slice(0, 8), result.after.slice(0, 8))}
				>
					<RowHeading>{t("diffResults", result.before.slice(0, 8), result.after.slice(0, 8))}</RowHeading>
					{result.diff.partial ? <RowNote>{t("diffPartial")}</RowNote> : null}
					{result.diff.changes.length ? (
						<>
							<RowNote>{t("diffLegend")}</RowNote>
							<ul className={styles.inspectionRows}>
								{result.diff.changes.map(({ path, modifier }, i) => (
									<li key={`${i}:${path}`}>
										<code>{modifier}</code>
										<code>{path}</code>
									</li>
								))}
							</ul>
						</>
					) : !result.diff.partial ? (
						<RowNote>{t("diffEmpty")}</RowNote>
					) : null}
				</section>
			) : null}
		</Stack>
	);
}
