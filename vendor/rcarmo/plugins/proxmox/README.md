# Proxmox

See how busy your Proxmox VE nodes and guests have been over the last hour, day or week, and how full each storage pool is, without leaving Pi Roam. The dashboard only reads; agents can change the cluster only when its settings allow it.

[![Proxmox pane comparing one hour of resource usage on two nodes, with a running VM, an LXC container and storage usage for ZFS and NFS.](https://rcarmo.github.io/pi-roam-plugins/assets/screenshots/proxmox-pane.png)](https://rcarmo.github.io/pi-roam-plugins/assets/screenshots/proxmox-pane.png)

## Find a node, guest or storage pool

If no cluster is available yet, start with [Connect a cluster](#connect-a-cluster).

Choose **+ → Proxmox** in a session and select a cluster. Each section has its own filter. Enter several terms to match them together, such as a guest tag and a node name. **Escape** clears the active search. Collapsing a section keeps its filter.

- Under **Nodes**, compare CPU, RAM and root filesystem usage for up to six nodes per page. Expand **I/O and network** for I/O wait and network rates.
- Under **Guests**, select **VMs** for QEMU virtual machines or **LXC** for containers. Open **Details** to see CPU, RAM, disk activity and network traffic. Opening another guest closes the first.
- Under **Storage**, check each pool’s node, content types, used space and total capacity.

Use the pin button on a node, QEMU VM or LXC card to move it to the top of its matching list. Use **Unpin** to return it to its original order. Pi Roam saves your pins and which of **Nodes**, **Guests** and **Storage** are collapsed for each cluster, including on read-only dashboards. Closing the pane or reloading keeps these choices. Search text, page number and open guest details are not saved.

Pi Roam keeps the most recent 24 pins per list and 64 changed sections across your clusters. These choices do not affect other people. If you edit the layout from two browser tabs, the last saved Proxmox layout wins.

## Connect a cluster

1. In **This Pi**, a project or a session, open **Settings → Things → + New → Proxmox cluster**. Sessions below that workspace can inherit the connection.
2. Enter a hostname, IP address or full API URL. A bare hostname uses HTTPS on port 8006. Use a Proxmox API token with access only to the resources and actions you want to share.
3. Enter the **Token ID** (for example, `monitor@pve!piroam`) and **Token secret**. Pasting `PVEAPIToken=user@realm!id=secret` or `user@realm!id=secret` into **Token secret** fills in the ID too.
4. Select **Stage API token**, then **Make**. Pi saves the connection without contacting the server.
5. Open the saved Thing’s **Connection preferences**, or choose it under **Your preferences → Proxmox → Connections**. Select **Test connection**. Pi checks the Proxmox VE version and reads available cluster details. You need **Edit** in the connection’s home workspace, including for inherited connections.

Pi verifies HTTPS certificates by default. **Skip certificate verification** appears only for saved HTTPS URLs. Use it only on trusted local networks. Guest readiness, QEMU guest Machines and guest consoles require HTTPS and use that setting. Ordinary connections still support explicit HTTP. HTTP sends credentials without encryption. Changing the full API destination resets the certificate setting and requires re-entering the token secret.

## Review guest readiness

When a Pi owner with cluster **Edit** opens the **SSH Machine association** icon on a QEMU VM or LXC guest card, Pi checks the guest’s current registration. Pi reads the live inventory over HTTPS using the saved cluster connection. A successful review shows the cluster Thing, guest type, current node, VMID and unique registration (`uid` and `rtime`). The cluster token must have `VM.Audit` access to the guest. Pi refuses missing or conflicting registration data, templates, locked guests and a selection that no longer matches the inventory. After a move or restore, refresh the dashboard and reopen the association panel, even if a restore preserves the registration.

This review verifies identity only. It adds no Machine, starts no session and does not ask for a guest account. Checking readiness does not save an SSH association. The result is only shown inside the open association panel and clears when the panel closes, the cluster connection changes or inventory refreshes. Send to Agent does not include it.

| Route | What this review verifies |
| --- | --- |
| Proxmox inventory | A fresh guest registration through the authorised cluster connection. |
| QEMU Guest Agent | No execution or account check. Existing workflows and their guardrails are unchanged. |
| QEMU serial or LXC console | No console access or login test. |
| Native Work and Files | Not part of this review. A Linux QEMU VM can be enrolled separately as a guest Machine. |

[Issue #384](https://github.com/rcarmo/pi-roam-plugins/issues/384) tracks the guest routes. A registration review alone does not grant guest access.

## Enrol a Linux QEMU guest as a Machine

In a running QEMU VM’s **Details**, select **Enrol QEMU Machine**, or add a **Proxmox guest Machine** in workspace Settings. You must be a Pi owner with cluster **Edit** and permission to add a Machine in the workspace. A card start shows the exact cluster, node and VM. Use **Change target** to edit its details. A direct Add selects the cluster only if one editable cluster is listed. Enter an existing non-root Linux account, approve the standing delegation, then select **Review guest Machine**. Review shows the source Thing, node, VMID, registration when available, and the account’s UID, GID and home. Select **Make** to confirm. Pi checks the source, running guest and account again. The review does not install software or create a VM.

The saved source needs HTTPS, read-only off and destructive workflows enabled. The token needs `VM.Audit` and `VM.GuestAgent.Unrestricted` on the VM. The current VM config must enable the guest agent, and the agent must respond. The guest needs an existing account and standard Linux tools, including a noninteractive `sudo`, `runuser` or `su` route, `setsid`, GNU coreutils and `/proc`. Use a restricted account without unnecessary sudo grants. Pi checks the identity after switching accounts; it does not change the guest’s own privilege policy.

The Machine uses the enrolled owner’s live cluster authority for native Files. People still need the native Machine grants for what they do in Files. Agents need **Work** on the Machine and **Use** on the cluster in the workspace where they work. Pi pins the cluster connection, guest registration, running VM process and guest boot. On older PVE, missing registration fields require the same running VM process and guest boot instead. A source change or guest identity change requires a fresh enrolment. Stop, restart, migrate, restore, rollback and template conversion through the saved Proxmox connection invalidate the affected native Machine and close its consoles. If a restore or rollback was performed outside Pi, revoke and enrol again even if the guest still reports the same identity.

Work runs commands through bounded guest-agent calls under the approved account. Output arrives on exit; this is not a PTY or a streaming process interface. A command has at most 120 seconds. Pi attempts to cancel the marked process group and never retries a command that might have started. If the source or guest is unreachable, Pi cannot confirm the cancellation; the guest-side watchdog still applies. Processes that detach from the group are outside that guarantee. Files uses binary chunks and stages replacements until commit. A single whole-file operation has a 16 MiB limit, file readers have short leases, and directory watches are not supported.

The enrolled owner can select **Disconnect** in the Machine’s Settings to end the current connections and runs. New connections can open again. Use **Revoke delegation** to also prevent future Work and Files. Neither action deletes the VM. The route offers no Windows or LXC Machine, console, remote HTTP, or external process attachment. QEMU serial and LXC consoles below are separate. Native Work and Files have synthetic and loopback coverage; live PVE interoperability has not been verified.

## Open a guest console

A Pi owner with cluster **Edit** can open a running guest’s **Details** and select **Open serial console** or **Open LXC console**. This is **Console only**: it does not add a Machine or give agents access. Choose a configured QEMU serial socket, `serial0` through `serial3`. LXC uses the container’s configured console mode. In `shell` mode, it can open as root without a login prompt. Pi forwards your keyboard input and resizes, but does not enter a login or boot input for you.

The saved cluster connection must use HTTPS, with read-only off and destructive workflows enabled. The WebSocket uses the same certificate verification setting as the API calls. The API token needs `VM.Audit` and `VM.Console` on the guest. Pi checks the inventory’s unique registration UID and time. On older PVE where both fields are absent, it checks the running host PID instead. Partial or ambiguous registration is refused. The PVE endpoint and any reverse proxy must pass the authenticated WebSocket upgrade. Pi does not retry a refused or interrupted connection. This route has synthetic protocol and browser coverage; interoperability with a live PVE endpoint has not been verified.

Select **Disconnect console** to end the connection. Closing Details, losing access, or changing the saved connection also ends it. Pi rechecks the running guest’s registration and console configuration, and closes idle or expired sessions. A console lasts at most 30 minutes. Use a fresh review after a known restore. Tickets stay on the server; neither terminal bytes nor a session reference enter Send to Agent.

## Use an SSH Machine with a guest

On the guest card, select the **SSH Machine association** icon. **Add SSH host** opens Pi’s native SSH form if the workspace lets you add one. Enter the guest’s own SSH destination and approved account, preferably non-root, and verify its host-key fingerprint through a trusted channel before accepting it. **Open workspace settings** lets you find existing SSH hosts. These native controls work without a Proxmox association. Adding a host opens its settings; it does not associate it with the guest or move a conversation.

An SSH host belongs to the workspace where it is added and follows Pi’s normal inheritance and role rules in workspaces below it. People need native **Use** for hands-on access. Agents need native **Work here** to run commands. The Proxmox plugin makes no sharing or permission changes.

To save an association, choose an existing Pi SSH Machine, select **Review association**, check the guest’s registration, then select **Save association**. Verify that the Machine points to the intended guest and account. Proxmox does not check the Machine’s SSH address, account or credentials.

You need **Edit** on the cluster and native **Use** on the Machine in the workspace showing the dashboard. The association applies only there. Closing the panel cancels a pending save or forget where possible; it cannot undo a write that has already committed. **Open associated Machine** verifies the guest registration and your access again before opening Pi’s native Machine settings. It does not change sharing, start SSH, run a command or change where a conversation works. Pi owns the Machine’s settings and access, including edits made under the same Machine ID.

Associations work for QEMU and LXC guests when the inventory reports a unique registration UID and registration time (`uid` and `rtime`). The upstream [`pve-manager` 9.2.33 release](https://github.com/proxmox/pve-manager/commit/4f451d4fc08d4eca21ac9fa855678c5da3d33058) added those fields to the cluster inventory for supported guests with `VM.Audit` access. For example, 9.2.21 cannot supply them through that inventory. Support depends on the fields returned for the individual guest, including on newer installations. Missing fields, templates, config locks and conflicting identities prevent linking. A VMID, SMBIOS UUID or optional QEMU generation ID does not substitute for the registration.

A changed registration, moved native Thing or changed cluster connection invalidates the association. **Forget association** removes only Pi’s saved reference, including when you no longer have access to the Machine. If the Machine moves or you lose **Use** during the save, Pi can retain a reference without confirming the save. You cannot open it from there while the required binding or access is missing. A source editor can forget it or explicitly review and save a replacement. Some in-place restores and rollbacks preserve the registration; forget and review the association again after such an operation.

## Read and refresh the charts

The session pane and standalone dashboard share matching overview and chart reads. Each view keeps its own selection and expanded cards.

Choose **Hour**, **Day** or **Week** for all charts. Give the token permission to read the resource’s history from the Proxmox round-robin database (RRD). Each point is an interval average. **Peak** is the highest of these averages. Gaps mark missing samples. **RAM** plots the used bytes Proxmox reports. Readings below 1 GB use MB; larger readings use GB or TB. The scale goes from zero to the largest reported capacity or reading in the window. **Root** plots the host root filesystem’s used bytes against its reported capacity. Storage amounts use binary units (KiB, MiB, GiB and larger), as do network and disk rates per second. For QEMU guests, the reading can include reclaimable cache; it is not the memory used by an individual process.

Hover over or tap a chart for the reading and UTC timestamp. With the chart in focus, use the arrow keys to step between samples. The sample time can differ from the inventory timestamp in the header.

The pane and cluster page mark the inventory **Stale** after one refresh interval. **Refresh** fetches the inventory and reloads visible charts. If the inventory request fails, the previous snapshot keeps its original timestamp.

In **Your preferences → Proxmox**, choose the initial window (default **Day**), hide the pane from session menus or turn off **Auto-refresh while visible**. With **Refresh minutes per hour of scale** set to the default of 5, **Hour** refreshes every five minutes, **Day** every two hours and **Week** every 14 hours.

## Share a resource with the agent

On a resource dashboard or in the session pane, choose **Send to Agent** on a node, guest or storage card. The preview identifies the cluster by its Pi Roam Thing ID and names the selected resource. A guest reference includes the type, VMID and node. A storage reference includes the node or says the storage is cluster-wide.

On a standalone dashboard, choose a session and conversation before reviewing the snapshot. In a session pane, the preview goes to that pane’s conversation.

To share counts instead, use **Send to Agent** in the header. This previews node, VM and container totals and quorum when available, without resource names.

Check the preview, add an optional note and choose **Send**. Everyone who can read the conversation can see the message. Neither action includes the server URL, credentials, charts or the rest of the inventory.

## Control what agents can change

People with **Edit** manage the connection, token and **Workflow guardrails**. Changes apply to everyone with **Use**, including agents and people who inherit access. Proxmox also checks the token’s permissions.

- New clusters have **Read-only mode** on and **Allow destructive workflows** off. Agents can inspect the cluster and make raw `GET` requests.
- Turning off **Read-only mode** allows actions such as starting a VM (`vm.start`).
- Rolling back a snapshot (`vm.snapshot.rollback`), stopping a VM (`vm.stop`), running commands through the QEMU guest agent (`vm.agent.exec`), downloading directly into node storage (`storage.download_url`) and sending raw requests other than `GET` also require **Allow destructive workflows**.
- Create workflows (`vm.create`, `lxc.create`, `storage.create`) accept only allowlisted `config` keys, with identity fields winning over `config`. Host-passthrough and backend-location keys (bind mounts, device passthrough, hookscripts, raw QEMU args, storage paths, privileged containers) also require **Allow destructive workflows**, and restore keys are refused there — use `backup.restore`, which restores QEMU guests via `archive` and LXC guests via `ostemplate` with `restore=1`, overwriting an existing guest only with `force: true`.
- Clearing or replacing the token, or changing the safety settings, stops further local requests and discards stale results. Inspect the service before retrying: it may already have accepted the last request.

## Run a workflow in Code Mode

Under `rcarmo__proxmox__cluster`, use `discover` to find available clusters and `overview` to inspect nodes, VMs, LXC containers and storage. `open_pane` opens the dashboard beside the conversation. `close_pane` asks connected browsers to close Proxmox tabs in that session.

Use `capabilities` to browse 59 workflows by family (`cluster`, `node`, `storage`, `backup`, `vm`, `guest-agent`, `lxc`, `task`, `metrics`) or `recommend` to search by task. Check the arguments and restrictions with `workflow_help` before calling `workflow`.

For other operations, see `request_help`. Use `request` for raw `/api2/json` calls, individually or in sequential batches. Batch retries apply only to `GET` requests, and batches are bounded overall (32 MiB of retained response bodies, five minutes overall, at most 30 seconds per retry wait, and per-request query and body limits).

## Where the token goes

The browser sends the secret to Pi Roam when you enter it. The server stores it in the active vault, checks the workflow rules and authenticates requests to Proxmox VE. It clears the temporary secret buffer after each operation. Dashboard reads and session tools never receive the stored secret.

```mermaid
---
config:
  flowchart:
    curve: step
---
flowchart LR
  Browser["`**Browser**
Cluster view, pane, settings`"]
  Worker["`**Session worker**
Code Mode tools`"]
  subgraph Server["Pi Roam server"]
    Cluster["`**Proxmox cluster**
Apply workflow rules`"]
    Vault["`**Active vault**
Sealed token secret`"]
  end
  PVE["`**Proxmox VE**
/api2/json`"]
  Browser --> Cluster
  Worker --> Cluster
  Vault <--> Cluster
  Cluster <--> PVE
```

## Installation

```sh
pi-roam plugin install git:github.com/rcarmo/pi-roam-plugins --yes
pi-roam plugin on rcarmo.proxmox
```
