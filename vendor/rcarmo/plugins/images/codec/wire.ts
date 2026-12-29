import { MAX_HEADER } from "./limits.ts";

export function frame(header: object, parts: readonly Uint8Array[] = []): Uint8Array[] {
	const body = Buffer.from(JSON.stringify(header), "utf8");
	if (body.length > MAX_HEADER) throw Error("Image job header exceeds the limit");
	const size = Buffer.alloc(4);
	size.writeUInt32BE(body.length);
	return [size, body, ...parts];
}

export function unframe(packet: Buffer): { header: Record<string, unknown>; bytes: Buffer } {
	if (packet.length < 4) throw Error("Incomplete image job frame");
	const length = packet.readUInt32BE();
	if (!length || length > MAX_HEADER || packet.length < 4 + length) throw Error("Invalid image job frame");
	const header: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(packet.subarray(4, 4 + length)));
	if (!header || typeof header !== "object" || Array.isArray(header)) throw Error("Invalid image job header");
	return { header: header as Record<string, unknown>, bytes: packet.subarray(4 + length) };
}

export async function collect(input: AsyncIterable<Buffer>, cap: number): Promise<Buffer> {
	let size = 0;
	const chunks: Buffer[] = [];
	for await (const chunk of input) {
		size += chunk.length;
		if (size > cap) throw Error("Image job exceeds its byte limit");
		chunks.push(chunk);
	}
	return Buffer.concat(chunks, size);
}
