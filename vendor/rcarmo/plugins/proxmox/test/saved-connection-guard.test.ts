import assert from "node:assert/strict";
import { it } from "node:test";
import { createSavedConnectionGate } from "../../../shared/saved-connection/guard.server.ts";

// Both saved-Thing servers use this gate; only synthetic record identities enter it here.
const changed = new Error("saved connection changed");
const newGate = () =>
	createSavedConnectionGate<string, { revision: string }>(
		(a, b) => a.revision === b.revision,
		() => changed,
	);

it("serializes edits for one saved Thing without blocking another", async () => {
	const gate = newGate();
	const started = Promise.withResolvers<void>();
	const resume = Promise.withResolvers<void>();
	const order: string[] = [];
	const first = gate.edit("cluster", undefined, async () => {
		started.resolve();
		await resume.promise;
		order.push("first");
	});
	await started.promise;
	const next = gate.edit("cluster", undefined, async () => {
		order.push("next");
	});
	try {
		await gate.edit("other cluster", undefined, async () => {
			order.push("other");
		});
		assert.deepEqual(order, ["other"]);
	} finally {
		resume.resolve();
		await Promise.all([first, next]);
	}
	assert.deepEqual(order, ["other", "first", "next"]);
});

it("aborts a saved operation after a committed edit and does not start another attempt", async () => {
	const gate = newGate();
	const entered = Promise.withResolvers<void>();
	const resume = Promise.withResolvers<void>();
	let record = { revision: "initial" };
	const read = async () => record;
	const starts: string[] = [];
	const job = gate.run("cluster", undefined, read, read, async (_snapshot, guard) => {
		await guard.dispatch(async () => {
			starts.push("first");
			entered.resolve();
			await resume.promise;
		});
		assert.equal(guard.signal.aborted, true);
		await guard.dispatch(async () => {
			starts.push("next");
		});
	});
	const refused = assert.rejects(job, { message: changed.message });
	try {
		await entered.promise;
		await gate.edit("cluster", undefined, async () => {
			record = { revision: "replacement" };
			gate.invalidate("cluster");
		});
	} finally {
		resume.resolve();
		await refused;
	}
	assert.deepEqual(starts, ["first"]);
});

it("checks the stored revision before publishing a late reply even without a local abort notification", async () => {
	const gate = newGate();
	const entered = Promise.withResolvers<void>();
	const resume = Promise.withResolvers<void>();
	let record = { revision: "initial" };
	const read = async () => record;
	const published: string[] = [];
	const job = gate.run(
		"endpoint",
		undefined,
		read,
		read,
		(_snapshot, guard) =>
			guard.dispatch(async () => {
				entered.resolve();
				await resume.promise;
				return "obsolete result";
			}),
		(result) => {
			published.push(result);
		},
	);
	const refused = assert.rejects(job, { message: changed.message });
	try {
		await entered.promise;
		record = { revision: "new" };
	} finally {
		resume.resolve();
		await refused;
	}
	assert.deepEqual(published, []);
});

it("rechecks cancellation after a pending read and does not start transport or publish", async () => {
	const gate = newGate();
	const cancel = new AbortController();
	const reading = Promise.withResolvers<void>();
	const resume = Promise.withResolvers<void>();
	const record = { revision: "initial" };
	const effects: string[] = [];
	const job = gate.run(
		"endpoint",
		cancel.signal,
		async () => record,
		async () => {
			reading.resolve();
			await resume.promise;
			return record;
		},
		(_snapshot, guard) =>
			guard.dispatch(async () => {
				effects.push("start");
				return "response";
			}),
		() => {
			effects.push("publish");
		},
	);
	const refused = assert.rejects(job, { message: "cancelled" });
	try {
		await reading.promise;
		cancel.abort(new Error("cancelled"));
	} finally {
		resume.resolve();
		await refused;
	}
	assert.deepEqual(effects, []);
});

it("runs a saved dispatch before a queued edit and releases the queue before the reply", async () => {
	const gate = newGate();
	const checking = Promise.withResolvers<void>();
	const approve = Promise.withResolvers<void>();
	const response = Promise.withResolvers<string>();
	let record = { revision: "initial" };
	const order: string[] = [];
	const job = gate.run(
		"cluster",
		undefined,
		async () => record,
		async () => {
			checking.resolve();
			await approve.promise;
			return record;
		},
		(_snapshot, guard) =>
			guard.dispatch(() => {
				order.push("dispatch");
				return response.promise;
			}),
	);
	const refused = assert.rejects(job, { message: changed.message });
	await checking.promise;
	const edit = gate.edit("cluster", undefined, async () => {
		order.push("edit");
		record = { revision: "replacement" };
		gate.invalidate("cluster");
	});
	try {
		approve.resolve();
		await edit;
		assert.deepEqual(order, ["dispatch", "edit"]);
	} finally {
		response.resolve("late reply");
		await refused;
	}
});

it("aborts an in-flight sibling when a required saved read fails", async () => {
	const gate = newGate();
	const siblingEntered = Promise.withResolvers<void>();
	const siblingAborted = Promise.withResolvers<void>();
	const record = { revision: "initial" };
	const read = async () => record;
	const unavailable = new Error("Required report unavailable");
	const job = gate.run("cluster", undefined, read, read, async (_snapshot, guard) => {
		const sibling = guard.dispatch(
			() =>
				new Promise((_resolve, reject) => {
					guard.signal.addEventListener(
						"abort",
						() => {
							siblingAborted.resolve();
							reject(guard.signal.reason);
						},
						{ once: true },
					);
					siblingEntered.resolve();
				}),
		);
		const required = guard.dispatch(async () => {
			await siblingEntered.promise;
			throw unavailable;
		});
		return Promise.all([required, sibling]);
	});
	await assert.rejects(job, (error) => error === unavailable);
	await siblingAborted.promise;
});
