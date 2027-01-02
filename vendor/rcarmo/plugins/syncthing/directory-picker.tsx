import { Button, Stack } from "@earendil-works/elanor-react";
import { ErrorLine, Popover, RowNote, useAction, useMessages, usePopup } from "@earendil-works/pi-roam/v1/web";
import { useEffect, useRef, useState } from "react";
import { LoadingStatus } from "../../shared/loading-status/loading-status.tsx";
import type { Client } from "./forms.tsx";
import { messages } from "./messages.ts";
import styles from "./pane.module.css";

// A daemon directory lives on this Pi even in a remote session. Browse within
// the server's sync root, never through the session's workspace file finder.
export function DirectoryPicker({
	client,
	disabled,
	pick,
}: {
	client: Client;
	disabled: boolean;
	pick: (path: string) => void;
}) {
	const { t } = useMessages(messages);
	const popup = usePopup();
	return (
		<Popover.Root popup={popup}>
			<Popover.Trigger render={<Button type="button" hierarchy="secondary" disabled={disabled} />}>
				{t("browse")}
			</Popover.Trigger>
			<Popover.Portal>
				<Popover.Positioner align="start" sideOffset={6}>
					<Popover.Popup className={styles.identityPopup}>
						<Popover.Title>{t("chooseDirectory")}</Popover.Title>
						{popup.open && (
							<DirectoryContents
								client={client}
								disabled={disabled}
								pick={(path) => {
									pick(path);
									popup.onOpenChange(false);
								}}
							/>
						)}
					</Popover.Popup>
				</Popover.Positioner>
			</Popover.Portal>
		</Popover.Root>
	);
}

function DirectoryContents({
	client,
	disabled,
	pick,
}: {
	client: Client;
	disabled: boolean;
	pick: (path: string) => void;
}) {
	const { t } = useMessages(messages);
	const { run, pending, error } = useAction();
	const [listing, list] = useState<{
		path: string;
		absolute: string;
		directories: readonly string[];
		truncated?: boolean;
	}>();
	const place = useRef<HTMLParagraphElement>(null);
	const visited = useRef(false);
	const started = useRef(false);
	const browse = (path: string) => void run(async (ctx) => list({ path, ...(await client.browse({ path }, ctx)) }));
	useEffect(() => {
		if (started.current) return;
		started.current = true;
		void run(async (ctx) => list({ path: "", ...(await client.browse({ path: "" }, ctx)) }));
	}, [client, run]);
	useEffect(() => {
		if (listing && visited.current) place.current?.focus();
		if (listing) visited.current = true;
	}, [listing]);
	if (!listing && !error) return <LoadingStatus label={t("loadingDirectories")} />;
	const waiting = pending || disabled;
	return (
		<Stack gap="small">
			<ErrorLine text={error} />
			{!listing ? (
				<Button type="button" pending={pending} disabled={waiting} onClick={() => browse("")}>
					{t("retry")}
				</Button>
			) : (
				<>
					<p ref={place} tabIndex={-1} className={styles.code}>
						{listing.absolute}
					</p>
					<RowNote>{t("directoryHelp")}</RowNote>
					{listing.path && (
						<Button
							type="button"
							hierarchy="tertiary"
							disabled={waiting}
							onClick={() => browse(listing.path.split("/").slice(0, -1).join("/"))}
						>
							{t("up")}
						</Button>
					)}
					<div className={styles.directory} aria-busy={pending}>
						<Stack gap="small">
							{!listing.directories.length && <RowNote>{t("empty")}</RowNote>}
							{listing.truncated && <RowNote>{t("moreDirectories")}</RowNote>}
							{listing.directories.map((name) => (
								<Button
									type="button"
									hierarchy="tertiary"
									key={name}
									disabled={waiting}
									onClick={() => browse([listing.path, name].filter(Boolean).join("/"))}
								>
									{name}/
								</Button>
							))}
						</Stack>
					</div>
					{pending && <LoadingStatus label={t("loadingDirectories")} />}
					<Button type="button" disabled={waiting || !listing.path} onClick={() => pick(listing.path)}>
						{t("useDirectory")}
					</Button>
				</>
			)}
		</Stack>
	);
}
