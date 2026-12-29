import assert from "node:assert/strict";
import { it } from "node:test";
import { type ProxmoxHttpTransport, runProxmoxWorkflow, sanitizeProxmoxCreateConfig } from "../client.ts";
import type { ProxmoxWorkflowCall } from "../contract.ts";

const auth = {
	baseUrl: "https://pve.example.invalid/api2/json",
	tokenId: "fixture@pve!workflow",
	secret: "fixture-not-a-credential",
	allowInsecureTls: false,
	readOnly: false,
	allowDestructive: false,
};
const UPID = "UPID:pve-a:00000001:00000002:00000003:fixture:101:fixture@pve:";
const ok = { status: "stopped", exitstatus: "OK" };
const template = "local:vztmpl/debian.tar.zst";

function fixture(respond: (req: Parameters<ProxmoxHttpTransport>[0], path: string) => unknown | Promise<unknown>) {
	const requests: { method: string; path: string; form: URLSearchParams }[] = [];
	const transport: ProxmoxHttpTransport = async (req) => {
		const path = new URL(req.url).pathname.replace(/^\/api2\/json/, "");
		requests.push({ method: req.method, path, form: new URLSearchParams(req.body) });
		return { status: 200, bodyText: JSON.stringify({ data: await respond(req, path) }) };
	};
	return { transport, requests };
}

function successfulGuestTask() {
	return fixture(({ method }, path) => {
		if (method === "POST") return UPID;
		if (path.includes("/tasks/")) return ok;
		assert.match(path, /\/status\/current$/);
		return { status: "stopped" };
	});
}

function noRequest(): ProxmoxHttpTransport {
	return async () => assert.fail("A rejected workflow must not contact Proxmox.");
}

it("creates a VM with a managed installer ISO, disk allocation and cloud-init", async () => {
	const { transport, requests } = successfulGuestTask();
	await runProxmoxWorkflow(
		auth,
		{
			workflow: "vm.create",
			node: "pve-a",
			vmid: 101,
			name: "fixture-vm",
			memory: 1024,
			iso_volume: "local:iso/debian.iso",
			config: {
				name: "default-name",
				memory: 512,
				scsi0: "file=local-lvm:8,discard=on",
				ide2: "none,media=cdrom",
				ide3: "local-lvm:cloudinit",
				ciuser: "debian",
				cipassword: " fixture password ",
				description: "  Notes for the fixture VM\n",
				cicustom: "user=local:snippets/cloud-init.yaml",
			},
		},
		{ transport },
	);
	assert.equal(requests[0]?.path, "/nodes/pve-a/qemu");
	assert.deepEqual(Object.fromEntries(requests[0]!.form), {
		name: "fixture-vm",
		memory: "1024",
		scsi0: "file=local-lvm:8,discard=on",
		ide2: "local:iso/debian.iso,media=cdrom",
		ide3: "local-lvm:cloudinit",
		ciuser: "debian",
		cipassword: " fixture password ",
		description: "  Notes for the fixture VM\n",
		cicustom: "user=local:snippets/cloud-init.yaml",
		vmid: "101",
	});
	assert.equal(requests[1]?.path, `/nodes/pve-a/tasks/${encodeURIComponent(UPID)}/status`);
});

it("creates an unprivileged container with managed storage and validates the effective boolean", async () => {
	const { transport, requests } = successfulGuestTask();
	const call = {
		workflow: "lxc.create",
		node: "pve-a",
		vmid: 101,
		ostemplate: template,
		rootfs: "volume=local-lvm:8",
		config: { mp0: "local-lvm:4,mp=/data,backup=1" },
	} as const;
	await runProxmoxWorkflow(auth, call, { transport });
	assert.equal(requests[0]?.path, "/nodes/pve-a/lxc");
	assert.deepEqual(Object.fromEntries(requests[0]!.form), {
		ostemplate: template,
		vmid: "101",
		unprivileged: "1",
		rootfs: "volume=local-lvm:8",
		mp0: "local-lvm:4,mp=/data,backup=1",
	});
	assert.equal(sanitizeProxmoxCreateConfig("lxc.create", { unprivileged: " yes " }, false).unprivileged, 1);
	assert.equal(sanitizeProxmoxCreateConfig("lxc.create", { unprivileged: "off" }, true).unprivileged, 0);
	assert.throws(() => sanitizeProxmoxCreateConfig("lxc.create", { unprivileged: "off" }, false), /allowDestructive/);
	assert.throws(() => sanitizeProxmoxCreateConfig("lxc.create", { unprivileged: "unknown" }, true), /boolean/);
	await runProxmoxWorkflow(auth, { ...call, config: { unprivileged: 0 }, unprivileged: true }, { transport });
	assert.equal(requests[3]?.form.get("unprivileged"), "1");
});

it("accepts managed default LXC storage and preserves the initial password", async () => {
	const { transport, requests } = successfulGuestTask();
	await runProxmoxWorkflow(
		auth,
		{
			workflow: "lxc.create",
			node: "pve-a",
			vmid: 101,
			ostemplate: template,
			config: { storage: " local-lvm " },
			password: " fixture password ",
		},
		{ transport },
	);
	assert.deepEqual(Object.fromEntries(requests[0]!.form), {
		ostemplate: template,
		vmid: "101",
		unprivileged: "1",
		storage: "local-lvm",
		password: " fixture password ",
	});
	assert.throws(
		() => sanitizeProxmoxCreateConfig("lxc.create", { storage: "not a storage ID" }, true),
		/managed storage ID/,
	);
	assert.throws(
		() => sanitizeProxmoxCreateConfig("lxc.create", { storage: "local-lvm", restore: true }, true),
		/must not set 'restore'/,
	);
});

it("keeps storage definition controls and LXC backup restore separate", async () => {
	assert.deepEqual(sanitizeProxmoxCreateConfig("storage.create", { content: "images", shared: false }, false), {
		content: "images",
		shared: 0,
	});
	assert.throws(() => sanitizeProxmoxCreateConfig("storage.create", { vgname: "fixture" }, false), /allowDestructive/);
	assert.throws(() => sanitizeProxmoxCreateConfig("vm.create", { vmid: 101 }, true), /must not set 'vmid'/);
	await assert.rejects(
		runProxmoxWorkflow(
			{ ...auth, allowDestructive: true },
			{ workflow: "lxc.create", node: "pve-a", vmid: 101, ostemplate: "local:backup/archive.tar.zst" },
			{ transport: noRequest() },
		),
		/use backup.restore/,
	);
});

it("restores typed backup volumes through the matching guest endpoint and keeps overwrite off by default", async () => {
	const { transport, requests } = successfulGuestTask();
	const call = { workflow: "backup.restore", node: "pve-a", vmid: 101, storage: "archive" } as const;
	const approved = { ...auth, allowDestructive: true };
	const qemu = "archive:backup/vm/100/2026-10-12T08:30:00Z";
	await runProxmoxWorkflow(approved, { ...call, backup_volid: qemu, target_storage: "local-lvm" }, { transport });
	assert.equal(requests[0]?.path, "/nodes/pve-a/qemu");
	assert.deepEqual(Object.fromEntries(requests[0]!.form), { vmid: "101", archive: qemu, storage: "local-lvm" });
	const lxc = "archive:backup/vzdump-lxc-100-2026_10_12-08_30_00.tar.zst";
	await runProxmoxWorkflow(approved, { ...call, backup_volid: lxc }, { transport });
	assert.equal(requests[2]?.path, "/nodes/pve-a/lxc");
	assert.deepEqual(Object.fromEntries(requests[2]!.form), { vmid: "101", ostemplate: lxc, restore: "1" });
	const opaque = "archive:backup/opaque";
	await runProxmoxWorkflow(approved, { ...call, backup_volid: opaque, guest_type: "qemu" }, { transport });
	assert.equal(requests[4]?.form.get("archive"), opaque);
	await assert.rejects(
		runProxmoxWorkflow(approved, { ...call, backup_volid: opaque }, { transport: noRequest() }),
		/requires `guest_type`/,
	);
	await assert.rejects(
		runProxmoxWorkflow(approved, { ...call, backup_volid: lxc, guest_type: "qemu" }, { transport: noRequest() }),
		/does not match/,
	);
	await assert.rejects(
		runProxmoxWorkflow(approved, { ...call, storage: "another", backup_volid: qemu }, { transport: noRequest() }),
		/selected source storage/,
	);
});

it("keeps ISO changes on CD-ROM slots and conditions the update on the shared digest", async () => {
	const call = { workflow: "vm.iso.attach", node: "pve-a", vmid: 101, iso_volume: "local:iso/debian.iso" } as const;
	const views: (string | null)[] = [];
	const { transport, requests } = fixture(({ method, url }) => {
		if (method === "PUT") return null;
		views.push(new URL(url).searchParams.get("current"));
		return { digest: "fixture-digest", ide2: "none,media=cdrom" };
	});
	await runProxmoxWorkflow(auth, call, { transport });
	assert.deepEqual(views, ["1", null, null]);
	assert.deepEqual(
		requests.map(({ method }) => method),
		["GET", "GET", "PUT", "GET"],
	);
	assert.deepEqual(Object.fromEntries(requests[2]!.form), {
		ide2: "local:iso/debian.iso,media=cdrom",
		digest: "fixture-digest",
	});
	await assert.rejects(
		runProxmoxWorkflow(auth, { ...call, slot: "virtio0" }, { transport: noRequest() }),
		/QEMU slot/,
	);
});

it("declines ISO updates if either configuration view holds a disk or their digests disagree", async () => {
	const disk = "local-lvm:vm-101-disk-0,media=disk";
	const cdrom = "local:iso/debian.iso,media=cdrom";
	const cases = [
		{ active: { sata0: disk }, pending: { sata0: cdrom }, expected: /not a CD-ROM slot/ },
		{ active: { sata0: cdrom }, pending: { sata0: disk }, expected: /not a CD-ROM slot/ },
		{ active: { sata0: disk }, pending: {}, expected: /not a CD-ROM slot/ },
		{ active: { sata0: cdrom }, pending: { sata0: cdrom, digest: "new-digest" }, expected: /same.*digest/ },
	];
	for (const { active, pending, expected } of cases) {
		for (const workflow of ["vm.iso.attach", "vm.iso.detach"] as const) {
			const { transport, requests } = fixture(({ url }) => ({
				digest: "fixture-digest",
				...(new URL(url).searchParams.get("current") === "1" ? active : pending),
			}));
			await assert.rejects(
				runProxmoxWorkflow(
					auth,
					{ workflow, node: "pve-a", vmid: 101, slot: "sata0", iso_volume: "local:iso/debian.iso" },
					{ transport },
				),
				expected,
			);
			assert.deepEqual(
				requests.map(({ method }) => method),
				["GET", "GET"],
			);
		}
	}
});

it("requires a real task handle and checks stopped state and exit status", async () => {
	const call = { workflow: "backup.create", node: "pve-a", vmid: 101, storage: "archive" } as const;
	for (const response of [null, "accepted", { status: "accepted" }]) {
		const { transport, requests } = fixture(() => response);
		await assert.rejects(runProxmoxWorkflow(auth, call, { transport }), /did not return a task UPID/);
		assert.deepEqual(
			requests.map(({ method }) => method),
			["POST"],
		);
	}
	const failed = { status: "stopped", exitstatus: "ERROR" };
	const { transport } = fixture(({ method }) => (method === "POST" ? UPID : failed));
	await assert.rejects(runProxmoxWorkflow(auth, call, { transport }), /Proxmox task failed \(ERROR\)/);
	const inspection = await runProxmoxWorkflow(
		{ ...auth, readOnly: true },
		{ workflow: "task.wait", node: "pve-a", upid: UPID },
		{ transport },
	);
	assert.deepEqual(inspection.result, failed);
	const warned = { status: "stopped", exitstatus: "WARNINGS: 1" };
	const result = await runProxmoxWorkflow(
		auth,
		call,
		fixture(({ method }) => (method === "POST" ? UPID : warned)),
	);
	assert.deepEqual(result.result, { vmid: 101, storage: "archive", upid: UPID, task: warned });
	assert.match(result.summary, /completed with warnings/);
	await assert.rejects(
		runProxmoxWorkflow(
			auth,
			call,
			fixture(({ method }) => (method === "POST" ? UPID : { status: "stopped" })),
		),
		/no exit status/,
	);
});

it("requires destructive opt-in and a successful storage download task", async () => {
	const call = {
		workflow: "storage.download_url",
		node: "pve-a",
		storage: "local",
		download_url: "https://downloads.example.invalid/fixture.iso",
		filename: "fixture.iso",
	} as const;
	await assert.rejects(runProxmoxWorkflow(auth, call, { transport: noRequest() }), /destructive workflows disabled/);
	const authorised = { ...auth, allowDestructive: true };
	const noTask = fixture(() => null);
	await assert.rejects(runProxmoxWorkflow(authorised, call, noTask), /did not return a task UPID/);
	assert.deepEqual(
		noTask.requests.map(({ method }) => method),
		["POST"],
	);
	const failed = fixture(({ method }) => (method === "POST" ? UPID : { status: "stopped", exitstatus: "ERROR" }));
	await assert.rejects(runProxmoxWorkflow(authorised, call, failed), /Proxmox task failed/);
	const warned = { status: "stopped", exitstatus: "WARNINGS: 1" };
	const success = fixture(({ method }) => (method === "POST" ? UPID : warned));
	const result = await runProxmoxWorkflow(authorised, call, success);
	assert.deepEqual(result.result, {
		upid: UPID,
		task: warned,
		storage: "local",
		content_type: "iso",
		filename: "fixture.iso",
	});
	assert.match(result.summary, /completed with warnings/);
	assert.deepEqual(
		success.requests.map(({ path }) => path),
		["/nodes/pve-a/storage/local/download-url", `/nodes/pve-a/tasks/${encodeURIComponent(UPID)}/status`],
	);
	await assert.rejects(runProxmoxWorkflow({ ...auth, readOnly: true }, call, { transport: noRequest() }), /read-only/);
});

it("waits for a returned resize task before reading the updated config", async () => {
	const { transport, requests } = fixture(({ method }, path) => {
		if (method === "PUT") return UPID;
		return path.includes("/tasks/") ? ok : { scsi0: "local-lvm:vm-101-disk-0,size=16G" };
	});
	await runProxmoxWorkflow(
		auth,
		{ workflow: "vm.disk.resize", node: "pve-a", vmid: 101, disk: "scsi0", size: "+8G" },
		{ transport },
	);
	assert.deepEqual(
		requests.map(({ path }) => path),
		[
			"/nodes/pve-a/qemu/101/resize",
			`/nodes/pve-a/tasks/${encodeURIComponent(UPID)}/status`,
			"/nodes/pve-a/qemu/101/config",
		],
	);
});

it("restarts after confirming graceful shutdown and reports both task results", async () => {
	let running = true;
	const shutdownId = UPID.replace(":fixture:", ":qmshutdown:");
	const startId = UPID.replace(":fixture:", ":qmstart:");
	const shutdownTask = { upid: shutdownId, status: "stopped", exitstatus: "WARNINGS: 1" };
	const startTask = { upid: startId, status: "stopped", exitstatus: "WARNINGS: 2" };
	const { transport, requests } = fixture(({ method }, path) => {
		if (method === "POST") {
			running = path.endsWith("/start");
			return running ? startId : shutdownId;
		}
		if (path.includes("/tasks/")) return running ? startTask : shutdownTask;
		return running ? { status: "running", qmpstatus: "running" } : { status: "stopped" };
	});
	const result = await runProxmoxWorkflow(auth, { workflow: "vm.restart", node: "pve-a", vmid: 101 }, { transport });
	assert.deepEqual(
		requests.map(({ path }) => path.split("/").at(-1)),
		["current", "shutdown", "status", "current", "current", "start", "status", "current"],
	);
	assert.match(result.summary, /completed with warnings/);
	assert.partialDeepStrictEqual(result.result, {
		status: "running",
		qmpstatus: "running",
		tasks: [shutdownTask, startTask],
	});
});

it("preserves final guest state and any accepted task warning on start, stop and resume", async () => {
	for (const workflow of ["vm.start", "vm.stop", "vm.resume", "lxc.start", "lxc.stop"] as const) {
		const warned = { status: "stopped", exitstatus: "WARNINGS: 1" };
		const stopping = workflow.endsWith(".stop");
		const statusAfter = stopping ? "stopped" : "running";
		let taskSubmitted = false;
		const { transport } = fixture(({ method }, path) => {
			if (method === "POST") {
				taskSubmitted = true;
				return UPID;
			}
			if (path.includes("/tasks/")) return warned;
			if (taskSubmitted) return { status: statusAfter, qmpstatus: statusAfter };
			if (workflow === "vm.resume") return { status: "running", qmpstatus: "paused" };
			return { status: stopping ? "running" : "stopped" };
		});
		const result = await runProxmoxWorkflow(
			{ ...auth, allowDestructive: stopping },
			{ workflow, node: "pve-a", vmid: 101 },
			{ transport },
		);
		assert.match(result.summary, /completed with warnings/);
		assert.partialDeepStrictEqual(result.result, { status: statusAfter, tasks: [{ upid: UPID, ...warned }] });
	}
});

it("never escalates an inconclusive or cancelled graceful shutdown, even with destructive operations enabled", async () => {
	const call = { workflow: "vm.restart", node: "pve-a", vmid: 101, timeout_ms: 100, poll_ms: 50 } as const;
	for (const taskStatus of [{ status: "running" }, { status: "stopped" }]) {
		const { requests, transport } = fixture(({ method }, path) => {
			if (method === "POST") return UPID;
			return path.endsWith("/current") ? { status: "running" } : taskStatus;
		});
		await assert.rejects(
			runProxmoxWorkflow({ ...auth, allowDestructive: true }, call, { transport }),
			/Graceful shutdown task failed/,
		);
		assert.deepEqual(
			requests.filter(({ method }) => method === "POST").map(({ path }) => path),
			["/nodes/pve-a/qemu/101/status/shutdown"],
		);
	}
	const controller = new AbortController();
	const { transport, requests } = fixture(({ method }, path) => {
		if (method === "POST") return UPID;
		if (path.endsWith("/current")) return { status: "running" };
		controller.abort(new Error("fixture cancelled"));
		return ok;
	});
	await assert.rejects(
		runProxmoxWorkflow({ ...auth, allowDestructive: true }, call, { transport, signal: controller.signal }),
		/fixture cancelled/,
	);
	assert.deepEqual(
		requests.filter(({ method }) => method === "POST").map(({ path }) => path),
		["/nodes/pve-a/qemu/101/status/shutdown"],
	);
});

it("bounds in-flight task polling and aborts the expired read", async () => {
	let signal: AbortSignal | undefined;
	let reads = 0;
	const { transport } = fixture((req) => {
		if (req.method === "POST") return UPID;
		reads += 1;
		signal = req.signal;
		return new Promise(() => {});
	});
	await assert.rejects(
		runProxmoxWorkflow(
			auth,
			{ workflow: "backup.create", node: "pve-a", vmid: 101, storage: "archive", timeout_ms: 100 },
			{ transport },
		),
		/Timed out waiting/,
	);
	assert.equal(reads, 1);
	assert.equal(signal?.aborted, true);
});

it("uses the destructive gate for direct guest exec and preserves its argument list", async () => {
	const call: ProxmoxWorkflowCall = {
		workflow: "vm.agent.exec",
		node: "pve-a",
		vmid: 101,
		shell_family: "direct",
		command: "echo",
		command_args: ["fixture text"],
	};
	await assert.rejects(runProxmoxWorkflow(auth, call, { transport: noRequest() }), /destructive workflows disabled/);
	const { requests, transport } = fixture(({ method }) =>
		method === "POST" ? { pid: 7 } : { exited: 1, exitcode: 0 },
	);
	await runProxmoxWorkflow({ ...auth, allowDestructive: true }, call, { transport });
	assert.deepEqual(requests[0]?.form.getAll("command"), ["echo", "fixture text"]);
});
