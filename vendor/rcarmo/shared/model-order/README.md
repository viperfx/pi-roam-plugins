# Model order

Use [ModelOrder](model-order.tsx) to rank models from least to most powerful in a pane or Settings, wherever an ordered model list is the setting: routing tiers, a fallback chain, an escalation ladder. The first row can be marked least powerful — and fallback, when you label it so — because that is the model a router can safely fall back to; both end labels are optional, and each row can carry its own `tierLabel` (least/standard/most, or any scheme) plus provider, price and capability hints. Nothing in the component knows about routing. People reorder by dragging a row's handle, by focusing the handle and pressing ArrowUp, ArrowDown, Home or End, or with the move buttons; every move is announced in a polite live region. The pure helpers in [model-order.ts](model-order.ts) do the reordering, so the behaviour is testable without a DOM.

Elanor has no reorderable list, so this composes its `IconButton` and `Chip` with Pi Roam's `ExpandLessIcon`/`ExpandMoreIcon` and the host's semantic tokens. It follows the pane's light or dark scheme, stacks its hints and controls in a narrow container, and drops its transitions under `prefers-reduced-motion`.

## Adopt it

Import from `../../shared/model-order/model-order.tsx` in the web facet (adjust the relative path). Hand it the models already in rank order and save what `onChange` reports:

```tsx
import { ModelOrder } from "../../shared/model-order/model-order.tsx";

<ModelOrder
	items={order.map((id) => ({
		id,
		label: nameOf(id),
		provider: providerLabel,
		priceHint: priceSummary(id), // e.g. "$0.30 / $1.20 per 1M"
		capabilityHint: capabilitySummary(id), // e.g. "Reasoning · 200k context"
		badge: offered.has(id) ? undefined : "Unavailable",
		tierLabel: tierOf(id), // optional, e.g. "Standard"
	}))}
	labels={{
		listLabel: messages.orderHeading(),
		leastPowerful: messages.leastPowerful(),
		fallback: messages.fallback(),
		mostPowerful: messages.mostPowerful(),
		empty: messages.orderEmpty(),
		dragHandle: (label) => messages.dragHandle(label),
		dragInstructions: messages.dragInstructions(),
		moveUp: (label) => messages.moveUp(label),
		moveDown: (label) => messages.moveDown(label),
		moved: (label, position, total) => messages.moved(label, position, total),
	}}
	onChange={(ids) => void saveOrder(ids)}
/>
```

`onChange` receives the full ordered id list and is not called for a no-op move (already first, already last, or a drag that lands where it started), so saving straight from it is safe. Duplicate ids keep their first row. `disabled` keeps the controls visible but inert and dims the list, for a save in flight; `readOnly` removes the handles and buttons entirely, for showing an order someone may not edit. A single model keeps its least-powerful marking with inert controls.

When the available models change under a saved order, reconcile before rendering with the pure helper, so a newly available model appends at the most-powerful end instead of silently becoming the fallback:

```ts
import { reconcileModelOrder } from "../../shared/model-order/model-order.ts";

const order = reconcileModelOrder(savedOrder, whitelistedIds);
```

## Consumers and the decisions they own

The Steward's Auto routing is the first consumer: its whitelist order is the tier order, and the first model is the default fallback when routing fails. A consumer that only needs an ordered list with no tiers omits `tierLabel` and the end labels. The component itself decides none of that:

- **What the order means.** Tiering, fallback policy and routing live in the consumer. This list only edits a ranking and marks its ends.
- **Storage and permissions.** Loading, saving and who may reorder go through the consumer's own configuration access checks. Sharing this source grants no access to another plugin's stored order.
- **Hints and badges.** `priceHint`, `capabilityHint` and `badge` are pre-formatted strings; formatting prices, judging capability and deciding a model is unavailable are the consumer's call. Omit a hint rather than inventing one.
- **Empty and unavailable models.** An empty list shows the `empty` label; whether unavailable models stay in the order (with a `badge`) or drop out via `reconcileModelOrder` is the consumer's semantics.

## Test

`model-order.test.ts` beside the pure module covers reordering, clamping, no-op identity, reconciliation and drop geometry; it runs under `bun test` when added to the repo's `test:repo` list, like the model-allowlist test. Each consumer also tests the rendered list through its own pane — drag, keyboard moves, announcements, disabled and read-only states, narrow width in both schemes. Stage `shared/` alongside `plugins/` when testing a single plugin.
