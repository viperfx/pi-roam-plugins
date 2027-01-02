// Owner controls for the managed daemon and for agent access, in preferences, the pane's
// unavailable state and Inbox forms. Native Pi Roam rows and confirmation, Elanor buttons.

import { Button, Stack } from "@earendil-works/elanor-react";
import { withAbortSignal } from "@earendil-works/pi-roam/v1";
import {
	ConfirmPopover,
	ErrorLine,
	type Held,
	RowList,
	RowNote,
	useAction,
	useHeld,
	useMessages,
	ValueRow,
} from "@earendil-works/pi-roam/v1/web";
import { useCallback, useEffect, useRef, useState } from "react";
import { LoadingStatus } from "../../shared/loading-status/loading-status.tsx";
import { SyncOwner } from "./agents-contract.ts";
import { messages } from "./messages.ts";
import styles from "./pane.module.css";

const READ = [] as const;
type Owner = Held<typeof SyncOwner, typeof READ>["plain"];
type DaemonState = Awaited<ReturnType<Owner["daemon"]>>;
type Grants = Awaited<ReturnType<Owner["grants"]>>["grants"];
type Operations = Awaited<ReturnType<Owner["operations"]>>["operations"];

/** Hold the owner remote, or say why not. */
export function WithOwner({ children }: { children: (owner: Owner) => React.ReactNode }) {
	const hold = useHeld(SyncOwner, {}, READ);
	const { t } = useMessages(messages);
	if (hold.kind === "loading") return <LoadingStatus label={t("loading")} />;
	if (hold.kind === "unavailable") return <RowNote>{t("owner")}</RowNote>;
	if (hold.kind === "failed") return <ErrorLine text={hold.error} />;
	return <>{children(hold.held.plain)}</>;
}

/** The daemon's state with start, restart and stop. Stop and restart ask first. */
export function DaemonControls({ owner, onChange }: { owner: Owner; onChange?: () => void }) {
	const { t } = useMessages(messages);
	const [state, set] = useState<DaemonState>();
	const read = useAction();
	const act = useAction();
	const reading = useRef(false);
	// Reads stop with the component, so closing a view never waits on a poll.
	const life = useRef<AbortController | undefined>(undefined);
	const refresh = useCallback(async () => {
		const signal = life.current?.signal;
		if (reading.current || !signal || signal.aborted) return;
		reading.current = true;
		try {
			const result = await read.overlap((ctx) => owner.daemon({}, withAbortSignal(signal, ctx)));
			if (result.kind === "done" && !signal.aborted) set(result.value);
		} finally {
			reading.current = false;
		}
	}, [owner, read.overlap]);
	useEffect(() => {
		const controller = new AbortController();
		life.current = controller;
		void refresh();
		const timer = setInterval(() => {
			if (!document.hidden) void refresh();
		}, 5000);
		return () => {
			clearInterval(timer);
			controller.abort();
		};
	}, [refresh]);
	const start = async () => {
		const result = await act.run((ctx) => owner.control({ action: "start" }, ctx));
		if (result.kind === "done") set(result.value);
		onChange?.();
	};
	// The confirmation shows a refusal itself and stays open.
	// Stopping removes the Stop and Restart buttons; move the keyboard to Start instead.
	const startButton = useRef<HTMLButtonElement>(null);
	const focusStart = useRef(false);
	const confirmed = (action: "stop" | "restart") => async (ctx: Parameters<Owner["control"]>[1]) => {
		const next = await owner.control({ action }, ctx);
		focusStart.current = action === "stop";
		set(next);
		onChange?.();
	};
	useEffect(() => {
		if (focusStart.current && state && state.phase !== "running" && state.phase !== "starting") {
			focusStart.current = false;
			startButton.current?.focus();
		}
	}, [state]);
	if (!state) return read.error ? <ErrorLine text={read.error} /> : <LoadingStatus label={t("loading")} />;
	const since = new Date(state.since).toLocaleTimeString();
	return (
		<Stack gap="small">
			<RowList>
				<ValueRow label={t("daemonState")} value={t("daemonPhase", t(state.phase), since)} />
			</RowList>
			<div className={styles.bar}>
				{state.phase === "stopped" || state.phase === "unavailable" ? (
					<Button ref={startButton} pending={act.pending} disabled={act.pending} onClick={() => void start()}>
						{t(state.phase === "stopped" ? "startDaemon" : "retryDaemon")}
					</Button>
				) : (
					<>
						<ConfirmPopover
							act={t("restartDaemon")}
							title={t("restartTitle")}
							text={t("restartText")}
							onConfirm={confirmed("restart")}
							trigger={
								<Button hierarchy="secondary" disabled={act.pending}>
									{t("restartDaemon")}
								</Button>
							}
						/>
						<ConfirmPopover
							act={t("stopDaemon")}
							title={t("stopTitle")}
							text={t("stopText")}
							onConfirm={confirmed("stop")}
							trigger={
								<Button hierarchy="tertiary" disabled={act.pending}>
									{t("stopDaemon")}
								</Button>
							}
						/>
					</>
				)}
			</div>
			<ErrorLine text={act.error ?? read.error} />
		</Stack>
	);
}

/** Sessions whose agents may use Syncthing, with revoke, and their recent changes. */
export function AgentAccess({ owner }: { owner: Owner }) {
	const { t } = useMessages(messages);
	const [grants, setGrants] = useState<Grants>();
	const [operations, setOperations] = useState<Operations>([]);
	const read = useAction();
	const heading = useRef<HTMLHeadingElement>(null);
	const life = useRef<AbortController | undefined>(undefined);
	const refresh = useCallback(async () => {
		const signal = life.current?.signal;
		if (!signal || signal.aborted) return;
		const result = await read.overlap(async (ctx) => {
			const scoped = withAbortSignal(signal, ctx);
			const [g, o] = await Promise.all([owner.grants({}, scoped), owner.operations({}, scoped)]);
			return { grants: g.grants, operations: o.operations };
		});
		if (result.kind === "done" && !signal.aborted) {
			setGrants(result.value.grants);
			setOperations(result.value.operations);
		}
	}, [owner, read.overlap]);
	useEffect(() => {
		const controller = new AbortController();
		life.current = controller;
		void refresh();
		const timer = setInterval(() => {
			if (!document.hidden) void refresh();
		}, 15000);
		return () => {
			clearInterval(timer);
			controller.abort();
		};
	}, [refresh]);
	const nameOf = (row: { readonly name?: string | undefined }) => row.name ?? t("unknownSession");
	if (!grants) return read.error ? <ErrorLine text={read.error} /> : <LoadingStatus label={t("loading")} />;
	return (
		<Stack gap="small">
			<h3 ref={heading} tabIndex={-1} className={styles.heading}>
				{t("agentAccess")}
			</h3>
			<RowNote>{t("agentAccessNote")}</RowNote>
			{grants.length === 0 ? (
				<RowNote>{t("noGrants")}</RowNote>
			) : (
				<RowList>
					{grants.map((grant) => (
						<ValueRow
							key={grant.session}
							label={nameOf(grant)}
							value={
								<span className={styles.bar}>
									<span>{t("grantLine", t(grant.scope), new Date(grant.until).toLocaleString())}</span>
									<ConfirmPopover
										act={t("revoke")}
										title={t("revokeTitle", nameOf(grant))}
										text={t("revokeText")}
										onConfirm={async (ctx) => {
											await owner.revoke({ session: grant.session }, ctx);
											await refresh();
											// The row is gone; keep the keyboard in this section.
											heading.current?.focus();
										}}
										trigger={
											<Button hierarchy="tertiary" density="compact">
												{t("revoke")}
											</Button>
										}
									/>
								</span>
							}
						/>
					))}
				</RowList>
			)}
			<ErrorLine text={read.error} />
			{operations.length > 0 && (
				<>
					<h3 className={styles.heading}>{t("agentChanges")}</h3>
					<RowList>
						{operations.slice(0, 10).map((op) => (
							<ValueRow
								key={op.id}
								label={op.summary}
								value={t("operationLine", t(statusKey(op.status)), nameOf(op))}
							/>
						))}
					</RowList>
				</>
			)}
		</Stack>
	);
}

export function statusKey(status: Operations[number]["status"]) {
	return (
		{
			"awaiting approval": "opAwaiting",
			applying: "opApplying",
			applied: "opApplied",
			refused: "opRefused",
			stale: "opStale",
			failed: "opFailed",
		} as const
	)[status];
}
