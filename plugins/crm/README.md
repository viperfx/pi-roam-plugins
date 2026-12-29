# CRM

Keep contacts, organisations and job, review or consulting pipelines alongside a searchable archive of original email. Add a **CRM archive** to a restricted Pi Roam workspace to give its people and agents access to that dataset.

## Set up an archive

Enable `rcarmo.crm` in **Settings → This Pi → Plugins**. A workspace editor can add **CRM archive** using **+ New**. Sharing the workspace can give access to its archive, including message bodies and attachments embedded in MIME. Use a private workspace for a private mailbox.

[![Synthetic CRM archive settings showing native rows and privacy guidance.](https://rcarmo.github.io/pi-roam-plugins/assets/screenshots/crm-archive-desktop.png)](https://rcarmo.github.io/pi-roam-plugins/assets/screenshots/crm-archive-desktop.png)

A server operator can put `.eml` files or mbox exports in the archive’s private **imports** folder using server filesystem access. The plugin does not expose server paths or direct database access. Register the mailbox’s own addresses with the agent before importing. Import creates unreviewed contacts and keeps raw bytes, including attachments. A repeat import deduplicates on Message-ID and on the raw bytes’ SHA-256 digest.

An optional Graph sync reads an operator-staged `graph/graph.json` in the archive’s private Graph folder. It previews rule matches before downloading MIME and refuses to apply more than 100 matches, so every selected header can be reviewed. See the [agent guide](docs/agent-guide.md) for staging, authentication and limits. CRM cannot send mail or change the remote mailbox.

Use **CRM contact** and **CRM organisation** to link to a record from a workspace or session. Copy the Thing ID from the archive’s Settings and enter it with the decimal record number returned by the agent. The link still requires archive access. Removing the link leaves the record intact. In the link’s Settings, choose **Read record** to load a snapshot and **Refresh record** to check for changes. The view clears if archive Read is withdrawn. It distinguishes missing records from denied access.

## Read and download attachments

Attachments remain embedded in the original MIME message; there is no separate attachment record. Agents can call `attachments` with a message ID to list each attachment's stable index, safe filename, MIME type, byte count and SHA-256 digest. Use `download_attachment` with that message ID and index to write the exact bytes into the conversation's working folder.

Preview the canonical destination with `request.dryRun: true`. After approval of that path and any replacement, pass `request.confirm: true` and the returned `previewHash` in the same conversation. An attachment or destination change requires a new preview. Downloads are capped at 16 MiB per attachment and never truncated. Attachment parsing and the raw-text preview refuse decoded raw messages above 32 MiB before decompression, bounding memory use; the raw-text preview returns at most 24,000 Unicode code points. Calendar parts (`text/calendar` and `application/ics`) are refused because the MIME parser normalizes their content, rather than returning altered bytes or an incorrect digest.

## Back up or move an archive

Each archive has one SQLite file in its private data folder. SQLite WAL and foreign keys are enabled. Treat the database, staged imports, and any Graph MIME export as private data. A server operator can use SQLite’s supported online backup method or stop the Pi before copying the archive folder; agents have no direct database tool. Deleting the archive Thing cuts off Pi Roam access; the operator can still back up or remove its files on disk.

To move an existing CRM archive, create the destination Thing and note its SQLite path. With both apps stopped and the old database checkpointed, place a backup of the old SQLite file at the destination path before importing new data. The plugin upgrades the copied schema on first open. It does not import the old application’s settings or read `CRM_DB`.

## Workflows for agents

Agents read three workflow topics through Pi Roam’s docs tools, with no installation step:

- `rcarmo.crm:crm-mbox-import` — importing Apple Mail or Unix mbox exports.
- `rcarmo.crm:crm-graph-mail-sync` — syncing selected Outlook correspondence through Graph.
- `rcarmo.crm:crm-interaction-timeline` — rendering an interaction timeline widget.

Ask an agent to read them by id (`pi__docs__tools__read({ doc: "rcarmo.crm:crm-mbox-import" })`), or find them under the plugin in `pi__docs__tools__list`. The timeline renderer (`plugins/crm/timeline-render.ts`) runs with the Pi’s Node.js runtime and produces local, read-only HTML.
