// Adapted from Kurowire v0.16.1 stores/camera.ts and stores/signal.ts; see ../kurowire-MIT.txt.
import {
	type Camera,
	type Point,
	type ViewSize,
	validCamera,
	validLimits,
	validPoint,
	validSize,
	viewOf,
	zoomedTo,
} from "./geometry.ts";

export type Cause = "manual" | "auto-fit" | "restore" | "reveal" | "remote";
export interface Scheduler {
	now(): number;
	request(callback: (time: number) => void): number;
	cancel(id: number): void;
	reducedMotion(): boolean;
}
/** One instance per view; consumers decide which causes, if any, to publish. */
export class CameraStore {
	value: Camera;
	size: ViewSize = { width: 0, height: 0 };
	readonly #listeners = new Set<(camera: Camera, cause: Cause) => void>();
	#frame: number | undefined;
	#disposed = false;
	#generation = 0;
	readonly limits: { readonly min: number; readonly max: number };
	readonly scheduler?: Scheduler;
	constructor(initial: Camera, limits: { min: number; max: number }, scheduler?: Scheduler) {
		if (!validLimits(limits.min, limits.max) || !validCamera(initial))
			throw new RangeError("Invalid camera or zoom limits");
		this.limits = { ...limits };
		this.scheduler = scheduler;
		this.value = { ...initial, zoom: Math.min(limits.max, Math.max(limits.min, initial.zoom)) };
	}
	subscribe(listener: (camera: Camera, cause: Cause) => void): () => void {
		if (this.#disposed) return () => {};
		this.#listeners.add(listener);
		return () => {
			this.#listeners.delete(listener);
		};
	}
	cancel(): void {
		this.#generation++;
		if (this.#frame !== undefined) this.scheduler?.cancel(this.#frame);
		this.#frame = undefined;
	}
	set(next: Camera, cause: Cause): void {
		if (this.#disposed || !validCamera(next)) return;
		this.cancel();
		this.#put({ ...next, zoom: Math.min(this.limits.max, Math.max(this.limits.min, next.zoom)) }, cause);
	}
	#put(next: Camera, cause: Cause): void {
		const before = this.value;
		if (next.x === before.x && next.y === before.y && next.zoom === before.zoom) return;
		this.value = next;
		for (const listener of [...this.#listeners]) listener(next, cause);
	}
	panBy(dx: number, dy: number): void {
		const { x, y, zoom } = this.value;
		this.set({ x: x - dx / zoom, y: y - dy / zoom, zoom }, "manual");
	}
	zoomBy(factor: number, at: Point = { x: this.size.width / 2, y: this.size.height / 2 }): void {
		if (!Number.isFinite(factor) || factor <= 0 || !validPoint(at)) return;
		this.set(
			zoomedTo(
				this.value,
				Math.min(this.limits.max, Math.max(this.limits.min, this.value.zoom * factor)),
				at,
				this.limits.min,
				this.limits.max,
			),
			"manual",
		);
	}
	resize(width: number, height: number): void {
		if (validSize({ width, height })) this.size = { width, height };
	}
	view() {
		return viewOf(this.value, this.size);
	}
	glide(to: Camera, cause: Cause, ms = 320): void {
		if (this.#disposed || !validCamera(to) || !Number.isFinite(ms)) return;
		to = { ...to, zoom: Math.min(this.limits.max, Math.max(this.limits.min, to.zoom)) };
		this.cancel();
		const scheduler = this.scheduler;
		if (!scheduler || scheduler.reducedMotion() || ms <= 0) {
			this.#put(to, cause);
			return;
		}
		const generation = this.#generation;
		const from = this.value,
			{ width, height } = this.size,
			began = scheduler.now();
		const middle = (c: Camera) => ({ x: c.x + width / 2 / c.zoom, y: c.y + height / 2 / c.zoom });
		const start = middle(from),
			end = middle(to);
		const step = (now: number) => {
			this.#frame = undefined;
			if (this.#disposed) return;
			const part = Math.max(0, Math.min(1, (now - began) / ms)),
				eased = 1 - (1 - part) ** 3;
			const zoom = from.zoom * (to.zoom / from.zoom) ** eased;
			const next = {
				x: start.x + (end.x - start.x) * eased - width / 2 / zoom,
				y: start.y + (end.y - start.y) * eased - height / 2 / zoom,
				zoom,
			};
			if (!validCamera(next)) {
				this.cancel();
				return;
			}
			this.#put(next, cause);
			if (part < 1 && !this.#disposed && generation === this.#generation) this.#frame = scheduler.request(step);
		};
		this.#frame = scheduler.request(step);
	}
	dispose(): void {
		this.cancel();
		this.#disposed = true;
		this.#listeners.clear();
	}
}
