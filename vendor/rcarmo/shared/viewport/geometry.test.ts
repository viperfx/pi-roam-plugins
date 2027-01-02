import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { CameraStore } from "./camera.ts";
import { foundAgain, framed, leftAt, reveal } from "./framing.ts";
import { boundsOf, centreOf, fitted, toGrid, viewOf, zoomedTo } from "./geometry.ts";

const insets = { top: 10, right: 20, bottom: 10, left: 20 },
	options = { insets, min: 0.001, max: 4, closest: 1.35 };
describe("viewport", () => {
	test("negative bounds, centred node and corner rectangle", () => {
		const node = { x: -20 - 10, y: -30 - 5, w: 20, h: 10 },
			rect = { x: 10, y: 15, w: 40, h: 20 };
		assert.deepEqual(boundsOf([node, rect]), { x: -30, y: -35, w: 80, h: 70 });
		assert.deepEqual(centreOf(node), { x: -20, y: -30 });
	});
	test("anchored zoom and fractional pan", () => {
		const camera = { x: -15, y: 17, zoom: 0.37 },
			point = { x: 131, y: 82 };
		const before = toGrid(camera, point),
			after = zoomedTo(camera, 2.4, point, 0.001, 4);
		assert.ok(Math.abs((toGrid(after, point).x - before.x) * after.zoom) < 1);
		const store = new CameraStore(camera, { min: 0.001, max: 4 });
		store.panBy(13, 9);
		assert.ok(Math.abs(store.value.x - (-15 - 13 / 0.37)) < 1e-8);
	});
	test("hidden and empty fit, measured inset and minimal reveal", () => {
		assert.equal(framed([], { width: 0, height: 0 }, options), undefined);
		assert.equal(fitted([{ x: 0, y: 0, w: 10, h: 10 }], { width: 0, height: 10 }, insets), undefined);
		const c = framed([{ x: -100, y: -50, w: 200, h: 100 }], { width: 500, height: 300 }, options)!;
		assert.ok(viewOf(c, { width: 500, height: 300 }, insets).w >= 200);
		assert.ok(reveal(c, { x: 1000, y: 0, w: 10, h: 10 }, { width: 500, height: 300 }, insets)!.x > c.x);
	});
	test("moved and deleted anchor", () => {
		const c = { x: 0, y: 0, zoom: 1 },
			size = { width: 100, height: 100 };
		const box = { id: "a", x: 40, y: 40, w: 20, h: 20 };
		const left = { ...leftAt(c, size, [box], options), all: undefined, seen: [box] };
		const moved = foundAgain(left, size, [{ ...box, x: 200 }], options);
		assert.equal(moved?.x, 160);
		assert.equal(foundAgain(left, size, [], options), undefined);
	});
	test("views do not echo remote updates and dispose cancels", () => {
		const a = new CameraStore({ x: 0, y: 0, zoom: 1 }, { min: 0.04, max: 4 }),
			b = new CameraStore({ x: 0, y: 0, zoom: 1 }, { min: 0.04, max: 4 });
		let published = 0;
		a.subscribe((v, c) => {
			if (c === "manual") {
				published++;
				b.set(v, "remote");
			}
		});
		b.subscribe((_v, c) => {
			if (c === "manual") published++;
		});
		a.panBy(10, 0);
		assert.equal(published, 1);
		assert.equal(b.value.x, -10);
		b.dispose();
		b.panBy(10, 0);
		assert.equal(b.value.x, -10);
	});
});

test("new input and disposal cancel an injected animation, including reentrant updates", () => {
	let next = 0;
	const frames = new Map<number, (time: number) => void>();
	const scheduler = {
		now: () => 0,
		request: (cb: (time: number) => void) => {
			const id = ++next;
			frames.set(id, cb);
			return id;
		},
		cancel: (id: number) => {
			frames.delete(id);
		},
		reducedMotion: () => false,
	};
	const camera = new CameraStore({ x: 0, y: 0, zoom: 1 }, { min: 0.04, max: 4 }, scheduler);
	camera.subscribe((_v, cause) => {
		if (cause === "reveal") camera.panBy(1, 0);
	});
	camera.glide({ x: 100, y: 0, zoom: 2 }, "reveal");
	const [id, frame] = [...frames][0];
	frames.delete(id);
	frame(100);
	assert.equal(frames.size, 0);
	camera.glide({ x: 50, y: 0, zoom: 1 }, "auto-fit");
	assert.equal(frames.size, 1);
	camera.dispose();
	assert.equal(frames.size, 0);
});

test("malformed and extreme values cannot poison a camera", () => {
	const size = { width: 400, height: 300 };
	assert.equal(framed([{ x: NaN, y: 0, w: 1, h: 1 }], size, options), undefined);
	assert.equal(framed([{ x: 0, y: 0, w: Infinity, h: 1 }], size, options), undefined);
	assert.throws(() => new CameraStore({ x: 0, y: 0, zoom: 1 }, { min: 0, max: 4 }));
	const c = new CameraStore({ x: 0, y: 0, zoom: 1 }, { min: 0.04, max: 4 });
	c.set({ x: NaN, y: 0, zoom: 1 }, "remote");
	c.panBy(Infinity, 0);
	c.zoomBy(Infinity);
	c.resize(Infinity, 300);
	assert.deepEqual(c.value, { x: 0, y: 0, zoom: 1 });
	assert.deepEqual(c.size, { width: 0, height: 0 });
	c.zoomBy(1e300);
	assert.equal(c.value.zoom, 4);
});
