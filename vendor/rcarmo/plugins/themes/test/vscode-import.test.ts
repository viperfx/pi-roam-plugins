import assert from "node:assert/strict";
import { it } from "node:test";
import { exportTheme, importTheme } from "../theme-state.ts";

it("imports a self-contained VS Code JSONC theme into a single inactive palette", () => {
	const result = importTheme(`\uFEFF{
		// Comment beside a theme name containing comment punctuation.
		"name": "Sea // blue", "type": "dark",
		"colors": {
			"editor.background": "#123", "editor.foreground": "#eeeeee",
			"editorWidget.background": "#0008", "terminal.ansiBrightRed": "#aa0000",
			"editor.lineHighlightBorder": "#abcdef", "button.background": "var(--theme)",
		},
		"tokenColors": [
			{ "scope": "string", "settings": { "foreground": "#f80" } },
			{ "scope": "source.ts string.quoted", "settings": { "foreground": "#ff0" } },
		],
	}`);
	assert.ok(result.ok, JSON.stringify(result));
	assert.equal(result.name, "Sea // blue");
	assert.equal(result.state.mode, "dark");
	assert.equal(result.state.light, null);
	assert.equal(result.state.active, false);
	assert.equal(result.state.dark?.bgPrimary, "#112233");
	assert.equal(result.state.dark?.bgSecondary, "#081018");
	assert.equal(result.state.dark?.syntax.string, "#ffff00");
	assert.equal(result.state.dark?.terminal["bright-red"], "#aa0000");
	assert.deepEqual(result.dropped, ["colors.editor.lineHighlightBorder", "colors.button.background"]);
	const exported = importTheme(exportTheme(result.state, result.name));
	assert.ok(exported.ok);
	assert.deepEqual(exported.state, result.state);
});

it("infers light mode and refuses external files or unrelated JSONC", () => {
	const light = importTheme('{"colors":{"editor.background":"#fff"}}');
	assert.ok(light.ok);
	assert.equal(light.state.mode, "light");
	assert.equal(light.state.dark, null);
	for (const input of [
		'{"include":"./somewhere.json","colors":{"editor.background":"#000"}}',
		'{"tokenColors":"./tokens.tmTheme","colors":{"editor.background":"#000"}}',
		'{"colors":{"editor.background":"url(https://example.test/)"}}',
		'{"name":"not a colour theme",}',
	])
		assert.equal(importTheme(input).ok, false, input);
});
