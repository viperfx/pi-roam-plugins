// Inbox forms. A pending-offer reminder reviews the live request with the pane's own editor
// and marks itself handled once saved. Dismissing a reminder changes nothing in Syncthing.

import { Button, Stack } from "@earendil-works/elanor-react";
import type { FacetSelf, Static } from "@earendil-works/pi-roam/v1";
import {
	ErrorLine,
	type RequestFormProps,
	RowList,
	RowNote,
	requestForm,
	useAction,
	useHeld,
	useMessages,
	ValueRow,
} from "@earendil-works/pi-roam/v1/web";
import { useCallback, useEffect, useState } from "react";
import { LoadingStatus } from "../../shared/loading-status/loading-status.tsx";
import { AccessReview, ChangeReview, DaemonAlert, OfferNotice } from "./agents-contract.ts";
import { type Change, type Snapshot, SyncService } from "./contract.ts";
import { type Edit, Editor } from "./forms.tsx";
import { SyncthingIcon } from "./icon.tsx";
import { messages } from "./messages.ts";
import { DaemonControls, WithOwner } from "./owner-controls.tsx";
import styles from "./pane.module.css";
import { newFolder } from "./pane.tsx";

type OfferInput = Static<typeof OfferNotice.input>;
type Handled = Static<typeof OfferNotice.answer>;
const READ = [] as const;

function Answers({ props, done }: { props: RequestFormProps<unknown, Handled>; done: boolean }) {
	const { t } = useMessages(messages);
	const busy = !props.canAnswer || props.pending;
	return (
		<div className={styles.bar}>
			{done && (
				<Button disabled={busy} onClick={() => void props.answer({ handled: true })}>
					{t("markHandled")}
				</Button>
			)}
			<Button hierarchy="tertiary" disabled={busy} onClick={() => void props.decline()}>
				{t("dismissReminder")}
			</Button>
		</div>
	);
}

export function OfferReview(props: RequestFormProps<OfferInput, Handled>) {
	const { t } = useMessages(messages);
	const hold = useHeld(SyncService, {}, READ);
	const [snapshot, set] = useState<Snapshot>();
	// The draft stays bound to the state it was started from, as in the pane.
	const [edit, start] = useState<{ change: Edit; snapshot: Snapshot }>();
	const read = useAction();
	const write = useAction();
	const client = hold.kind === "ready" ? hold.held.plain : undefined;
	const refresh = useCallback(async () => {
		if (!client) return;
		const result = await read.overlap((ctx) => client.status({}, ctx));
		if (result.kind === "done") set(result.value);
	}, [client, read.overlap]);
	useEffect(() => {
		void refresh();
		const timer = setInterval(() => {
			if (!document.hidden) void refresh();
		}, 15_000);
		return () => clearInterval(timer);
	}, [refresh]);
	const { input } = props;
	if (props.compact)
		return (
			<Button disabled={!props.canAnswer} onClick={props.openSheet}>
				{t("reviewRequest")}
			</Button>
		);
	if (props.status !== "open") return <RowNote>{t("reminderClosed")}</RowNote>;
	if (hold.kind === "unavailable") return <RowNote>{t("owner")}</RowNote>;
	if (hold.kind === "failed") return <ErrorLine text={hold.error} />;
	if (!client || !snapshot)
		return read.error ? (
			<Stack gap="small">
				<ErrorLine text={read.error} />
				<Answers props={props} done={false} />
			</Stack>
		) : (
			<LoadingStatus label={t("loading")} />
		);
	// A withdrawn or changed offer may not change the configuration revision.
	const offerChanged = (before: Snapshot, now: Snapshot) => {
		const was = find(before);
		const is = find(now);
		return was.pending !== is.pending || JSON.stringify(was.offer ?? null) !== JSON.stringify(is.offer ?? null);
	};
	const find = (from: Snapshot) => {
		const offer =
			input.kind === "folder"
				? from.offers.find((o) => o.id === input.folder && o.device === input.device)
				: undefined;
		const pending = input.kind === "device" ? from.pending.some((d) => d.id === input.device) : !!offer;
		return { offer, pending };
	};
	if (edit)
		return (
			<Editor
				client={client}
				initial={edit.change}
				snapshot={edit.snapshot}
				busy={write.pending || props.pending}
				failure={write.error}
				unavailable={!!read.error || !props.canAnswer}
				stale={snapshot.revision !== edit.snapshot.revision || offerChanged(edit.snapshot, snapshot)}
				cancel={() => start(undefined)}
				save={async (change: Change) => {
					const result = await write.run((ctx) => client.apply({ revision: edit.snapshot.revision, change }, ctx));
					if (result.kind !== "done") {
						await refresh();
						return false;
					}
					await props.answer({ handled: true });
					return true;
				}}
			/>
		);
	const { offer, pending } = find(snapshot);
	if (!pending || offer?.encrypted)
		return (
			<Stack gap="small">
				<RowNote>{t(offer?.encrypted ? "encrypted" : "noLongerPending")}</RowNote>
				<Answers props={props} done />
			</Stack>
		);
	const initial: Edit =
		input.kind === "device"
			? { kind: "peer", source: "pending", peer: { id: input.device, name: input.name } }
			: newFolder(snapshot, offer);
	return (
		<Stack gap="small">
			<RowList>
				<ValueRow label={t("id")} value={<code className={styles.code}>{input.device}</code>} />
				{input.kind === "device" ? (
					<ValueRow label={t("name")} value={input.name || t("noName")} />
				) : (
					<>
						<ValueRow label={t("folderID")} value={<code className={styles.code}>{input.folder}</code>} />
						<ValueRow label={t("label")} value={input.label || t("noName")} />
					</>
				)}
			</RowList>
			<RowNote>{t(input.kind === "device" ? "verify" : "offerReviewNote")}</RowNote>
			<div className={styles.bar}>
				<Button disabled={!props.canAnswer} onClick={() => start({ change: initial, snapshot })}>
					{t(input.kind === "device" ? "reviewDevice" : "reviewFolder")}
				</Button>
			</div>
			<Answers props={props} done={false} />
		</Stack>
	);
}

/** An agent's review: the server's labelled details in full, then Allow or Decline. */
function AgentReview({
	props,
	rows,
}: {
	props: RequestFormProps<unknown, { allow: boolean }>;
	rows: readonly { readonly label: string; readonly value: string }[];
}) {
	const { t } = useMessages(messages);
	if (props.compact)
		return (
			<Button disabled={!props.canAnswer} onClick={props.openSheet}>
				{t("reviewRequest")}
			</Button>
		);
	const busy = !props.canAnswer || props.pending;
	return (
		<Stack gap="small">
			<RowList>
				{rows.map((row, index) => (
					// Labels repeat for lists such as recipients; the order is the server's.
					// biome-ignore lint/suspicious/noArrayIndexKey: rows are a fixed, ordered snapshot.
					<ValueRow key={index} label={row.label} value={<span className={styles.detail}>{row.value}</span>} />
				))}
			</RowList>
			{props.status === "open" ? (
				<div className={styles.bar}>
					<Button disabled={busy} pending={props.pending} onClick={() => void props.answer({ allow: true })}>
						{t("allow")}
					</Button>
					<Button hierarchy="tertiary" disabled={busy} onClick={() => void props.decline()}>
						{t("decline")}
					</Button>
				</div>
			) : (
				<RowNote>{t("reviewClosed")}</RowNote>
			)}
		</Stack>
	);
}

export function ChangeForm(props: RequestFormProps<Static<typeof ChangeReview.input>, { allow: boolean }>) {
	return <AgentReview props={props as never} rows={props.input.details} />;
}

export function AccessForm(props: RequestFormProps<Static<typeof AccessReview.input>, { allow: boolean }>) {
	const { t } = useMessages(messages);
	const { scope, hours, why } = props.input;
	return (
		<AgentReview
			props={props as never}
			rows={[
				{ label: t("accessScope"), value: t(scope === "operate" ? "operateScope" : "inspectScope") },
				{ label: t("accessFor"), value: t("hoursValue", hours) },
				{ label: t("agentReason"), value: why || t("noReason") },
				{ label: t("stillReviewed"), value: t("stillReviewedValue") },
			]}
		/>
	);
}

export function OutageForm(props: RequestFormProps<Static<typeof DaemonAlert.input>, Handled>) {
	const { t } = useMessages(messages);
	if (props.compact)
		return (
			<Button disabled={!props.canAnswer} onClick={props.openSheet}>
				{t("reviewRequest")}
			</Button>
		);
	if (props.status !== "open") return <RowNote>{t("reminderClosed")}</RowNote>;
	return (
		<Stack gap="small">
			<RowNote>{t("outageNote", new Date(props.input.since).toLocaleString())}</RowNote>
			<WithOwner>{(owner) => <DaemonControls owner={owner} />}</WithOwner>
			<Answers props={props} done />
		</Stack>
	);
}

export function registerInboxForms(self: FacetSelf) {
	requestForm(self, AccessReview, AccessForm, { icon: SyncthingIcon });
	requestForm(self, ChangeReview, ChangeForm, { icon: SyncthingIcon });
	requestForm(self, OfferNotice, OfferReview, { icon: SyncthingIcon });
	requestForm(self, DaemonAlert, OutageForm, { icon: SyncthingIcon });
}
