// A fetch observer is safe to inject only when both the authoritative provider
// kind and the actual resolved model API are supported by the pinned SDKs.
// This is an observation aid, not proof that all transport secrets are seen.
import { builtInKindOf, CompatibleKind } from "@earendil-works/pi-roam/v1/providers";

const VERIFIED_FETCH_APIS = new Set([
	"openai-completions",
	"openai-responses",
	"openai-codex-responses",
	"azure-openai-responses",
	"anthropic-messages",
	"google-generative-ai",
	"google-vertex",
	"mistral-conversations",
	"pi-messages",
]);
export function trustedFetchKind(kind: string): boolean {
	if (kind === CompatibleKind.name || kind === "pi.radius.models") return true;
	const prefix = "pi.providers.";
	if (!kind.startsWith(prefix)) return false;
	return builtInKindOf(kind.slice(prefix.length))?.name === kind;
}
export function verifiedFetchApi(api: string): boolean {
	return VERIFIED_FETCH_APIS.has(api);
}

/** Configured auth, endpoints and custom headers are collected independently.
 * Generated SDK metadata (for example a retry count of 0) isn't a credential. */
export function observedHeaders(api: string, headers: Headers): Record<string, string> {
	if (!verifiedFetchApi(api)) return Object.fromEntries(headers);
	return Object.fromEntries(
		[...headers].filter(([name, value]) => {
			if (
				/^x-stainless-(retry-count|timeout|lang|package-version|os|arch|runtime|runtime-version|helper-method)$/.test(
					name,
				)
			)
				return false;
			// Copilot switches the initiator after a tool call. Neither value is auth.
			if (
				(name === "x-initiator" && (value === "agent" || value === "user")) ||
				(name === "openai-intent" && value === "conversation-edits") ||
				(name === "copilot-vision-request" && value === "true")
			)
				return false;
			if (name === "content-type" || name === "accept" || name === "content-encoding" || name === "user-agent")
				return false;
			if (
				api === "openai-codex-responses" &&
				((name === "originator" && value === "pi") ||
					(name === "openai-beta" && value === "responses=experimental"))
			)
				return false;
			if (
				api === "anthropic-messages" &&
				(name === "anthropic-version" ||
					name === "anthropic-beta" ||
					(name === "anthropic-dangerous-direct-browser-access" && value === "true") ||
					(name === "x-app" && value === "cli"))
			)
				return false;
			return true;
		}),
	);
}
