import {
	arr,
	bool,
	int,
	method,
	nul,
	obj,
	oneOf,
	opt,
	Server,
	Session,
	SessionId,
	type Static,
	str,
	union,
} from "@earendil-works/pi-roam/v1";
import { githubPlugin } from "./plugin.ts";

const HOUR = 3_600_000;
export const DAY = 24 * HOUR;
export const freshness = {
	"1h": HOUR,
	"6h": 6 * HOUR,
	"12h": 12 * HOUR,
	"24h": DAY,
	"3d": 3 * DAY,
	"7d": 7 * DAY,
} as const;
export const DEFAULT_FRESHNESS = "24h";
export const Freshness = oneOf("1h", "6h", "12h", DEFAULT_FRESHNESS, "3d", "7d");
export type Freshness = Static<typeof Freshness>;
export const FreshnessPreference = githubPlugin.preference<Freshness>("freshness", {
	version: 1,
	schema: Freshness,
	default: DEFAULT_FRESHNESS,
});
export const LIMIT = 30;
const hour = int({ min: 0, max: 23 });
export const SettingsSchema = obj({ repos: arr(str(), { max: LIMIT }), enabled: bool(), start: hour, end: hour });
export type Settings = Static<typeof SettingsSchema>;
export const itemFields = { number: int(), pr: bool(), title: str(), updated: int(), created: int() };
const item = obj(itemFields);
export type Item = Static<typeof item>;
const sample = union([int(), nul()]);
export const DailySchema = obj({ day: int(), stars: sample, observed: bool(), issues: sample, pulls: sample });
export type Daily = Static<typeof DailySchema>;
const repo = obj({
	name: str(),
	at: int(),
	active: int(),
	items: arr(item),
	days: arr(DailySchema),
	partial: bool(),
	public: opt(bool()),
});
export type Repo = Static<typeof repo>;
const snapshot = obj({
	settings: SettingsSchema,
	zone: str(),
	last: int(),
	busy: bool(),
	failed: arr(str()),
	rows: arr(repo),
});
export type Snapshot = Static<typeof snapshot>;
export const Tracker = githubPlugin.remote("tracker", {
	version: 1,
	params: {},
	hostAddress: () => Server(),
	admission: obj({}),
	state: { snapshot },
	methods: {
		discover: method(obj({ force: bool() }), arr(str())),
		configure: method(SettingsSchema, bool()),
		refresh: method(obj({}), bool()),
	},
});

// Only panes that request a longer window receive older open titles. These
// rows are for display. Settings, refresh and share verification use Tracker.
export const TrackerHistory = githubPlugin.remote("tracker-history", {
	version: 1,
	params: { window: oneOf("3d", "7d") },
	hostAddress: () => Server(),
	admission: obj({}),
	state: { rows: arr(repo, { max: LIMIT }) },
});

// A live request, not layout state. An old request must not close a tab reopened later.
export const GithubPaneCloseEvent = obj({});
export const GithubPaneClose = githubPlugin.remote("pane-close", {
	version: 1,
	params: { session: SessionId },
	hostAddress: ({ session }) => Session({ session }),
	admission: obj({}),
	state: {},
	events: { requested: GithubPaneCloseEvent },
	ticks: { read: { gives: ["requested"] } },
});

export function recent(rows: readonly Repo[], now: number, duration = DAY) {
	return rows
		.filter((row) => row.active >= now - duration)
		.sort((a, b) => b.active - a.active)
		.map((row) => ({
			...row,
			items: row.items.filter((item) => item.updated >= now - duration).sort((a, b) => b.updated - a.updated),
		}));
}
