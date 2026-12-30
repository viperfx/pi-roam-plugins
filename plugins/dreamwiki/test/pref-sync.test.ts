// The owner preference -> store sync the server runs while a person holds `DreamwikiService` (the web Preferences pane
// holds it so this path is live — the fix in 0.3.1). These exercise the exact write path the subscription takes: a
// changed value is persisted, an unchanged one is a no-op, so the principal-less nightly job reads the owner's choice.

import assert from "node:assert/strict";
import { it } from "node:test";
import { DEFAULT_RECALL, type RecallConfig, type SynthConfig } from "../contract.ts";
import { syncRecallConfig, syncSynthConfig, syncTargetSession } from "../src/pref-sync.ts";
import { SignalStore } from "../store.ts";

const withModel: SynthConfig = {
	enabled: true,
	model: { provider: "prov-thing-id", model: "claude-haiku-4-5", thinking: "off" } as unknown as SynthConfig["model"],
	prompt: "Consolidate the day.",
};

it("persists a changed synth config and leaves an unchanged one untouched", () => {
	const store = new SignalStore(":memory:");
	try {
		// A real owner edit (the pane's ModelPicker write, delivered by the server subscription) reaches the store.
		assert.equal(syncSynthConfig(store, withModel), true);
		assert.deepEqual(store.synthConfig(), withModel);
		assert.equal(store.synthConfig().model?.model, "claude-haiku-4-5");

		// A repeat tick with the same value writes nothing (deep-equal guard).
		assert.equal(syncSynthConfig(store, { ...withModel }), false);
		assert.deepEqual(store.synthConfig(), withModel);

		// A further edit (disable synthesis) is persisted again.
		const disabled: SynthConfig = { ...withModel, enabled: false, model: null };
		assert.equal(syncSynthConfig(store, disabled), true);
		assert.deepEqual(store.synthConfig(), disabled);
	} finally {
		store.close();
	}
});

it("persists a changed recall config and leaves an unchanged one untouched", () => {
	const store = new SignalStore(":memory:");
	try {
		// Default until the owner opts in.
		assert.deepEqual(store.recallConfig(), DEFAULT_RECALL);
		assert.equal(store.recallConfig().enabled, false);

		const enabled: RecallConfig = { ...DEFAULT_RECALL, enabled: true, budget: "high", everyTurns: 5 };
		assert.equal(syncRecallConfig(store, enabled), true);
		assert.deepEqual(store.recallConfig(), enabled);

		// Same value again: no write.
		assert.equal(syncRecallConfig(store, { ...enabled }), false);

		// The key-file path/env name are config; the bearer token is never stored.
		assert.equal(store.recallConfig().apiKeyEnv, "HINDSIGHT_API_TENANT_API_KEY");
	} finally {
		store.close();
	}
});

it("persists a changed target session and leaves an unchanged one untouched", () => {
	const store = new SignalStore(":memory:");
	try {
		assert.equal(store.targetSession(), null);

		// The owner picks a Memory session in the pane; the server subscription persists it.
		assert.equal(syncTargetSession(store, "01a29f30-8cb2-73c8-8265-a086e56a06b3"), true);
		assert.equal(store.targetSession(), "01a29f30-8cb2-73c8-8265-a086e56a06b3");

		// Same value again: no write.
		assert.equal(syncTargetSession(store, "01a29f30-8cb2-73c8-8265-a086e56a06b3"), false);

		// Clearing the choice (back to "No target session") is persisted.
		assert.equal(syncTargetSession(store, null), true);
		assert.equal(store.targetSession(), null);
	} finally {
		store.close();
	}
});
