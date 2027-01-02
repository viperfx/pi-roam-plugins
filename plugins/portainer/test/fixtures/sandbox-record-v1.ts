// Durable schema from Portainer 1.1.0 at f6c971abc29c6a6d957ba01e99e50e5690212b9b.
import { bool, int, obj, oneOf, opt, str } from "@earendil-works/pi-roam/v1";

export const SandboxHost = obj({
	instance: str({ min: 1, max: 128 }),
	engine: str({ min: 1, max: 128 }),
	backend: str({ min: 1, max: 300 }),
});

export const SandboxRecord = obj({
	machine: str({ min: 1, max: 200 }),
	workspace: str({ min: 1, max: 200 }),
	source: str({ min: 1, max: 200 }),
	environment: int({ min: 1, max: 2147483647 }),
	container: str({ max: 64 }),
	// Older records have no reviewed host. Cleanup cannot use them to authorise a deletion.
	host: opt(SandboxHost),
	workload: str({ min: 36, max: 36 }),
	ownerHash: str({ min: 16, max: 16 }),
	image: str({ min: 1, max: 255 }),
	imageId: str({ max: 71 }),
	preset: oneOf("small", "medium", "large"),
	network: oneOf("none", "egress"),
	storage: oneOf("tmpfs", "layer"),
	docker: bool(),
	user: str({ min: 3, max: 21 }),
	createdBy: str({ min: 1, max: 200 }),
	createdAt: int({ min: 0 }),
	expiresAt: int({ min: 0 }),
	state: oneOf("provisioning", "active", "expired", "teardown-failed", "gone"),
});
