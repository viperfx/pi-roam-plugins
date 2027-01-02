import { arr, obj, type Static, str } from "@earendil-works/pi-roam/v1";
import { portainerPlugin } from "./plugin.ts";

export const MAX_SANDBOX_TEMPLATES = 16;
export const MAX_TEMPLATE_NAME = 48;
export const MAX_TEMPLATE_IMAGE = 255;

const pathPart = "[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*";
const registry = "[a-z0-9]+(?:[.-][a-z0-9]+)*(?::[0-9]{1,5})?";
const tag = "[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}";
const digest = "@sha256:[a-f0-9]{64}";
// A repository and an explicit tag or digest. URLs, userinfo, query strings and commands
// are not image references. The end assertion also rejects a final newline.
const imageReference = `^(?:${registry}/)?${pathPart}(?:/${pathPart})*(?::${tag}(?:${digest})?|${digest})(?![\\s\\S])`;

const stock =
	/^(docker\.io\/(?:library\/(?:alpine|debian|fedora|ubuntu)|nixos\/nix))(?::([A-Za-z0-9_][A-Za-z0-9_.-]{0,127}))?(?:@(sha256:[a-f0-9]{64}))?(?![\s\S])/;

/** Automatic preparation is only for these fully-qualified Docker Hub repositories. */
export function stockTemplate(reference: string) {
	const match = stock.exec(reference);
	if (!match || (!match[2] && !match[3])) return undefined;
	return {
		reference,
		repository: match[1]!,
		path: match[1]!.slice("docker.io/".length),
		selector: (match[3] ?? match[2])!,
	};
}

const TemplateName = str({
	min: 1,
	max: MAX_TEMPLATE_NAME,
	pattern: "^[^\\s\\x00-\\x1f\\x7f](?:[^\\x00-\\x1f\\x7f]*[^\\s\\x00-\\x1f\\x7f])?(?![\\s\\S])",
});
const TemplateImage = str({ min: 1, max: MAX_TEMPLATE_IMAGE, pattern: imageReference });
export const SandboxImageTemplate = obj({ name: TemplateName, image: TemplateImage });
export type SandboxImageTemplate = Static<typeof SandboxImageTemplate>;
const SandboxImageTemplates = arr(SandboxImageTemplate, { max: MAX_SANDBOX_TEMPLATES });

/** Personal references only. None of the default stock images is a prepared sandbox image. */
export const PortainerSandboxTemplatesPreference = portainerPlugin.preference<Static<typeof SandboxImageTemplates>>(
	"sandbox-image-templates",
	{
		version: 1,
		schema: SandboxImageTemplates,
		default: [
			{ name: "Alpine", image: "docker.io/library/alpine:latest" },
			{ name: "Debian", image: "docker.io/library/debian:latest" },
			{ name: "Fedora", image: "docker.io/library/fedora:latest" },
			{ name: "Ubuntu", image: "docker.io/library/ubuntu:latest" },
			{ name: "Nix", image: "docker.io/nixos/nix:latest" },
		],
	},
);
