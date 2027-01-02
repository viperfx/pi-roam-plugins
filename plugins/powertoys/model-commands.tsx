import { messages } from "@earendil-works/pi-roam/v1/providers";
import { type Command, useCommand } from "@earendil-works/pi-roam/v1/web";
import { ModelChoices, type ModelCommandsProps, ThinkingChoices } from "@earendil-works/pi-roam/v1/web/providers";
import { useLayoutEffect, useMemo, useState, useSyncExternalStore } from "react";
import { levelsShown, offeredModel } from "../../shared/model-allowlist/model-allowlist.ts";

// The providers facet declares these commands. Bind only their handlers so its titles, keys and search stay intact.
const ChangeModel: Command = { id: "pi.providers.change-model", title: messages.message("changeModel") };
const ThinkingLevel: Command = { id: "pi.providers.thinking-level", title: messages.message("thinkingLevelCommand") };

/** Pi Roam 1.10–1.11 render ModelChoicesView directly here. Route through the public ModelChoices token instead. */
export function PowertoysModelCommands({ models, value, onChange }: ModelCommandsProps) {
	const props = useMemo(() => ({ models, value, onChange }), [models, value, onChange]);
	const [live] = useState(() => liveChoice(props));
	useLayoutEffect(() => live.set(props), [live, props]);
	const chosen = models !== undefined && value !== null ? offeredModel(models, value) : undefined;
	useCommand(ChangeModel, () => ({ page: <ChoicePage live={live} /> }));
	useCommand(
		ThinkingLevel,
		value !== null && levelsShown(chosen) ? () => ({ page: <ChoicePage live={live} thinking /> }) : undefined,
	);
	return null;
}

// The menu can outlive a render of the composer. Follow the holder's current offerings, choice and callback.
function liveChoice(current: ModelCommandsProps) {
	const listeners = new Set<() => void>();
	return {
		get: () => current,
		set: (next: ModelCommandsProps) => {
			if (next === current) return;
			current = next;
			for (const listener of listeners) listener();
		},
		subscribe: (listener: () => void) => {
			listeners.add(listener);
			return () => void listeners.delete(listener);
		},
	};
}

function ChoicePage({ live, thinking }: { readonly live: ReturnType<typeof liveChoice>; readonly thinking?: true }) {
	const { models, value, onChange } = useSyncExternalStore(live.subscribe, live.get);
	if (thinking) return <ThinkingChoices models={models} onPick={onChange} value={value} />;
	return models === undefined ? null : <ModelChoices models={models} onPick={onChange} value={value} />;
}
