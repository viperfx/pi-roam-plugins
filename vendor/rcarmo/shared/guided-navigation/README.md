# Guided navigation

`createGuidedNavigation` lets one viewer offer a place to another: a map rectangle, a board card, a path. The receiving view can Show it once, Follow the sender until it navigates by hand, go Back to where it was, or Dismiss the offer. Every decision is local to one mounted view. The component owns no camera, transport, identity or permission.

Adapted from [pasevin/kurowire v0.16.1](https://github.com/pasevin/kurowire/tree/869974225e197ad592db5c8f6eea120a32da1650) (MIT; notice in [`../kurowire-MIT.txt`](../kurowire-MIT.txt)). See [Source and changes](#source-and-changes).

## Adopt it

```tsx
import { GuideBar, useGuidedNavigation } from "../../shared/guided-navigation/guide-bar.tsx";

const { navigation, state } = useGuidedNavigation<Rect, Camera, Camera>({
  scope: () => `${file}@${session}`,
  revision: () => revision,
  resolve: (rect) => fitRectangle(rect, size),      // undefined: the target is gone
  capture: () => camera.current,
  reveal: (to, { cause }) => camera.set(to, cause),  // cause: "show" | "follow", never a manual input
  restore: (was) => camera.set(was, "restore") !== false,
  isEditing: () => editor.hasFocus(),
}, { self: myViewKey });

// The plugin's own presence adapter calls this for each admitted frame.
navigation.receive({ id, by: { key, name, kind }, anchor: rect, scope, revision, seq, at, label });

// Wire the plugin's existing manual-navigation handlers (wheel, drag, Tab, arrow keys).
onManualNavigation(() => navigation.navigated());

<GuideBar state={state} actions={navigation} labels={labels} />
```

`GuideBar` is optional. A plugin can read `state` and draw its own offer.

### The host

| Callback | Supplied by the plugin |
| --- | --- |
| `scope()`, `revision()` | The resource and session this view shows now. A guide made for another scope is dropped. A guide for another revision is dropped, and `sync()` drops an offer that went stale. |
| `resolve(anchor, signal)` | Turns the opaque anchor into what `reveal` needs. Return `undefined` when it is gone. May return a promise. Honour `signal`. A late answer is ignored. |
| `capture()` / `restore(memory)` | The local position (a camera, a scroll offset). Return `false` from `restore` when it can't be restored. |
| `reveal(target, { cause, guide })` | Moves the view. It must not move focus, select, open an editor or write content. Label the update with `cause` so it isn't read as local navigation. |
| `isEditing()` | Whether a field is being edited. A followed guide then becomes an offer. |

Two fixtures in [`fixtures.ts`](fixtures.ts) show how different callers fit one interface. A map host resolves a world rectangle to a camera that fits the rectangle without stretching, in a wide or a narrow view. A board host resolves a card id to its lane and index, and drops a deleted card.

### What the plugin does

- **Transport and identity.** Build `Guide` objects from frames you admitted. `by.key` identifies one view of one participant, so two tabs of one person have two keys. Pass your own as `self`. Presence pointers stay in [Presence cursor](../presence-cursor/README.md).
- **Timeouts and revocation.** Set `expiresAt` on the guide, and call `revoke(id)`, `peerGone(key)`, `sync()` or `reset()` when access changes, a peer leaves, the revision moves or a connection is restored. Nothing resumes by itself after `reset()`.
- **Manual navigation.** Call `navigated()` from existing wheel, drag and key handlers. It ends Follow, and the next jump remembers a fresh Back position. Calls made from inside our own `reveal` are ignored.
- **Typing out of sight.** Call `editingOutOfSight()` from the editor's own input handler to bring the person back. There is no document-wide listener.

## Behaviour

- Offering never moves the view. Show and Follow are explicit. Only a followed actor's guide moves the view without a press.
- One Back position holds the place before the first jump of a series. A second jump keeps it. A hand movement in between replaces it.
- A guide is dropped when it is your own, for another scope or revision, expired, a repeat (same id, or the same place from the followed actor), or an older `seq` from that actor.
- Two simultaneous offers resolve the same way in every view: the later `at`, then the greater actor key, then the greater id. Clocks are the caller's concern.
- Dismiss hides an offer in this view only. The id is remembered so that a redelivery isn't offered again. A new guide has a new id.
- No timers, animation frames or document listeners. Teardown aborts pending resolution and clears subscriptions.

## Limitations

- The controller does not publish anything. Sharing a viewport or a selection, and who may see it, belong to the plugin's own protocol.
- Focus: after a press inside `GuideBar`, if the pressed button left the page and focus fell to the body, focus moves to Back or Stop following, else to the bar. An update from a remote guide never moves focus. No browser fixture covers this yet: each consumer's fixture must check where focus lands and that a remote update leaves it alone.
- Reveals are not retried until a target appears. `resolve` may wait, and a late `resolve` is bounded by the next guide, `reset()` or teardown.
- Tests use synthetic hosts. Verification against a real map camera and a Kanban scroll container belongs to each consumer.

## Test

```sh
bun test shared/guided-navigation
```

[`guided.test.ts`](guided.test.ts) covers both fixtures, aspect ratios, stale and out-of-order frames, tie-breaks, dismissal, async resolution, editing, Back, reset and teardown with a person, a second tab, an agent and a view of another session. [`guide-bar.test.tsx`](guide-bar.test.tsx) covers the markup.

## Source and changes

Source commit: `869974225e197ad592db5c8f6eea120a32da1650` (v0.16.1).

| Original | Kept | Changed |
| --- | --- | --- |
| `grid/guided.ts` | The `Before` record and one Back position that survives a second jump (`useMoves.move`). Back reports when its place is gone (`back`). Offered versus applied moves (`onAsked`). | `touched` becomes the caller's `navigated()`. The document-wide `useTouched`, `isAnythingOpen`, `hasDraft` and `whyNot` are dropped. A move for the person an operator waits for is dropped, since it infers consent. |
| `grid/view.ts` | The `show` / `bringIntoView` idea: resolve a place, then reveal it, and cancel when the place is gone. | `PATIENCE` frame polling becomes an async `resolve`. Sectors, crews and `Scene` are gone. |
| `grid/kept-card.ts` | Typing in a field that is out of sight brings the person back (`useKeptCard`'s `onTyped`). | The `beforeinput` and `focusout` listeners on `document` become `editingOutOfSight()`, and `isEditing()` guards a followed move. |

The offer, Follow and `GuideBar` surface, the scope, revision and sequence checks, deterministic tie-breaking and local dismissal are new.
