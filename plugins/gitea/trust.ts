import { X509Certificate } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { ApiError, normalizeOrigin, validateCa } from "./api.ts";

// Read one operator-installed file per operation. Only absence or a different
// origin permits the normal system trust / saved leaf policy.
export function operatorCa(file: string, origin: string): X509Certificate | undefined {
	try {
		const entry = lstatSync(file, { throwIfNoEntry: false });
		if (!entry) return undefined;
		if (!entry.isFile()) throw new ApiError("invalid");
		const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
		try {
			const stat = fstatSync(fd);
			if (!stat.isFile() || stat.size > 65_536 || (process.platform !== "win32" && stat.mode & 0o022))
				throw new ApiError("invalid");
			const bytes = Buffer.alloc(stat.size + 1);
			if (readSync(fd, bytes) !== stat.size) throw new ApiError("invalid");
			const config = JSON.parse(bytes.toString("utf8", 0, stat.size));
			if (Object.keys(config).length !== 3 || normalizeOrigin(config.origin) !== config.origin)
				throw new ApiError("invalid");
			if (config.origin !== origin) return undefined;
			const cert = new X509Certificate(validateCa(config.ca));
			const now = Date.now();
			if (
				!cert.ca ||
				config.fingerprint !== cert.fingerprint256 ||
				!(cert.validFromDate.getTime() <= now && now < cert.validToDate.getTime())
			)
				throw new ApiError("invalid");
			return cert;
		} finally {
			closeSync(fd);
		}
	} catch {
		// Neither JSON diagnostics nor filesystem paths belong in tracker errors.
		throw new ApiError("invalid");
	}
}
