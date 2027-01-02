import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { PI_ENV_NOTICES } from "../../sandbox-daemon-notices.ts";
import { digestOf } from "../../sandbox-registry.server.ts";
import { daemonFixture } from "./stock-image.ts";

export function tarEntry(name: string, value: Buffer, type = 48) {
	const header = Buffer.alloc(512);
	header.write(name);
	header.write(value.length.toString(8).padStart(11, "0"), 124);
	header.fill(32, 148, 156);
	header[156] = type;
	header.write("ustar\0" + "00", 257);
	header.write(
		header
			.reduce((n, b) => n + b, 0)
			.toString(8)
			.padStart(6, "0"),
		148,
	);
	return [header, value, Buffer.alloc((512 - (value.length % 512)) % 512)];
}
export const packageWith = (bytes: Buffer, notice = PI_ENV_NOTICES, extra: Buffer[] = []) =>
	gzipSync(
		Buffer.concat([
			...tarEntry("package/bin/pi-env-linux-x64/pi-env", bytes),
			...tarEntry("package/THIRD_PARTY_NOTICES.md", Buffer.from(notice)),
			...tarEntry("package/bin/pi-env-windows-x64/pi-env.exe", Buffer.from("not returned")),
			...extra,
			Buffer.alloc(1024),
		]),
	);
export const archivePin = (archive: Buffer, binary: Buffer) => ({
	integrity: `sha512-${createHash("sha512").update(archive).digest("base64")}`,
	hashes: { amd64: digestOf(binary), arm64: digestOf(daemonFixture("arm64")) },
});
