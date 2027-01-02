// The Pi-wide webhook limits: the seeded limits thing's Settings part, also shown in Your preferences -> Webhooks.
// Read for everyone at Viewer; the fields are editable only with Edit (people at Admin of Pi).

import { Input } from "@earendil-works/elanor-react";
import { PI_WORKSPACE } from "@earendil-works/pi-roam/v1";
import {
	ErrorLine,
	RowList,
	RowNote,
	type ThingSettingsProps,
	useAction,
	useMessages,
	useThing,
	useThings,
	ValueRow,
} from "@earendil-works/pi-roam/v1/web";
import { useState } from "react";
import { LoadingStatus } from "../../shared/loading-status/loading-status.tsx";
import {
	PAYLOAD_MAX_BYTES,
	PAYLOAD_MIN_BYTES,
	RATE_MAX_PER_MINUTE,
	type WebhookLimitsId,
	WebhookLimitsKind,
} from "./contract.ts";
import { messages } from "./messages.ts";
import styles from "./webhooks.module.css";

export const LIMITS_READ = ["limits"] as const;

type Props = ThingSettingsProps<typeof WebhookLimitsKind, typeof LIMITS_READ>;

function clamp(value: string, min: number, max: number): number | undefined {
	const parsed = Math.trunc(Number(value));
	if (!Number.isFinite(parsed)) return undefined;
	return Math.max(min, Math.min(max, parsed));
}

export function LimitsSettings({ held, readOnly }: Pick<Props, "held" | "readOnly">) {
	const { t } = useMessages(messages);
	const { limits } = held.data;
	const edit = readOnly ? undefined : held.can.edit;
	const action = useAction(held);
	const [payload, setPayload] = useState<string>();
	const [rate, setRate] = useState<string>();

	const savePayload = async () => {
		if (edit === undefined || payload === undefined) return;
		const kib = clamp(payload, PAYLOAD_MIN_BYTES / 1024, PAYLOAD_MAX_BYTES / 1024);
		if (kib === undefined) return setPayload(undefined);
		const sent = payload;
		const result = await action.overlap((ctx) => edit.change({ maxPayloadBytes: kib * 1024 }, ctx));
		if (result.kind === "done") setPayload((now) => (now === sent ? undefined : now));
	};
	const saveRate = async () => {
		if (edit === undefined || rate === undefined) return;
		const perMinute = clamp(rate, 1, RATE_MAX_PER_MINUTE);
		if (perMinute === undefined) return setRate(undefined);
		const sent = rate;
		const result = await action.overlap((ctx) => edit.change({ perMinute }, ctx));
		if (result.kind === "done") setRate((now) => (now === sent ? undefined : now));
	};

	return (
		<div className={styles.body} data-webhook-limits="">
			<RowList>
				<ValueRow
					label={t("maxPayloadLabel")}
					control={
						edit === undefined ? (
							<span>{t("maxPayloadValue", Math.round(limits.maxPayloadBytes / 1024))}</span>
						) : (
							<span className={styles.unitInput}>
								<Input
									aria-label={t("maxPayloadLabel")}
									className={styles.numberInput}
									data-webhook-limit="payload"
									inputMode="numeric"
									onBlur={() => void savePayload()}
									onValueChange={setPayload}
									value={payload ?? String(Math.round(limits.maxPayloadBytes / 1024))}
								/>
								<span className={styles.note}>KiB</span>
							</span>
						)
					}
				/>
				<ValueRow
					label={t("globalRateLabel")}
					control={
						edit === undefined ? (
							<span>{t("rateValue", limits.perMinute)}</span>
						) : (
							<Input
								aria-label={t("globalRateLabel")}
								className={styles.numberInput}
								data-webhook-limit="rate"
								inputMode="numeric"
								onBlur={() => void saveRate()}
								onValueChange={setRate}
								value={rate ?? String(limits.perMinute)}
							/>
						)
					}
				/>
			</RowList>
			<RowNote>{t("maxPayloadDescription")}</RowNote>
			<RowNote>{t("globalRateDescription")}</RowNote>
			<ErrorLine text={action.error} />
		</div>
	);
}

/** The seeded limits thing, found at Pi, for Your preferences. */
export function PiLimits() {
	const { t } = useMessages(messages);
	const rows = useThings(PI_WORKSPACE, { kind: WebhookLimitsKind });
	const row = rows.kind === "ready" ? rows.rows.find((found) => found.kind === WebhookLimitsKind.name) : undefined;
	const hold = useThing(WebhookLimitsKind, PI_WORKSPACE, row?.thing as WebhookLimitsId | undefined, LIMITS_READ);
	if (rows.kind === "loading" || (row !== undefined && hold.kind === "loading"))
		return <LoadingStatus label={t("limitsLoading")} />;
	if (rows.kind === "failed") return <ErrorLine text={rows.error} />;
	if (hold.kind === "failed") return <ErrorLine text={hold.error} />;
	if (hold.kind !== "ready") return <RowNote>{t("limitsUnavailable")}</RowNote>;
	return <LimitsSettings held={hold.held} readOnly={false} />;
}
