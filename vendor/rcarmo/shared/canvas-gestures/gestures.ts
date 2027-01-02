// Adapted from Kurowire v0.16.1 grid/stage.ts, grid/pointer.ts and grid/gestures.ts; see ../kurowire-MIT.txt.
import type { Point } from "../viewport/geometry.ts";

export interface Navigation {
	panBy(dx: number, dy: number): void;
	zoomBy(factor: number, at: Point): void;
}
/** Optional feedback for a stationary press. Only a stationary release requests the menu. */
export interface TouchHold {
	claim(): boolean;
	lift(): void;
	drop(): void;
	menu(release: PointerEvent): void;
}
type TouchClaim = (() => boolean) | TouchHold;
export interface GestureOptions {
	camera: Navigation;
	/** Domain handlers have precedence: return false for nodes, tools, controls and nested scrollers. */
	accepts?(event: PointerEvent | WheelEvent): boolean;
	pointerAccepts?(event: PointerEvent): boolean;
	wheelAccepts?(event: WheelEvent): boolean;
	wheel?: "zoom" | "trackpad" | "grid";
	threshold?: number;
	/** Opt in to intercepting Ctrl-wheel, which may otherwise be browser zoom. */
	allowCtrlWheel?: boolean;
	/** Defer a possible item drag until the finger has held for 350 ms and moved over 8 px.
	 * Return a claim function or a TouchHold with feedback and a release menu. Recheck the target before claiming. */
	touchDrag?(event: PointerEvent): TouchClaim | undefined;
	/** Grid only. Disarm a separate domain drag on Escape and report whether it was active. */
	cancelDrag?(): boolean;
	onRelease?(velocity: Point): void;
	onStart?(): void;
	onEnd?(cancelled: boolean): void;
}
const protectedTarget = (target: EventTarget | null) =>
	target instanceof Element &&
	!!target.closest(
		'input,textarea,select,button,a,[contenteditable]:not([contenteditable="false"]),[data-canvas-gesture-ignore]',
	);
// Kurowire 0.17 grid/finger.ts and grid/stage.ts. Gesture ownership is local to this stage.
const HOLD_MS = 350,
	TOUCH_SLOP = 8,
	SWIPE_MS = 200;
function scrollOwner(path: EventTarget[], stage: HTMLElement, horizontal: boolean) {
	for (const el of path) {
		if (el === stage) break;
		if (typeof HTMLElement === "undefined" || !(el instanceof HTMLElement)) continue;
		const extra = horizontal ? el.scrollWidth - el.clientWidth : el.scrollHeight - el.clientHeight;
		if (extra <= 1) continue;
		const style = getComputedStyle(el);
		if (["scroll", "auto"].includes(horizontal ? style.overflowX : style.overflowY)) return el;
	}
	return undefined;
}
// A physical key belongs to a window, not the pane with focus. Keep a dismissed
// popup's claim even if its pane is removed before keyup.
const gridEscapes = new WeakMap<Window, ReturnType<typeof installGridEscape>>();
function installGridEscape(win: Window) {
	const stages = new Set<() => boolean>();
	let owner: "gesture" | "dismissal" | undefined;
	const disposeIfIdle = () => {
		if (stages.size || owner === "dismissal") return;
		win.removeEventListener("keydown", down, true);
		win.removeEventListener("keyup", up, true);
		win.removeEventListener("blur", release);
		gridEscapes.delete(win);
	};
	const release = () => {
		owner = undefined;
		disposeIfIdle();
	};
	const down = (event: KeyboardEvent) => {
		if (event.key !== "Escape") return;
		// A fresh press also recovers from a lost keyup. Never let a repeat run a second action.
		if (!event.repeat) owner = undefined;
		if (owner === undefined) {
			for (const disarm of stages) if (disarm()) owner = "gesture";
		}
		// Let composition handle its own key and let Pi see prevented events to clear pending chords.
		if (owner && !event.isComposing && event.keyCode !== 229) event.preventDefault();
		disposeIfIdle();
	};
	const up = (event: KeyboardEvent) => {
		if (event.key === "Escape" || event.code === "Escape") release();
	};
	win.addEventListener("keydown", down, true);
	win.addEventListener("keyup", up, true);
	win.addEventListener("blur", release);
	return {
		stages,
		disposeIfIdle,
		dismissed(event: KeyboardEvent) {
			owner = "dismissal";
			event.preventDefault();
		},
	};
}
function escapeKeys(win: Window) {
	const keys = gridEscapes.get(win) ?? installGridEscape(win);
	gridEscapes.set(win, keys);
	return keys;
}
function listenGridEscape(win: Window, cancel: () => boolean) {
	const keys = escapeKeys(win);
	keys.stages.add(cancel);
	return () => {
		keys.stages.delete(cancel);
		keys.disposeIfIdle();
	};
}

/** A popup has accepted this Escape. Keep its repeats out of every pane until release. */
export function holdDismissedEscape(win: Window, event: KeyboardEvent): void {
	if (event.key !== "Escape" || event.repeat || event.defaultPrevented || event.isComposing || event.keyCode === 229)
		return;
	escapeKeys(win).dismissed(event);
}

/** Attach only to the stage; dispose on unmount. The caller owns all document edits. */
export function attachGestures(element: HTMLElement, options: GestureOptions): () => void {
	const points = new Map<number, Point>();
	let started = false,
		disposed = false;
	const local = (x: number, y: number): Point => {
		const r = element.getBoundingClientRect();
		return { x: x - r.left, y: y - r.top };
	};
	let origin: Point | undefined;
	let contact: { at: number; path: EventTarget[]; claim: TouchClaim | undefined } | undefined;
	let touching = false;
	let dragging = false;
	let suppressMouse = false;
	let scrolling: HTMLElement | undefined;
	let swipe: { owner: EventTarget; time: number } | undefined;
	let sample: { x: number; y: number; at: number } | undefined;
	let velocity: Point | undefined;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let lifted: TouchHold | undefined;
	const drop = () => {
		clearTimeout(timer);
		timer = undefined;
		lifted?.drop();
		lifted = undefined;
	};
	const finish = (cancelled: boolean) => {
		drop();
		const had = started || (cancelled && dragging);
		started = false;
		touching = false;
		origin = undefined;
		sample = undefined;
		velocity = undefined;
		contact = undefined;
		dragging = false;
		scrolling = undefined;
		const ids = [...points.keys()];
		points.clear();
		for (const id of ids) {
			if (element.hasPointerCapture(id)) element.releasePointerCapture(id);
		}
		if (had) options.onEnd?.(cancelled);
	};
	const grid = options.wheel === "grid";
	// Kurowire 0.17.1 grid/pinch.ts: the first finger has to belong to this canvas.
	// Once it does, arbitrate the next one before *any* child can consume its press.
	const takeover = (e: PointerEvent) => {
		if (disposed || !touching || !points.size || e.pointerType !== "touch") return false;
		if (grid && e.isPrimary) {
			// A new primary means the previous sequence ended without its up/cancel reaching us.
			finish(true);
			return false;
		}
		if (points.has(e.pointerId)) return false;
		if (grid) {
			e.preventDefault();
			e.stopPropagation();
		}
		if (points.size === 2) return true;
		points.set(e.pointerId, { x: e.clientX, y: e.clientY });
		drop();
		contact = undefined;
		scrolling = undefined;
		dragging = false;
		sample = undefined;
		velocity = undefined;
		origin = undefined;
		// Drop a pending domain write before attempting capture. Even capture failure must never commit a drag.
		if (!started) {
			started = true;
			options.onStart?.();
		}
		for (const id of points.keys()) {
			try {
				element.setPointerCapture(id);
			} catch {
				finish(true);
				break;
			}
		}
		return true;
	};
	const down = (e: PointerEvent) => {
		suppressMouse = false;
		if (
			disposed ||
			(grid && takeover(e)) ||
			e.defaultPrevented ||
			protectedTarget(e.target) ||
			!(options.pointerAccepts?.(e) ?? options.accepts?.(e) ?? true)
		)
			return;
		if (points.size) {
			if (!grid) takeover(e);
			return;
		}
		// A finger following a protected first press must not independently start an edit.
		if (grid && e.pointerType === "touch" && e.isPrimary === false) return;
		const middle = grid && e.pointerType === "mouse" && e.button === 1;
		touching = e.pointerType === "touch";
		if (!touching && !middle && e.button !== 0) return;
		origin = { x: e.clientX, y: e.clientY };
		points.set(e.pointerId, origin);
		if (touching) {
			if (grid) {
				const claim = options.touchDrag?.(e);
				contact = { at: e.timeStamp, path: e.composedPath(), claim };
				if (typeof claim === "object")
					timer = setTimeout(() => {
						if (disposed || contact?.claim !== claim || dragging) return;
						try {
							element.setPointerCapture(e.pointerId);
						} catch {
							finish(true);
							return;
						}
						lifted = claim;
						claim.lift();
					}, HOLD_MS);
			}
			sample = { ...origin, at: e.timeStamp };
		}
		if (middle) {
			e.preventDefault();
			try {
				element.setPointerCapture(e.pointerId);
			} catch {
				finish(true);
				return;
			}
			started = true;
			options.onStart?.();
		}
	};
	const move = (e: PointerEvent) => {
		const before = points.get(e.pointerId);
		if (!before) return;
		const old = [...points.values()];
		points.set(e.pointerId, { x: e.clientX, y: e.clientY });
		const now = [...points.values()];
		if (now.length === 2) {
			const middle = (a: Point[]) => ({ x: (a[0].x + a[1].x) / 2, y: (a[0].y + a[1].y) / 2 });
			const a = middle(old),
				b = middle(now),
				distance = (p: Point[]) => Math.hypot(p[0].x - p[1].x, p[0].y - p[1].y);
			options.camera.panBy(b.x - a.x, b.y - a.y);
			const d = distance(old);
			if (d > 0) options.camera.zoomBy(distance(now) / d, local(b.x, b.y));
			e.preventDefault();
			return;
		}
		if (dragging) return;
		if (contact && origin && !started && !scrolling) {
			const dx = e.clientX - origin.x,
				dy = e.clientY - origin.y;
			if (Math.hypot(dx, dy) <= TOUCH_SLOP) return;
			// Classify by input timestamps, not timer delivery: queued moves can predate a long main-thread pause.
			const claim = contact.claim;
			if (e.timeStamp - contact.at >= HOLD_MS && (typeof claim === "function" ? claim() : claim?.claim())) {
				clearTimeout(timer);
				if (typeof claim === "object" && !lifted) {
					lifted = claim;
					claim.lift();
				}
				dragging = true;
				return;
			}
			drop();
			scrolling = scrollOwner(contact.path, element, Math.abs(dx) > Math.abs(dy));
			contact = undefined;
		}
		if (scrolling) {
			scrolling.scrollBy(before.x - e.clientX, before.y - e.clientY);
			e.preventDefault();
			return;
		}
		if (sample && e.timeStamp > sample.at) {
			const elapsed = Math.max(1, e.timeStamp - sample.at);
			const blend = (delta: number, last = 0) => (0.8 * delta) / elapsed + 0.2 * last;
			velocity = { x: blend(e.clientX - sample.x, velocity?.x), y: blend(e.clientY - sample.y, velocity?.y) };
			sample = { x: e.clientX, y: e.clientY, at: e.timeStamp };
		}
		if (!started && origin && Math.hypot(e.clientX - origin.x, e.clientY - origin.y) >= (options.threshold ?? 4)) {
			try {
				element.setPointerCapture(e.pointerId);
			} catch {
				finish(true);
				return;
			}
			started = true;
			options.onStart?.();
			if (e.pointerType === "touch" && options.wheel === "grid") {
				// A swipe starts here. The movement that disambiguated it is not part of the pan or throw.
				sample = { x: e.clientX, y: e.clientY, at: e.timeStamp };
				velocity = undefined;
			} else options.camera.panBy(e.clientX - origin.x, e.clientY - origin.y);
		} else if (started) options.camera.panBy(e.clientX - before.x, e.clientY - before.y);
		if (started) e.preventDefault();
	};
	// Touchend follows pointerup. Cancel the compatibility mouse press that would dismiss
	// a just-opened menu, but leave taps and native controls to the browser.
	const touchEnd = (event: TouchEvent) => {
		if (suppressMouse) event.preventDefault();
		suppressMouse = false;
	};
	const up = (e: PointerEvent) => {
		if (!points.has(e.pointerId)) return;
		const release = started && sample && e.timeStamp - sample.at < 80 ? velocity : undefined;
		const menu =
			contact &&
			origin &&
			!dragging &&
			!started &&
			typeof contact.claim === "object" &&
			e.timeStamp - contact.at >= HOLD_MS &&
			Math.hypot(e.clientX - origin.x, e.clientY - origin.y) <= TOUCH_SLOP
				? contact.claim
				: undefined;
		suppressMouse = !!menu || dragging;
		finish(false);
		if (menu) {
			e.preventDefault();
			menu.menu(e);
		}
		if (release) options.onRelease?.(release);
	};
	const cancel = (e: PointerEvent) => {
		if (points.has(e.pointerId)) finish(true);
	};
	// Touch and pen may implicitly capture a child. Transferring that capture to the stage
	// bubbles a loss from the child, while the stage's own gesture is still active.
	const lost = (e: PointerEvent) => {
		if (e.target === element) cancel(e);
	};
	const key = (e: KeyboardEvent) => {
		if (e.key === "Escape" && points.size) {
			finish(true);
			e.preventDefault();
		}
	};
	const cancelGrid = () => {
		const dragged = options.cancelDrag?.() ?? false;
		if (!points.size) return dragged;
		// A cancelled hold must not become a tap or open the release menu.
		if (touching) suppressMouse = true;
		finish(true);
		return true;
	};
	// A trackpad can send the end of a pinch as an ordinary wheel swipe. Keep
	// swallowing the decaying tail, but release a fresh or reversed swipe immediately.
	let tail: { time: number; dx: number; dy: number } | undefined;
	let pinch: { scale: number; at: Point } | undefined;
	const blur = () => {
		tail = undefined;
		swipe = undefined;
		pinch = undefined;
		finish(true);
	};
	const nativePinch = (event: Event) => {
		if (protectedTarget(event.target) || !options.allowCtrlWheel) return;
		const e = event as UIEvent & { clientX: number; clientY: number; scale: number };
		event.preventDefault();
		if (points.size > 1) {
			pinch = undefined;
			return;
		}
		swipe = undefined;
		if (e.type === "gesturestart" && [e.clientX, e.clientY].every(Number.isFinite))
			pinch = { scale: 1, at: local(e.clientX, e.clientY) };
		if (pinch && Number.isFinite(e.scale) && e.scale > 0) {
			if (pinch.scale !== e.scale) options.camera.zoomBy(e.scale / pinch.scale, pinch.at);
			pinch.scale = e.scale;
			tail = { time: event.timeStamp, dx: 0, dy: 0 };
		}
		if (e.type === "gestureend") pinch = undefined;
	};
	const pinchEvents = options.wheel === "grid" ? ["gesturestart", "gesturechange", "gestureend"] : [];
	for (const name of pinchEvents) element.addEventListener(name, nativePinch, { passive: false });
	const wheel = (e: WheelEvent) => {
		if (
			(options.wheel !== "grid" && (e.defaultPrevented || protectedTarget(e.target))) ||
			!(options.wheelAccepts?.(e) ?? options.accepts?.(e) ?? true) ||
			(e.metaKey && options.wheel !== "grid") ||
			((e.ctrlKey || e.metaKey) && !options.allowCtrlWheel)
		)
			return;
		if (![e.deltaX, e.deltaY, e.clientX, e.clientY].every(Number.isFinite)) return;
		const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? element.clientHeight : 1;
		if (!Number.isFinite(unit) || unit <= 0) return;
		const dx = Math.max(-1000, Math.min(1000, e.deltaX * unit));
		const dy = Math.max(-1000, Math.min(1000, e.deltaY * unit));
		if (options.wheel === "grid") {
			if (pinch) {
				e.preventDefault();
				return;
			}
			if (!e.ctrlKey && !e.metaKey && tail) {
				const elapsed = e.timeStamp - tail.time;
				const continued =
					tail.dx === 0 && tail.dy === 0
						? elapsed < 200
						: elapsed < 80 &&
							dx * tail.dx + dy * tail.dy >= 0 &&
							Math.hypot(dx, dy) <= Math.hypot(tail.dx, tail.dy) * 1.5 + 4;
				tail = undefined;
				if (continued) {
					tail = { time: e.timeStamp, dx, dy };
					e.preventDefault();
					return;
				}
			}
			if (e.ctrlKey || e.metaKey) {
				swipe = undefined;
				if (!dy || protectedTarget(e.target) || e.defaultPrevented) return;
				tail = e.ctrlKey && Math.abs(dy) < 60 ? { time: e.timeStamp, dx: 0, dy: 0 } : undefined;
				options.camera.zoomBy(Math.exp(-Math.max(-60, Math.min(60, dy)) * 0.01), local(e.clientX, e.clientY));
			} else {
				if (!dx && !dy) return;
				const path = e.composedPath();
				// The first wheel event decides for the entire swipe, including when a card moves beneath the pointer.
				if (!swipe || e.timeStamp - swipe.time > SWIPE_MS) {
					const owner =
						e.defaultPrevented || protectedTarget(e.target)
							? e.target
							: scrollOwner(path, element, (e.shiftKey && !dx) || Math.abs(dx) > Math.abs(dy));
					swipe = { owner: owner ?? element, time: e.timeStamp };
				}
				swipe.time = e.timeStamp;
				if (swipe.owner !== element) {
					if (!path.includes(swipe.owner)) e.preventDefault();
					return;
				}
				if (e.shiftKey && !dx) options.camera.panBy(-dy, 0);
				else options.camera.panBy(-dx, -dy);
			}
		} else if (options.wheel === "trackpad" && !e.ctrlKey) {
			if (dx === 0 && dy === 0) return;
			options.camera.panBy(-dx, -dy);
		} else {
			if (dy === 0) return;
			options.camera.zoomBy(Math.exp(-dy * 0.002), local(e.clientX, e.clientY));
		}
		e.preventDefault();
	};
	element.addEventListener("pointerdown", down);
	if (grid) element.addEventListener("touchend", touchEnd, { passive: false, capture: true });
	const win = element.ownerDocument.defaultView;
	if (grid) win?.addEventListener("pointerdown", takeover, true);
	// Resolve hold vs pan before the consumer handles the first drag move on window bubble.
	win?.addEventListener("pointermove", move, options.wheel === "grid");
	win?.addEventListener("pointerup", up, grid);
	win?.addEventListener("pointercancel", cancel, grid);
	element.addEventListener("lostpointercapture", lost);
	// An already owned swipe must pass over embedded controls before their own wheel handlers run.
	const passing = (e: WheelEvent) => {
		if (
			e.target !== element &&
			!e.ctrlKey &&
			!e.metaKey &&
			swipe?.owner === element &&
			e.timeStamp - swipe.time <= SWIPE_MS
		) {
			wheel(e);
			if (e.defaultPrevented) e.stopPropagation();
		}
	};
	if (options.wheel === "grid") element.addEventListener("wheel", passing, { capture: true, passive: false });
	element.addEventListener("wheel", wheel, { passive: false });
	// A grid can still own a held contact after focus leaves the stage.
	const detachEscape = grid && win ? listenGridEscape(win, cancelGrid) : undefined;
	if (!grid) element.addEventListener("keydown", key);
	element.ownerDocument.defaultView?.addEventListener("blur", blur);
	return () => {
		if (disposed) return;
		disposed = true;
		finish(true);
		element.removeEventListener("pointerdown", down);
		if (grid) element.removeEventListener("touchend", touchEnd, true);
		if (grid) win?.removeEventListener("pointerdown", takeover, true);
		win?.removeEventListener("pointermove", move, options.wheel === "grid");
		win?.removeEventListener("pointerup", up, grid);
		win?.removeEventListener("pointercancel", cancel, grid);
		element.removeEventListener("lostpointercapture", lost);
		element.removeEventListener("wheel", passing, true);
		element.removeEventListener("wheel", wheel);
		for (const name of pinchEvents) element.removeEventListener(name, nativePinch);
		detachEscape?.();
		if (!grid) element.removeEventListener("keydown", key);
		element.ownerDocument.defaultView?.removeEventListener("blur", blur);
	};
}
