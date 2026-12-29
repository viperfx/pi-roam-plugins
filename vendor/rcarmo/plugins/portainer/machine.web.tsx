import { Button, Field, Input, Stack, Text } from "@earendil-works/elanor-react";
import type { Static } from "@earendil-works/pi-roam/v1";
import {
	CheckRow,
	ErrorLine,
	type MakeProps,
	type MakeState,
	RowNote,
	useAction,
	useHeld,
	useMakeState,
	useMessages,
	useThings,
} from "@earendil-works/pi-roam/v1/web";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { TargetPicker } from "../../shared/target-picker/target-picker.tsx";
import { type EndpointId, EndpointKind } from "./contract.ts";
import { MachineDraft, type MachineMakeInput, type MachineReview } from "./machine-contract.ts";
import { messages } from "./messages.ts";

type InputValue = Static<typeof MachineMakeInput>;
const EMPTY_READ = [] as const;

export function ContainerMachineMake(props: MakeProps<InputValue>) {
	return <ReviewForm key={props.workspace} {...props} />;
}

function ReviewForm({ workspace, onState, blocked }: MakeProps<InputValue>) {
	const { t } = useMessages(messages);
	const hold = useHeld(MachineDraft, { workspace }, EMPTY_READ);
	const action = useAction();
	const candidates = useThings(workspace, { kind: EndpointKind });
	const choices =
		candidates.kind === "ready"
			? candidates.rows
					.filter((row) => !row.hidden && row.ticks.includes("edit"))
					.map((row) => ({ value: row.thing as EndpointId, label: row.name }))
			: [];
	const [source, setSource] = useState<EndpointId | null>(null);
	const [environment, setEnvironment] = useState("");
	const [container, setContainer] = useState("");
	const [verifiedHttp1, confirmHttp1] = useState(false);
	const [review, setReview] = useState<Static<typeof MachineReview>>();
	const latest = useRef(0);
	const id = container.trim();
	const from = choices.find((row) => row.value === source)?.value;
	const host = Number(environment);
	const valid =
		verifiedHttp1 &&
		from !== undefined &&
		/^[1-9][0-9]{0,9}$/.test(environment) &&
		Number.isInteger(host) &&
		host <= 2147483647 &&
		/^[a-f0-9]{64}$/.test(id);
	const busy = blocked || action.pending;
	const name = valid ? t("machineName", id.slice(0, 12)) : "";
	const changed =
		<T,>(next: (value: T) => void, backendChanged = false) =>
		(value: T) => {
			latest.current++;
			setReview(undefined);
			if (backendChanged) confirmHttp1(false);
			next(value);
		};
	// Returning to Edit after a refused or retiring hold is a fresh review, including for a reply in flight.
	useLayoutEffect(() => {
		if (source === null || (from !== undefined && hold.kind === "ready")) return;
		latest.current++;
		confirmHttp1(false);
		setReview(undefined);
	}, [source, from, hold.kind]);
	useEffect(() => {
		if (!review) return;
		const expires = setTimeout(() => setReview(undefined), 120000);
		return () => clearTimeout(expires);
	}, [review]);

	useMakeState(onState, (): MakeState<InputValue> => {
		if (hold.kind === "loading" || candidates.kind === "loading" || action.pending) return { kind: "waiting", name };
		if (!choices.length) return { kind: "missing", name, line: t("machineSourceMissing") };
		if (!review || !valid || hold.kind !== "ready") return { kind: "missing", name, line: t("machineReviewFirst") };
		return { kind: "ready", name, input: { review: review.review } };
	}, [hold.kind, candidates.kind, choices.length, action.pending, name, review, valid, t]);

	const requestReview = () => {
		if (busy || !valid || !from || hold.kind !== "ready") return;
		const request = ++latest.current;
		setReview(undefined);
		void action.run(async (ctx) => {
			const checked = await hold.held.plain.review(
				{ source: from, environment: host, container: id, verifiedHttp1: true },
				ctx,
			);
			if (request === latest.current) setReview(checked);
		});
	};

	return (
		<Stack gap="medium">
			<RowNote>{t("machineMakeLead")}</RowNote>
			<RowNote>{t("machineTransportLead")}</RowNote>
			{choices.length > 0 && (
				<fieldset disabled={busy} style={{ border: 0, margin: 0, minInlineSize: 0, padding: 0 }}>
					<TargetPicker
						items={choices}
						label={t("machineSource")}
						placeholder={t("machineSource")}
						onChange={changed(setSource, true)}
						value={from ?? null}
					/>
				</fieldset>
			)}
			<Field.Root disabled={busy}>
				<Field.Label>{t("machineEnvironment")}</Field.Label>
				<Input inputMode="numeric" value={environment} onValueChange={changed(setEnvironment, true)} />
			</Field.Root>
			<Field.Root disabled={busy}>
				<Field.Label>{t("machineContainer")}</Field.Label>
				<Input autoComplete="off" value={container} onValueChange={changed(setContainer)} />
			</Field.Root>
			<CheckRow
				checked={verifiedHttp1}
				disabled={busy}
				label={t("machineConfirmHttp1")}
				onChange={changed(confirmHttp1)}
			/>
			<Button
				type="button"
				disabled={busy || !valid || hold.kind !== "ready"}
				pending={action.pending}
				onClick={requestReview}
			>
				{t("machineReview")}
			</Button>
			<ErrorLine text={action.error ?? (hold.kind === "failed" ? hold.error : undefined)} />
			{review && valid && (
				<Stack gap="small" role="status" style={{ overflowWrap: "anywhere" }}>
					<Text>{t("machineReviewed", review.user, review.workload)}</Text>
					<Text>{t("machineReviewedEngine", review.instance, review.engine)}</Text>
					<Text>{t("machineReviewedImage", review.image)}</Text>
					<RowNote>{t("machineReviewedWarning")}</RowNote>
				</Stack>
			)}
		</Stack>
	);
}
