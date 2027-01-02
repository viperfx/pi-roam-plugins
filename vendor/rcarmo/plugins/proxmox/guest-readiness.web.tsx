import { Stack } from "@earendil-works/elanor-react";
import { withAbortSignal } from "@earendil-works/pi-roam/v1";
import {
	type Access,
	ErrorLine,
	RowList,
	RowNote,
	useAction,
	useMessages,
	ValueRow,
} from "@earendil-works/pi-roam/v1/web";
import { useEffect, useState } from "react";
import { LoadingStatus } from "../../shared/loading-status/loading-status.tsx";
import { type ClusterKind, type GuestMachineSelection, type GuestReadiness, messages } from "./contract.ts";

type Review = { kind: "done"; value: GuestReadiness } | { kind: "failed"; error: string };

export function GuestReadinessReview({
	access,
	guest,
	sourceRevision,
}: {
	access: Access<typeof ClusterKind.contract, "edit">;
	guest: GuestMachineSelection;
	sourceRevision: string | null;
}) {
	const { t } = useMessages(messages);
	const { overlap } = useAction(access);
	const [result, setResult] = useState<Review>();
	// The parent mounts this only for an explicit opening on this inventory. A rerender is not a new review.
	const [opened] = useState(() => ({ access, guest, overlap, sourceRevision }));
	useEffect(() => {
		const request = new AbortController();
		void Promise.resolve().then(async () => {
			if (request.signal.aborted) return;
			const checked = await opened.overlap((ctx) =>
				opened.access.reviewGuestReadiness(
					{ guest: opened.guest, sourceRevision: opened.sourceRevision },
					withAbortSignal(request.signal, ctx),
				),
			);
			if (!request.signal.aborted) setResult(checked);
		});
		return () => request.abort();
	}, [opened]);
	const review = result?.kind === "done" ? result.value : undefined;
	return (
		<Stack gap="small" data-proxmox-guest-readiness="">
			{!result && <LoadingStatus label={t("guestReadinessLoading")} />}
			<ErrorLine text={result?.kind === "failed" ? result.error : undefined} />
			{review && (
				<RowNote>
					<output>{t("guestReadinessVerified")}</output>
				</RowNote>
			)}
			{review && (
				<RowList>
					<ValueRow label={t("guestReadinessCluster")} value={review.clusterName || review.cluster} />
					<ValueRow label={t("guestReadinessClusterThing")} value={review.cluster} />
					<ValueRow label={t("guestReadinessGuest")} value={review.guest.name} />
					<ValueRow
						label={t("guestReadinessType")}
						value={t(review.guest.type === "qemu" ? "guestReadinessQemu" : "guestReadinessLxc")}
					/>
					<ValueRow label={t("guestReadinessNode")} value={review.guest.node} />
					<ValueRow label={t("guestReadinessVmid")} value={String(review.guest.vmid)} />
					<ValueRow label={t("guestReadinessUid")} value={review.uid} />
					<ValueRow label={t("guestReadinessRegistration")} value={String(review.registration)} />
				</RowList>
			)}
		</Stack>
	);
}
