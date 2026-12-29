// Match the installer and Iroh parser. An override is an origin, never a
// capability URL. Loopback HTTP is reserved for the offline relay fixture.
export function validOrigin(route: string) {
	if (
		route.length > 267 ||
		!/^(?:https:\/\/[a-zA-Z0-9.-]+(?::[0-9]{1,5})?|http:\/\/127\.0\.0\.1:[0-9]{1,5})$/.test(route)
	)
		return false;
	try {
		const parsed = new URL(route);
		return (
			parsed.port !== "0" &&
			parsed.hostname.length <= 253 &&
			parsed.hostname === route.split("//")[1]?.split(":")[0]?.toLowerCase() &&
			parsed.hostname
				.split(".")
				.every((label) => label.length > 0 && label.length <= 63 && !label.startsWith("-") && !label.endsWith("-"))
		);
	} catch {
		return false;
	}
}
