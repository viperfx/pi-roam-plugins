import { SettingsIcon } from "@earendil-works/elanor-icons-react/settings";
import { createElement as h } from "react";
import { renderToStaticMarkup as render } from "react-dom/server";

export default {
	group: "integrate",
	summary: "Mount ordered, independently owned slots above the Coding rail footer.",
	entry: "Web: [`useRailSlots`](rail-slot.ts), [`useRailFooterSlots`](footer-slot.ts).",
	caption: "Show or hide each slot. The rail footer stays last.",
	html: `<div class="demo-inline"><label><input type="checkbox" checked> Subscriptions</label><label><input type="checkbox" checked> PowerToys</label></div>
		<div class="rail-sample"><div class="demo-line"><small>Subscriptions</small><span>Weekly · 64% left</span></div>
		<div class="demo-line"><small>System</small><span>CPU 41% · RAM 56%</span></div>
		<div class="demo-line"><span class="demo-inline">${render(h(SettingsIcon, { size: 18 }))}Settings</span></div></div>`,
};
