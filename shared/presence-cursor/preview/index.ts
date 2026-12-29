import { Button } from "@earendil-works/elanor-react";
import { createElement as h } from "react";
import { renderToStaticMarkup as render } from "react-dom/server";
import { PresenceCursor } from "../presence-cursor.tsx";

export default {
	group: "collaborate",
	summary:
		"Show where a person or agent is pointing. The pointer follows a curved path and slows down as it reaches the target.",
	entry: "Web: [`PresenceCursor`](presence-cursor.tsx). Motion & walk helpers: [`motion.ts`](motion.ts).",
	caption: "Move the agent pointer along the shared cursor path. Reduced motion skips the animation.",
	html: `<div class="pointer-plane" aria-hidden="true"><span>Browser</span><span>Gateway</span>
		${render(h(PresenceCursor, { identity: "agent", name: "Agent", x: 0, y: 0, shape: "arrow" }))}</div>
		<div>${render(h(Button, { density: "compact", hierarchy: "secondary" }, "Point to Gateway"))}</div>`,
};
