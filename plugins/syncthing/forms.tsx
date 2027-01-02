import { Button, Field, Input, Stack } from "@earendil-works/elanor-react";
import {
	CheckRow,
	ErrorLine,
	type Held,
	PickRow,
	RowList,
	RowNote,
	useAction,
	useMessages,
} from "@earendil-works/pi-roam/v1/web";
import { useLayoutEffect, useRef, useState } from "react";
import type { Change, Folder, Settings, Snapshot, SyncService } from "./contract.ts";
import { DirectoryPicker } from "./directory-picker.tsx";
import { messages } from "./messages.ts";
import styles from "./pane.module.css";
export type Client = Held<typeof SyncService, readonly []>["plain"];
export type Edit = Extract<Change, { kind: "settings" | "folder" | "peer" }>;
const directions = ["sendreceive", "sendonly", "receiveonly"] as const;
const folderSteps = ["folderStep", "versioning", "reviewStep"] as const;
const policies = ["off", "trashcan", "simple", "staggered"] as const;
export function recipients(s: Snapshot, f: Folder) {
	return s.peers
		.filter((d) => f.peers.includes(d.peer.id))
		.map(({ peer }) => `${peer.name} · ${peer.id.slice(0, 7)}`)
		.join(", ");
}
function Count({
	label,
	value,
	min = 0,
	max,
	onChange,
}: {
	label: string;
	value: number;
	min?: number;
	max: number;
	onChange: (n: number) => void;
}) {
	return (
		<Field.Root>
			<Field.Label>{label}</Field.Label>
			<Field.Control
				required
				className={styles.number}
				type="number"
				min={min}
				max={max}
				defaultValue={String(value)}
				onValueChange={(v) => onChange(Number(v))}
			/>
		</Field.Root>
	);
}
function Network({ s, set }: { s: Settings; set: (v: Settings) => void }) {
	const { t } = useMessages(messages);
	return (
		<Stack gap="small">
			<Field.Root>
				<Field.Label>{t("name")}</Field.Label>
				<Input required value={s.name} maxLength={256} onValueChange={(name) => set({ ...s, name })} />
			</Field.Root>
			<RowList>
				{(["local", "global", "relays", "nat"] as const).map((key) => (
					<CheckRow key={key} label={t(key)} checked={s[key]} onChange={(v) => set({ ...s, [key]: v })} />
				))}
			</RowList>
			<RowNote>{t("privacy")}</RowNote>
			{!s.global && !s.local && <RowNote>{t("isolated")}</RowNote>}
			<RowNote>{t("limits")}</RowNote>
			{(["upload", "download"] as const).map((key) => (
				<Count key={key} label={t(key)} value={s[key]} max={100000000} onChange={(v) => set({ ...s, [key]: v })} />
			))}
		</Stack>
	);
}
export function Editor({
	client,
	initial,
	snapshot,
	save,
	cancel,
	busy,
	failure,
	unavailable,
	stale,
}: {
	client: Client;
	initial: Edit;
	snapshot: Snapshot;
	save: (edit: Edit) => Promise<boolean>;
	cancel: () => void;
	busy: boolean;
	failure: string | undefined;
	unavailable: boolean;
	stale: boolean;
}) {
	const { t } = useMessages(messages);
	const [edit, set] = useState(initial);
	const [review, show] = useState<{ absolute: string; entries: number }>();
	const [step, go] = useState<0 | 1 | 2>(0);
	const stepHeading = useRef<HTMLHeadingElement>(null);
	const focusedStep = useRef(-1);
	const action = useAction();
	const disabled = busy || action.pending;
	useLayoutEffect(() => {
		if (disabled || focusedStep.current === step || !stepHeading.current) return;
		focusedStep.current = step;
		stepHeading.current.focus();
	}, [step, disabled]);
	const f = edit.kind === "folder" ? edit.folder : undefined;
	const update = (patch: Partial<Folder>) => {
		set((current) => (current.kind === "folder" ? { ...current, folder: { ...current.folder, ...patch } } : current));
	};
	const existing =
		snapshot.folders.some((d) => d.folder.id === f?.id) && initial.kind === "folder" && initial.source !== "new";
	return (
		<form
			className={styles.group}
			onSubmit={(e) => {
				e.preventDefault();
				if (disabled || stale || unavailable) return;
				if (edit.kind !== "folder") {
					void save(edit);
					return;
				}
				if (step === 2) {
					if (!review) return;
					void save({ ...edit, entries: review.entries }).then((saved) => {
						if (!saved) {
							show(undefined);
							go(1);
						}
					});
					return;
				}
				void action.run(async (ctx) => {
					const destination = await client.browse({ path: edit.folder.path }, ctx);
					if (step === 0) go(1);
					else {
						show(destination);
						go(2);
					}
				});
			}}
		>
			<Stack gap="medium" inert={disabled}>
				{f && (
					<>
						<ol className={styles.steps} aria-label={t("setupSteps")}>
							{folderSteps.map((label, index) => (
								<li key={label} aria-current={index === step ? "step" : undefined}>
									{t(label)}
								</li>
							))}
						</ol>
						<h2 className={styles.heading} tabIndex={-1} ref={stepHeading}>
							{step === 0
								? t(
										edit.kind === "folder" && edit.source === "offer"
											? "incomingFolder"
											: existing
												? "editFolder"
												: "addFolder",
									)
								: `${t(step === 1 ? "versioning" : "reviewTitle")} · ${f.label || f.id}`}
						</h2>
					</>
				)}
				{edit.kind === "settings" && <Network s={edit.settings} set={(settings) => set({ ...edit, settings })} />}
				{edit.kind === "peer" && (
					<>
						<RowNote>{t(edit.source === "edit" ? "editDeviceHint" : "verify")}</RowNote>
						{edit.source === "manual" ? (
							<Field.Root>
								<Field.Label>{t("id")}</Field.Label>
								<Input
									value={edit.peer.id}
									required
									onValueChange={(id) => set({ ...edit, peer: { ...edit.peer, id: id.trim().toUpperCase() } })}
								/>
							</Field.Root>
						) : (
							<div className={styles.code}>{edit.peer.id}</div>
						)}
						<Field.Root>
							<Field.Label>{t("name")}</Field.Label>
							<Input
								value={edit.peer.name}
								maxLength={256}
								onValueChange={(name) => set({ ...edit, peer: { ...edit.peer, name } })}
							/>
						</Field.Root>
						<Field.Root>
							<Field.Label>{t("address")}</Field.Label>
							<Input
								maxLength={320}
								value={edit.peer.address ?? ""}
								onValueChange={(address) => set({ ...edit, peer: { ...edit.peer, address } })}
							/>
						</Field.Root>
						<RowNote>{t("addressHelp")}</RowNote>
					</>
				)}
				{f &&
					edit.kind === "folder" &&
					(step === 2 && review ? (
						<>
							<div className={styles.code}>
								{f.id}
								<br />
								{review.absolute}
							</div>
							{!existing && review.entries > 0 && (
								<Stack gap="small">
									<div role="alert">{t("merge", review.entries)}</div>
									<Button type="button" hierarchy="tertiary" onClick={() => go(0)}>
										{t("chooseAnother")}
									</Button>
								</Stack>
							)}
							<div>
								{t(f.direction)} · {t("versioning")}: {t(f.policy)}
							</div>
							{f.policy !== "off" && (
								<div>
									{t("days")}: {f.days}
									{f.policy === "simple" ? ` · ${t("keep")}: ${f.keep}` : ""}
								</div>
							)}
							<div>
								{t("peers")}: {recipients(snapshot, f) || t("unshared")}
							</div>
							{snapshot.peers
								.filter((p) => f.peers.includes(p.peer.id))
								.map(({ peer }) => (
									<div key={peer.id} className={styles.code}>
										{peer.name} · {peer.id}
									</div>
								))}
							{edit.source === "new" && f.peers.length > 0 && <RowNote>{t("shareNote")}</RowNote>}
						</>
					) : (
						step === 0 && (
							<>
								{existing && edit.source === "offer" && <RowNote>{t("offerExisting")}</RowNote>}
								<Field.Root>
									<Field.Label>{t("label")}</Field.Label>
									<Input value={f.label} maxLength={256} onValueChange={(label) => update({ label })} />
								</Field.Root>
								{edit.source === "new" ? (
									<Field.Root>
										<Field.Label>{t("folderID")}</Field.Label>
										<Input required maxLength={128} value={f.id} onValueChange={(id) => update({ id })} />
									</Field.Root>
								) : (
									<div className={styles.code}>
										{t("folderID")}: {f.id}
									</div>
								)}
								<div className={styles.code}>
									{snapshot.root}/{f.path}
								</div>
								{!existing && (
									<>
										<RowNote>{t("pick")}</RowNote>
										<Field.Root>
											<Field.Label>{t("path")}</Field.Label>
											<Input
												required
												disabled={disabled}
												value={f.path}
												placeholder={t("placeholder")}
												onValueChange={(path) => update({ path })}
											/>
										</Field.Root>
										<DirectoryPicker
											client={client}
											disabled={disabled || stale}
											pick={(path) => update({ path })}
										/>
									</>
								)}
								<strong>{t("peers")}</strong>
								{!snapshot.peers.length ? (
									<RowNote>{t("noPeers")}</RowNote>
								) : (
									<RowList>
										{snapshot.peers.map(({ peer }) => (
											<CheckRow
												key={peer.id}
												label={`${peer.name} · ${peer.id.slice(0, 7)}`}
												checked={f.peers.includes(peer.id)}
												disabled={edit.from === peer.id}
												onChange={(checked) =>
													update({
														peers: checked ? [...f.peers, peer.id] : f.peers.filter((p) => p !== peer.id),
													})
												}
											/>
										))}
									</RowList>
								)}
								<RowList>
									<PickRow
										presentation="dropdown"
										label={t("direction")}
										value={f.direction}
										options={directions.map((value) => ({ value, label: t(value) }))}
										onPick={(direction) => update({ direction })}
									/>
								</RowList>
								<RowNote>{t("directionHelp")}</RowNote>
							</>
						)
					))}
				{f && step === 1 && (
					<>
						<RowNote>{t("retention")}</RowNote>
						<RowList>
							<PickRow
								presentation="dropdown"
								label={t("versioning")}
								value={f.policy}
								options={policies.map((value) => ({ value, label: t(value) }))}
								onPick={(policy) => update({ policy })}
							/>
						</RowList>
						{f.policy === "off" ? (
							<RowNote>{t("noArchive")}</RowNote>
						) : (
							<>
								<RowNote>
									{t(
										f.policy === "staggered"
											? "staggerHelp"
											: f.policy === "simple"
												? "simpleHelp"
												: "trashHelp",
									)}{" "}
									{t("retentionAge")}
								</RowNote>
								<Count label={t("days")} value={f.days} max={36500} onChange={(days) => update({ days })} />
								<RowNote>
									{t("archiveLocation")}:{" "}
									<code className={styles.code}>
										{snapshot.root}/{f.path}/.stversions
									</code>
								</RowNote>
								{f.policy === "simple" && (
									<Count
										label={t("keep")}
										value={f.keep}
										min={1}
										max={10000}
										onChange={(keep) => update({ keep })}
									/>
								)}
							</>
						)}
					</>
				)}
				<ErrorLine text={action.error ?? failure} />
				{stale && <div role="alert">{t("stale")}</div>}
				<div className={styles.bar}>
					<Button type="submit" disabled={disabled || stale || unavailable} pending={disabled}>
						{t(
							edit.kind === "folder"
								? step === 0
									? "nextVersioning"
									: step === 1
										? "review"
										: edit.source === "offer"
											? "acceptFolder"
											: edit.source === "new"
												? "saveShare"
												: "save"
								: edit.kind === "peer" && edit.source !== "edit"
									? "acceptPeer"
									: "save",
						)}
					</Button>
					{f && step !== 0 && (
						<Button type="button" disabled={disabled} onClick={() => go(step === 2 ? 1 : 0)}>
							{t("back")}
						</Button>
					)}
					<Button type="button" disabled={disabled} hierarchy="tertiary" onClick={cancel}>
						{t("cancel")}
					</Button>
				</div>
			</Stack>
		</form>
	);
}
