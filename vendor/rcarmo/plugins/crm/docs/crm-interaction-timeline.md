# CRM interaction timeline

This doc describes rendering bounded CRM interaction histories as a compact, interactive timeline. It supports job, review, engagement, relationship, and other professional interactions.

## Safety and source model

- Use the CRM archive tools as the source of truth for archived contacts, messages, and pipelines.
- Do not read or query `crm.db` directly.
- Call `rcarmo__crm__archive__brief` before interpreting a person's history, then use
  `rcarmo__crm__archive__thread` for complete chronological messages.
- Supplement CRM data only with user-supplied atomic records or calendar activity
  when necessary. Label each event's source accurately.
- Deduplicate by `Message-ID`, sender, timestamp, and substantive content. Quoted
  chains and duplicate attachment exports are not separate events.
- Never infer a pipeline stage, mandate, acceptance, delivery, publication, or
  meeting outcome merely from an invitation or discussion.
- This view is read-only. The widget must not mutate CRM or submit stage changes.
- Omit raw email bodies, email addresses unless needed for disambiguation,
  credentials, meeting links, passcodes, phone numbers, tracking secrets, and
  other private payloads. Use short factual summaries.

## Collection workflow

1. Identify the requested people, organisations, pipelines, or interaction threads.
2. Find an accessible archive with `pi__things__workspace__things({ kind: "rcarmo__crm__archive" })`. Set `archive` to its Thing ID.
3. For each person, call `rcarmo__crm__archive__brief` before analysis.
4. Fetch bounded chronology with `rcarmo__crm__archive__thread({ archive, request: { contactId, limit, chars } })`.
5. When the request is pipeline-led, call `rcarmo__crm__archive__pipelines({ archive, request: { kind } })` and map the
   relevant pipeline records to their people and messages.
6. Add user-provided/calendar events only where they represent distinct atomic
   activity not already archived in CRM.
7. Normalize and redact the data into the snapshot schema below.
8. Render the snapshot with the bundled script. With the person’s approval, show it in a CRM-authorised session or workspace as a Pi Roam HTML widget.

## Snapshot schema

```json
{
  "title": "CRM interaction timelines",
  "subtitle": "Atomic interactions; duplicate quoted messages omitted",
  "generatedAt": "2026-08-30T18:00:00Z",
  "timezone": "Europe/Lisbon",
  "threads": [
    {
      "id": "job-13",
      "title": "Example search — Riley Example",
      "kind": "job",
      "context": "Executive search",
      "status": "Conversation scheduled",
      "events": [
        {
          "id": "crm-562",
          "occurredAt": "2026-08-27T19:43:25Z",
          "direction": "out",
          "type": "email",
          "actor": "Taylor",
          "summary": "Direct introduction and updated CV",
          "source": "crm",
          "sourceId": 562
        },
        {
          "id": "calendar-meeting-13",
          "occurredAt": "2026-09-07T16:00:00Z",
          "direction": "neutral",
          "type": "meeting",
          "actor": "Taylor + Riley",
          "summary": "Planned 45-minute conversation",
          "source": "calendar"
        }
      ]
    }
  ]
}
```

Allowed values:

- `kind`: `job`, `review`, `engagement`, `relationship`, `other`
- `direction`: `in`, `out`, `neutral`
- `type`: `email`, `meeting`, `call`, `note`, `pipeline`, `shipment`,
  `publication`, `other`
- `source`: `crm`, `calendar`, `attachment`, `user`, `derived`, `other`

Use globally unique event IDs within one snapshot. Prefixing the source—such as
`crm-562`, `attachment-2372`, or `calendar-abc`—is sufficient.

## Rendering

Run the plugin's bundled renderer with the Pi's Node.js runtime, relative to the plugin folder:

```bash
node timeline-render.ts \
  --input generated/interactions.json \
  --output generated/interactions.html
```

Use `pi__html_widgets__widget__make({ name, html })` with the rendered HTML, then `pi__things__workspace__open({ thing: widget })` with the returned ID. Check the widget destination’s access: a widget copies the snapshot and its viewers do not need CRM access. Search and filters run locally, without state writes or external requests. If the widget tools are unavailable, offer a standalone HTML file when requested.

Attach the HTML only if the user explicitly requests a downloadable artifact.

## Presentation rules

- Use the requested IANA timezone; default to `Europe/Lisbon` only when it is the
  user's established local timezone.
- Keep events in chronological order; the renderer also sorts them defensively.
- Prefer one thread per real conversation, pipeline, product review, engagement,
  or durable professional relationship.
- Split materially separate email subjects or interaction phases when that makes
  chronology clearer; a person can therefore have multiple threads.
- Status is descriptive, not a CRM mutation. Phrase it conservatively—for example
  `profile registered`, `awaiting reply`, `sample dispatched`, or `no active vacancy`.
- Preserve gaps and response cadence; the widget calculates elapsed time between
  events and end-to-end duration.

## Files

- `timeline-render.ts` — validator and self-contained renderer
- `generated/` — optional transient snapshots and HTML; do not package private data
