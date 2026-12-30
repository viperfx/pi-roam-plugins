// The owner preference -> store sync the server runs for `viperfx.dreamwiki`.
//
// `server.ts` subscribes to the owner's `SynthPreference`/`TargetSessionPreference` and funnels each value through
// these helpers while a person principal holds `DreamwikiService` (the web Preferences pane holds it so the sync is
// live while the owner edits). The principal-less nightly job and "consolidate now" then read the persisted config.
//
// Each helper only writes when the value actually changed, so an unchanged subscription tick is a no-op (no churn, no
// needless marker advance). Extracted here so the exact write path the subscription takes is unit-testable without a
// server/web harness.

import type { RecallConfig, SynthConfig } from "../contract.ts";
import type { SignalStore } from "../store.ts";

/** Persist the owner's synthesis config into the store when it differs from what's stored. Returns whether it wrote. */
export function syncSynthConfig(store: SignalStore, next: SynthConfig): boolean {
	if (JSON.stringify(store.synthConfig()) === JSON.stringify(next)) return false;
	store.setSynthConfig(next);
	return true;
}

/** Persist the owner's target session into the store when it differs from what's stored. Returns whether it wrote. */
export function syncTargetSession(store: SignalStore, next: string | null): boolean {
	if (store.targetSession() === next) return false;
	store.setTargetSession(next);
	return true;
}

/** Persist the owner's recall config into the store when it differs from what's stored. Returns whether it wrote. */
export function syncRecallConfig(store: SignalStore, next: RecallConfig): boolean {
	if (JSON.stringify(store.recallConfig()) === JSON.stringify(next)) return false;
	store.setRecallConfig(next);
	return true;
}
