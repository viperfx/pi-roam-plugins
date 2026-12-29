---
name: hydra-sandbox
description: Create a Linux QEMU sandbox on Proxmox and pair it with Hydra using the QEMU guest agent or per-instance cloud-init. Prefer a microVM template when available.
---

# Create a Hydra sandbox on Proxmox

Create a fresh Linux QEMU sandbox and pair it with Hydra. Prefer a suitable microVM template. Send the original Hydra bootstrap directly through the QEMU guest agent, or use private per-instance cloud-init for first boot.

## Create the guest

1. Confirm the Proxmox cluster, node, sandbox name, storage, network and Hydra workspace. Use the connected Proxmox tools: `rcarmo__proxmox__cluster__discover` and `overview` for inventory, then `workflow_help` before each mutation. Keep the saved connection and its guardrails; do not extract its token.
2. Unless the person specifies otherwise, use 2 vCPUs, 4 GiB RAM with a 2 GiB balloon minimum, and a 16 GiB boot disk. Prefer a clean Linux `microvm` template on the requested node. Inspect its actual machine type, disk size, guest agent, boot settings and storage. Use a regular Linux QEMU template or an approved cloud image if no suitable microVM template exists. Use an image with systemd and the QEMU guest agent or cloud-init. Do not clone a live workload or a paired Hydra identity.
3. For a template, use a full `vm.clone` with a free VM ID and the selected storage. For an image, create a regular QEMU VM and attach the approved boot image. Configure only the new VM; preserve the template's boot settings. Proxmox takes MiB for memory and ballooning (`4096` and `2048` for the defaults). Use `vm.disk.resize` to grow the boot disk to `16G`; choose another source if its disk is already larger. Verify settings before first boot. If using cloud-init for Hydra delivery, attach the private seed before starting the guest.
4. For guest-agent delivery, start the VM and wait for `vm.agent.osinfo` to respond. Check the VM ID, guest hostname, systemd and installer prerequisites in `rcarmo.hydra:hydra-provision`. Check both the virtual disk and the mounted root filesystem. If cloud-init did not grow the filesystem, identify it with `findmnt -no SOURCE,FSTYPE /` and use the distro's filesystem tools for that layout. For ext4 directly on a block device, install `e2fsprogs` if `resize2fs` is missing. Verify the result with `df -h /`.
5. Use Hydra's default non-root account unless the person names another. Create a requested account with a home directory on this new guest before running the bootstrap. If using first-boot cloud-init, put the account in `users` so it exists before `runcmd` runs. Grant sudo only when requested, and require separate authorisation for passwordless sudo. Validate any sudoers change with `visudo`.

## Pair the sandbox

Find or request an unpaired **Hydra machine** with the guest's name in the intended workspace. Set the Linux execution account there for owner-run setup or use `execution_user` for Inbox provisioning. Confirm the approved cluster, node and VM ID. Generate the single-use command only when the guest is ready or just before first boot. Keep the bootstrap and pairing record out of chat and model-facing tool arguments.

- **QEMU guest agent:** If a delivery profile already targets this exact VM, use `rcarmo__hydra__provision__request` with that profile and the existing owner approval in Inbox. Otherwise, an authorised operator can use **Create installation command** in the Hydra machine settings and feed the full block directly to the guest from a private root shell on the Proxmox node. Keep the unmodified block in a temporary mode-0600 file, turn off shell tracing and run `qm guest exec VMID --pass-stdin 1 -- /bin/sh -s < "$bootstrap"`, where `bootstrap` names that file. Check the guest exit code (poll `qm guest exec-status VMID PID` if the command is still running), then remove the file. The installer runs inside the guest.
- **Cloud-init:** With the owner's approval for payload retention, put the unmodified block in a YAML literal scalar passed to `/bin/sh -c` under `runcmd`, as shown in `rcarmo.hydra:hydra-provision`. Use per-instance user data for this VM only, then boot it and check `cloud-init status --long`. Remove the seed from the management plane after setup when supported. Copies may remain in cloud-init caches or backups.

Use the ordinary `vm.agent.exec` tool for diagnostics and guest preparation. Its arguments appear in the session transcript. If private QEMU execution and private cloud-init are both unavailable, leave the guest ready and ask for an approved delivery route. Do not add a wrapper, an SSH login or a relay to work around missing access.

## Verify the sandbox

Check **Link status** on the Hydra machine. In a session on that machine, run `id -un` and `pwd`; confirm the intended account and workspace. If passwordless sudo was requested, verify it as that account with `sudo -n id -u`. Report the node, VM ID, resource settings and pairing status. If install status is uncertain, check the guest and link before issuing another invitation.
