---
name: ask-person
description: Ask a person for one decision, wait for their explicit reply, and keep unanswered choices open. Use the best available request tool or ask in chat.
---

# Ask a person

Use this when only a person can choose a direction, settle a trade-off or approve a specific next action. Do not ask them to decide something the task already authorises.

1. Discover the tools actually available in this conversation. In Pi Roam Code Mode, look for `rcarmo__decisions__ask_person` in `rcarmo__decisions`. Prefer it when present; otherwise look for `pi__things__workspace__ask` in `pi__things__workspace`. Read the discovered signature. Do not assume either tool is installed.
2. Ask one decision per form. Give it a short title and enough context to answer without opening this chat. For Decision requests, include 1–6 related questions. A choice question needs 2–6 distinct exact choices and a `suggested` list of their exact labels, or `[]` for no preference. Explain why a recommendation suits the goal. Allow multiple picks only when they can all be applied together. Use words for a question whose options are not known. Use only public references the person can recognise; never include secrets. The draft stays private, but a sent answer appears in the originating conversation.
3. If only Pi’s built-in Question tool is available, ask the single blocking question. If neither tool is available, ask that question in chat with the choices and your recommendation. Do not ask again in chat after a request was raised. A missing or ambiguous receipt is not a reason to raise a duplicate.
4. A receipt identifies the request; it does not contain a decision. Continue only on work that does not depend on the answer. Otherwise end the turn and wait for an explicit later reply. Do not poll, auto-fill a person’s reply, or approve your own request.
5. Apply only the answers the person actually sent. A partial reply identifies the remaining open questions. **Skip remaining**, decline, expiry, withdrawal and silence are not approval. If the person already answered elsewhere or the decision is obsolete, withdraw the existing request by its ID where available instead of opening a replacement.
