import type { EntryId } from "@earendil-works/pi-roam/v1/worker";
import { stewardPlugin } from "./plugin.ts";

export type RouteTagData = {
	readonly answer: EntryId;
	readonly backend: string;
	readonly separated: boolean;
};

export const RouteTag = stewardPlugin.entry<RouteTagData>("route-tag");
