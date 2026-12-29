import { choice } from "../../../scripts/site/controls.tsx";

export default {
	group: "choose",
	summary: "Choose a view target or option in a compact dropdown. The plugin owns access, selection, and fallback.",
	entry: "Web: [`TargetPicker`](target-picker.tsx).",
	caption: "Switch hosts to change the reading for this view.",
	html: `
		<div class="demo-row"><strong>Host: <span>Harbour</span></strong>${choice("Docker environment", ["Harbour (#2)", "Workshop (#7)"])}</div>
		<div class="demo-line"><span>Running containers</span><output>7 of 8</output></div>`,
};
