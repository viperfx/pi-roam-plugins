import "@xterm/xterm/css/xterm.css";
import { Button, SegmentedControl, Stack } from "@earendil-works/elanor-react";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/pi-roam/v1";
import { type Access, ErrorLine, RowNote, useAction, useMessages } from "@earendil-works/pi-roam/v1/web";
import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import { useCallback, useEffect, useRef, useState } from "react";
import { type ClusterKind, type GuestConsoleSerial, type GuestMachineSelection, messages } from "./contract.ts";
import styles from "./proxmox.module.css";

type Edit = Access<typeof ClusterKind.contract, "edit">;
type Attempt = { controller: AbortController; id?: string };

function ConsoleTerminal({ access, id, label, ended }: { access: Edit; id: string; label: string; ended: () => void }) {
	const host = useRef<HTMLElement>(null);
	useEffect(() => {
		const element = host.current;
		if (!element) return;
		const life = new AbortController();
		const ctx = withAbortSignal(life.signal, BACKGROUND_CONTEXT);
		const encoder = new TextEncoder();
		let term: Terminal | undefined;
		let observer: ResizeObserver | undefined;
		let theme: MutationObserver | undefined;
		let timer: ReturnType<typeof setTimeout> | undefined;
		let frame = 0;
		let queued = 0;
		let writes = Promise.resolve();
		const scheme = matchMedia("(prefers-color-scheme: dark)");
		const updateTheme = () => {
			if (!term) return;
			const style = getComputedStyle(element);
			term.options.theme = { foreground: style.color, background: style.backgroundColor, cursor: style.color };
		};
		const fail = () => {
			if (!life.signal.aborted) ended();
		};
		const enqueue = (fn: () => Promise<unknown>) => {
			writes = writes
				.then(async () => {
					if (!life.signal.aborted) await fn();
				})
				.catch(fail);
		};
		void Promise.resolve()
			.then(() => {
				if (life.signal.aborted) return;
				const terminal = new Terminal({ scrollback: 1000, screenReaderMode: true, fontSize: 13 });
				term = terminal;
				const fit = new FitAddon();
				terminal.loadAddon(fit);
				updateTheme();
				terminal.open(element);
				terminal.textarea?.setAttribute("aria-label", label);
				terminal.onData((data) => {
					const bytes = encoder.encode(data);
					if (queued + bytes.length > 64 * 1024) return fail();
					queued += bytes.length;
					enqueue(async () => {
						try {
							for (let offset = 0; offset < bytes.length; offset += 8_192) {
								life.signal.throwIfAborted();
								await access.inputGuestConsole(
									{ console: id, input: btoa(String.fromCharCode(...bytes.subarray(offset, offset + 8_192))) },
									ctx,
								);
							}
						} finally {
							queued -= bytes.length;
						}
					});
				});
				terminal.onResize(({ cols, rows }) => {
					if (cols >= 2 && cols <= 500 && rows >= 2 && rows <= 300)
						enqueue(() => access.resizeGuestConsole({ console: id, cols, rows }, ctx));
				});
				observer = new ResizeObserver(() => {
					cancelAnimationFrame(frame);
					frame = requestAnimationFrame(() => {
						if (!life.signal.aborted) fit.fit();
					});
				});
				observer.observe(element);
				theme = new MutationObserver(updateTheme);
				theme.observe(document.documentElement, { attributes: true });
				theme.observe(document.body, { attributes: true });
				scheme.addEventListener("change", updateTheme);
				fit.fit();
				terminal.focus();
				const read = async () => {
					const reply = await access.readGuestConsole({ console: id }, ctx);
					if (life.signal.aborted) return;
					if (reply.closed) return fail();
					if (reply.output)
						await new Promise<void>((resolve) =>
							terminal.write(
								Uint8Array.from(atob(reply.output), (c) => c.charCodeAt(0)),
								resolve,
							),
						);
					if (!life.signal.aborted)
						timer = setTimeout(
							() => {
								void read().catch(fail);
							},
							reply.output ? 25 : 150,
						);
				};
				void read().catch(fail);
			})
			.catch(fail);
		return () => {
			life.abort();
			clearTimeout(timer);
			cancelAnimationFrame(frame);
			observer?.disconnect();
			theme?.disconnect();
			scheme.removeEventListener("change", updateTheme);
			term?.dispose();
		};
	}, [access, id, label, ended]);
	return <section ref={host} className={styles.guestConsoleTerminal} aria-label={label} />;
}

export function GuestConsole({
	access,
	guest,
	sourceRevision,
	busy,
}: {
	access: Edit;
	guest: GuestMachineSelection;
	sourceRevision: string | null;
	busy: boolean;
}) {
	const { t } = useMessages(messages);
	const action = useAction(access);
	const [id, setId] = useState<string>();
	const [error, setError] = useState<string>();
	const [serial, setSerial] = useState<GuestConsoleSerial>("serial0");
	const live = useRef<Attempt | null>(null);
	const connect = useRef<HTMLButtonElement>(null);
	const container = useRef<HTMLDivElement>(null);
	const close = useCallback(() => {
		const current = live.current;
		live.current = null;
		current?.controller.abort();
		if (current?.id)
			void access.closeGuestConsole({ console: current.id }, BACKGROUND_CONTEXT).catch(() => undefined);
	}, [access]);
	useEffect(() => close, [close]);
	const disconnect = useCallback(() => {
		const focused = container.current?.contains(document.activeElement);
		close();
		setId(undefined);
		if (focused)
			requestAnimationFrame(() => {
				if (document.activeElement === document.body || container.current?.contains(document.activeElement))
					connect.current?.focus();
			});
	}, [close]);
	return (
		<Stack gap="small" data-proxmox-guest-console="" ref={container}>
			<RowNote>{t(guest.type === "lxc" ? "guestConsoleRootWarning" : "guestConsoleSerialNote")}</RowNote>
			{guest.type === "qemu" && !id && (
				<SegmentedControl.Root<GuestConsoleSerial>
					density="compact"
					aria-label={t("guestConsoleSerial")}
					value={[serial]}
					disabled={action.pending}
					onValueChange={([next]) => {
						if (next) setSerial(next);
					}}
				>
					{(["serial0", "serial1", "serial2", "serial3"] as const).map((value) => (
						<SegmentedControl.Item value={value} key={value}>
							{value}
						</SegmentedControl.Item>
					))}
				</SegmentedControl.Root>
			)}
			<div>
				{id ? (
					<Button density="compact" hierarchy="secondary" onClick={disconnect}>
						{t("guestConsoleDisconnect")}
					</Button>
				) : (
					<Button
						ref={connect}
						density="compact"
						hierarchy="secondary"
						pending={action.pending}
						disabled={busy}
						focusableWhenDisabled
						onClick={() => {
							if (busy || live.current || action.pending) return;
							setError(undefined);
							const attempt: Attempt = { controller: new AbortController() };
							live.current = attempt;
							void action
								.run((ctx) =>
									access.openGuestConsole(
										{ guest, sourceRevision, serial, acceptLxcRoot: guest.type === "lxc" },
										withAbortSignal(attempt.controller.signal, ctx),
									),
								)
								.then((opened) => {
									if (live.current !== attempt) {
										if (opened.kind === "done")
											void access
												.closeGuestConsole({ console: opened.value }, BACKGROUND_CONTEXT)
												.catch(() => undefined);
										return;
									}
									if (opened.kind === "done") {
										attempt.id = opened.value;
										setId(opened.value);
									} else {
										live.current = null;
										if (opened.kind === "failed") setError(opened.error);
									}
								});
						}}
					>
						{t(guest.type === "lxc" ? "guestConsoleOpenLxc" : "guestConsoleOpenSerial")}
					</Button>
				)}
			</div>
			<ErrorLine text={error} />
			{id && <ConsoleTerminal access={access} id={id} label={t("guestConsoleTerminal")} ended={disconnect} />}
		</Stack>
	);
}
