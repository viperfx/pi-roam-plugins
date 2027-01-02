import assert from "node:assert/strict";
import { test } from "node:test";
import { attachGestures } from "./gestures.ts";

// Synthetic stage: no browser or host session; real capture is checked during consumer integration.
test("navigation is local, respects domain handlers and detaches listeners", async () => {
	class FakeElement extends EventTarget {
		clientHeight = 400;
		captured = new Set<number>();
		ownerDocument = { defaultView: new EventTarget() };
		closest() {
			return null;
		}
		getBoundingClientRect() {
			return { left: 10, top: 20 };
		}
		setPointerCapture(id: number) {
			this.captured.add(id);
		}
		hasPointerCapture(id: number) {
			return this.captured.has(id);
		}
		releasePointerCapture(id: number) {
			this.captured.delete(id);
		}
	}
	const original = globalThis.Element;
	globalThis.Element = FakeElement as unknown as typeof Element;
	try {
		const stage = new FakeElement(),
			changes: string[] = [];
		let ends = 0;
		const detach = attachGestures(stage as unknown as HTMLElement, {
			camera: { panBy: (x, y) => changes.push(`pan:${x},${y}`), zoomBy: () => changes.push("zoom") },
			accepts: (e) => !(e as unknown as { deny?: boolean }).deny,
			onEnd: () => ends++,
		});
		const fire = (name: string, props: Record<string, unknown>) => {
			const e = new Event(name, { cancelable: true });
			Object.assign(e, props);
			(name === "pointermove" || name === "pointerup" || name === "pointercancel"
				? stage.ownerDocument.defaultView
				: stage
			).dispatchEvent(e);
			return e;
		};
		fire("pointerdown", { pointerId: 1, pointerType: "mouse", button: 0, clientX: 10, clientY: 20, deny: true });
		fire("pointermove", { pointerId: 1, clientX: 30, clientY: 20 });
		assert.deepEqual(changes, []);
		fire("pointerdown", { pointerId: 2, pointerType: "mouse", button: 0, clientX: 10, clientY: 20 });
		fire("pointermove", { pointerId: 2, clientX: 20, clientY: 20 });
		fire("pointercancel", { pointerId: 2 });
		assert.deepEqual(changes, ["pan:10,0"]);
		assert.equal(ends, 1);
		assert.equal(stage.captured.size, 0);
		fire("pointerdown", { pointerId: 3, pointerType: "touch", button: 0, clientX: 10, clientY: 20 });
		fire("pointerdown", { pointerId: 4, pointerType: "touch", button: 0, clientX: 30, clientY: 20 });
		// Model the bubbling loss from a child when implicit touch capture transfers to the stage.
		const childLoss = Object.assign(new Event("lostpointercapture", { bubbles: true }), { pointerId: 3 });
		Object.defineProperty(childLoss, "target", { value: new FakeElement() });
		stage.dispatchEvent(childLoss);
		fire("pointermove", { pointerId: 4, pointerType: "touch", clientX: 50, clientY: 20 });
		assert.deepEqual(changes.slice(1), ["pan:10,0", "zoom"]);
		fire("pointercancel", { pointerId: 3 });
		const ctrl = fire("wheel", {
			deltaMode: 0,
			deltaY: 10,
			deltaX: 0,
			clientX: 20,
			clientY: 20,
			metaKey: false,
			ctrlKey: true,
		});
		assert.equal(ctrl.defaultPrevented, false);
		detach();
		fire("wheel", { deltaMode: 0, deltaY: 10, deltaX: 0, clientX: 20, clientY: 20, metaKey: false, ctrlKey: false });
		assert.equal(changes.length, 3);
		const moves: string[] = [];
		const grid = attachGestures(stage as unknown as HTMLElement, {
			wheel: "grid",
			allowCtrlWheel: true,
			camera: {
				panBy: (x, y) => moves.push(`pan:${x},${y}`),
				zoomBy: (f, at) => moves.push(`zoom:${f.toFixed(3)},${at.x},${at.y}`),
			},
		});
		const at = { clientX: 40, clientY: 50, deltaX: 0, deltaMode: 0 };
		fire("wheel", { ...at, deltaY: 5, shiftKey: true });
		fire("wheel", { ...at, deltaY: 100, metaKey: true });
		fire("gesturestart", { ...at, scale: 1 });
		fire("gesturechange", { ...at, scale: 1.5 });
		fire("gestureend", { ...at, scale: 1.5 });
		fire("wheel", { ...at, deltaY: 1 });
		fire("wheel", { ...at, deltaY: -5 });
		assert.deepEqual(moves, ["pan:-5,0", "zoom:0.549,30,30", "zoom:1.500,30,30", "pan:0,5"]);
		grid();

		// Match Kurowire's Finger on the same input trace. A late move after a short swipe cannot turn it into a hold.
		const contact = (name: string, at: number, y: number, id = 1) => {
			const event = new Event(`pointer${name}`, { cancelable: true });
			Object.defineProperty(event, "timeStamp", { value: at });
			Object.assign(event, { pointerType: "touch", pointerId: id, button: 0, clientX: 0, clientY: y });
			(name === "down" ? stage : stage.ownerDocument.defaultView).dispatchEvent(event);
		};
		const trace: string[] = [];
		const stop = attachGestures(stage as unknown as HTMLElement, {
			wheel: "grid",
			camera: { panBy: (_x, y) => trace.push(`pan:${y}`), zoomBy: () => trace.push("pinch") },
			touchDrag: () => () => {
				trace.push("hold");
				return true;
			},
			onStart: () => trace.push("navigation"),
			onEnd: (cancelled) => trace.push(cancelled ? "cancel" : "end"),
		});
		contact("down", 0, 0);
		contact("move", 6, -6);
		contact("move", 32, -32);
		contact("move", 60, -60);
		contact("move", 460, -90);
		contact("up", 560, -90);
		assert.deepEqual(trace.splice(0), ["navigation", "pan:-28", "pan:-30", "end"]);
		contact("down", 600, 0);
		contact("move", 950, 8);
		assert.equal(trace.length, 0);
		contact("move", 951, 9);
		contact("cancel", 969, 9);
		assert.deepEqual(trace.splice(0), ["hold", "cancel"]);
		contact("down", 1000, 0);
		contact("move", 1360, 18);
		contact("down", 1400, 36, 2);
		contact("move", 1416, 64, 2);
		contact("up", 1420, 64, 2);
		contact("up", 1450, 18);
		assert.deepEqual(trace, ["hold", "navigation", "pan:14", "pinch", "end"]);
		stop();
		trace.length = 0;
		const release = attachGestures(stage as unknown as HTMLElement, {
			wheel: "grid",
			camera: { panBy() {}, zoomBy() {} },
			touchDrag: () => ({
				lift() {
					trace.push("lift");
				},
				drop() {
					trace.push("drop");
				},
				menu() {
					trace.push("menu");
				},
				claim() {
					trace.push("drag");
					return true;
				},
			}),
		});
		contact("down", 2000, 0);
		await new Promise((resolve) => setTimeout(resolve, 380));
		assert.deepEqual(trace, ["lift"]);
		contact("up", 2420, 5);
		assert.deepEqual(trace.splice(0), ["lift", "drop", "menu"]);
		assert.equal(fire("touchend", {}).defaultPrevented, true);
		contact("down", 3000, 0);
		contact("up", 3080, 0);
		assert.equal(fire("touchend", {}).defaultPrevented, false);
		contact("down", 4000, 0);
		contact("move", 4490, 12);
		contact("up", 4510, 13);
		assert.deepEqual(trace.splice(0), ["drag", "lift", "drop"]);
		contact("down", 5000, 0);
		await new Promise((resolve) => setTimeout(resolve, 380));
		// The timer fired first, but the input was queued before hold recognition.
		contact("move", 5020, 12);
		contact("up", 5040, 12);
		assert.deepEqual(trace.splice(0), ["lift", "drop"]);
		contact("down", 6000, 0);
		release();
		await new Promise((resolve) => setTimeout(resolve, 380));
		assert.equal(trace.length, 0);
		assert.equal(stage.captured.size, 0);
	} finally {
		globalThis.Element = original;
	}
});
