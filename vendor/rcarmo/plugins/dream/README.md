# Dream

Pick up earlier work without rereading whole conversations. Dream keeps a daily journal of what agents said, so you can search for a decision or detail from a past session.

[![Dream search for “tile cache” showing file names, line ranges and revisions for three matches above the consolidation history.](https://rcarmo.github.io/pi-roam-plugins/assets/screenshots/dream-pane.png)](https://rcarmo.github.io/pi-roam-plugins/assets/screenshots/dream-pane.png)

## Find a note

The pane and consolidation settings require Pi owner access. Agents in all sessions can search the same notes directory. To write a first journal entry, choose **Consolidate now** or set up [nightly consolidation](#keep-a-daily-journal). You can search existing notes without waiting for a journal entry.

1. Open **Your settings → Your preferences → Dream** or run **Open dream settings…** from the command palette. The default **Notes directory** is `dream/notes` under Pi Roam’s data directory. To use existing notes, change the directory (it must stay inside the `dream/` folder under Pi Roam’s data directory) and select **Save storage**.
2. If Dream pauses an old location, it does not move your files. Review the proposed managed directory or copy only the notes you want Dream to index into a directory under `dream/`, then choose **Save storage**. Keep the Pi data directory writable only by trusted local accounts.
3. In **+ → Dream**, enter words such as `tile cache` and select **Search**. Dream matches word prefixes and returns passages containing all the terms, with a file name, line range and revision. Switch between **Markdown** (compact `h4`–`h6` headings) and **Plaintext** to inspect the text.
4. Matching files that changed or disappeared since indexing are omitted from search results; reading a specific chunk still fails closed with `source_stale`. Choose **Rebuild index** in preferences to refresh. Rebuilding reads the Markdown files without writing a journal entry.

To share a result, choose one passage under **Note excerpt to send** and open **Send to Agent**. Review the excerpt and revision citation before sending to the conversation beside the pane. Other results and the consolidation history are not included.

The read-only pane also lists **Recent consolidations**. **Enable dream pane** shows or hides **Dream** in the session menu and **Open dream pane** in the command palette. Hiding the pane does not stop recording or scheduled runs.

## Keep a daily journal

After each response, the session worker records up to 600 characters of assistant text as an activity signal. Dream groups these signals by session and includes the latest three excerpts per session in the digest.

- **Nightly AutoDream consolidation** is on by default and requires Scheduler (`rcarmo.scheduler`). It skips the run if there are no new signals in the past 24 hours. Turning it off stops scheduled entries. The worker still records signals.
- Scheduler runs the job at 03:00 in the server’s time zone (`0 3 * * *`); the schedule is fixed.
- **Consolidate now** uses the past seven days, including previously processed signals. It can append an entry even without activity. Overlapping requests share one run. Dream caps manual attempts at 12 per UTC day, including failed attempts after admission.

To have a model write the entry, turn on **Synthesize consolidations with a model** (off by default), choose a provider and model, and edit or reset the **Consolidation prompt**. Dream sends the digest to that provider through `pi.providers` only when there is activity to summarise. If the model returns no summary, Dream uses the digest itself.

Dream shows token counts and estimated API costs in preferences and reports them to Usage (`rcarmo.usage`) when available. Telemetry can export these metrics.

## How the journal and search index work

Consolidation has four phases (`Orient → Signal → Consolidate → Prune & Index`). Dream prepares the directory, gathers signals, appends the entry to `notes/daily/YYYY-MM-DD.md` using the UTC date, then deletes signals older than 30 days and rebuilds the SQLite FTS5 search index. Journal entries have no such expiry.

```mermaid
---
config:
  flowchart:
    curve: step
---
flowchart LR
  Worker["Session excerpts"] --> Dream
  Prefs["Manual or nightly"] --> Dream
  Dream["Consolidate"] <--> Model["Optional model"]
  Dream --> Usage["Model costs"]
  Dream --> Disk["Markdown files"]
  Disk --> Index["SQLite FTS5"]
  Index --> Check["Verify file"]
  Disk --> Check
  Check --> Viewer["Pane or agent"]
```

In Code Mode, `rcarmo__dream__notes__query` returns passages with a `chunkId`, file path, one-based `startLine` and `endLine`, and the file’s SHA-256 `sourceRevision`. Pass the ID and optional `expectedRevision` to `rcarmo__dream__notes__get` to read a passage again. Both tools verify the revision against the file on disk.

`rcarmo__dream__status` reports index coverage, the notes directory, pending signals and recent runs. Agents can control the pane (`rcarmo__dream__pane__open` and `rcarmo__dream__pane__close`). Configuring the notes directory, rebuilding the index, and running a consolidation are owner-only, from preferences.

## Installation

```sh
pi-roam plugin install git:github.com/rcarmo/pi-roam-plugins --yes
pi-roam plugin on rcarmo.dream
```
