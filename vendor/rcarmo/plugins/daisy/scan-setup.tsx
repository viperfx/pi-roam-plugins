// The setup popup edits the pane’s local draft. The pane owns access, commits and scans.
import { Button, Field, IconButton, Input, ProgressiveDisclosure, Stack } from "@earendil-works/elanor-react";
import { isChordError, type SessionId } from "@earendil-works/pi-roam/v1";
import type { MachineId } from "@earendil-works/pi-roam/v1/environments";
import {
	CheckRow,
	ChevronRightIcon,
	ErrorLine,
	PickRow,
	Popover,
	RowList,
	RowNote,
	SettingsIcon,
	useErrorText,
	useHeld,
	useMessages,
	type usePopup,
} from "@earendil-works/pi-roam/v1/web";
import { type KeyboardEvent, useState } from "react";
import { draftPopup } from "../../shared/draft-keys/draft-keys.ts";
import { WorkspacePathFinder } from "../../shared/workspace-finder/path-typeahead.tsx";
import { DaisyFolderFinder } from "./contract.ts";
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
	readonly gitignore: boolean;
	readonly includePiFiles: boolean;
};

export function DaisyScanSetup({
	popup,
	session,
	machine,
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
	readonly session: SessionId;
	readonly machine: MachineId | undefined;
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
	readonly onApply: () => void;
	readonly onFieldKeyDown: (event: KeyboardEvent<HTMLInputElement>) => void;
}) {
	const { t } = useMessages(messages);
	const setupLabel = t(dirty ? "scanSetupDraft" : "scanSetup");
	const finder = useHeld(DaisyFolderFinder, canUse && machine ? {} : undefined, []);
	const findFiles = finder.kind === "ready" ? finder.held.plain.findFiles : undefined;
	const errorText = useErrorText();
	const [refusal, setRefusal] = useState<{ machine: MachineId; query: string; error: unknown }>();
	const refused = refusal && refusal.machine === machine && refusal.query === fields.root.trimStart();
	return (
		<Popover.Root popup={draftPopup(popup)}>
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
							<Stack gap="small" align="stretch">
								<WorkspacePathFinder
									workspace={session}
									machine={machine}
									folder={undefined}
									value={fields.root}
									inputLabel={t("rootLabel")}
									placeholder={t("rootPlaceholder")}
									openLabel={t("scanFolder")}
									folderLabel={t("folderMatch")}
									noMatchesLabel={refused ? errorText(refusal.error) : t("noFolderMatches")}
									findFiles={
										findFiles &&
										(async (args, ctx) => {
											// ArrowDown can retry a dismissed query without editing the field.
											setRefusal(undefined);
											try {
												return await findFiles(args, ctx);
											} catch (error) {
												if (!ctx.abortSignal?.aborted && args.machine && isChordError(error, "invalid"))
													setRefusal({ machine: args.machine, query: args.query, error });
												throw error;
											}
										})
									}
									pickDirectory
									suggestOnFocus={false}
									readOnly={applying}
									submitPending={scanning}
									onChange={(root) => {
										setRefusal(undefined);
										onEdit({ root });
									}}
									onEscape={onFieldKeyDown}
									onOpenFile={onApply}
								/>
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
													checked={fields.gitignore}
													disabled={applying}
													description={t("gitignoreDescription")}
													label={t("gitignoreLabel")}
													onChange={(gitignore) => onEdit({ gitignore })}
												/>
												<CheckRow
													checked={fields.includePiFiles}
													disabled={applying}
													description={t("includePiFilesDescription")}
													label={t("includePiFilesLabel")}
													onChange={(includePiFiles) => onEdit({ includePiFiles })}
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
