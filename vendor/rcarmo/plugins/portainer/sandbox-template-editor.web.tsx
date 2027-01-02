import { Button, Field, Input, Stack, Text } from "@earendil-works/elanor-react";
import { checkValue } from "@earendil-works/pi-roam/v1";
import { MyPreferences, readPreferenceValue } from "@earendil-works/pi-roam/v1/preferences";
import { ErrorLine, RowHeading, RowNote, useAction, useHeld, useMessages } from "@earendil-works/pi-roam/v1/web";
import { useLayoutEffect, useRef, useState } from "react";
import { LoadingStatus } from "../../shared/loading-status/loading-status.tsx";
import { messages } from "./messages.ts";
import {
	MAX_SANDBOX_TEMPLATES,
	MAX_TEMPLATE_IMAGE,
	MAX_TEMPLATE_NAME,
	PortainerSandboxTemplatesPreference as preference,
	type SandboxImageTemplate,
} from "./sandbox-templates.ts";

const CURRENT = ["current"] as const;
type Row = SandboxImageTemplate & { id: number };
type Draft = { base: string; rows: Row[] };
const listKey = (rows: readonly SandboxImageTemplate[]) => JSON.stringify(rows.map(({ name, image }) => [name, image]));

export function SandboxTemplateEditor() {
	const { t } = useMessages(messages);
	const hold = useHeld(MyPreferences, { key: preference.name }, CURRENT);
	const ready = hold.kind === "ready" && hold.held.data.current.version === preference.version ? hold.held : null;
	const saved = ready ? readPreferenceValue(preference, ready.data.current) : undefined;
	const savedKey = saved !== undefined ? listKey(saved) : undefined;
	const latestKey = useRef(savedKey);
	useLayoutEffect(() => {
		latestKey.current = savedKey;
	}, [savedKey]);

	const action = useAction(ready ?? undefined);
	const [draft, setDraft] = useState<Draft>();
	const [invalidDraft, setInvalidDraft] = useState(false);
	const [showRefusal, setShowRefusal] = useState(false);
	const nextId = useRef(0);
	const toFocus = useRef<"edit" | "add" | number>(undefined);
	const editButton = useRef<HTMLButtonElement>(null);
	const addButton = useRef<HTMLButtonElement>(null);
	const names = useRef(new Map<number, HTMLInputElement>());
	useLayoutEffect(() => {
		const target = toFocus.current;
		toFocus.current = undefined;
		if (target === "edit") editButton.current?.focus();
		else if (target === "add") addButton.current?.focus();
		else if (target !== undefined) names.current.get(target)?.focus();
	});

	const conflict = draft !== undefined && savedKey !== undefined && draft.base !== savedKey;
	const value = draft?.rows.map(({ name, image }) => ({ name: name.trim(), image: image.trim() }));
	// Keep pasted text intact. maxlength can turn an overlong digest pin into a valid tag
	// before validation ever sees the user's original reference.
	const overlong = draft?.rows.some(
		({ name, image }) => name.length > MAX_TEMPLATE_NAME || image.length > MAX_TEMPLATE_IMAGE,
	);
	const dirty = draft !== undefined && value !== undefined && (overlong || listKey(value) !== draft.base);
	const change = (rows: Row[]) => {
		if (!draft || action.pending) return;
		setDraft({ ...draft, rows });
		setInvalidDraft(false);
	};
	const close = () => {
		toFocus.current = "edit";
		setDraft(undefined);
		setShowRefusal(false);
		setInvalidDraft(false);
	};
	const save = () => {
		if (!draft || value === undefined || !ready || !dirty || conflict || action.pending) return;
		if (overlong || checkValue(preference.schema, value) !== undefined) {
			setInvalidDraft(true);
			return;
		}
		setShowRefusal(true);
		void action
			.run(async (ctx) => {
				// The SDK exposes the live value but no compare-and-set. Refuse an observed stale
				// draft; a simultaneous write not yet delivered by the hold can still race us.
				if (latestKey.current !== draft.base) throw new Error(t("sandboxTemplatesConflict"));
				await ready.plain.set({ version: preference.version, value }, ctx);
			})
			.then((result) => {
				if (result.kind === "done") close();
			});
	};

	return (
		<Stack gap="small" data-portainer-templates="">
			<RowHeading>{t("sandboxTemplatesHeading")}</RowHeading>
			<RowNote>{t("sandboxTemplatesLead")}</RowNote>
			{hold.kind === "loading" ? <LoadingStatus label={t("sandboxTemplatesLoading")} /> : null}
			{!ready && hold.kind !== "loading" ? <ErrorLine text={t("sandboxTemplatesUnavailable")} /> : null}
			{draft ? (
				<>
					{draft.rows.map((row, index) => {
						const n = index + 1;
						return (
							<fieldset
								key={row.id}
								disabled={action.pending}
								style={{ border: 0, padding: 0, margin: 0, minInlineSize: 0 }}
							>
								<legend>{t("sandboxTemplateRow", n)}</legend>
								<Stack gap="small">
									<Field.Root>
										<Field.Label>{t("sandboxTemplateName", n)}</Field.Label>
										<Input
											ref={(node) => {
												if (node) names.current.set(row.id, node);
												else names.current.delete(row.id);
											}}
											value={row.name}
											autoComplete="off"
											onValueChange={(name) =>
												change(
													draft.rows.map((entry) => (entry.id === row.id ? { ...entry, name } : entry)),
												)
											}
										/>
									</Field.Root>
									<Field.Root>
										<Field.Label>{t("sandboxTemplateImage", n)}</Field.Label>
										<Input
											value={row.image}
											autoComplete="off"
											spellCheck={false}
											onValueChange={(image) =>
												change(
													draft.rows.map((entry) => (entry.id === row.id ? { ...entry, image } : entry)),
												)
											}
										/>
									</Field.Root>
									<div>
										<Button
											type="button"
											density="compact"
											hierarchy="tertiary"
											aria-label={t("sandboxTemplateRemoveRow", n)}
											onClick={() => {
												toFocus.current = "add";
												change(draft.rows.filter((entry) => entry.id !== row.id));
											}}
										>
											{t("sandboxTemplateRemove")}
										</Button>
									</div>
								</Stack>
							</fieldset>
						);
					})}
					<div>
						<Button
							ref={addButton}
							type="button"
							hierarchy="secondary"
							disabled={action.pending || draft.rows.length >= MAX_SANDBOX_TEMPLATES}
							onClick={() => {
								const id = ++nextId.current;
								toFocus.current = id;
								change([...draft.rows, { id, name: "", image: "" }]);
							}}
						>
							{t("sandboxTemplateAdd")}
						</Button>
					</div>
					{draft.rows.length === MAX_SANDBOX_TEMPLATES && (
						<RowNote>{t("sandboxTemplatesLimit", MAX_SANDBOX_TEMPLATES)}</RowNote>
					)}
					{draft.rows.length === 0 && <RowNote>{t("sandboxTemplatesEmpty")}</RowNote>}
					{conflict && <ErrorLine text={t("sandboxTemplatesConflict")} />}
					{invalidDraft && (
						<ErrorLine
							text={
								overlong
									? t("sandboxTemplatesTooLong", MAX_TEMPLATE_NAME, MAX_TEMPLATE_IMAGE)
									: t("sandboxTemplatesInvalid")
							}
						/>
					)}
					{showRefusal && <ErrorLine text={action.error} />}
					<Stack gap="small">
						<Button
							type="button"
							disabled={!ready || !dirty || conflict || action.pending}
							pending={action.pending}
							onClick={save}
						>
							{t("sandboxTemplatesSave")}
						</Button>
						<Button type="button" hierarchy="tertiary" disabled={action.pending} onClick={close}>
							{t("sandboxTemplatesCancel")}
						</Button>
					</Stack>
				</>
			) : saved && savedKey !== undefined ? (
				<>
					{saved.length === 0 ? (
						<RowNote>{t("sandboxTemplatesEmpty")}</RowNote>
					) : (
						<ul style={{ marginBlock: 0, overflowWrap: "anywhere" }}>
							{Array.from(
								new Map(saved.map((row) => [JSON.stringify([row.name, row.image]), row])),
								([key, { name, image }]) => (
									<li key={key}>
										<Text>{name}</Text> — <code>{image}</code>
									</li>
								),
							)}
						</ul>
					)}
					<div>
						<Button
							ref={editButton}
							type="button"
							hierarchy="secondary"
							onClick={() => {
								const rows = saved.map((row) => ({ ...row, id: ++nextId.current }));
								toFocus.current = rows[0]?.id ?? "add";
								setDraft({ base: savedKey, rows });
							}}
						>
							{t("sandboxTemplatesEdit")}
						</Button>
					</div>
				</>
			) : null}
		</Stack>
	);
}
