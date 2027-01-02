import { PI_ENV_NOTICES_RELEASE } from "./sandbox-daemon-notices.ts";

export const PI_ENV_RELEASE = PI_ENV_NOTICES_RELEASE;
export const PI_ENV_ARCHIVE = `https://registry.npmjs.org/@earendil-works/pi-env/-/pi-env-${PI_ENV_RELEASE}.tgz`;
// Verified npm release archive, matching tools/hydra/release.mjs.
export const PI_ENV_INTEGRITY =
	"sha512-g1i+gRxSFqPMsupkKV0UPrKIAI86Ot1TB5340Kc6RBfwCtZmFOcfybwbnsd+i8c3paByTs/ySMSdc3LxO7IT6w==";
