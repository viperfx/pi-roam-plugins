# CRM mbox import

Use this workflow when the user supplies an Apple Mail export, a Unix mbox, or a directory containing exported mail and wants it registered in the CRM.

The `rcarmo__crm__archive__import` tool already implements the parser. Do not write a separate parser or use ad-hoc SQL. It:

- recognises mbox from content, including Apple Mail's `Name.mbox/mbox` bundle layout;
- reads large mboxes incrementally;
- parses MIME and quoted-printable content with `postal-mime`;
- derives direction from registered user identities;
- reconstructs threads from `References`, then `In-Reply-To`, then `Message-ID`;
- stores the complete compressed raw message as the source of record;
- deduplicates by raw SHA-256 and `Message-ID`;
- retains malformed messages for later `reindex` when possible.

## Required workflow

### 1. Stage the mailbox

Find the accessible CRM archive with `pi__things__workspace__things({ kind: "rcarmo__crm__archive" })`. Call its ID `archive`. Ask the server operator to put the attachment or export in the archive’s private **imports** folder using server filesystem access. The CRM archive Settings does not show server paths. The agent cannot pass an arbitrary server path.

For an Apple Mail bundle, stage the whole directory or its `mbox` file. Keep the original file extension when available. Ask the operator for an SQLite backup before the first import from a new mailbox. Use SQLite online backup or copy the archive when the Pi is stopped; do not copy companions from a live database as separate files.

### 2. Confirm identities

Call `rcarmo__crm__archive__identities({ archive })`. Register each user-confirmed address using `rcarmo__crm__archive__register_identity({ archive, request: { address: "me@example.com" } })`. Never register a correspondent’s address as yours.

### 3. Import

```js
await tools.rcarmo__crm__archive__import({ archive, request: { path: "export.mbox" } })
```

Omit `path` to scan the entire staged folder. Check `seen`, `imported`, `duplicates` and `failed`. Investigate failures before reconciling records. A retry deduplicates messages already saved.

### 4. Review reconciliation proposals

Call the archive tools `triage`, `duplicates`, `messages` and `orgs` with `{ archive, request: {} }`. After the person reviews a batch, call the matching `apply_*` tool with `{ archive, request: { apply: true, previewHash } }`. Include the same optional `limit` and, for triage, `status`. Apply changes only the displayed records. For `orgs`, the preview lists the contacts and the destination for each group; it skips ambiguous matches. Preview again for the next batch or if the targets change. Message duplicate reconciliation prefers the sent copy with a Message-ID.

Do not use `forget`, `drop` or direct SQL during normal import.

### 5. Reconstruct the requested domain

For hardware-review mail:

1. Search likely review messages with `rcarmo__crm__archive__search`, using subjects and bodies such as `review`, `sample`, `loan`, `tracking`, `published`, `return`, and product names.
2. Read each relevant conversation with `rcarmo__crm__archive__thread`; do not infer state from a single latest message when a whole thread exists.
3. Use `rcarmo__crm__archive__brief` before changing a contact or opening a pipeline.
4. Match/create the organisation and correct named contacts.
5. Open or update one `kind=review` pipeline per distinct product/review request.
6. Link the relevant contacts to the pipeline.

Review stages are:

```text
identified → pitched → accepted → received → published → returned
                                          ↘ declined
```

Use the highest stage explicitly supported by the thread:

- `identified`: target/product exists, but no request was sent;
- `pitched`: an outbound review request was sent;
- `accepted`: the vendor explicitly agreed or committed a sample;
- `received`: delivery or receipt is confirmed;
- `published`: the review URL/publication is confirmed;
- `returned`: return shipment or receipt by the vendor is confirmed;
- `declined`: the vendor explicitly refused, could not provide, or made the request unavailable.

Do not skip to `received` from a tracking number alone. Do not mark `returned` merely because return was discussed. Use `declined` only for an explicit negative outcome, not silence. Keep tracking numbers, publication URLs, embargoes, return deadlines, and decline reasons in pipeline `meta`, `ref`, or concise notes.

When one email thread moves on to a new product, create a separate product pipeline even if it shares the old thread root. For example, a published Example device conversation that later pitches a Sample accessory represents two review pipelines.

### 6. Report the result

Return a compact summary with:

- source file and backup path;
- import counts;
- contacts and organisations created/updated;
- review pipelines created/advanced;
- duplicate proposals applied or left pending;
- ambiguous threads needing user judgement;
- stale outbound requests and follow-ups due.

## Safety and quality rules

- The mailbox and stored raw messages are the source of truth.
- Preserve Message-IDs and raw bytes.
- Import first; derive CRM state second.
- Preview all reconciliation actions before applying.
- Never bulk-advance review stages from keywords alone.
- Never create a duplicate pipeline when an existing product pipeline can be updated.
- Keep the user's own addresses out of contacts.
- Shared addresses such as `press@`, `marketing@`, or `support@` may be service contacts; retain named correspondents separately when available.
- If a thread or product mapping is ambiguous, leave it unchanged and report it.
