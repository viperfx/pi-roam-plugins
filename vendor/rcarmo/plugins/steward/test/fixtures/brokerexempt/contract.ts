import { editor, obj, plugin, viewer } from "@earendil-works/pi-roam/v1";
import { ModelProvider } from "@earendil-works/pi-roam/v1/providers";

// Native Things policy fixtures: neither provider has any models or request adapter.
export const exempt = plugin("fixture.broker-exempt");
const declaration = { implements: ModelProvider, version: 1, ticks: {}, input: obj({}) } as const;
export const Scoped = exempt.thing("scoped", { ...declaration, make: { atLeast: editor }, placeAtLeast: viewer });
export const Locked = exempt.thing("locked", { ...declaration, seed: { name: "Locked empty provider", input: {} } });
