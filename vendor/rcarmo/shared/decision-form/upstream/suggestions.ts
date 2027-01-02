// Verbatim excerpts from Kurowire v0.16.1 (869974225e197ad592db5c8f6eea120a32da1650).
// MIT, Copyright (c) 2026 Aleksandr Pasevin. Full text: ../../kurowire-MIT.txt.
// Source: questions/form.tsx. Exported separately so validation stays independent of the web facet.

import { isSaid, type Matter, type Reply, type Said } from "./kept.ts";

const NOTHING: Said = { picks: [], words: "" };

/** `reply` with what the agent suggests where nothing was said yet. */
function withSuggested({ questions }: Matter, reply: Reply, left: readonly number[]): Reply {
	return {
		...reply,
		each: questions.map((one, at) => {
			const said = reply.each[at] ?? NOTHING;
			return isSaid(said) || !left.includes(at) ? said : { ...NOTHING, picks: [...(one.suggested ?? [])] };
		}),
	};
}

export { NOTHING, withSuggested };
