// English labels for the preview and the tests. A plugin passes its own translated `GuideLabels`.
import type { GuideLabels } from "./guide-text.ts";

export const PREVIEW_LABELS: GuideLabels = {
	region: "Guide",
	offer: ({ name }, label) => (label ? `${name} wants to show you ${label}` : `${name} wants to show you something`),
	offerEditing: ({ name }, label) =>
		`${name} wants to show you ${label ?? "something"}. Your view stayed where it is while you edit`,
	following: ({ name }) => `Following ${name}`,
	moved: ({ name }) => `${name} moved your view`,
	invalid: "That place is gone",
	returned: "Back where you were",
	unavailable: "The place you came from is no longer there",
	show: "Show",
	dismiss: "Dismiss",
	follow: ({ name }) => `Follow ${name}`,
	stopFollowing: "Stop following",
	back: "Back",
};
