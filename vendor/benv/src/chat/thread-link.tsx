// A thread's name in the conversation: a press opens the thread in the Project panel, and pointing at it or reaching it
// with the keyboard shows how the thread stands. A finger can't point: its tap shows that first, with a button to open.
// Several threads named by one line have a card that lists them.
//
// The card is Elanor's popover without a focus of its own, opened and closed here: it must open on the keyboard's focus
// too, and never take the focus or the keys from the composer.

import { Button, Popover } from "@earendil-works/elanor-react";
import type { SessionId } from "@earendil-works/pi-roam/v1";
import type { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import { useMessages } from "@earendil-works/pi-roam/v1/web";
import { useSessionSide } from "@earendil-works/pi-roam/v1/web/transcript";
import { type MouseEvent, type ReactNode, useCallback, useEffect, useId, useRef, useState } from "react";
import { ThreadsPane } from "../../contract.web.ts";
import { messages } from "../../messages.ts";
import type { NamedThread } from "./thread-calls.ts";
import { ThreadCard } from "./thread-card.tsx";
import styles from "./thread-lines.module.css";
import { ThreadsCard } from "./threads-card.tsx";

/** How long the pointer rests on a name before its card opens, and is away from both before it closes. */
const OPEN_MS = 250;
const CLOSE_MS = 200;

/** How long a new card lets the pointer through: filling, it lies over the name for a moment before it finds its place. */
const SETTLE_MS = 500;

export function ThreadLink({
	session,
	conversation,
	label,
	className,
	children,
}: {
	readonly session: SessionId;
	/** None: not known (yet), so there is nothing to show or open. */
	readonly conversation: ConversationKey | undefined;
	/** Its whole name for a screen reader. */
	readonly label: string;
	readonly className: string | undefined;
	readonly children: ReactNode;
}) {
	const { t } = useMessages(messages);
	const open = useOpenThread();
	if (conversation === undefined) return <span className={className}>{children}</span>;
	return (
		<WithCard
			cardProps={{ "data-projects-thread-card": conversation }}
			className={className}
			data-projects-thread-link={conversation}
			label={label}
			onPress={(card) => {
				card.close();
				open?.(conversation);
			}}
			card={({ stays, close }) => (
				<>
					<ThreadCard conversation={conversation} session={session} />
					{stays && open !== undefined ? (
						<Button
							data-projects-open-thread=""
							density="compact"
							hierarchy="secondary"
							onClick={() => {
								close();
								open(conversation);
							}}
						>
							{t("openThread")}
						</Button>
					) : null}
				</>
			)}
		>
			{children}
		</WithCard>
	);
}

/**
 * Several threads as one line: its card lists them, each a press away. There is no one thread for a press on the line to
 * open, so it keeps the card open; from the keyboard it also goes to the first thread there.
 */
export function ThreadsLink({
	session,
	threads,
	label,
	className,
	children,
}: {
	readonly session: SessionId;
	readonly threads: readonly NamedThread[];
	readonly label: string;
	readonly className: string | undefined;
	readonly children: ReactNode;
}) {
	const { t } = useMessages(messages);
	const open = useOpenThread();
	return (
		<WithCard
			card={({ close }) => (
				<ThreadsCard
					onOpen={
						open === undefined
							? undefined
							: (conversation) => {
									close();
									open(conversation);
								}
					}
					session={session}
					threads={threads}
				/>
			)}
			cardClassName={styles.listCard}
			cardProps={{ "aria-label": t("threadCount", threads.length), "data-projects-threads-card": threads.length }}
			className={className}
			data-projects-threads-link={threads.length}
			hasList
			label={label}
			onPress={(card, byKey) => card.keep(byKey)}
		>
			{children}
		</WithCard>
	);
}

/** Opens a thread in the Project panel; none where the session shows without an area. */
function useOpenThread(): ((conversation: ConversationKey) => void) | undefined {
	const side = useSessionSide();
	return side && ((conversation) => side.open(ThreadsPane, { kind: "thread", conversation }));
}

type Card = {
	/** Whether it is open until closed, not only while it is pointed at. */
	readonly stays: boolean;
	readonly close: () => void;
	/** Keeps it open, with the keyboard's focus in it or not. */
	readonly keep: (focus: boolean) => void;
};

/** A button with a card over it, which pointing at the button or reaching it with the keyboard opens. */
function WithCard({
	label,
	className,
	cardClassName,
	cardProps,
	card,
	hasList = false,
	onPress,
	children,
	...marks
}: {
	readonly label: string;
	readonly className: string | undefined;
	readonly cardClassName?: string | undefined;
	readonly cardProps: Readonly<Record<string, string | number>>;
	readonly card: (card: Card) => ReactNode;
	/** The card holds things to press, not only words that describe the button. */
	readonly hasList?: boolean;
	/** A press that isn't a tap: a tap opens and closes the card. */
	readonly onPress: (card: Card, byKey: boolean) => void;
	readonly children: ReactNode;
	readonly [mark: `data-${string}`]: string | number;
}) {
	const id = useId();
	const trigger = useRef<HTMLButtonElement>(null);
	const popup = useRef<HTMLDivElement>(null);
	const [shown, setShown] = useState<"no" | "pointed" | "kept">("no");
	const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
	const soon = useCallback((to: "no" | "pointed", after: number) => {
		clearTimeout(timer.current);
		timer.current = setTimeout(() => setShown((now) => (now === "kept" ? now : to)), after);
	}, []);
	const now = (to: "no" | "pointed" | "kept") => {
		clearTimeout(timer.current);
		setShown(to);
	};
	useEffect(() => () => clearTimeout(timer.current), []);
	const [settled, setSettled] = useState(false);
	const isShown = shown !== "no";
	useEffect(() => {
		if (!isShown) return;
		const settling = setTimeout(() => setSettled(true), SETTLE_MS);
		return () => {
			clearTimeout(settling);
			setSettled(false);
		};
	}, [isShown]);
	const handle: Card = {
		stays: shown === "kept",
		close: () => now("no"),
		keep: (focus) => {
			now("kept");
			// A list that is still being read has nothing to focus: the keyboard stays on the line, and may press again.
			if (focus) requestAnimationFrame(() => popup.current?.querySelector("button")?.focus({ focusVisible: true }));
		},
	};
	const isMouse = (event: { readonly pointerType: string }) => event.pointerType !== "touch";
	return (
		<Popover.Root
			modal={false}
			onOpenChange={(next, details) => {
				// A press on the name is the name's own.
				const { target } = details.event;
				if (
					next ||
					(target instanceof Node && trigger.current?.contains(target) && details.reason !== "escape-key")
				)
					return;
				// Closed from within, the keyboard goes back to where it came from.
				if (details.reason === "escape-key" && popup.current?.contains(document.activeElement)) {
					trigger.current?.focus();
				}
				now("no");
			}}
			open={isShown}
		>
			<button
				{...marks}
				aria-describedby={isShown && !hasList ? id : undefined}
				aria-expanded={hasList ? isShown : undefined}
				aria-haspopup={hasList ? "dialog" : undefined}
				aria-label={label}
				className={className}
				onBlur={() => shown === "pointed" && now("no")}
				onClick={(event) => {
					if (isTap(event)) now(shown === "kept" ? "no" : "kept");
					else onPress(handle, event.detail === 0);
				}}
				onFocus={(event) => event.currentTarget.matches(":focus-visible") && now("pointed")}
				onPointerEnter={(event) => isMouse(event) && soon("pointed", OPEN_MS)}
				onPointerLeave={(event) => isMouse(event) && soon("no", CLOSE_MS)}
				ref={trigger}
				type="button"
			>
				{children}
			</button>
			<Popover.Portal>
				<Popover.Positioner
					align="start"
					anchor={trigger}
					className={settled || shown === "kept" ? undefined : styles.settling}
					collisionPadding={12}
					side="top"
					sideOffset={6}
				>
					<Popover.Popup
						{...cardProps}
						className={cardClassName ?? styles.card}
						id={id}
						finalFocus={false}
						initialFocus={false}
						onPointerEnter={(event) => isMouse(event) && soon("pointed", 0)}
						onPointerLeave={(event) => isMouse(event) && soon("no", CLOSE_MS)}
						ref={popup}
					>
						{card(handle)}
					</Popover.Popup>
				</Popover.Positioner>
			</Popover.Portal>
		</Popover.Root>
	);
}

/** Whether a press came without a way to point first: a finger's, or any on a screen without a pointer but a key's. */
function isTap({ nativeEvent, detail }: MouseEvent): boolean {
	const byFinger = (nativeEvent as PointerEvent).pointerType === "touch";
	return byFinger || (detail > 0 && !window.matchMedia("(hover: hover)").matches);
}
