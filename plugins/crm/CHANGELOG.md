## [0.2.0] - 2026-12-29

- Require matching previews for contact triage, organisation reconciliation, Graph imports and attachment writes. CRM refuses changed targets and writes only the displayed batch. Graph apply refuses selections above 100 messages.
- Preserve organisations when forgetting their last contact and keep private storage paths out of errors.
- Show a selectable archive ID in Settings and clear linked record snapshots when Archive Read is withdrawn.

## [0.1.3]

- Fail closed on calendar MIME parts instead of returning parser-normalized attachment bytes and hashes.
- Truncate Unicode attachment metadata and raw previews by code point without splitting surrogate pairs; sanitize display controls and bound raw previews before decompression.
- Align the MIME part budget with the declared attachment index and use `index` consistently in attachment documentation.
- Keep archive Settings and tool contracts free of server-path and direct-database exposure.

## [0.1.2]

- List MIME attachment metadata and download exact bytes into the conversation's working folder with a dry run and explicit confirmation.
- Bound attachment transfers to 16 MiB and decoded raw messages to 32 MiB before MIME parsing; preserve the original raw message in SQLite.

## [0.1.1]

- Use native Pi Roam rows for linked record fields, with wrapping for long values; keep staging under operator control without exposing server paths.
- Add consistent loading, unavailable and empty states while preserving archive permissions and record identities.

## [0.1.0]

- Add workspace CRM archives and contact and organisation links. Store each archive in one Node SQLite database.
- Import `.eml` and mbox exports, search correspondence and track job, review and engagement pipelines. Keep original MIME and rebuild derived fields from it.
- Preview and import selected Microsoft Graph mail using an operator-configured token source. Ship the import, Graph and interaction timeline workflows as plugin docs.
