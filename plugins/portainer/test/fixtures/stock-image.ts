import type { DockerArch } from "../../sandbox-registry.server.ts";
import { stockTemplate } from "../../sandbox-templates.ts";

export const STOCK = stockTemplate("docker.io/library/alpine:latest")!;
export const BASE = `sha256:${"1".repeat(64)}`;
export const MANIFEST = `sha256:${"2".repeat(64)}`;
export const LAYER = `sha256:${"3".repeat(64)}`;
export const RESOLVED = {
	manifestDigest: MANIFEST,
	baseId: BASE,
	pinned: `${STOCK.repository}@${MANIFEST}`,
	downloadBytes: 12345,
};

/** A tiny synthetic static ELF header; never executable and never started. */
export function daemonFixture(arch: DockerArch = "amd64") {
	const bytes = Buffer.alloc(122);
	bytes.writeUInt32BE(0x7f454c46, 0);
	bytes.set([2, 1, 1], 4);
	bytes.writeUInt16LE(2, 16);
	bytes.writeUInt16LE(arch === "amd64" ? 62 : 183, 18);
	bytes.writeUInt32LE(1, 20);
	bytes.writeBigUInt64LE(120n, 24);
	bytes.writeBigUInt64LE(64n, 32);
	bytes.writeUInt16LE(64, 52);
	bytes.writeUInt16LE(56, 54);
	bytes.writeUInt16LE(1, 56);
	bytes.writeUInt32LE(1, 64);
	bytes.writeUInt32LE(5, 68);
	bytes.writeBigUInt64LE(BigInt(bytes.length), 96);
	bytes.writeBigUInt64LE(BigInt(bytes.length), 104);
	bytes.set([0, 0xff], 120);
	return bytes;
}

export const baseImage = () => ({
	Id: BASE,
	Os: "linux",
	Architecture: "amd64",
	RepoDigests: [`alpine@${MANIFEST}`],
	Config: { OnBuild: null, Volumes: null },
	RootFS: { Type: "layers", Layers: [LAYER] },
});
