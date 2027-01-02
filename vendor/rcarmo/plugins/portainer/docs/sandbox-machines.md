# Portainer sandbox Machines

Create and enrol a restricted Docker container as a Pi Roam Machine for Files and agent Work. Pick a source, a Docker environment and either a stock template or a prepared local image. The Machine has no expiration. Generic removal detaches Pi Roam and leaves the container in Docker. Machine Settings offers a separate, optional container deletion.

This automates the preparation that [container Machines](container-machines.md) require for an enrolled container: the workload label, numeric non-root account, network, capabilities, security options and resource limits are set at creation and verified against the created container before enrolment. The deployment requirements are unchanged: a dedicated direct Docker environment (Portainer type 1, `tcp://`) with verified mutual TLS, Portainer reaching Docker over HTTP/1.1 only (`GODEBUG=http2client=0` on the dedicated Portainer deployment), and a source with **Edit**, a saved API key, **Read-only mode** off, **Allow destructive workflows** on and **Skip certificate verification** off in **Connection preferences**. If the source is ineligible, choose another source or use **Endpoint Settings** and then **Retry source check**. A host card start shows the selected endpoint and host. Use **Change target** to see the pickers. Selecting a source does not change it, and entering an ID manually does not bypass the checks. The Portainer Agent, Edge Agent, Kubernetes environments and Unix-socket Docker endpoints remain unsupported: preflight refuses routes that cannot carry the fixed exec upgrade with the required identity checks. If preflight refuses the connection policy, check the selected environment against the deployment requirements above.

## The sandbox image

The local-image path does not pull, build or install anything. Use an owner-reviewed image already on the selected Docker host. It must contain:

- the upstream Linux `pi-env` executable at `/usr/local/libexec/pi-env`, root-owned and executable by the sandbox account;
- a `sleep` command (the container's keep-alive is `sleep infinity`);
- a writable home at `/home/sandbox` for layer storage, or nothing special for tmpfs storage, which mounts a capped tmpfs there owned by the sandbox account.

A minimal image:

```dockerfile
FROM debian:bookworm-slim
COPY pi-env /usr/local/libexec/pi-env
RUN chmod 755 /usr/local/libexec/pi-env \
 && useradd --uid 1000 --create-home --home-dir /home/sandbox sandbox
USER 1000:1000
CMD ["sleep", "infinity"]
```

Creation runs a fixed `pi-env paths` probe as the sandbox account. If the binary is missing or not executable, setup fails. Pi Roam attempts rollback only if this Make received and recorded the exact new container ID. Inspecting metadata does not attest the binary; keep the image under operator control, ideally pinned by digest.

For Docker support, use a compatible image with an inner Docker daemon, an entrypoint that starts it before `sleep infinity`, and a sandbox account that can use the inner socket. Review rejects any declared image `VOLUME` that is outside the planned tmpfs mounts. For example, `docker:dind` declares `VOLUME /var/lib/docker`: the Docker-support tmpfs plan covers that path, but a writable-layer plan does not. For writable-layer storage, build an image with no declared volumes. Install `pi-env` in the image and verify that the entrypoint works for the sandbox account.

## Save image templates

Open **Your preferences → Portainer → Sandbox image templates** to add, edit or remove personal image references. The initial list names Alpine, Debian, Fedora, Ubuntu and Nix stock images. An empty saved list stays empty.

Choose **Use a template**, then choose a **Saved image template** to stage the reference. It does not contact a registry to resolve it, pull an image, download pi-env or create a container. The guided form can check the selected Portainer connection and Docker host before submission. For other references, select **Prepared local image** and pick an image already on the host from **Local Docker image** or enter its full reference manually.

## Create from a stock template

1. Check the source and Docker host, then select **Use a template** and a **Saved image template**. Choose the sandbox limits and confirm the HTTP/1.1 deployment. You need source **Edit**, workspace **Make** and the same verified connection as for other sandboxes.
2. Read the host and download notice, then select **Make** once. The form shows progress. There is no separate prepare or review submission for stock templates.

After Make, Pi Roam resolves the selected Docker Hub reference to an immutable manifest for the selected Linux Docker Engine, then pulls by digest. It refuses to create a sandbox from bases declaring `ONBUILD` or volumes. It recognises tagged or digest-pinned references in `docker.io/library/alpine`, `docker.io/library/debian`, `docker.io/library/fedora`, `docker.io/library/ubuntu` and `docker.io/nixos/nix`. Nix is not NixOS.

Pi Roam reserves an in-flight setup slot and records the full container ID before start. It resets the inherited entrypoint and health check and verifies the stopped container before starting it. After checking the running sandbox restrictions, Pi Roam downloads the pinned `@earendil-works/pi-env` 1.12.0 archive from `registry.npmjs.org` on the Pi Roam server. It verifies the archive SHA-512 and the selected Linux executable SHA-256. No installed Pi Roam daemon, package dependency, upstream installer or registry credentials are required.

A fixed, bounded console command installs pi-env and its [MIT licence](https://github.com/earendil-works/pi/blob/v1.12.0/LICENSE) and [notices](https://github.com/earendil-works/pi/blob/v1.12.0/packages/env/THIRD_PARTY_NOTICES.md) in a 20 MiB root-owned tmpfs in the sandbox. The binary is executable but not writable by the sandbox account. The console verifies the bytes and modes, then checks the account can write its home and run pi-env. There is no arbitrary script, image build, image commit or publication. The selected storage and network policy still apply: by default the root filesystem stays read-only and the sandbox has no network. Use a prepared local image for privileged Docker-in-Docker.

The setup deadline limits Make, not the Machine. A Docker restart loses the pi-env tmpfs and changes the verified container identity. Pi Roam refuses to reconnect and does not reinstall. Docker Hub or the Engine's configured mirror still serves the pull. Pi Roam does not remove the downloaded image layers. Do not retarget the Portainer environment during setup: its API does not lock a route across requests.

Stock candidates require `sleep infinity`, `/bin/sh` and core utilities (`head`, `stat`, `chmod`, `cat`, `mv`, `rm`). The workflow has synthetic coverage only. None of the five stock candidates is verified on a real Docker host. If a candidate cannot start or pass the console checks, use a prepared local image.

## Create from a prepared local image

Choose **Create sandbox** on a Docker host card, or make **Portainer container Machine** from **Settings → Things** and choose **Create sandbox**. Pick a source, Docker host and local image. The card only opens the form with its host selected. The image list shows local images, not proof that they contain the required tools. Review verifies the chosen image. If a target is missing or the list is unavailable, choose **Enter target details manually**. Then choose:

- **Size**: small (1 CPU, 2 GiB RAM, 512 PIDs), medium (2 CPU, 4 GiB, 1024 PIDs) or large (4 CPU, 8 GiB, 2048 PIDs). Swap is capped at RAM, so there is no extra swap. Logs rotate at 5–10 MB. The limit approach mirrors rcarmo/kintsugi (MIT): swap equal to RAM, CPU and PID ceilings, a sized managed disk, and Docker support as an explicit opt-in. Kintsugi's disk is an ext4 image file, which Portainer's API cannot create, so storage here is one of the two caps below.
- **Network**: **None** by default. **Egress** is an explicit opt-in to Docker's default bridge: the sandbox can connect out, but no ports are published.
- **Storage cap**: **Tmpfs home, read-only rootfs** (default) mounts a capped tmpfs home (512 MiB / 1 GiB / 2 GiB by size) and `/tmp` on an immutable root filesystem. It works on any host, but tmpfs counts toward the RAM cap. **Writable layer quota** caps the container layer (2 / 4 / 8 GiB) with `storage_opt`, which needs a quota-capable driver (overlay2 on xfs with pquota, btrfs or zfs). If the host cannot apply the cap, Pi Roam refuses to enrol the sandbox.
- **Execution account**: numeric non-root `UID:GID`, default `1000:1000`.
- **Docker support**: off by default, people-only, per sandbox, with a separate confirm step. See below.

Confirm the HTTP/1.1 deployment check and select **Review sandbox**. Review is read-only: it checks the Portainer instance, environment, engine and image, and shows the desired limits, warnings, any problems with fixes, and the generated Compose file as an audit copy. Provisioning itself uses the Docker create API through Portainer rather than a Portainer stack, because a stack would store the file in Portainer and bind by name, while create returns the immutable container ID the Machine pins to. The Compose rendering is never accepted back as input, and there is no way to supply arbitrary Compose, mounts, devices, capabilities, ports or environment secrets.

Make creates and starts the container, verifies its identity and every isolation setting, probes `pi-env`, and enrols the immutable container ID. It records that ID before start. Pi Roam checks the verified profile again on connection. The generated Compose file is for review only.

## Access and creation records

Only a person with **Edit** on the source and **Make** in the destination workspace can create a sandbox. The sandbox Machine workflow is people-only. An agent with separate endpoint **Use** and destructive workflows enabled can manage the underlying container through the raw Portainer API, including removing it. Machine **Read**, **Use** and **Work** ticks work exactly as for an enrolled container, independently of endpoint **Use** and of each other. The Portainer API key stays in Pi's vault and is used only by the server; it never reaches the browser, a worker, container environment, state or logs.

Only setups in progress count against concurrency limits: one per verified Docker Engine and per person, two per workspace, and four per Pi. Completed Machines do not count. Pi Roam retains the requested image reference, verified image/config ID, creation time, creator and execution profile. Stock setups also retain the verified platform manifest digest and bootstrap marker. An older Machine's missing provenance is not inferred.

## Docker support (privileged Docker-in-Docker)

Docker support is for occasional use. It runs the sandbox container privileged so an inner Docker daemon can run, following the same opt-in shape as kintsugi's per-workspace Docker support: off by default, explicit confirm, limits kept. Be plain about the cost: **privileged largely negates container isolation**. Treat anything with **Work** access to that Machine as able to affect the Docker host, and only enable it for workloads and people you trust.

Inner containers share the outer sandbox's CPU, RAM, PID and disk caps through its cgroup. The host's own Docker socket is never mounted; the inner daemon is the image's own. With tmpfs storage the inner store is a capped tmpfs at `/var/lib/docker` (plus `/run`), which counts toward RAM; layer storage caps it with the writable layer instead. To stop granting privileged Work, detach the Machine or revoke Work. Manage the original container in Portainer and create a replacement without Docker support if needed.

## Detach and handle failed setup

Generic **Delete** closes Pi Roam access without stopping or deleting the container. **Remove Portainer Machine** in Machine Settings also defaults to **Detach Machine**. Only a person with Move in the workspace, Use on the Machine and Edit on the original saved source can choose **Also stop and delete the Docker container**, review the original source, host and full Docker ID, then select **Detach and delete container**. Other connections can stop and data in the writable layer and tmpfs can be lost. Docker volumes are left alone.

Pi Roam checks Move and placement at the native detach commit. Machine Use and source checks run before that call, not in the same transaction. After a confirmed detach, the Machine is gone; Pi Roam rechecks workspace Move, source Edit and the saved binding, safety settings and revision. It inspects the exact Portainer instance, Docker route, Engine, container ID and profile before each Docker write. Portainer and Docker cannot lock the route or container across requests. A refusal, stale inspection or unconfirmed detach does not authorise a Docker write. If stopping succeeds but deletion does not, the container may remain stopped. There is no forced delete, volume removal or automatic retry.

Check **Recent Machine removals** in Your preferences → Portainer after Settings closes. The latest 12 review outcomes are private to the person who submitted them. If deletion is unconfirmed, inspect the reviewed host first. You can also manage the original container separately in Portainer.

Old Machine records and audit history are retained; Pi Roam does not run expiry, reconciliation or cleanup sweeps. Access already held at upgrade remains held. A person must explicitly review and approve any new enrolment, and the same runtime checks still apply.

If Make fails before committing, Pi Roam can roll back only the exact container this attempt created. It checks the original saved source, Portainer instance, Docker environment and Engine, then the full container ID and the workload and owner labels. If Make did not receive an ID, the host changed, rollback could not be confirmed, or Pi Roam stopped before the outcome was known, inspect the reviewed host before retrying. Pi Roam records the uncertainty and does not retry deletion. A name match or missing Machine never authorises deletion.

## Live validation still needed

The lifecycle is covered against a fake Portainer API. Before relying on it, validate on a disposable real host: the tested Portainer/Docker combination from the container Machine guide, tmpfs and layer storage (including whether the host's `storage_opt` size survives inspect verbatim), egress through the bridge, privileged Docker support with the chosen DinD image (inner daemon start, cgroup behaviour, image pull inside the sandbox), detaching a Machine while Work is running, explicit stop and non-forced delete of the exact reviewed container, and setup failure after a source guardrail change.
