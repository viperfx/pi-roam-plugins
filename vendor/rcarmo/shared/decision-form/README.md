# Decision form

`DecisionForm` asks a person one to six questions with choices, notes and suggestions, and returns a projected answer when they submit the form. It owns no permissions, storage, network calls or delivery. The caller supplies the draft, the status and what happens on submit, defer or decline.

Adapted from [pasevin/kurowire v0.16.1](https://github.com/pasevin/kurowire/tree/869974225e197ad592db5c8f6eea120a32da1650) (MIT; notice in [`../kurowire-MIT.txt`](../kurowire-MIT.txt)). See [Source and changes](#source-and-changes).

## Adopt it

```tsx
import { DecisionForm } from "../../shared/decision-form/decision-form.tsx";
import { formStatus } from "../../shared/decision-form/decisions.ts";

const [reply, setReply] = useState(EMPTY_REPLY);          // private to this view

<DecisionForm
  decision={{ about, questions }}                          // stable question ids
  reply={reply} onReply={setReply}
  status={formStatus({ mayAnswer, iReplied, settled, outcome, submitting, current })}
  onSubmit={(answer, answered) => review(answer, answered)}            // stage a choice for review
  onDefer={() => close()}                                  // optional; leaves it open
  onDecline={() => decline()}                              // optional; explicit
  mode="compact" error={error} labels={labels} />
```

- **Compact and full.** `full` shows the heading, numbers and a "to all of it" field when several questions are open. `compact` shows only the questions.
- **Rows.** Single or multiple choice as pressed buttons over native controls, optional notes in one's own words, `because` text, and a mark where an option is suggested.
- **Choices only.** Set `choicesOnly` when every question has predefined choices and no free-text answer is supported. This hides both kinds of text field and excludes their contents from submission. Supply the local action name through `labels.send`.
- **Option Markdown.** Set `choiceMarkdown(id, choice)` to return a display-only `title` and optional `lines` (up to six). Keep each string within 160 characters. Elanor parses one paragraph. Only emphasis, strong text, strikethrough and inline code render as formatting. Links and images have no interactive element. Unsupported syntax stays literal. The choice string still identifies the pick and is submitted unchanged.
- **Suggestions** fill only questions nothing was said to, and only open ones. They never overwrite an answer and never send.
- **Defer and decline.** Each button appears only if its callback is given. Defer leaves the item open. Decline is an explicit, separate choice. `declineText` says that it is neither a yes nor a no. Neither counts as consent.
- **Keys.** A number picks, Enter goes on, a letter begins one's own words, Ctrl/⌘+Enter sends and Escape gives the keys back. Keys the form handles don't reach a parent such as a composer. [Keys already handled elsewhere](../draft-keys/README.md) pass through without moving focus or submitting the reply.
- **Bounds.** `MAX` and `MOST` limit text and counts. `checkDecision` validates the question set, `prepareSubmission` filters and validates visible answers, and `clampReply` bounds a restored draft.
- **Stable ids.** A reply is keyed by question id, so a reordered checklist doesn't misplace an answer.

### What the plugin does

- **Authority.** Say who can answer. `formStatus` turns the owner's facts into one state: `open`, `pending`, `read-only`, `replied`, `settled` or `stale`. Recheck `mayAnswer` after a refresh or reconnect before the form is enabled.
- **Replied is not settled.** A quorum request stays `replied` after my response: the form is disabled and cannot submit again. A first-response request becomes `settled` when somebody else answers: the form is disabled, shows the outcome the owner permits and never submits again or shows the other draft.
- **Drafts.** Send projects only visibly answered, open questions. An overall answer is absent if its field is hidden. Projection leaves the private draft intact. A `read-only` or `settled` form shows the questions without any draft values. Keep `reply` per person, request and view. This component never publishes typing. A second tab has its own draft.
- **Delivery.** `replyText` and `declineText` return text for the caller to place. If the answer goes to a conversation, say so in the explanation: readers of that conversation see it.
- **Errors.** Pass a refusal or failure as `error`. The form keeps the draft.

## Limitations

- No request, queue, server draft or partial-answer protocol. No transcript insertion or polling for where to appear.
- No file links or "meanwhile" line from the original.
- The star for a suggestion is a plain character. Pass no icon dependency.
- The catalogue specimen exercises the static form controls and previews text. The browser test exercises the React form’s keyboard and focus behaviour.

## Test

```sh
bun run test:shared
```

[`decision-form.test.ts`](decision-form.test.ts) covers the reply text, suggestions, id stability, validation, decline versus defer, visible-field projection, and `formStatus` for a first-response request, a quorum request, a viewer and a stale draft. [`decision-form.component.test.tsx`](decision-form.component.test.tsx) covers choice keys, Enter, Shift-letter, focus, parent key isolation and hidden draft values. Fixtures: a proposed [checklist ordering and a goal blocker](fixtures.ts).

## Source and changes

Source commit: `869974225e197ad592db5c8f6eea120a32da1650` (v0.16.1).

| Source | Copied behaviour |
| --- | --- |
| [`questions/kept.ts`](https://github.com/pasevin/kurowire/blob/869974225e197ad592db5c8f6eea120a32da1650/questions/kept.ts) | [Limits, answered-field detection and answer formatting](upstream/kept.ts). |
| [`questions/form.tsx`](https://github.com/pasevin/kurowire/blob/869974225e197ad592db5c8f6eea120a32da1650/questions/form.tsx) | [Suggestion filling](upstream/suggestions.ts), [choice toggle, row and form keys, focus](upstream/forms.ts) and [the free-text field](upstream/words.tsx). |
| [`questions/place.ts`](https://github.com/pasevin/kurowire/blob/869974225e197ad592db5c8f6eea120a32da1650/questions/place.ts) | [Scroll calculation for the focused row](upstream/forms.ts) with a form-local scroll selector. No placement service or polling. |

The excerpts retain the MIT notice and their original function bodies. The adapter maps stable IDs to the original positional inputs. It scopes handled keys to the form, bounds draft text, and owns status, visibility and the Send boundary. No Kurowire runtime dependency or server draft code is included.

## Plan and Goals integration

[Plan](../../plugins/plan/order-review.tsx) compares the person’s unsaved order or an agent’s revision-bound proposal with the saved task order. **Use in draft** applies the selected order locally, including an agent’s proposal or the saved order. Only the existing save and submission actions publish changes. The review closes on a draft or revision change, loss of write access or a pending save.

The two catalogue examples use synthetic data. Goals does not use this form. Its blocker has no structured choices or answer delivery path.
