# Check a Proxmox cluster or guest

When someone asks about quorum, a guest’s state or storage capacity, identify the cluster first. Check that the inventory covers the requested resource before interpreting missing data.

## Read the current state

Inspect `api("rcarmo__proxmox__cluster")` in Code Mode. Use `rcarmo__proxmox__cluster__discover({})` to match the cluster name and workspace. Check `may` for `use`. If several clusters match, ask which to inspect.

- Pass the Thing ID to `rcarmo__proxmox__cluster__overview({ cluster })`. Match the node, guest type and numeric VMID. A successful connection can still return partial inventory.
- Check `rcarmo__proxmox__cluster__workflow_help({ workflow: "vm.status" })` before `rcarmo__proxmox__cluster__workflow({ cluster, workflow: "vm.status", vmid })`. Use `lxc.status` for a container.
- `rcarmo__proxmox__cluster__open_pane({})` shows the read-only dashboard. Compare timestamps: inventory and chart samples can differ. Peaks are maxima of interval averages. Gaps mean missing samples.

## Check authority before changes

New clusters default to read-only. People with Edit manage the token and guardrails. Running commands through the QEMU guest agent (`vm.agent.exec`) and downloading into node storage (`storage.download_url`) also require destructive opt-in. The token also limits access. Keep credentials private and respect refusals.

Confirm the precise target, downtime and recovery plan before changes such as a restart, migration or rollback. Check workflow restrictions first. Use `backup.restore` for backups, with the source storage, backup volume, and QEMU or LXC guest type when needed. Leave `force` off unless the person explicitly approved replacing a guest. Read the task status before retrying an interrupted operation.

People with Edit can test a saved LAN connection in Settings. Draft tests only dial public addresses. After a credential or guardrail change, inspect the service before retrying: it may already have acted on a dispatched request.

People with **Use** can pin nodes and guests and save collapsed sections per cluster from the dashboard. These are personal preferences. Agent tools and Send to Agent previews never include them.

A person can share resource cards from the standalone dashboard or session pane using **Send to Agent**. The standalone dashboard asks for a session and conversation; the session pane uses its own conversation. The person reviews the reference before sending.

## Set up an SSH Machine for a guest

Only people can use **SSH Machine association** in a guest’s **Details**. They need cluster **Edit** and native Machine **Use** in that workspace and must review the guest and Machine before selecting **Save association**. Ask them to verify the Machine’s destination and approved account in Pi’s own settings. A save can retain a reference if the Machine moves or the person loses Use during the write. Opening still checks the current binding and both grants. The association adds no agent tool or execution permission. Dashboard references and Send to Agent previews never include it.

Proxmox must report both the guest UID and registration time. Do not infer a link from a reused VMID, a guest name, or a stale dashboard. Where an in-place restore or rollback could preserve the identity, ask a cluster editor to forget and re-review the link.

If the guest cannot be linked, tell the person to use **Add SSH host** or **Open workspace settings** in the association panel. Pi’s native SSH setup owns the address, approved account and host-key verification. The person must enter and verify these, even when starting from a guest’s Details. A new host follows the normal inheritance and role rules of the workspace where it is added. People need native **Use** for hands-on access; agents need **Work here** to run commands. The Proxmox controls do not change sharing, grants or a conversation’s Machine.
