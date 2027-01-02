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

People with **Edit** in the connection’s home workspace can test a saved connection in **Your preferences → Proxmox → Connections**. They can open that exact connection with **Connection preferences** in its Settings. New stages the credential without a probe; only the person starts the saved test. The certificate option is for HTTPS only and applies to that saved destination. After a credential or guardrail change, inspect the service before retrying: it may already have acted on a dispatched request.

People with **Use** can pin nodes and guests and save collapsed sections per cluster from the dashboard. These are personal preferences. Agent tools and Send to Agent previews never include them.

A person can share resource cards from the standalone dashboard or session pane using **Send to Agent**. The standalone dashboard asks for a session and conversation; the session pane uses its own conversation. The person reviews the reference before sending.

## Check a guest’s readiness

For Pi owners with cluster **Edit**, opening the **SSH Machine association** icon on a guest card reads the current registration using the saved cluster connection over HTTPS. Certificate verification is on by default. Only enable **Skip certificate verification** for a trusted cluster; the saved setting also applies to QEMU guest Machines and both console API and WebSocket requests. These guest routes refuse HTTP. Closing the panel, changing the connection or refreshing inventory clears the result. It does not choose an account, enrol a Machine, start a console or grant Work or Files. There is no readiness agent tool. The registration UID and time from the review are not included in Send to Agent. If a guest moved or was restored, ask the owner to refresh and reopen the panel. [Issue #384](https://github.com/rcarmo/pi-roam-plugins/issues/384) tracks the separate guest routes.

## Use an enrolled QEMU guest Machine

Only a Pi owner with cluster **Edit** and destination **Make** can enrol a Linux QEMU guest. Ask them to choose an existing non-root account, review the running guest, approve the standing delegation and make the Machine in native Settings. The card start shows the exact target. **Change target** opens the guest fields. Pi does not substitute another cluster or VM when a selected target is unavailable. This is separate from SSH association and guest registration review. There is no enrolment agent tool.

When enrolment blocks the task, use the native Question tool (`pi__things__workspace__ask`) or ask in chat. Identify the cluster, node, VMID and destination workspace. Ask the owner to review current guest readiness and the intended non-root account privately, then enrol the Machine in Settings. The request does not inspect the registration, enrol a guest or grant Work. After they reply, verify the Machine and Work grant with `pi__things__workspace__things`. Do not start a console or run guest commands as a substitute for the review.

Use the native Machine only in the workspace where the session has Machine **Work** and source **Use**. Files follows the native Machine grants, and Pi checks the enrolled owner’s source authority. The saved source requires HTTPS, destructive workflows enabled, read-only off, `VM.Audit` and `VM.GuestAgent.Unrestricted`. Pi checks the account and running instance and refuses drift. The enrolled owner can **Disconnect** or **Revoke delegation** in the Machine’s Settings. Revocation prevents new connections without deleting the guest. Pi invalidates native access and closes consoles before dispatching guest lifecycle mutations such as rollback. Ask the owner to enrol again after a known restore, rollback or source change. An interrupted Work command may have started; do not retry an uncertain outcome. The guest has a watchdog but Pi cannot confirm cleanup on a lost connection. No Windows, LXC Machine, PTY, remote HTTP or external process attachment.

## Open a guest console

Only a Pi owner with cluster **Edit** can open a running guest’s console from **Details**. It needs HTTPS, read-only off, destructive workflows enabled, a unique guest registration (the running host PID when both registration fields are absent), and the token’s `VM.Audit` and `VM.Console` privileges. QEMU needs a configured serial socket; LXC shell mode can enter as root without a login prompt. These are **Console only**, not a Machine or an agent tool. Pi does not send login or boot input. Ask the person to select **Disconnect console** when finished. Do not copy console data or tickets into a conversation.

## Set up an SSH Machine for a guest

Only people can use the **SSH Machine association** icon on a guest card. They need cluster **Edit** and native Machine **Use** in that workspace and must review the guest and Machine before selecting **Save association**. Ask them to verify the Machine’s destination and approved account in Pi’s own settings. A save can retain a reference if the Machine moves or the person loses Use during the write. Opening still checks the current binding and both grants. The association adds no agent tool or execution permission. Dashboard references and Send to Agent previews never include it.

Proxmox must report both the guest UID and registration time. Do not infer a link from a reused VMID, a guest name, or a stale dashboard. Where an in-place restore or rollback could preserve the identity, ask a cluster editor to forget and re-review the link.

If the guest cannot be linked, tell the person to use **Add SSH host** or **Open workspace settings** in the association panel. Pi’s native SSH setup owns the address, approved account and host-key verification. The person must enter and verify these, even when starting from a guest’s Details. A new host follows the normal inheritance and role rules of the workspace where it is added. People need native **Use** for hands-on access; agents need **Work here** to run commands. The Proxmox controls do not change sharing, grants or a conversation’s Machine.
