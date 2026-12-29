// The setup popup edits the pane’s local draft. The pane owns access, commits and scans.
import { Button, Field, IconButton, Input, ProgressiveDisclosure, Stack } from "@earendil-works/elanor-react";
import {
	CheckRow,
	ChevronRightIcon,
	ErrorLine,
	PickRow,
	Popover,
	RowList,
	RowNote,
	SettingsIcon,
	useMessages,
	type usePopup,
} from "@earendil-works/pi-roam/v1/web";
import type { KeyboardEvent } from "react";
import styles from "./daisy.module.css";
import { messages } from "./messages.ts";
import { MAX_DEPTH } from "./model.ts";

export const DEPTH_OPTIONS = Array.from({ length: MAX_DEPTH }, (_, i) => ({
	value: String(i + 1),
	label: String(i + 1),
}));

export type TargetInput = {
	readonly root: string;
	readonly depth?: number | undefined;
	readonly ignoreDefaults: boolean;
	readonly extraIgnores: string;
	readonly oneFileSystem: boolean;
};

export function DaisyScanSetup({
	popup,
	canUse,
	fields,
	defaultDepth,
	dirty,
	applying,
	error,
	scanning,
	following,
	canFollow,
	onFollow,
	onEdit,
	onApply,
	onFieldKeyDown,
}: {
	readonly popup: ReturnType<typeof usePopup>;
	readonly canUse: boolean;
	readonly fields: TargetInput;
	readonly defaultDepth: number;
	readonly dirty: boolean;
	readonly applying: boolean;
	readonly error?: string | undefined;
	readonly scanning: boolean;
	readonly following: boolean;
	readonly canFollow: boolean;
	readonly onFollow: (following: boolean) => void;
	readonly onEdit: (patch: Partial<TargetInput>) => void;
	readonly onApply: (scan: boolean, preset?: string) => void;
	readonly onFieldKeyDown: (event: KeyboardEvent<HTMLInputElement>) => void;
}) {
	const { t } = useMessages(messages);
	const setupLabel = t(dirty ? "scanSetupDraft" : "scanSetup");
	return (
		<Popover.Root popup={popup}>
			<Popover.Trigger
				render={
					<IconButton
						aria-label={setupLabel}
						title={setupLabel}
						density="compact"
						hierarchy="tertiary"
						className={styles.setupTrigger}
						data-daisy-draft={dirty ? "" : undefined}
					/>
				}
			>
				<SettingsIcon />
			</Popover.Trigger>
			<Popover.Portal>
				<Popover.Positioner align="end" sideOffset={4}>
					<Popover.Popup aria-label={t("scanSetup")} className={styles.setup}>
						<h2 className={styles.heading}>{t("scanSetup")}</h2>
						{canUse ? (
							<Stack gap="small">
								<Field.Root>
									<Field.Label>{t("rootLabel")}</Field.Label>
									<Input
										data-daisy-root=""
										placeholder={t("rootPlaceholder")}
										value={fields.root}
										readOnly={applying}
										onChange={(event) => onEdit({ root: event.target.value })}
										onKeyDown={onFieldKeyDown}
									/>
								</Field.Root>
								<div className={styles.setupActions}>
									<fieldset
										className={`${styles.scanGroup} ${styles.actions}`}
										aria-label={t("folderPresets")}
									>
										<Button
											density="compact"
											hierarchy="tertiary"
											disabled={scanning || applying}
											onClick={() => onApply(false, "~")}
										>
											{t("homePreset")}
										</Button>
										<Button
											density="compact"
											hierarchy="tertiary"
											disabled={scanning || applying}
											onClick={() => onApply(false, "/")}
										>
											{t("rootPreset")}
										</Button>
									</fieldset>
									<Button
										density="compact"
										hierarchy="primary"
										disabled={applying}
										pending={scanning}
										onClick={() => onApply(true)}
									>
										{t("scanFolder")}
									</Button>
								</div>
								<ProgressiveDisclosure.Root>
									<ProgressiveDisclosure.Trigger
										className={styles.advancedTrigger}
										render={
											<Button
												density="compact"
												hierarchy="tertiary"
												iconStart={<ChevronRightIcon aria-hidden />}
											/>
										}
									>
										{t("advancedScanOptions")}
									</ProgressiveDisclosure.Trigger>
									<ProgressiveDisclosure.Panel>
										<Stack gap="small">
											<RowList>
												<PickRow
													label={t("depthLabel")}
													onPick={(next) => onEdit({ depth: Number(next) })}
													pending={applying}
													options={DEPTH_OPTIONS}
													presentation="dropdown"
													value={String(fields.depth ?? defaultDepth)}
												/>
												<CheckRow
													checked={fields.ignoreDefaults}
													disabled={applying}
													description={t("ignoreDefaultsDescription")}
													label={t("ignoreDefaultsLabel")}
													onChange={(ignoreDefaults) => onEdit({ ignoreDefaults })}
												/>
												<CheckRow
													checked={fields.oneFileSystem}
													disabled={applying}
													description={t("oneFileSystemDescription")}
													label={t("oneFileSystemLabel")}
													onChange={(oneFileSystem) => onEdit({ oneFileSystem })}
												/>
											</RowList>
											<Field.Root>
												<Field.Label>{t("extraIgnoresLabel")}</Field.Label>
												<Input
													placeholder={t("extraIgnoresPlaceholder")}
													value={fields.extraIgnores}
													readOnly={applying}
													onChange={(event) => onEdit({ extraIgnores: event.target.value })}
													onKeyDown={onFieldKeyDown}
												/>
											</Field.Root>
										</Stack>
									</ProgressiveDisclosure.Panel>
								</ProgressiveDisclosure.Root>
								{dirty ? <RowNote>{t("targetDraft")}</RowNote> : null}
								{dirty || applying ? <ErrorLine text={error} /> : null}
							</Stack>
						) : null}
						<RowList>
							<CheckRow
								checked={following}
								data={{ "data-daisy-follow-checkbox": "" }}
								description={t("followDescription")}
								label={t("followLabel")}
								disabled={!canFollow || applying}
								onChange={onFollow}
							/>
						</RowList>
					</Popover.Popup>
				</Popover.Positioner>
			</Popover.Portal>
		</Popover.Root>
	);
}
