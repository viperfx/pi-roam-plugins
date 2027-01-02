import assert from "node:assert/strict";
import { test } from "node:test";
import { AGENT, ANN, ANN_TAB2, BOB, boardView, guide, rectView } from "./fixtures.ts";
import { createGuidedNavigation } from "./guided.ts";

const WIDE = { width: 800, height: 400 };
const NARROW = { width: 300, height: 600 };
const NODE = { x: 100, y: 100, w: 200, h: 100 };

test("Show reveals a rectangle once, offers Back, and Back restores the camera", () => {
	const view = rectView(WIDE);
	const nav = createGuidedNavigation(view.host);
	const g = guide(ANN, NODE, { revision: "r1", label: "Checkout" });
	assert.equal(nav.receive(g), "offered");
	assert.deepEqual(view.log, [], "an offer moves nothing");
	assert.equal(nav.show(), "shown");
	assert.equal(view.camera.zoom, 4);
	assert.deepEqual(view.log, ["reveal:show"]);
	assert.equal(nav.getState().offer, undefined);
	assert.equal(nav.getState().back?.by.name, "Ann");
	assert.equal(nav.back(), true);
	assert.deepEqual(view.camera, { x: 0, y: 0, zoom: 1 });
	assert.equal(nav.getState().back, undefined);
	assert.equal(nav.back(), false);
});

test("the same rectangle fits into a different aspect ratio without stretching, and is centred", () => {
	for (const size of [WIDE, NARROW]) {
		const view = rectView(size);
		const nav = createGuidedNavigation(view.host);
		nav.receive(guide(ANN, { x: 0, y: 0, w: 400, h: 400 }));
		nav.show();
		const { x, y, zoom } = view.camera;
		assert.equal(zoom, Math.min(size.width, size.height) / 400);
		assert.equal(x + size.width / 2 / zoom, 200);
		assert.equal(y + size.height / 2 / zoom, 200);
	}
});

test("two jumps in a row keep the first place; a hand movement between them makes the next one remember afresh", () => {
	const view = rectView(WIDE);
	const nav = createGuidedNavigation(view.host);
	nav.receive(guide(ANN, NODE));
	nav.show();
	nav.receive(guide(BOB, { x: 500, y: 500, w: 100, h: 100 }));
	nav.show();
	nav.back();
	assert.deepEqual(view.camera, { x: 0, y: 0, zoom: 1 }, "back to where the person was, not to the middle jump");
	// The person pans, then is moved again: back returns to the panned place.
	nav.receive(guide(ANN, NODE));
	nav.show();
	view.camera = { x: 5, y: 6, zoom: 2 };
	nav.navigated();
	nav.receive(guide(ANN, { x: 0, y: 0, w: 50, h: 50 }));
	nav.show();
	nav.back();
	assert.deepEqual(view.camera, { x: 5, y: 6, zoom: 2 });
});

test("Follow moves the view for each new place of that actor, labels it, and ends on local navigation", () => {
	const view = rectView(WIDE);
	const nav = createGuidedNavigation(view.host, { self: "me" });
	nav.follow(ANN);
	assert.equal(nav.receive(guide(ANN, NODE)), "followed");
	assert.equal(nav.receive(guide(BOB, { x: 0, y: 0, w: 10, h: 10 })), "offered", "somebody else is only offered");
	assert.equal(nav.receive(guide(ANN, { x: 300, y: 0, w: 100, h: 100 })), "followed");
	assert.deepEqual(view.log, ["reveal:follow", "reveal:follow"]);
	nav.navigated();
	assert.equal(nav.getState().following, undefined);
	assert.equal(nav.receive(guide(ANN, NODE)), "offered", "no silent resume");
	assert.equal(view.log.length, 2);
});

test("an identical place from a followed actor is not revealed again, and a reveal is not the person's navigation", () => {
	const view = rectView(WIDE);
	const nav = createGuidedNavigation(view.host);
	const reveal = view.host.reveal;
	view.host.reveal = (to, how) => {
		// The caller's camera reports a change while it reveals: it is not a hand.
		nav.navigated();
		reveal(to, how);
	};
	nav.follow(ANN);
	assert.equal(nav.receive(guide(ANN, NODE)), "followed");
	assert.equal(nav.getState().following?.name, "Ann");
	assert.deepEqual(nav.receive(guide(ANN, NODE)), { dropped: "duplicate" });
	assert.equal(view.log.length, 1);
});

test("guides that don't apply are dropped before anything is shown", () => {
	let time = 1000;
	const view = rectView(WIDE);
	const nav = createGuidedNavigation({ ...view.host, now: () => time }, { self: ANN.key });
	assert.deepEqual(nav.receive(guide(ANN, NODE)), { dropped: "own" });
	assert.deepEqual(nav.receive(guide(BOB, NODE, { scope: "map:a.yaml@other-session" })), { dropped: "scope" });
	assert.deepEqual(nav.receive(guide(BOB, NODE, { revision: "r0" })), { dropped: "revision" });
	assert.deepEqual(nav.receive(guide(BOB, NODE, { expiresAt: 999 })), { dropped: "expired" });
	const g = guide(BOB, NODE, { revision: "r1", expiresAt: 1500 });
	assert.equal(nav.receive(g), "offered");
	assert.deepEqual(nav.receive(g), { dropped: "duplicate" });
	assert.deepEqual(nav.receive({ ...g, id: "again" }), { dropped: "out-of-order" });
	time = 2000;
	assert.equal(nav.show(), "expired", "expiry is checked again when it is shown");
	assert.equal(nav.getState().offer, undefined);
	assert.deepEqual(view.log, []);
});

test("frames that arrive out of order are ignored, and a revision that moved on drops the offer", () => {
	const view = rectView(WIDE);
	const nav = createGuidedNavigation(view.host);
	assert.equal(nav.receive(guide(BOB, NODE, { seq: 5, at: 5 })), "offered");
	assert.deepEqual(nav.receive(guide(BOB, NODE, { seq: 4, at: 4 })), { dropped: "out-of-order" });
	view.revision = "r2";
	nav.receive(guide(BOB, { x: 1, y: 1, w: 9, h: 9 }, { seq: 6, at: 6, revision: "r2" }));
	assert.equal(nav.getState().offer?.guide.revision, "r2");
	view.revision = "r3";
	nav.sync();
	assert.equal(nav.getState().offer, undefined);
});

test("simultaneous offers resolve the same way in every view, whatever the arrival order", () => {
	const early = guide(ANN, NODE, { at: 10 });
	const late = guide(BOB, NODE, { at: 20 });
	const tie = guide(AGENT, NODE, { at: 20 });
	for (const order of [
		[early, late, tie],
		[tie, late, early],
		[late, early, tie],
	]) {
		const nav = createGuidedNavigation(rectView(WIDE).host);
		for (const each of order) {
			nav.receive(each);
		}
		assert.equal(nav.getState().offer?.guide.by.key, BOB.key, "later, then the greater actor key, wins");
	}
});

test("a dismissed guide is gone for this view only, and is not offered again unless it is a new guide", () => {
	const mine = createGuidedNavigation(rectView(WIDE).host);
	const theirs = createGuidedNavigation(rectView(WIDE).host);
	const g = guide(AGENT, NODE);
	mine.receive(g);
	theirs.receive(g);
	mine.dismiss();
	assert.equal(mine.getState().offer, undefined);
	assert.equal(theirs.getState().offer?.guide.id, g.id);
	assert.deepEqual(mine.receive({ ...g, seq: g.seq + 100 }), { dropped: "duplicate" });
	assert.equal(mine.receive(guide(AGENT, NODE)), "offered");
});

test("an anchor that no longer resolves is dropped without moving, and says so", () => {
	const view = rectView(WIDE);
	const nav = createGuidedNavigation(view.host);
	nav.receive(guide(ANN, { x: 0, y: 0, w: 0, h: 10 }));
	assert.equal(nav.show(), "invalid");
	assert.equal(nav.getState().offer, undefined);
	assert.equal(nav.getState().status?.kind, "invalid");
	assert.deepEqual(view.log, []);
});

test("a lane and card target resolves where the card is now, and a moved or deleted card is handled", async () => {
	const view = boardView({ todo: ["a", "b"], done: ["c"] });
	const nav = createGuidedNavigation(view.host);
	nav.receive(guide(AGENT, { card: "c" }, { scope: "board:b.md@s1" }));
	assert.equal(await nav.show(), "shown");
	assert.deepEqual(view.scroll, { lane: "done", index: 0 });
	nav.back();
	assert.deepEqual(view.scroll, { lane: "todo", index: 0 });
	view.lanes.todo = ["a"];
	view.lanes.done = ["b", "c"];
	nav.receive(guide(AGENT, { card: "b" }, { scope: "board:b.md@s1" }));
	await nav.show();
	assert.deepEqual(view.scroll, { lane: "done", index: 0 });
	nav.receive(guide(AGENT, { card: "deleted" }, { scope: "board:b.md@s1" }));
	assert.equal(await nav.show(), "invalid");
	assert.deepEqual(view.scroll, { lane: "done", index: 0 }, "a deleted card moves nothing");
});

test("a slow resolution is ignored once another guide, a reset or teardown came first, and is aborted", async () => {
	const view = boardView({ todo: ["a", "b"] });
	let release = () => {};
	view.gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	const nav = createGuidedNavigation(view.host);
	nav.receive(guide(AGENT, { card: "a" }, { scope: view.scope }));
	const first = nav.show();
	nav.receive(guide(AGENT, { card: "b" }, { scope: view.scope }));
	assert.equal(view.signals[0]?.aborted, true, "a newer offer cancels a Show even before it is opened");
	release();
	assert.equal(await first, "stale");
	assert.equal(await nav.show(), "shown");
	assert.deepEqual(view.scroll, { lane: "todo", index: 1 });

	view.gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	nav.receive(guide(AGENT, { card: "a" }, { scope: view.scope }));
	const third = nav.show();
	nav.reset();
	release();
	assert.equal(await third, "stale");
	nav.receive(guide(AGENT, { card: "a" }, { scope: view.scope }));
	const fourth = nav.show();
	nav.dispose();
	release();
	assert.equal(await fourth, "stale");
	assert.deepEqual(view.scroll, { lane: "todo", index: 1 });

	const other = createGuidedNavigation(view.host);
	view.gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	other.receive(guide(ANN, { card: "a" }, { scope: view.scope }));
	const browsing = other.show();
	other.navigated();
	release();
	assert.equal(await browsing, "stale", "manual navigation cancels a Show without Follow");

	view.gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	other.follow(AGENT);
	const revoked = guide(AGENT, { card: "a" }, { scope: view.scope });
	const moving = other.receive(revoked);
	other.revoke(revoked.id);
	release();
	assert.deepEqual(await moving, { dropped: "stale" });
	assert.deepEqual(view.scroll, { lane: "todo", index: 1 });

	assert.equal(await other.receive(guide(AGENT, { card: "b" }, { scope: view.scope })), "followed");
	view.gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	const superseded = other.receive(guide(AGENT, { card: "a" }, { scope: view.scope }));
	assert.deepEqual(other.receive(guide(AGENT, { card: "b" }, { scope: view.scope })), { dropped: "duplicate" });
	release();
	assert.deepEqual(await superseded, { dropped: "stale" }, "returning to the current place cancels the detour");
	assert.deepEqual(view.scroll, { lane: "todo", index: 1 });
});

test("a followed guide does not move a view that is being edited: it is offered, and Show still works", () => {
	const view = rectView(WIDE);
	view.editing = true;
	const nav = createGuidedNavigation(view.host);
	nav.follow(BOB);
	assert.equal(nav.receive(guide(BOB, NODE)), "offered");
	assert.equal(nav.getState().offer?.reason, "editing");
	assert.equal(nav.getState().status?.kind, "editing");
	assert.deepEqual(view.log, []);
	assert.equal(nav.show(), "shown", "an explicit press is consent");
	assert.deepEqual(view.log, ["reveal:show"]);
});

test("typing out of sight takes the person back to where they were moved from", () => {
	const view = rectView(WIDE);
	const nav = createGuidedNavigation(view.host);
	assert.equal(nav.editingOutOfSight(), false);
	nav.receive(guide(ANN, NODE));
	nav.show();
	assert.equal(nav.editingOutOfSight(), true);
	assert.deepEqual(view.camera, { x: 0, y: 0, zoom: 1 });
});

test("Back says when the place can't be restored, and never restores into another scope", () => {
	const view = rectView(WIDE);
	const nav = createGuidedNavigation(view.host);
	nav.receive(guide(ANN, NODE));
	nav.show();
	view.restorable = false;
	assert.equal(nav.back(), false);
	assert.equal(nav.getState().status?.kind, "unavailable");
	view.restorable = true;
	nav.receive(guide(ANN, NODE));
	nav.show();
	view.scope = "map:b.yaml@s1";
	nav.sync();
	assert.equal(nav.getState().back, undefined, "the memory belongs to the other scope");
	assert.equal(nav.back(), false);
});

test("a departed peer, a revoked guide and a reconnect leave no offer, Follow or Back, and nothing resumes", () => {
	const view = rectView(WIDE);
	const nav = createGuidedNavigation(view.host);
	nav.follow(ANN);
	nav.peerGone(ANN.key);
	assert.equal(nav.getState().following, undefined);
	const g = guide(BOB, NODE);
	nav.receive(g);
	nav.revoke(g.id);
	assert.equal(nav.getState().offer, undefined);
	assert.deepEqual(
		nav.receive({ ...g, seq: g.seq + 1 }),
		{ dropped: "duplicate" },
		"a revoked guide is not redelivered",
	);
	nav.follow(ANN);
	nav.receive(guide(ANN, NODE));
	nav.reset();
	assert.deepEqual(nav.getState(), { offer: undefined, following: undefined, back: undefined, status: undefined });
	assert.equal(nav.receive(guide(ANN, NODE)), "offered", "after a reconnect Ann is offered, not followed");
	nav.follow(ANN);
	view.scope = "map:other@s1";
	nav.sync();
	assert.equal(nav.getState().following, undefined, "Follow ends with its scope");
});

test("a person, a second tab of that person, an agent and a viewer in another session keep separate views", () => {
	const wide = rectView(WIDE);
	const narrow = rectView(NARROW);
	const elsewhere = rectView(WIDE, "map:a.yaml@s2");
	const views = {
		[ANN.key]: createGuidedNavigation(wide.host, { self: ANN.key }),
		[ANN_TAB2.key]: createGuidedNavigation(narrow.host, { self: ANN_TAB2.key }),
		other: createGuidedNavigation(elsewhere.host),
	};
	const g = guide(ANN, NODE);
	const heard = Object.entries(views).map(([key, nav]) => [key, nav.receive(g)] as const);
	assert.deepEqual(Object.fromEntries(heard), {
		[ANN.key]: { dropped: "own" },
		[ANN_TAB2.key]: "offered",
		other: { dropped: "scope" },
	});
	// The agent's guide reaches both tabs, and only the second tab follows.
	views[ANN_TAB2.key].follow(AGENT);
	const guided = guide(AGENT, { x: 0, y: 0, w: 100, h: 100 });
	assert.equal(views[ANN.key].receive(guided), "offered");
	assert.equal(views[ANN_TAB2.key].receive(guided), "followed");
	assert.deepEqual(wide.log, []);
	assert.deepEqual(narrow.log, ["reveal:follow"]);
	// Nothing was written: a view only ever reveals and restores.
	assert.ok([...wide.log, ...narrow.log].every((entry) => entry.startsWith("reveal") || entry === "restore"));
});

test("teardown leaves no listener and later calls do nothing", () => {
	const view = rectView(WIDE);
	const nav = createGuidedNavigation(view.host);
	let calls = 0;
	nav.subscribe(() => calls++);
	nav.receive(guide(ANN, NODE));
	assert.equal(calls, 1);
	nav.dispose();
	nav.dispose();
	assert.equal(nav.isDisposed(), true);
	assert.deepEqual(nav.receive(guide(ANN, NODE)), { dropped: "disposed" });
	assert.equal(nav.show(), "disposed");
	nav.follow(ANN);
	nav.navigated();
	assert.equal(calls, 1);
	assert.deepEqual(view.log, []);
});
