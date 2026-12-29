import { BACKGROUND_CONTEXT, type SessionId, withAbortSignal } from "@earendil-works/pi-roam/v1";
import type { ConversationKey, ModelChoice } from "@earendil-works/pi-roam/v1/harness";
import { useHeld, useMessages } from "@earendil-works/pi-roam/v1/web";
import { useEffect, useRef, useState } from "react";
import { LoadingStatus } from "../../shared/loading-status/loading-status.tsx";
import { type PaneRead, PaneReadCache } from "../../shared/pane-read-cache/cache.ts";
import { DisclosureChevron } from "./disclosure.tsx";
import { messages } from "./messages.ts";
import { type ModelUsageStretch, SubscriptionsModelUsage } from "./model-usage.ts";
import { modelTokenTotal } from "./model-usage-number.ts";
import { TokenHistory } from "./token-bars.tsx";

export type ActiveModel = { session: SessionId; conversation: ConversationKey; choice: ModelChoice };
const READ = ["revision"] as const;
type TimedStretch = { stretch: ModelUsageStretch; refreshAt: number } | null;
const queries = new PaneReadCache<TimedStretch>(8);
const numbers = new Intl.NumberFormat();
type ModelUsage = { model: string } & (
	| { kind: "loading" | "unavailable" }
	| { kind: "ready"; stretch: ModelUsageStretch }
);

/** Pane/rail geometry changes are rare. Don't poll a background tab or a pane hidden by the layout. */
export function useModelUsageVisible(elements: readonly HTMLElement[]): boolean {
	const [intersecting, setIntersecting] = useState<ReadonlySet<Element>>(() => new Set());
	useEffect(() => {
		if (elements.length === 0) {
			setIntersecting((old) => (old.size === 0 ? old : new Set()));
			return;
		}
		const visible = new Set<Element>();
		const observer = new IntersectionObserver((entries) => {
			for (const { target, isIntersecting, intersectionRect } of entries) {
				if (isIntersecting && intersectionRect.width > 0 && intersectionRect.height > 0) visible.add(target);
				else visible.delete(target);
			}
			setIntersecting((old) =>
				old.size === visible.size && [...old].every((el) => visible.has(el)) ? old : new Set(visible),
			);
		});
		for (const element of elements) observer.observe(element);
		return () => observer.disconnect();
	}, [elements]);
	return elements.some((el) => intersecting.has(el));
}

export function useModelUsage(target: ActiveModel | undefined, visible: boolean): ModelUsage | undefined {
	const [foreground, setForeground] = useState(() => document.visibilityState !== "hidden");
	const track = target !== undefined && visible;
	useEffect(() => {
		if (!track) return;
		const update = () => setForeground(document.visibilityState !== "hidden");
		update();
		document.addEventListener("visibilitychange", update);
		return () => document.removeEventListener("visibilitychange", update);
	}, [track]);
	const hold = useHeld(
		SubscriptionsModelUsage,
		target && visible && foreground ? { session: target.session, conversation: target.conversation } : undefined,
		READ,
	);
	const client = hold.kind === "ready" ? hold.held.plain : undefined;
	const revision = hold.kind === "ready" ? hold.held.data.revision : undefined;
	const provider = target?.choice.provider;
	const model = target?.choice.model;
	const key = target ? JSON.stringify([target.session, target.conversation, provider, model]) : undefined;
	const [value, setValue] = useState<{
		source: NonNullable<typeof client>;
		key: string;
		stretch: ModelUsageStretch | null;
	}>();
	const previousClient = useRef(client);
	const denied = hold.kind === "unavailable" || hold.kind === "failed";
	useEffect(() => {
		if (client) previousClient.current = client;
		if (key && denied && previousClient.current) {
			queries.forget(previousClient.current);
			previousClient.current = undefined;
		}
	}, [client, denied, key]);
	useEffect(() => {
		if (!key || !provider || !model || !client || revision === undefined) return;
		let active = true;
		let pending: PaneRead<TimedStretch> | undefined;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const cacheKey = JSON.stringify([key, revision]);
		const read = () => {
			if (!active || document.visibilityState === "hidden") return;
			const request = queries.read(
				client,
				cacheKey,
				async (signal) => {
					const stretch = await client.stretch({ provider, model }, withAbortSignal(signal, BACKGROUND_CONTEXT));
					return stretch
						? {
								stretch,
								refreshAt: stretch.refreshAfterMs === null ? Infinity : Date.now() + stretch.refreshAfterMs,
							}
						: null;
				},
				{ expiresAt: (now, result) => (result ? Math.min(result.refreshAt, now + 30_000) : now) },
			);
			pending = request;
			const finish = (result: TimedStretch) => {
				request.release();
				pending = undefined;
				if (!active || document.visibilityState === "hidden") return;
				setValue({ source: client, key, stretch: result?.stretch ?? null });
				if (result && Number.isFinite(result.refreshAt))
					timer = setTimeout(read, Math.max(0, result.refreshAt - Date.now()));
			};
			if (request.cached) finish(request.cached.value);
			else void request.promise.then(finish, () => finish(null));
		};
		read();
		return () => {
			active = false;
			clearTimeout(timer);
			pending?.release();
		};
	}, [client, key, model, provider, revision]);
	if (!model) return undefined;
	if (denied) return { kind: "unavailable", model };
	if (!client || !value || value.key !== key || value.source !== client) return { kind: "loading", model };
	return value.stretch ? { kind: "ready", model, stretch: value.stretch } : { kind: "unavailable", model };
}

export function useModelUsageLabel(usage: ModelUsage | undefined): string | undefined {
	const { t } = useMessages(messages);
	if (!usage) return undefined;
	if (usage.kind === "loading") return t("modelUsageLoading");
	if (usage.kind === "unavailable") return t("modelUsageUnavailable");
	if (usage.kind === "ready") {
		const histogram = usage.stretch.histogram;
		if (!histogram) return t(usage.stretch.partial ? "modelUsageEmptyPartial" : "modelUsageEmpty");
		const tokens = t("modelUsageBinTotal", numbers.format(histogram.total), histogram.total === 1);
		return t(usage.stretch.partial ? "modelUsageTotalAtLeast" : "modelUsageTotal", tokens, usage.model);
	}
	return undefined;
}

export function ModelUsageChart({ usage, initiallyOpen = true }: { usage: ModelUsage; initiallyOpen?: boolean }) {
	const { t } = useMessages(messages);
	const histogram = usage.kind === "ready" ? usage.stretch.histogram : null;
	const [open, setOpen] = useState<boolean | undefined>(undefined);
	const expanded = open ?? initiallyOpen;
	const status = (() => {
		if (usage.kind !== "ready") {
			return usage.kind === "loading" ? t("modelUsageLoading") : t("modelUsageUnavailable");
		}
		if (!histogram) return t(usage.stretch.partial ? "modelUsageEmptyPartial" : "modelUsageEmpty");
		const tokens = t("modelUsageBinTotal", modelTokenTotal(histogram.total), histogram.total === 1);
		return t(usage.stretch.partial ? "modelUsageRecordedAtLeast" : "modelUsageRecorded", tokens);
	})();

	return (
		<details
			className="subscriptions-model-usage subscription-account"
			data-subscriptions-model-usage={usage.kind}
			open={expanded}
			onToggle={(event) => {
				const details = event.currentTarget;
				if (event.target === details && details.open !== expanded) setOpen(details.open);
			}}
		>
			<summary>
				<DisclosureChevron />
				<span className="subscriptions-model-heading">
					<span className="subscription-name" title={usage.model}>
						{t("modelUsageTitle")} <small>· {usage.model}</small>
					</span>
					{!expanded ? (
						<small className="subscriptions-model-status" data-subscriptions-model-status="">
							{status}
						</small>
					) : null}
				</span>
			</summary>
			{expanded ? (
				<div className="subscription-account-body subscriptions-model-body">
					{usage.kind === "ready" && histogram ? (
						<>
							<TokenHistory key={usage.model} histogram={histogram} />
							<small className="subscriptions-model-total">{status}</small>
							<div className="subscriptions-model-legend">
								<span data-part="cached">{t("modelUsageCacheReads")}</span>
								<span data-part="other">{t("modelUsageOtherTokens")}</span>
							</div>
						</>
					) : usage.kind === "loading" ? (
						<LoadingStatus label={status} />
					) : (
						<small>{status}</small>
					)}
				</div>
			) : null}
		</details>
	);
}
