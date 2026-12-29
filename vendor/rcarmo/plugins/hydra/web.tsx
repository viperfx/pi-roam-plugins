import { Button, CopyButton, Link, Stack, Text } from "@earendil-works/elanor-react";
import { defineFacet, Translations } from "@earendil-works/pi-roam/v1";
import {
	CheckRow,
	ConfirmPopover,
	ErrorLine,
	InputRow,
	PickRow,
	RowHeading,
	RowList,
	RowNote,
	requestForm,
	type ThingSettingsProps,
	thingPage,
	useAction,
	useMe,
	useMessages,
} from "@earendil-works/pi-roam/v1/web";
import { MachineSettingsExtras } from "@earendil-works/pi-roam/v1/web/environments";
import { useEffect, useRef, useState } from "react";
import { Hydra } from "./contract.ts";
import { HydraIcon } from "./icon.tsx";
import { messages } from "./messages.ts";
import { contributeHydraPane } from "./pane-web.tsx";
import { ProvisionReview } from "./provision-contract.ts";
import { validOrigin } from "./relay.ts";
import { installerCommand, validExecutionUser } from "./setup.ts";

const RELEASES = "https://github.com/rcarmo/pi-roam-plugins/releases";

function Status({ held }: ThingSettingsProps<typeof Hydra, readonly ["linkPath"]>) {
	const { t } = useMessages(messages);
	return <Text>{t(held.data.linkPath)}</Text>;
}
type SetupProps = ThingSettingsProps<typeof Hydra, readonly ["paired", "setupMode", "linkPath", "pairingRevision"]>;

function Settings({ thing, held, workspace, readOnly }: SetupProps) {
	const { t } = useMessages(messages);
	const me = useMe();
	const pair = !readOnly && me?.kind === "person" && me.owner ? held.can.pair : undefined;
	const { paired, setupMode: mode, pairingRevision: revision, linkPath } = held.data;
	return (
		<>
			<div>
				<RowHeading>{t("linkStatus")}</RowHeading>
				<RowNote>
					<output aria-label={t("linkStatus")}>{t(linkPath)}</output>
				</RowNote>
			</div>
			{!paired && pair && mode && linkPath === "unpaired" ? (
				<Pairing key={`${thing}:${mode}`} mode={mode} pair={pair} />
			) : null}
			{paired && pair && revision ? (
				<ConfirmPopover
					key={revision}
					trigger={
						<Button hierarchy="secondary" semantic="negative">
							{t("revoke")}
						</Button>
					}
					title={t("revokeQuestion")}
					text={t("revokeNote")}
					act={t("revoke")}
					onConfirm={async (ctx) => {
						await pair.revoke(revision, ctx);
					}}
				/>
			) : null}
			<MachineSettingsExtras machine={thing} workspace={workspace} readOnly={readOnly} />
		</>
	);
}

// Setup choices belong to this invitation, not to the person's other machines.
function Pairing({ mode, pair }: { mode: string; pair: NonNullable<SetupProps["held"]["can"]["pair"]> }) {
	const { t } = useMessages(messages);
	const action = useAction(pair);
	const canDiscover = mode === "auto" || mode === "private-auto";
	const [discover, setDiscover] = useState(canDiscover);
	const [choice, choose] = useState<"default" | "custom">("default");
	const [relay, setRelay] = useState("");
	const selected = choice === "custom" ? relay.trim() : "";
	const invalidRelay = choice === "custom" && (!selected.startsWith("https://") || !validOrigin(selected));
	const [method, setMethod] = useState<"automatic" | "manual">("automatic");
	const [executionUser, setExecutionUser] = useState("");
	const invalidAccount = !validExecutionUser(executionUser);
	const manual = method === "manual";
	const copy = useRef<HTMLButtonElement>(null);
	const moveFocus = useRef(false);
	const [secret, setSecret] = useState<string>();
	useEffect(() => {
		if (!secret) return;
		if (moveFocus.current) {
			copy.current?.focus();
			moveFocus.current = false;
		}
		const timer = setTimeout(() => setSecret(undefined), 600000);
		return () => clearTimeout(timer);
	}, [secret]);
	if (mode === "unavailable") return <RowNote>{t("unconfigured")}</RowNote>;
	const inherited = mode.startsWith("private") ? t("parentRelay") : t("publicRelay");
	return (
		<Stack gap="small">
			{mode !== "direct" && !secret ? (
				<div>
					<RowHeading>{t("connection")}</RowHeading>
					<RowList>
						<PickRow<"default" | "custom">
							label={t("relayLabel")}
							value={choice}
							options={[
								{ value: "default", label: inherited },
								{ value: "custom", label: t("customRelay") },
							]}
							onPick={action.pending ? undefined : choose}
						/>
						{choice === "custom" ? (
							<InputRow
								label={t("relayUrl")}
								value={relay}
								onChange={(v) => {
									if (!action.pending) setRelay(v);
								}}
								placeholder={t("origin")}
							/>
						) : null}
						<CheckRow
							label={t("rendezvous")}
							description={canDiscover ? t("discoveryNote") : t("noDiscovery")}
							checked={discover}
							onChange={canDiscover ? setDiscover : undefined}
							disabled={action.pending || !canDiscover}
						/>
					</RowList>
					{choice === "custom" ? <RowNote>{t("customHint")}</RowNote> : null}
					{invalidRelay && selected ? <ErrorLine text={t("invalidOrigin")} /> : null}
				</div>
			) : null}
			{!secret ? (
				<div>
					<RowHeading>{t("installation")}</RowHeading>
					<RowList>
						<PickRow<"automatic" | "manual">
							label={t("installationMethod")}
							value={method}
							options={[
								{ value: "automatic", label: t("automatic") },
								{ value: "manual", label: t("manual") },
							]}
							presentation="dropdown"
							pending={action.pending}
							onPick={setMethod}
						/>
						<InputRow
							label={t("executionUser")}
							value={executionUser}
							onChange={(user) => {
								if (!action.pending) setExecutionUser(user);
							}}
						/>
					</RowList>
					<RowNote>{t("accountNote")}</RowNote>
					{invalidAccount ? <ErrorLine text={t("invalidAccount")} /> : null}
				</div>
			) : null}
			{manual ? (
				<>
					<RowNote>
						{t("manualInstructions")}{" "}
						<Link href={RELEASES} target="_blank" rel="noreferrer" variant="inherit">
							{t("releaseDownloads")}
						</Link>
					</RowNote>
					{invalidAccount ? null : (
						<>
							<RowNote>
								<code>{installerCommand(executionUser)}</code>
							</RowNote>
							<RowNote>{t("manualPrompt")}</RowNote>
						</>
					)}
				</>
			) : (
				<RowNote>{t("instructions")}</RowNote>
			)}
			<RowNote>{t("grantNote")}</RowNote>
			{secret ? (
				<CopyButton ref={copy} copiedLabel={t("copied")} value={() => secret}>
					{t(manual ? "copyRecord" : "copy")}
				</CopyButton>
			) : (
				<Button
					disabled={invalidRelay || invalidAccount}
					pending={action.pending}
					onClick={(event) => {
						const trigger = event.currentTarget;
						void action.run(async (ctx) => {
							const options = { mode, rendezvous: discover, relay: selected, executionUser };
							const value = manual ? await pair.inviteRecord(options, ctx) : await pair.inviteWith(options, ctx);
							moveFocus.current = document.activeElement === trigger;
							setSecret(value);
						});
					}}
				>
					{t(manual ? "issueRecord" : "issue")}
				</Button>
			)}
			<ErrorLine text={action.error} />
		</Stack>
	);
}
export default defineFacet((host, self) => {
	contributeHydraPane(host, self);
	requestForm(self, ProvisionReview);
	thingPage(self, Hydra, {
		title: messages.message("title"),
		icon: HydraIcon,
		views: [],
		configuration: true,
		status: { component: Status, read: ["linkPath"] as const },
		settings: { component: Settings, read: ["paired", "setupMode", "linkPath", "pairingRevision"] as const },
	});
	self.contribute(Translations, messages.translations);
});
