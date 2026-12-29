import { createElement as h } from "react";
import { renderToStaticMarkup as render } from "react-dom/server";
import s from "../inspector.module.css";
import { sparklinePath } from "../path.ts";
import { Sparkline } from "../sparkline.tsx";
import { height, pointTop } from "./scale.ts";

const cpu = [18, 30, 25, 45, 70, 52, null, 36, 44, 32, 57, 48, 41];
export default {
	group: "inspect",
	summary: "Draw compact histories with gaps and a fixed or dynamic scale.",
	entry: "Pure: [`sparklinePath`](path.ts). Web: [`Sparkline`](sparkline.tsx), [`SparklineInspector`](inspector.tsx).",
	caption:
		"Point at the line or use the arrow keys to inspect one-minute samples. The gap is a missing reading, not zero.",
	html: `<div class="demo-row"><strong>CPU · 0–100%</strong><output>12:12 · 41%</output></div>
		<span class="${s.chartTrack}" style="--sparkline-height:${height}px">
		${render(h(Sparkline, { width: 300, height, tone: "cpu", strokePath: sparklinePath(cpu, 300, height, { min: 0, max: 100 }) }))}
		<span class="${s.chartCrosshair}" data-crosshair aria-hidden="true" style="left:100%"><span class="${s.chartPoint}" style="top:${pointTop(cpu.at(-1)!)}"></span></span>
		<input class="${s.chartInput}" type="range" aria-label="CPU sample time" aria-description="CPU rises from 18% to a peak of 70%, with no sample at 12:06, and ends at 41%." data-series='${JSON.stringify(cpu)}' min="0" max="12" value="12" aria-valuetext="12:12 · 41%"></span>`,
};
