// Use native Thing Settings for privacy guidance and live linked records.
import { Button, CopyButton, Field, Input, Stack } from "@earendil-works/elanor-react";
import { defineFacet, type JsonValue, type Static, Translations } from "@earendil-works/pi-roam/v1";
import {
	ErrorLine,
	type MakeProps,
	NotAvailable,
	RowList,
	RowNote,
	type ThingSettingsProps,
	thingPage,
	useAction,
	useMakeState,
	useMessages,
	ValueRow,
} from "@earendil-works/pi-roam/v1/web";
import { useState } from "react";
import { LoadingStatus } from "../../shared/loading-status/loading-status.tsx";
import { type ArchiveId, ArchiveKind, ArchiveView, ContactKind, OrgKindThing, type PinInput } from "./contract.ts";
import { CrmIcon } from "./icon.tsx";
import { messages } from "./messages.ts";
import { ArchiveNavigator, CrmEmpty, RecordValue } from "./navigator.tsx";
import styles from "./web.module.css";

const READ = [] as const;
const LINK_READ = ["archiveReadable"] as const;

function ArchiveSettings({ held, thing }: ThingSettingsProps<typeof ArchiveKind, typeof READ>) {
	const { t } = useMessages(messages);
	return (
		<Stack gap="small" align="stretch">
			<RowNote>{t("archiveNote")}</RowNote>
			{held.can.read && (
				<RowList>
					<ValueRow
						label={t("archiveId")}
						control={
							<Stack gap="small" align="start">
								<span className={styles.selectable} data-selectable="">
									{thing}
								</span>
								<CopyButton value={thing} copiedLabel={t("archiveIdCopied")}>
									{t("copyArchiveId")}
								</CopyButton>
							</Stack>
						}
					/>
				</RowList>
			)}
			<RowNote>{t("operatorNote")}</RowNote>
		</Stack>
	);
}

function PinMake({ onState }: MakeProps<Static<typeof PinInput>>) {
	const { t } = useMessages(messages);
	const [archive, setArchive] = useState("");
	const [row, setRow] = useState("");
	const number = /^[0-9]+$/.test(row.trim()) ? Number(row) : NaN;
	useMakeState(
		onState,
		() =>
			!archive.trim() || !Number.isSafeInteger(number) || number < 1
				? { kind: "missing", line: t("missingTarget") }
				: // The Thing server verifies the typed ID against the archive kind and Read grant before making the link.
					{ kind: "ready", input: { archive: archive.trim() as ArchiveId, row: number } },
		[archive, number, t],
	);
	return (
		<Stack gap="small" align="stretch">
			<Field.Root>
				<Field.Label>{t("archiveId")}</Field.Label>
				<Input value={archive} onValueChange={setArchive} required />
			</Field.Root>
			<Field.Root>
				<Field.Label>{t("rowId")}</Field.Label>
				<Input value={row} onValueChange={setRow} inputMode="numeric" required />
			</Field.Root>
		</Stack>
	);
}

type RecordRead = NonNullable<ThingSettingsProps<typeof ContactKind, typeof LINK_READ>["held"]["can"]["read"]>;

function ContactSettings({ held, thing, workspace }: ThingSettingsProps<typeof ContactKind, typeof LINK_READ>) {
	return <RecordSettings key={`${workspace}:${thing}`} read={held.data.archiveReadable ? held.can.read : undefined} />;
}
function OrgSettings({ held, thing, workspace }: ThingSettingsProps<typeof OrgKindThing, typeof LINK_READ>) {
	return <RecordSettings key={`${workspace}:${thing}`} read={held.data.archiveReadable ? held.can.read : undefined} />;
}
function RecordSettings({ read }: { read?: RecordRead }) {
	const { t } = useMessages(messages);
	return (
		<Stack gap="small" align="stretch">
			<RowNote>{t("pinNote")}</RowNote>
			{read ? (
				<RecordSnapshot read={read} />
			) : (
				<>
					<NotAvailable />
					<RowNote>{t("recordUnavailable")}</RowNote>
				</>
			)}
		</Stack>
	);
}

// A separate mount per Thing and readable visit: a pending read cannot repopulate a revoked or switched view.
function RecordSnapshot({ read }: { read: RecordRead }) {
	const { t } = useMessages(messages);
	const action = useAction(read);
	const [value, setValue] = useState<JsonValue>();
	async function refresh() {
		const answer = await action.run((ctx) => read.record({}, ctx));
		if (answer.kind === "done") setValue(answer.value.data);
		if (answer.kind === "failed") setValue(undefined);
	}
	return (
		<>
			<Button data-crm-read-record="" pending={action.pending} onClick={() => void refresh()}>
				{value === undefined ? t("openRecord") : t("refresh")}
			</Button>
			<LoadingStatus label={action.pending ? t("loadingRecord") : undefined} />
			<ErrorLine text={action.error ? t("recordReadFailed") : undefined} />
			<output className={styles.announcement}>
				{!action.pending && !action.error && value !== undefined
					? t(value === null ? "noRecord" : "recordLoaded")
					: ""}
			</output>
			{!action.pending &&
				!action.error &&
				(value === undefined ? (
					<RowNote>{t("recordPrompt")}</RowNote>
				) : value === null ? (
					<CrmEmpty text={t("noRecord")} />
				) : (
					<RecordValue value={value} />
				))}
		</>
	);
}

export default defineFacet((_host, self) => {
	self.contribute(Translations, messages.translations);
	thingPage(self, ArchiveKind, {
		title: messages.message("archive"),
		icon: CrmIcon,
		views: [
			{
				id: ArchiveView,
				title: messages.message("navigator"),
				area: "main",
				component: ArchiveNavigator,
				read: READ,
			},
		],
		configuration: true,
		settings: { component: ArchiveSettings, read: READ },
	});
	thingPage(self, ContactKind, {
		title: messages.message("contact"),
		icon: CrmIcon,
		views: [],
		make: { component: PinMake },
		settings: { component: ContactSettings, read: LINK_READ },
	});
	thingPage(self, OrgKindThing, {
		title: messages.message("org"),
		icon: CrmIcon,
		views: [],
		make: { component: PinMake },
		settings: { component: OrgSettings, read: LINK_READ },
	});
});
