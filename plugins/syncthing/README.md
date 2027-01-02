# Syncthing

Sync a folder between this Pi and your other devices, and keep earlier versions of files in case a change goes wrong. Only a Pi owner can see or change this machine’s sync settings.

**Experimental.** Syncthing is off by default. Try it with a test folder before sharing files you rely on.

## Start the daemon

Install the [official Syncthing 2 binary](https://syncthing.net/downloads/) on the Unix host running Pi Roam. Put it in `~/.local/bin/syncthing` or on the server’s `PATH`, or set `PI_SYNCTHING_BIN` to its absolute path in the server environment. Tested with Syncthing 2.2.0 on Linux.

The plugin starts its own daemon when it loads. It keeps the identity, configuration and index in `rcarmo.syncthing` under Pi’s data directory. It does not import an existing installation or open a web console. The local API uses a private Unix socket. Leave a sync port free for the daemon. A second Syncthing instance can compete for the same ports.

The sync root defaults to `~/PiSync` on the server. To use another location, set `PI_SYNCTHING_ROOT` to a dedicated absolute path **before** adding folders. Keep it separate from Pi’s data directory. Choose a trusted directory that other accounts cannot modify. Changing the variable does not move existing folders.

**Your preferences → Syncthing → Edit settings** changes the shared device name, discovery, relays, port mapping and transfer limits. Local discovery starts on. Global discovery, relays and automatic port mapping start off. For devices on different networks, review those choices on both devices. Global discovery publishes device IDs and addresses to discovery servers. Relays forward encrypted traffic.

![A folder synced to a connected device, with controls to edit, pause or remove each.](https://rcarmo.github.io/pi-roam-plugins/assets/screenshots/syncthing-pane.png)

## Pair devices

Open **Syncthing** from the session’s **+** menu.

1. Open **Device ID** and choose **Copy device ID**, then enter the ID on the other device, or choose **Add device** and paste its ID here. On first run, both actions are shown in the pane.
2. In **Requests**, choose **Review device**. Verify the full ID with the person operating the other device before choosing **Pair device**. A device name alone is not proof of identity.
3. Accept the pairing on both devices. Pairing alone shares no files. **Dismiss** clears a request without blocking future requests.

If devices cannot discover each other, enter a **Direct address** when adding or editing a device, for example `tcp://studio.example.org:22000`. Use a reachable hostname or IP address and the remote sync port. **Sync listeners** in preferences shows local bindings. `0.0.0.0` means all IPv4 interfaces, not an address to give a peer.

## Share a folder

Choose **Share a folder**. Open **Browse directories** and choose **Use this directory**, or type a new path below the sync root. The path is on the Pi server, even if your session works on another machine. Select the devices and direction, then use **Choose versioning** to set retention. Select **Review changes** and check the full destination, recipients and retention before saving. Syncthing creates missing directories. The pane refuses overlapping sync folders.

For an incoming folder, choose **Review folder** and pick a destination. The offer supplies the folder ID, never a local path. Prefer a new empty directory. Existing files can merge, and remote changes can replace or delete files. A second offer for the same ID opens the existing folder. Password-protected encrypted offers cannot be accepted here.

- **Send and receive** propagates edits and deletions both ways.
- **Send only** publishes local changes and ignores incoming changes.
- **Receive only** accepts remote changes without publishing local edits. New incoming folders default to this mode.

To change recipients or versioning later, choose **Edit** beside a folder. **Pause** preserves the configuration. **Remove** stops synchronisation without deleting local files. Removing a device ends every share with it. Copies already sent stay on other devices.

## Keep earlier versions

Syncthing archives files replaced or deleted by **other devices**. Local edits do not create versions. Treat this as a recovery aid and keep separate backups.

- **Trash can** keeps the last copy, by default for 30 days.
- **Simple** limits both the number of copies per file and their age.
- **Staggered** keeps fewer copies as they age.
- **Off** stops archiving incoming changes.

Use 0 days for no age limit. Syncthing cleans up periodically. Archived copies stay in `.stversions` in the folder on the server. An agent with access can ask you to restore one to a new file; see [Let agents help](#let-agents-help).

## Check synchronisation

The pane refreshes every 15 seconds while the page is visible. Check each recipient beside the folder for acceptance and progress. A folder can be up to date locally while waiting for a peer to accept or finish syncing. If a check fails, the pane shows its last successful results and blocks saves until refresh succeeds. If the daemon cannot start, check the executable, profile permissions, available ports and disk space. The plugin retries after 15 seconds. Manage binary upgrades yourself.

**Your preferences → Syncthing** shows whether the daemon is running. **Restart** and **Stop** ask first. A stopped daemon stays stopped until you choose **Start Syncthing**, here or in the pane, or the plugin loads again. Identity, configuration and files stay on disk. Closing a pane leaves syncing active.

## Get reminders in Inbox

A new pairing request or folder offer appears in your Pi Roam Inbox, even when no Syncthing pane is open. Open it to review the request with the same steps as the pane. Saving the review marks the reminder handled. **Dismiss reminder** only closes the reminder; the request stays pending in Syncthing. The Inbox row shows only the first seven characters of the device ID. Names, labels and paths appear when you open it.

Syncthing does not close a reminder by itself. If you accepted or dismissed a request elsewhere, the reminder says it is no longer pending; choose **Mark handled**. While a request stays pending, the other device reconnecting does not add reminders. Once it has gone, a request made again later gets a new one. Reminders expire after 14 days.

If the daemon stays unavailable for five minutes, including when its process runs but stops answering, Inbox shows one alert for that outage with **Start Syncthing** or **Retry now**. Automatic retries do not restart the clock. A stop you asked for is not an outage.

## Let agents help

Agents can inspect and manage Syncthing only for sessions you grant, and only for a limited time. Every grant and every significant change is a separate Inbox approval that only the Pi owner can answer.

1. An agent asks for **inspect** access, to read status, devices, folders, directories and retained versions, or **operate** access, which also lets it pause, resume, dismiss requests, edit device names and addresses, start a stopped daemon and propose changes. You choose **Allow** or **Decline** in Inbox. Grants last 1 to 168 hours.
2. Pairing a device, sharing or accepting a folder, adding or removing recipients, changing direction, shortening or disabling retention, removing a device or folder, restoring a retained version, and stopping or restarting the daemon each need their own approval. The review lists every detail in labelled rows: the full device ID, the resolved directory and its existing entries, each recipient, direction, retention and every share that stops. Names and labels from other devices appear only there, not in the Inbox row. A proposal too large to show in full is refused.
3. When you approve, the server checks that you are still the owner, the session still holds the same grant, and the device, folder, offer, destination and affected shares are unchanged. If any of these changed, the change does not run; the agent sees it as stale and can propose it again. Unrelated changes, such as another folder’s settings, do not invalidate the approval. You have 15 minutes to answer a review. An approval given in time runs at most once, even if it waits briefly behind another change; a change interrupted by a restart is reported as failed, not run again.

```mermaid
---
config:
  flowchart:
    curve: step
---
flowchart LR
  Agent["Agent proposal"] --> Review["Inbox review"]
  Grant["Session grant"] --> Check
  subgraph Server["Pi Roam server"]
    Review -->|Allow| Check["Recheck owner, grant and target"]
    Check -->|Unchanged| Apply["Apply once"]
    Check -->|Changed| Stale["Stale, not applied"]
  end
  Apply --> Daemon["Syncthing daemon"]
```

A restore copies the retained file to a new path, by default `name.restored-<time>.ext` beside the original. It never replaces an existing file. The new file syncs like any added file, except in a receive-only folder, where it stays on this Pi.

**Your preferences → Syncthing → Agent access** lists sessions with access and when it ends, with **Revoke**, and the latest agent changes, reviewed or direct, with their outcome. Revoking refuses changes that still await your approval. Agents cannot read file contents, change discovery or transfer settings, or answer reviews.

## Installation

```sh
pi-roam plugin install git:github.com/rcarmo/pi-roam-plugins --yes
pi-roam plugin on rcarmo.syncthing
```
