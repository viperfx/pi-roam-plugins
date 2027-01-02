// A small native-controlled view of `createGuidedNavigation`: what was offered, by whom, and the buttons that act on it.
//
// New for this catalogue. It stands in for the toasts of Kurowire's grid/toasts.tsx, which are not copied.

import { Button } from "@earendil-works/elanor-react";
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import styles from "./guide-bar.module.css";
import { type GuideLabels, sentence } from "./guide-text.ts";
import {
	createGuidedNavigation,
	type GuidedNavigation,
	type GuidedNavigationOptions,
	type GuideHost,
	type GuideState,
} from "./guided.ts";

/** What the view calls: the controller's methods, so a caller may wrap them (for instance to add a telemetry event). */
export type GuideActions = Pick<GuidedNavigation<unknown>, "show" | "dismiss" | "follow" | "stopFollowing" | "back">;

/**
 * One controller for the life of the component. `host` is read at call time, so it may close over the latest props. It ends
 * with the component: pending resolutions are aborted and nothing is retained.
 */
export function useGuidedNavigation<A, R = A, M = unknown>(
	host: GuideHost<A, R, M>,
	options?: GuidedNavigationOptions,
): { readonly navigation: GuidedNavigation<A>; readonly state: GuideState<A> } {
	const latest = useRef(host);
	latest.current = host;
	const make = () =>
		createGuidedNavigation<A, R, M>(
			{
				scope: () => latest.current.scope(),
				revision: () => latest.current.revision?.(),
				resolve: (anchor, signal) => latest.current.resolve(anchor, signal),
				capture: () => latest.current.capture(),
				reveal: (target, how) => latest.current.reveal(target, how),
				restore: (memory) => latest.current.restore(memory),
				isEditing: () => latest.current.isEditing?.() ?? false,
				now: () => latest.current.now?.() ?? Date.now(),
				keyOf: (anchor) => latest.current.keyOf?.(anchor) ?? JSON.stringify(anchor),
			},
			options,
		);
	const [navigation, setNavigation] = useState(make);
	// biome-ignore lint/correctness/useExhaustiveDependencies: `make` reads the latest host through a ref.
	useEffect(() => {
		// A controller disposed by the previous effect cleanup (strict mode, or a remount) is replaced, never resumed.
		if (navigation.isDisposed()) {
			setNavigation(make());
			return;
		}
		return () => navigation.dispose();
	}, [navigation]);
	const state = useSyncExternalStore(navigation.subscribe, navigation.getState, navigation.getState);
	return { navigation, state };
}

/**
 * Offer, Follow and Back for one view. Nothing here moves the view without a press, and a remote update never moves focus. After a press, if focus was lost with the button, it goes to Back or Stop following, else to the bar itself. The status
 * line is a live region that stays in the page, so a screen reader hears a change.
 */
export function GuideBar<A>({
	state,
	actions,
	labels,
}: {
	readonly state: GuideState<A>;
	readonly actions: GuideActions;
	readonly labels: GuideLabels;
}) {
	const { offer, following, back } = state;
	const text = sentence(state, labels);
	const bar = useRef<HTMLElement>(null);
	/** Set by a press inside the bar only: an update from a remote guide never moves focus. */
	const pressed = useRef<HTMLElement | null>(null);
	const press = (action: () => unknown) => () => {
		const active = bar.current?.ownerDocument.activeElement;
		pressed.current = active instanceof HTMLElement && bar.current?.contains(active) ? active : null;
		void action();
	};
	// biome-ignore lint/correctness/useExhaustiveDependencies: it runs after each state change, and only a press arms it.
	useLayoutEffect(() => {
		const button = pressed.current;
		if (!button) return;
		pressed.current = null;
		const root = bar.current;
		const active = root?.ownerDocument.activeElement;
		// The pressed button left with its offer: focus goes to Back or Stop, else to the bar, never to the page body.
		if (root !== null && !root.contains(button) && (!active || active === root.ownerDocument.body)) {
			const next = root.querySelector<HTMLElement>("[data-guide-back], [data-guide-stop]") ?? root;
			next.focus({ preventScroll: true });
		}
	}, [state]);
	const by = offer?.guide.by;
	return (
		<section
			aria-label={labels.region}
			className={styles.bar}
			data-guide-bar=""
			data-empty={text === "" ? "" : undefined}
			ref={bar}
			tabIndex={-1}
		>
			<output className={styles.text} data-guide-text="">
				{text}
			</output>
			<div className={styles.actions}>
				{offer === undefined ? null : (
					<>
						<Button
							data-guide-show=""
							density="compact"
							hierarchy="primary"
							onClick={press(actions.show)}
							type="button"
						>
							{labels.show}
						</Button>
						{by === undefined || following?.key === by.key ? null : (
							<Button
								data-guide-follow=""
								density="compact"
								hierarchy="secondary"
								onClick={press(() => actions.follow(by))}
								type="button"
							>
								{labels.follow(by)}
							</Button>
						)}
						<Button
							data-guide-dismiss=""
							density="compact"
							hierarchy="tertiary"
							onClick={press(actions.dismiss)}
							type="button"
						>
							{labels.dismiss}
						</Button>
					</>
				)}
				{following === undefined ? null : (
					<Button
						data-guide-stop=""
						density="compact"
						hierarchy="secondary"
						onClick={press(actions.stopFollowing)}
						type="button"
					>
						{labels.stopFollowing}
					</Button>
				)}
				{back === undefined ? null : (
					<Button
						data-guide-back=""
						density="compact"
						hierarchy="secondary"
						onClick={press(actions.back)}
						type="button"
					>
						{labels.back}
					</Button>
				)}
			</div>
		</section>
	);
}

export type { GuideLabels };
