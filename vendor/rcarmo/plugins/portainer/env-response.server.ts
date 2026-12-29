import type { JsonValue } from "@earendil-works/pi-roam/v1";

export const DIAGNOSTIC_COMPOSE_HEADER = "# Portainer diagnostic preview: environment omitted; do not deploy.";
export const STACK_FILE_OMITTED = "Authored Compose content is not returned because it can contain environment values.";
const CONFIG_BODY_OMITTED = "Unrecognised configuration response; body withheld.";
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_.-]{0,255}$/;

function record(value: unknown): value is Record<string, JsonValue> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Retain only unambiguous names, never values, regardless of the name's apparent sensitivity. */
export function environmentNames(value: unknown): string[] {
	const names = new Set<string>();
	function add(name: unknown) {
		if (typeof name === "string" && ENV_NAME.test(name)) names.add(name);
	}
	if (Array.isArray(value)) {
		for (const entry of value) {
			if (typeof entry === "string") {
				const eq = entry.indexOf("=");
				if (eq > 0) add(entry.slice(0, eq));
			} else if (record(entry)) {
				if (entry.name !== undefined && entry.Name !== undefined && entry.name !== entry.Name) continue;
				add(entry.name ?? entry.Name);
			}
		}
	} else if (record(value)) {
		for (const name of Object.keys(value)) add(name);
	}
	return [...names];
}

/** An outbound copy; the original JSON remains available to the server's deployment code. */
export function publicEnvironmentView(value: JsonValue): JsonValue {
	if (value === null || typeof value !== "object") return value;
	const copy: JsonValue = Array.isArray(value) ? [] : {};
	const todo: [object, object, boolean][] = [[value, copy, false]];
	while (todo.length > 0) {
		const [source, target, insideLabels] = todo.pop()!;
		for (const [key, child] of Object.entries(source) as [string, JsonValue][]) {
			const field = key.toLowerCase();
			let output = child;
			if (!insideLabels && (field === "env" || field === "environment")) {
				output = { names: environmentNames(child), environmentValuesWithheld: true };
			} else if (!insideLabels && field === "stackfilecontent") {
				output = { content: null, reason: STACK_FILE_OMITTED };
			} else if (child !== null && typeof child === "object") {
				output = Array.isArray(child) ? [] : {};
				todo.push([child, output, insideLabels || field === "labels"]);
			}
			Object.defineProperty(target, key, { value: output, enumerable: true, writable: true, configurable: true });
		}
	}
	return copy;
}

/** Classify the validated request path, independent of the path echoed to the caller. */
export function publicRawBody(subPath: string, value: JsonValue): JsonValue {
	const parts = decodeURIComponent(subPath).toLowerCase().split("/").filter(Boolean);
	const stacks = parts[0] === "stacks";
	if (stacks && parts[2] === "file") return { content: null, reason: STACK_FILE_OMITTED };

	let docker = parts[0] === "endpoints" && parts[2] === "docker" ? parts.slice(3) : [];
	if (/^v\d+\.\d+$/.test(docker[0] ?? "")) docker = docker.slice(1);
	// The collection route also ends in /json but legitimately returns an array.
	const inspect =
		docker.length >= 3 && (docker[0] === "containers" || docker[0] === "images") && docker.at(-1) === "json";
	const services = docker[0] === "services" || docker[0] === "tasks";
	// Keep legitimate empty success bodies; do not pass through opaque config payloads.
	if (
		(stacks || inspect || services) &&
		value !== null &&
		!record(value) &&
		(!Array.isArray(value) || inspect || !value.every(record))
	) {
		return { content: null, reason: CONFIG_BODY_OMITTED };
	}
	return publicEnvironmentView(value);
}

/** A diagnostic view must not be sent back as a create or update payload. */
export function containsEnvironmentPreview(value: JsonValue | undefined): boolean {
	const todo = [value];
	while (todo.length > 0) {
		const child = todo.pop();
		if (typeof child === "string" && child.includes(DIAGNOSTIC_COMPOSE_HEADER)) return true;
		if (record(child)) {
			if (child.environmentValuesWithheld === true && Array.isArray(child.names)) return true;
			if (child.content === null && (child.reason === STACK_FILE_OMITTED || child.reason === CONFIG_BODY_OMITTED))
				return true;
		}
		if (child !== null && typeof child === "object") {
			for (const entry of Object.values(child)) todo.push(entry);
		}
	}
	return false;
}
