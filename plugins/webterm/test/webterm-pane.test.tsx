// catalogue-test: preferences
// roam-test: server shared/test/scheme.node.ts
import assert from "node:assert/strict";
import { it, type TestContext } from "node:test";
import {
	allow,
	constant,
	BACKGROUND_CONTEXT as context,
	deny,
	type FolderPath,
	invalid,
	type Static,
} from "@earendil-works/pi-roam/v1";
import { PiKeys } from "@earendil-works/pi-roam/v1/commands";
import { Machine, type MachineRow, Machines } from "@earendil-works/pi-roam/v1/environments";
import { MyPreferences } from "@earendil-works/pi-roam/v1/preferences";
import { AgentKind } from "@earendil-works/pi-roam/v1/sessions";
import { DESKTOP, ids, PHONE, ROOT_CONVERSATION, type Viewport } from "@earendil-works/pi-roam/v1/testing";
import { useHostedRoute, useRegistry } from "@earendil-works/pi-roam/v1/web";
import { PreferenceSections } from "@earendil-works/pi-roam/v1/web/preferences";
import { SessionSideProvider } from "@earendil-works/pi-roam/v1/web/transcript";
import { fireEvent, waitFor, within } from "@testing-library/dom";
import { useState } from "react";
import { FolderTerminalAction } from "../../../shared/folder-terminal.web.ts";
import { sendStandIn } from "../../../shared/send-to-agent/test/stand-in.ts";
import { fixturePage, standIn, standInValue } from "../../../shared/test/component.ts";
import {
	WEBTERM_UPLOAD_MAX_BYTES,
	WebtermBidiPreference,
	WebtermFontSizePreference,
	WebtermPanePreference,
	WebtermRendererPreference,
	WebtermService,
	type WebtermSummary,
} from "../contract.ts";
import { WebtermPane, webtermRoute } from "../contract.web.ts";
import webtermWeb, { WebtermIcon, WebtermSidePane } from "../web.tsx";
import { terminalFixture } from "./terminal-fixture.ts";

const pi = ids.workspace("pi");
const testSession = ids.session("webterm-demo");
const testMachine = ids.thing("dev-host", Machine);
const remoteMachine = ids.thing("remote-host", Machine);
const readOnlyMachine = ids.thing("read-only-host", Machine);
const offlineMachine = ids.thing("offline-host", Machine);
const agent = ids.thing("agent", AgentKind);
const workingFolder = "/work/this-session" as FolderPath;
const choices = [
	{ machine: testMachine, name: "This device", access: "use", status: "ready" },
	{ machine: remoteMachine, name: "Remote host", access: "use", status: "ready" },
	{ machine: readOnlyMachine, name: "Watch host", access: "read", status: "ready" },
	{ machine: offlineMachine, name: "Offline host", access: "use", status: "unavailable" },
].map((row) => ({ ...row, sortName: row.name.toLowerCase(), agentsWork: true })) as Static<typeof MachineRow>[];
const EMPTY_PIECE: readonly string[] = [];
const NOOP = () => {};

function PaneHarness({ initial = EMPTY_PIECE }: { initial?: readonly string[] }) {
	const [piece, setPiece] = useState(initial);
	const route = useHostedRoute(webtermRoute, piece, setPiece);
	return (
		<div style={{ width: "min(680px, 100vw)", height: "420px", display: "flex" }}>
			<span data-icon-probe="">
				<WebtermIcon size={20} />
				<WebtermIcon aria-label="Webterm tile" size={48} />
			</span>
			<WebtermSidePane conversation={ROOT_CONVERSATION} route={route} session={testSession} />
		</div>
	);
}

const sampleSummary: WebtermSummary = {
	id: "wt_demo_1",
	session: testSession,
	windowNumber: 1,
	name: "cargo",
	machine: testMachine,
	cwd: "/work",
	reportedCwd: "/work/crates/api",
	title: "cargo test",
	running: true,
	exitCode: null,
	cols: 100,
	rows: 30,
	bellCount: 2,
	programStatus: "building",
	progressPercent: 75,
	promptCount: 3,
	promptLines: [0, 12, 28],
	opener: "person",
	createdAtMs: 1000,
};

async function openWebtermPane(
	test: TestContext,
	{
		rows = [sampleSummary],
		access = "use",
		failFirstAttach = false,
		secondAttach,
		stream,
		allowOpen = false,
		allowUpload = false,
		pastePaths = false,
		uploadDelay,
		uploadAborted,
		socketInputs,
		refuseFirstOpen = false,
		activated = true,
		viewport,
	}: {
		rows?: WebtermSummary[];
		access?: "use" | "read";
		failFirstAttach?: boolean;
		secondAttach?: Promise<void>;
		stream?: Promise<void>;
		allowOpen?: boolean;
		allowUpload?: boolean;
		pastePaths?: boolean;
		uploadDelay?: Promise<void>;
		uploadAborted?: () => void;
		socketInputs?: string[];
		refuseFirstOpen?: boolean;
		activated?: boolean;
		viewport?: Viewport;
	} = {},
) {
	const received: { method: string; args: unknown }[] = [];
	const list = standInValue(rows);
	const machines = standInValue({
		rows: access === "read" ? choices.filter((row) => row.access === "read") : choices,
		moreAfter: false,
	});
	const refused = async () => {
		throw invalid("args", "Unexpected conversation change");
	};
	const emptyList = constant({ rows: [], moreAfter: false });
	const page = await fixturePage(
		{
			...(viewport ? { viewport } : {}),
			tree: {
				workspace: pi,
				kind: ids.kind("pi.things.pi"),
				name: "Root",
				children: [
					{
						workspace: testSession,
						kind: ids.kind("pi.sessions.session"),
						name: "Webterm demo",
						things: [{ thing: agent, kind: AgentKind.name, name: "Agent", ticks: ["read"] }],
					},
				],
			},
			preferences: [
				[WebtermPanePreference, true],
				[WebtermFontSizePreference, 14],
				[WebtermRendererPreference, "canvas"],
				[WebtermBidiPreference, false],
			],
			serve: [
				sendStandIn(testSession),
				standIn(AgentKind, () => ({
					main: constant(ROOT_CONVERSATION),
					location: constant({ machine: testMachine, folder: workingFolder }),
					model: constant(null),
					settings: emptyList,
					conversations: emptyList,
					subagents: emptyList,
					archivedSubagents: emptyList,
					moveLocation: refused,
					setModel: refused,
					setCompaction: refused,
					setMain: refused,
					addAgent: refused,
					setTools: refused,
					archiveAgent: refused,
				})),
				{
					serve: (host) => {
						host.serve(
							Machines,
							({ workspace }, _principal, _admitted, self) => {
								assert.equal(workspace, testSession);
								return { machines: machines.watch(self) };
							},
							{ admit: () => constant(allow({})) },
						);
						host.serve(PiKeys, () => ({ keys: constant({}), admin: constant({}) }), {
							admit: (_params, principal) =>
								constant(
									principal.kind === "person" ? allow({ person: principal.person }) : deny("Signed out"),
								),
						});
						host.serve(
							WebtermService,
							(_params, _principal, _admitted, self) => {
								let ticketCount = 0;
								let openCount = 0;
								const record = (method: string, args: unknown) => received.push({ method, args });
								const unexpected = (method: string) => async (args: unknown) => {
									record(method, args);
									throw invalid("args", "Unexpected Webterm pane action");
								};
								return {
									terminals: list.watch(self),
									openTerminal: async (args) => {
										record("openTerminal", args);
										if (!allowOpen) throw invalid("args", "Unexpected terminal open");
										if (++openCount === 1 && refuseFirstOpen)
											throw invalid("args", "Selected machine cannot be reached");
										const created =
											rows.length > 0
												? {
														...sampleSummary,
														id: "wt_new",
														windowNumber: 2,
														machine: args.machine!,
														title: "new shell",
														bellCount: 0,
													}
												: sampleSummary;
										list.set([...rows, created]);
										return created;
									},
									mintAttachTicket: async (args) => {
										record("mintAttachTicket", args);
										const count = ++ticketCount;
										if (count === 2) await secondAttach;
										if (failFirstAttach && count === 1) throw invalid("args", "Attach ticket refused");
										return {
											socketPath: `/x/rcarmo.webterm/pty/fixture_${count}`,
											access,
											cols: 100,
											rows: 30,
										};
									},
									listTerminals: unexpected("listTerminals"),
									sendInput: unexpected("sendInput"),
									readOutput: unexpected("readOutput"),
									exportCapture: unexpected("exportCapture"),
									uploadFiles: async (args, ctx) => {
										record("uploadFiles", args);
										if (!allowUpload) throw invalid("args", "Unexpected file upload");
										if (uploadAborted)
											ctx.abortSignal?.addEventListener("abort", uploadAborted, { once: true });
										await uploadDelay;
										return {
											paths: ["C:\\Demo files\\notes.txt"],
											quotedText: "'C:\\Demo files\\notes.txt'",
											inserted: false,
											...(pastePaths
												? {
														paths: ["/fixture/notes.txt"],
														quotedText: "'/fixture/notes.txt'",
														pasteAllowed: true,
													}
												: {}),
										};
									},
									closeTerminal: unexpected("closeTerminal"),
								};
							},
							{ admit: () => constant(allow({})) },
						);
					},
				},
			],
			builtIns: [
				"things",
				"chrome",
				"commands",
				"environments",
				"preferences",
				"sessions",
				"transcript",
				"mentions",
				"layout",
				"coding",
			],
			facets: activated ? [{ name: "rcarmo.webterm", facet: webtermWeb }] : [],
			address: "/",
		},
		context,
	);
	test.after(() => page.close(context));
	terminalFixture(test, access, stream, socketInputs);
	return { ...page, terminalCalls: () => received, machines, list };
}

function attachCall(takeover = false, terminal = sampleSummary.id) {
	return { method: "mintAttachTicket", args: { session: testSession, terminal, takeover } };
}

it("retains terminal switching, bell and progress badges, and the find field's focus and keys", async (test) => {
	const second = { ...sampleSummary, id: "wt_demo_2", windowNumber: 2, bellCount: 0, running: false };
	const page = await openWebtermPane(test, { rows: [sampleSummary, second] });
	const { screen, user } = page;
	page.render(<PaneHarness />);

	const terminal = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Webterm input" });
	assert.equal(document.querySelectorAll("[data-webterm-icon]").length, 2);
	await waitFor(() => assert.ok(document.querySelector("[data-webterm-keybar]") !== null));
	const upload = document.querySelector<HTMLInputElement>("[data-webterm-pane] input[type=file]");
	assert.ok(upload?.hidden && upload.multiple, "keeps the hidden file picker for use access");
	assert.ok(document.querySelector("[data-webterm-key='C-c']") !== null, "keeps the touch keys for use access");
	assert.ok(document.querySelector("[data-webterm-bell]") !== null, "shows unread bell badge");
	assert.equal(document.querySelector("[data-webterm-program-status]")?.textContent, "building 75%");
	const list = within(screen.getByRole("complementary", { name: "Terminal windows" }));
	list.getByRole("button", { name: "New Ghostty terminal…" });
	await list.findByRole("button", { name: "Send to Agent" });
	const tab1 = list.getByRole("button", { name: /^1: cargo test/ });
	const tab2 = list.getByRole("button", { name: "2: cargo test" });
	assert.equal(list.getAllByRole("button").length, 4, "New, Send to Agent and two tabs; exports stay in the palette");
	await user.click(tab1);
	assert.ok(document.querySelector("[data-webterm-bell]") === null, "acknowledges the bell");

	terminal.focus();
	await user.keyboard("{Control>}f{/Control}");
	const search = await screen.findByRole<HTMLInputElement>("textbox", { name: "Search scrollback…" });
	await waitFor(() => assert.ok(document.activeElement === search, "Mod+F focuses find"));
	await user.type(search, "error.*42");
	for (const name of ["Match case", "Match whole word", "Use regular expression"]) {
		await user.click(screen.getByRole("button", { name, pressed: false }));
		screen.getByRole("button", { name, pressed: true });
	}
	await waitFor(() => assert.equal(document.querySelector("[data-webterm-search-count]")?.textContent, "1 / 1"));
	search.focus();
	for (const shiftKey of [false, true]) {
		assert.equal(fireEvent.keyDown(search, { key: "Enter", shiftKey }), false, "find consumes Enter");
		assert.ok(document.activeElement === search, "find retains focus while stepping through matches");
	}
	await user.keyboard("{Escape}");
	assert.ok(!search.isConnected, "Escape closes find");
	assert.ok(document.activeElement === terminal, "Escape returns focus to the terminal");
	assert.equal(terminal.value, "", "find did not type into the terminal");
	assert.deepEqual(page.terminalCalls(), [attachCall()]);

	await user.click(tab2);
	await waitFor(() => assert.equal(tab2.getAttribute("aria-current"), "true"));
	await waitFor(() => assert.deepEqual(page.terminalCalls(), [attachCall(), attachCall(false, second.id)]));
	assert.ok(document.activeElement === tab2, "switching preserves tab focus");
	assert.deepEqual(page.errors, []);
});

it("shares only the active terminal reference without accessing scrollback, sending input, or taking control", async (test) => {
	const second = { ...sampleSummary, id: "wt_demo_2", windowNumber: 2, bellCount: 0 };
	const page = await openWebtermPane(test, { access: "read", rows: [second, sampleSummary] });
	const { screen, user } = page;
	page.render(<PaneHarness />);
	await screen.findByText("Watching only");
	const showPreview = async (reference: string) => {
		const trigger = await screen.findByRole("button", { name: "Send to Agent" });
		trigger.focus();
		await user.keyboard("{Enter}");
		await screen.findByRole("dialog", { name: "Send to Agent" });
		assert.equal(document.querySelector("[data-pane-send-preview]")?.textContent, reference);
		await user.keyboard("{Escape}");
		await waitFor(() => assert.ok(!screen.queryByRole("dialog", { name: "Send to Agent" })));
	};
	await showPreview("Ghostty window 1 (terminal ID: wt_demo_1)");
	assert.deepEqual(page.terminalCalls(), [attachCall()]);
	await user.click(screen.getByRole("button", { name: "2: cargo test" }));
	const attached = [attachCall(), attachCall(false, second.id)];
	await waitFor(() => assert.deepEqual(page.terminalCalls(), attached));
	await showPreview("Ghostty window 2 (terminal ID: wt_demo_2)");
	assert.deepEqual(page.terminalCalls(), attached);
	assert.deepEqual(page.errors, []);
});

it("clears stale match counts and searches the new window without stealing focus", async (test) => {
	const next = Promise.withResolvers<void>();
	const second = { ...sampleSummary, id: "wt_demo_2", windowNumber: 2, bellCount: 0, running: false };
	const page = await openWebtermPane(test, { rows: [sampleSummary, second], secondAttach: next.promise });
	const { screen, user } = page;
	page.render(<PaneHarness />);
	const terminal = await screen.findByRole("textbox", { name: "Webterm input" });
	terminal.focus();
	await user.keyboard("{Control>}f{/Control}");
	const search = await screen.findByRole<HTMLInputElement>("textbox", { name: "Search scrollback…" });
	await user.type(search, "alpha");
	const count = await screen.findByText("1 / 1");
	const tab = screen.getByRole("button", { name: "2: cargo test" });
	try {
		await user.click(tab);
		await waitFor(() => assert.equal(count.textContent, ""));
		assert.equal(search.value, "alpha");
	} finally {
		next.resolve();
	}
	await waitFor(() => assert.equal(count.textContent, "1 / 1"));
	assert.ok(document.activeElement === tab);
	assert.deepEqual(page.terminalCalls(), [attachCall(), attachCall(false, second.id)]);
	assert.deepEqual(page.errors, []);
});

it("keeps find shortcuts out of the PTY, respects composition, and closes from the entire bar", async (test) => {
	const page = await openWebtermPane(test);
	const { screen, user } = page;
	page.render(<PaneHarness />);
	const terminal = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Webterm input" });
	terminal.focus();
	assert.ok(fireEvent.keyDown(terminal, { key: "f", ctrlKey: true, isComposing: true }));
	assert.ok(screen.queryByRole("textbox", { name: "Search scrollback…" }) === null);
	const terminalKeys: string[] = [];
	terminal.addEventListener("keydown", (event) => terminalKeys.push(event.key));
	const openFind = async () => {
		assert.equal(fireEvent.keyDown(terminal, { key: "f", ctrlKey: true }), false);
		const search = await screen.findByRole<HTMLInputElement>("textbox", { name: "Search scrollback…" });
		await waitFor(() => assert.ok(document.activeElement === search));
		return search;
	};
	const search = await openFind();
	await user.type(search, "alpha");
	for (const key of ["Enter", "Escape"]) {
		assert.ok(fireEvent.keyDown(search, { key, isComposing: true }), `IME owns ${key}`);
		assert.ok(fireEvent.keyDown(search, { key, keyCode: 229 }), `IME owns ${key} on Safari`);
		assert.ok(document.activeElement === search);
	}
	await user.tab();
	assert.ok(document.activeElement === screen.getByRole("button", { name: "Match case" }));
	await user.keyboard("{Enter}");
	screen.getByRole("button", { name: "Match case", pressed: true });
	await user.keyboard("{Escape}");
	assert.ok(!search.isConnected && document.activeElement === terminal);
	const reopened = await openFind();
	assert.equal(reopened.value, "alpha");
	for (const [name, shortcut] of [
		["Older match", "Enter"],
		["Newer match", "Shift+Enter"],
	]) {
		const button = screen.getByRole("button", { name });
		assert.equal(button.getAttribute("aria-keyshortcuts"), shortcut);
		await user.click(button);
		assert.ok(document.activeElement === button);
	}
	await user.keyboard("{Escape}");
	assert.ok(!reopened.isConnected && document.activeElement === terminal);
	await openFind();
	await user.click(screen.getByRole("button", { name: "Close find" }));
	assert.ok(document.activeElement === terminal);
	assert.deepEqual(terminalKeys, [], "Ghostty's native keydown listener never receives find shortcuts");
	assert.equal(terminal.value, "");
	assert.deepEqual(page.terminalCalls(), [attachCall()]);
	assert.deepEqual(page.errors, []);
});

it("reports oversized pasted patterns without truncating them, then resumes search at the limit", async (test) => {
	const page = await openWebtermPane(test);
	const { screen, user } = page;
	page.render(<PaneHarness />);
	const terminal = await screen.findByRole("textbox", { name: "Webterm input" });
	terminal.focus();
	await user.keyboard("{Control>}f{/Control}");
	const search = await screen.findByRole<HTMLInputElement>("textbox", { name: "Search scrollback…" });
	await waitFor(() => assert.ok(document.activeElement === search));
	const atLimit = "😀".repeat(512);
	const text = `${atLimit}a`;
	const clipboardData = new DataTransfer();
	clipboardData.setData("text/plain", text);
	assert.ok(fireEvent.paste(search, { clipboardData }), "the field accepts the paste");
	// Synthetic clipboard events do not insert text; deliver the browser's resulting input.
	fireEvent.input(search, { inputType: "insertFromPaste", data: text, target: { value: text } });
	await user.keyboard("{Enter}{Shift>}{Enter}{/Shift}");
	assert.equal(search.value, `${atLimit}a`);
	assert.equal(search.getAttribute("aria-invalid"), "true");
	await screen.findByText("Search limited to 1,024 characters");
	await user.keyboard("{Backspace}");
	assert.equal(search.value, atLimit);
	await screen.findByText("1 / 1");
	assert.notEqual(search.getAttribute("aria-invalid"), "true");
	assert.deepEqual(page.terminalCalls(), [attachCall()]);
	assert.deepEqual(page.errors, []);
});

it("retries a refused attach into read-only mode without issuing terminal commands", async (test) => {
	const page = await openWebtermPane(test, { access: "read", failFirstAttach: true });
	const { screen, user } = page;
	page.render(<PaneHarness />);

	const retry = await screen.findByRole("button", { name: "Retry connection" });
	assert.match(screen.getByRole("alert").textContent ?? "", /Attach ticket refused/);
	assert.deepEqual(page.terminalCalls(), [attachCall()]);
	retry.focus();
	await user.keyboard("{Enter}");
	const area = screen.getByRole("region", { name: "Terminal area" });
	const terminal = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Webterm input" });
	assert.ok(document.activeElement === area, "focus stays in the pane when Retry disappears");
	assert.ok(!retry.isConnected);
	await screen.findByText("Watching only");
	assert.equal(terminal.readOnly, true);
	assert.ok(screen.queryByRole("button", { name: "New Ghostty terminal…" }) === null);
	assert.ok(document.querySelector("[data-webterm-pane] input[type=file]") === null);
	assert.ok(document.querySelector("[data-webterm-keybar]") === null);

	await user.keyboard("{Control>}f{/Control}");
	const search = await screen.findByRole("textbox", { name: "Search scrollback…" });
	await waitFor(() => assert.ok(document.activeElement === search));
	screen.getByRole("button", { name: "Close find" }).focus();
	await user.keyboard("{Escape}");
	assert.ok(document.activeElement === area, "Escape returns read-only focus without activating PTY input");
	assert.equal(terminal.value, "");
	assert.deepEqual(page.terminalCalls(), [attachCall(), attachCall()]);
	assert.deepEqual(page.errors, []);
});

it("keeps explicit route segments distinct from the bare pane", () => {
	assert.deepEqual(webtermRoute.format(""), []);
	assert.equal(webtermRoute.parse([])?.value, undefined);
	for (const piece of [[""], [" "], [" wt_demo_1"], ["wt_demo_1", "extra"]]) {
		const id = webtermRoute.parse(piece)?.value;
		assert.notEqual(id, undefined);
		assert.notEqual(id, sampleSummary.id);
	}
});

it("keeps observers out of same-site driver coordination, even while admission is pending", async (test) => {
	const gate = Promise.withResolvers<void>();
	const page = await openWebtermPane(test, { access: "read", stream: gate.promise });
	const { screen } = page;
	const peer = new BroadcastChannel(`rcarmo.webterm:driver:${testSession}:${sampleSummary.id}`);
	test.after(() => peer.close());
	const claims: unknown[] = [];
	peer.onmessage = ({ data }) => claims.push(data);
	page.render(<PaneHarness />);
	const input = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Webterm input" });
	assert.ok(input.readOnly);
	assert.equal(document.querySelector("[data-webterm-keybar], input[type=file]") !== null, false);
	gate.resolve();
	await screen.findByText("Watching only");
	const barrier = new BroadcastChannel(peer.name);
	test.after(() => barrier.close());
	await new Promise<void>((resolve) => {
		barrier.onmessage = () => resolve();
		peer.postMessage({ type: "claim", id: "incumbent", at: Date.now() + 1000 });
	});
	assert.deepEqual(claims, []);
	assert.ok(input.isConnected);
	assert.deepEqual(page.terminalCalls(), [attachCall()]);
	assert.deepEqual(page.errors, []);
});

for (const viewport of [PHONE, DESKTOP]) {
	it(`leaves a missing explicit window unselected until a person picks a target at ${viewport.width}px`, async (test) => {
		const page = await openWebtermPane(test, { viewport });
		const { screen, user } = page;
		page.render(<PaneHarness initial={["wt_absent"]} />);
		await screen.findByText("This terminal is no longer available.");
		const area = screen.getByRole("region", { name: "Terminal area" });
		area.focus();
		const dataTransfer = new DataTransfer();
		dataTransfer.items.add(new File(["sample"], "sample.txt"));
		fireEvent.drop(area, { dataTransfer });
		fireEvent.paste(area, { clipboardData: dataTransfer });
		await user.keyboard("x{Control>}k{/Control}");
		await screen.findByRole("option", { name: "New Ghostty terminal…" });
		for (const name of ["End Ghostty terminal", "Upload files to Ghostty…"])
			assert.ok(!screen.queryByRole("option", { name }));
		await user.keyboard("{Escape}");
		await waitFor(() => assert.ok(!screen.queryByRole("dialog")));
		assert.ok(
			!document.querySelector(
				"[data-webterm-stage], [data-webterm-keybar], input[type=file], [data-webterm-tab][aria-current]",
			),
		);
		assert.deepEqual(page.terminalCalls(), []);
		const pick = viewport.phone
			? screen.getByRole<HTMLSelectElement>("combobox", { name: "Terminal windows" })
			: screen.getByRole("button", { name: /^1: cargo test/ });
		pick.focus();
		for (const scheme of ["dark", "light"] as const) {
			await page.behavior.setViewport(viewport, scheme);
			await waitFor(() => assert.equal(matchMedia("(prefers-color-scheme: dark)").matches, scheme === "dark"));
			assert.ok(document.activeElement === pick);
			const box = pick.getBoundingClientRect();
			assert.ok(box.width > 0 && box.left >= -1 && box.right <= viewport.width + 1);
		}
		if (viewport.phone) {
			assert.equal((pick as HTMLSelectElement).value, "");
			fireEvent.change(pick, { target: { value: sampleSummary.id } });
		} else await user.keyboard("{Enter}");
		await screen.findByRole("textbox", { name: "Webterm input" });
		assert.deepEqual(page.terminalCalls(), [attachCall()]);
		assert.deepEqual(page.errors, []);
	});
}

it("detaches when the routed terminal disappears and cancels an unfinished upload", async (test) => {
	const other = { ...sampleSummary, id: "wt_other", windowNumber: 2 };
	const page = await openWebtermPane(test, { rows: [sampleSummary, other] });
	page.render(<PaneHarness initial={[sampleSummary.id]} />);
	const input = await page.screen.findByRole("textbox", { name: "Webterm input" });
	await waitFor(() => assert.ok(document.querySelector("[data-webterm-pane] input[type=file]") !== null));
	const picker = document.querySelector<HTMLInputElement>("[data-webterm-pane] input[type=file]");
	assert.ok(picker);
	const file = new File(["data"], "sample.txt");
	const data = Promise.withResolvers<ArrayBuffer>();
	let started = false;
	file.arrayBuffer = () => {
		started = true;
		return data.promise;
	};
	fireEvent.change(picker, { target: { files: [file] } });
	assert.equal(started, true);
	page.list.set([other]);
	await page.screen.findByText("This terminal is no longer available.");
	assert.ok(!input.isConnected);
	assert.ok(!document.querySelector("[data-webterm-stage], [data-webterm-keybar], input[type=file]"));
	data.resolve(new ArrayBuffer(4));
	await page.user.click(page.screen.getByRole("button", { name: /^2: cargo test/ }));
	await page.screen.findByRole("textbox", { name: "Webterm input" });
	assert.deepEqual(page.terminalCalls(), [attachCall(), attachCall(false, other.id)]);
	assert.deepEqual(page.errors, []);
});

it("resumes without taking over, and takes over only on explicit activation", async (test) => {
	const page = await openWebtermPane(test);
	const { screen, user } = page;
	// Exercise actual browser driver handoff with a same-origin peer; there is no remote terminal.
	const peer = new BroadcastChannel(`rcarmo.webterm:driver:${testSession}:${sampleSummary.id}`);
	test.after(() => peer.close());
	page.render(<PaneHarness />);
	const input = () => screen.findByRole("textbox", { name: "Webterm input" });
	const pause = () => peer.postMessage({ type: "claim", id: "fixture-peer", at: Date.now() + 1_000 });
	await input();

	pause();
	const resume = await screen.findByRole("button", { name: "Resume here" });
	resume.focus();
	await user.keyboard(" ");
	const area = screen.getByRole("region", { name: "Terminal area" });
	await input();
	assert.ok(document.activeElement === area, "focus stays in the pane when Resume disappears");
	assert.ok(!resume.isConnected);
	assert.deepEqual(page.terminalCalls(), [attachCall(), attachCall()]);

	pause();
	const takeover = await screen.findByRole("button", { name: "Take over" });
	takeover.focus();
	await user.keyboard("{Enter}");
	await input();
	assert.ok(document.activeElement === area);
	assert.deepEqual(page.terminalCalls(), [attachCall(), attachCall(), attachCall(true)]);
	assert.deepEqual(page.errors, []);
});

it("picks the session's working folder from New and keeps focus in the pane", async (test) => {
	const page = await openWebtermPane(test, { rows: [], allowOpen: true });
	const { screen, user } = page;
	page.render(<PaneHarness />);

	const open = await screen.findByRole("button", { name: "New…" });
	assert.deepEqual(page.terminalCalls(), []);
	open.focus();
	await user.keyboard("{Enter}");
	const folder = await screen.findByRole("option", { name: `This device · ${workingFolder}` });
	assert.deepEqual(page.terminalCalls(), []);
	await user.click(folder);
	const terminal = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Webterm input" });
	assert.ok(document.activeElement === screen.getByRole("region", { name: "Terminal area" }));
	assert.ok(!open.isConnected);
	assert.equal(terminal.value, "");
	assert.deepEqual(page.terminalCalls(), [
		{
			method: "openTerminal",
			args: { session: testSession, machine: testMachine, cwd: workingFolder, scheme: "light" },
		},
		attachCall(),
	]);
	assert.deepEqual(page.errors, []);
});

for (const viewport of [PHONE, DESKTOP]) {
	it(`keeps the native machine picker usable when switching themes at ${viewport.width}px`, async (test) => {
		const page = await openWebtermPane(test, { viewport, allowOpen: true, refuseFirstOpen: true });
		const { screen, user } = page;
		page.render(<PaneHarness />);
		const terminal = await screen.findByRole("textbox", { name: "Webterm input" });
		const trigger = await screen.findByRole("button", { name: "New Ghostty terminal…" });
		trigger.focus();
		await user.keyboard("{Enter}");
		const remote = await screen.findByRole("option", { name: "Remote host · ~" });
		const search = screen.getByRole<HTMLInputElement>("combobox");
		assert.ok(document.activeElement === search);
		assert.ok(screen.queryByRole("option", { name: /Watch host/ }) === null);
		assert.ok(screen.getByRole("option", { name: /Offline host/ }).matches('[aria-disabled="true"], :disabled'));
		await user.type(search, "remote");
		for (const scheme of ["dark", "light"] as const) {
			await page.behavior.setViewport(viewport, scheme);
			await waitFor(() => assert.equal(matchMedia("(prefers-color-scheme: dark)").matches, scheme === "dark"));
			assert.ok(document.activeElement === search && search.value === "remote");
			assert.ok(screen.getByRole("option", { name: "Remote host · ~" }) === remote);
			const box = screen.getByRole("dialog").getBoundingClientRect();
			assert.ok(box.left >= -1 && box.right <= viewport.width + 1, "picker fits the viewport");
		}
		page.machines.set({ rows: choices.filter((row) => row.machine !== remoteMachine), moreAfter: false });
		await waitFor(() => assert.ok(!remote.isConnected, "a removed machine is no longer a choice"));
		await user.keyboard("{Escape}");
		await waitFor(() => assert.ok(document.activeElement === trigger));
		assert.deepEqual(page.terminalCalls(), [attachCall()]);
		assert.ok(terminal.isConnected);

		page.machines.set({ rows: choices, moreAfter: false });
		await user.keyboard("{Enter}");
		await user.click(await screen.findByRole("option", { name: "Remote host · ~" }));
		assert.match((await screen.findByRole("alert")).textContent ?? "", /Selected machine cannot be reached/);
		assert.ok(terminal.isConnected, "a refusal leaves the existing terminal attached");
		await waitFor(() => assert.ok(document.activeElement === trigger));
		const openCall = {
			method: "openTerminal",
			args: { session: testSession, machine: remoteMachine, scheme: "light" },
		};
		assert.deepEqual(page.terminalCalls(), [attachCall(), openCall]);

		// The palette command enters the same picker and requires a separate target selection.
		await user.keyboard("{Control>}k{/Control}");
		await user.click(await screen.findByRole("option", { name: "New Ghostty terminal…" }));
		await screen.findByRole("option", { name: "Remote host · ~" });
		assert.deepEqual(page.terminalCalls(), [attachCall(), openCall]);
		await user.type(screen.getByRole("combobox"), "remote");
		await user.keyboard("{ArrowDown}{Enter}");
		if (viewport.phone) {
			await screen.findByRole("option", { name: "2: new shell", selected: true });
			screen.getByRole("option", { name: "1: cargo test", selected: false });
		} else {
			await screen.findByRole("button", { name: "2: new shell", current: true });
			screen.getByRole("button", { name: /^1: cargo test/, current: false });
		}
		await waitFor(() =>
			assert.deepEqual(page.terminalCalls(), [attachCall(), openCall, openCall, attachCall(false, "wt_new")]),
		);
		assert.ok(
			!page.log.calls.some(({ contract, method }) => contract === AgentKind.name && method === "moveLocation"),
		);
		assert.deepEqual(page.errors, []);
	});
}

function WebtermSettings() {
	const Section = useRegistry(PreferenceSections)?.find(({ name }) => name === "webterm")?.component;
	return Section === undefined ? null : <Section onPiece={NOOP} piece={EMPTY_PIECE} />;
}

async function openWebtermPreferences(test: TestContext) {
	const page = await fixturePage(
		{
			builtIns: ["things", "preferences", "transcript"],
			facets: [{ name: "rcarmo.webterm", facet: webtermWeb }],
			preferences: [
				[WebtermRendererPreference, "canvas"],
				[WebtermBidiPreference, false],
			],
			viewport: PHONE,
		},
		context,
	);
	test.after(() => page.close(context));
	return page;
}

it("keeps the renderer dropdown on phones and persists one pick without changing BiDi", async (test) => {
	const page = await openWebtermPreferences(test);
	const { screen, user, frames, log } = page;
	page.render(<WebtermSettings />);
	const writes = () => log.calls.filter(({ contract, method }) => contract === MyPreferences.name && method === "set");
	const initialRenderer = await page.readPreference(WebtermRendererPreference);
	const initialBidi = await page.readPreference(WebtermBidiPreference);
	const trigger = await screen.findByRole("combobox", { name: "Terminal renderer Canvas 2D" });
	const bidi = screen.getByRole("checkbox", { name: "Enable row-local RTL / BiDi ordering", checked: false });
	trigger.focus();
	await user.keyboard("{Enter}");
	const list = within(await screen.findByRole("listbox"));
	list.getByRole("option", { name: "Canvas 2D", selected: true });
	const webgpu = list.getByRole("option", { name: "WebGPU (fallback to Canvas)", selected: false });
	await user.keyboard("{ArrowDown}");
	await waitFor(() => assert.ok(document.activeElement === webgpu, "focus moves to WebGPU"));
	await user.keyboard("{Escape}");
	await waitFor(() => {
		assert.ok(screen.queryByRole("listbox") === null, "picker is closed");
		assert.ok(document.activeElement === trigger, "focus returns to the picker");
	});
	assert.deepEqual(writes(), []);

	frames.gate("webgpu");
	try {
		await user.click(trigger);
		await user.click(await screen.findByRole("option", { name: "WebGPU (fallback to Canvas)" }));
		await waitFor(() => {
			assert.equal(frames.held().filter(({ kind }) => kind === "call").length, 1);
			assert.equal(trigger.getAttribute("aria-readonly"), "true");
			assert.ok(screen.queryByRole("listbox") === null, "picker is closed");
			assert.ok(document.activeElement === trigger, "focus returns to the picker");
		});
		await user.click(trigger);
		await user.keyboard("w{Enter}");
		await waitFor(() => assert.ok(screen.queryByRole("listbox") === null, "picker is closed"));
		assert.equal(frames.held().filter(({ kind }) => kind === "call").length, 1);
		assert.equal(writes().length, 1, "only the first pick was attempted");
		assert.deepEqual(await page.readPreference(WebtermRendererPreference), initialRenderer);
		assert.deepEqual(await page.readPreference(WebtermBidiPreference), initialBidi);
	} finally {
		frames.release();
	}

	const savedName = "Terminal renderer WebGPU (fallback to Canvas)";
	assert.ok((await screen.findByRole("combobox", { name: savedName })) === trigger, "keeps the picker mounted");
	assert.ok(document.activeElement === trigger, "focus returns to the picker");
	assert.equal(bidi.getAttribute("aria-checked"), "false");
	assert.deepEqual(
		writes().map(({ params, args }) => ({ params, args })),
		[
			{
				params: { key: WebtermRendererPreference.name },
				args: { version: WebtermRendererPreference.version, value: "webgpu" },
			},
		],
	);
	assert.deepEqual(await page.readPreference(WebtermRendererPreference), {
		version: WebtermRendererPreference.version,
		value: "webgpu",
	});
	assert.deepEqual(await page.readPreference(WebtermBidiPreference), initialBidi);
	page.render(<WebtermSettings key="reopened" />);
	await waitFor(() =>
		assert.ok(screen.getByRole("combobox", { name: savedName }) !== trigger, "settings are remounted"),
	);
	assert.deepEqual(page.errors, []);
});

it("keeps the previous renderer and reports a failed save when preferences are unavailable", async (test) => {
	const page = await openWebtermPreferences(test);
	const initialRenderer = await page.readPreference(WebtermRendererPreference);
	page.calls.refuseHolds(MyPreferences, "Preferences unavailable");
	page.render(<WebtermSettings />);
	const { screen, user } = page;
	const trigger = await screen.findByRole("combobox", { name: "Terminal renderer Canvas 2D" });
	await user.click(trigger);
	await user.click(await screen.findByRole("option", { name: "WebGPU (fallback to Canvas)" }));
	const alert = await screen.findByRole("alert");
	assert.equal(alert.textContent, "Couldn't save your preference. Try again.");
	assert.ok(
		screen.getByRole("combobox", { name: "Terminal renderer Canvas 2D" }) === trigger,
		"keeps the previous choice",
	);
	await waitFor(() => assert.ok(document.activeElement === trigger, "focus returns to the picker"));
	assert.deepEqual(
		page.log.calls.filter(({ contract }) => contract === MyPreferences.name),
		[],
	);
	assert.deepEqual(await page.readPreference(WebtermRendererPreference), initialRenderer);
	assert.deepEqual(page.errors, []);
});

for (const viewport of [PHONE, DESKTOP]) {
	it(`preflights the whole file selection and offers explicit copy at ${viewport.width}px`, async (test) => {
		const page = await openWebtermPane(test, { viewport, allowUpload: true });
		const { screen, user } = page;
		page.render(<PaneHarness />);
		const terminal = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Webterm input" });
		await waitFor(() => assert.ok(document.querySelector("[data-webterm-pane] input[type=file]") !== null));
		const input = document.querySelector<HTMLInputElement>("[data-webterm-pane] input[type=file]");
		assert.ok(input);
		const files = ["one.txt", "two.txt", "three.txt"].map((name) => {
			const file = new File(["hi"], name, { type: "text/plain" });
			Object.defineProperty(file, "size", { value: WEBTERM_UPLOAD_MAX_BYTES });
			return file;
		});
		const reads = files.map((file) => test.mock.method(file, "arrayBuffer"));
		fireEvent.change(input, { target: { files } });
		await screen.findByText("Uploads are limited to 32 MiB per batch.");
		assert.deepEqual(page.terminalCalls(), [attachCall()]);
		assert.ok(reads.every((read) => read.mock.callCount() === 0));

		const clipboard = test.mock.method(navigator.clipboard, "writeText", async () => {});
		fireEvent.change(input, { target: { files: [new File(["hi"], "notes.txt", { type: "text/plain" })] } });
		const copy = await screen.findByRole("button", { name: "Copy quoted paths" });
		assert.equal(clipboard.mock.callCount(), 0, "upload does not write to the clipboard automatically");
		copy.focus();
		for (const scheme of ["dark", "light"] as const) {
			await page.behavior.setViewport(viewport, scheme);
			await waitFor(() => assert.equal(matchMedia("(prefers-color-scheme: dark)").matches, scheme === "dark"));
			assert.ok(document.activeElement === copy);
			const bounds = copy.getBoundingClientRect();
			assert.ok(bounds.left >= 0 && bounds.right <= viewport.width + 1);
		}
		await user.keyboard("{Enter}");
		await waitFor(() =>
			assert.deepEqual(
				clipboard.mock.calls.map((call) => call.arguments),
				[["'C:\\Demo files\\notes.txt'"]],
			),
		);
		assert.equal(terminal.value, "");
		assert.deepEqual(page.terminalCalls(), [
			attachCall(),
			{
				method: "uploadFiles",
				args: {
					session: testSession,
					terminal: sampleSummary.id,
					files: [{ name: "notes.txt", mime: "text/plain", base64: "aGk=" }],
				},
			},
		]);
		assert.deepEqual(page.errors, []);
	});
}

it("routes quick keys over the driver socket and cancels an already dispatched upload on detach", async (test) => {
	const socketInputs: string[] = [];
	const uploadDelay = Promise.withResolvers<void>();
	let aborted = false;
	const page = await openWebtermPane(test, {
		allowUpload: true,
		viewport: PHONE,
		socketInputs,
		uploadDelay: uploadDelay.promise,
		uploadAborted: () => {
			aborted = true;
		},
	});
	test.after(() => uploadDelay.resolve());
	page.render(<PaneHarness />);
	await page.screen.findByRole("textbox", { name: "Webterm input" });
	const key = await waitFor(() => {
		const button = document.querySelector<HTMLElement>("[data-webterm-key='C-c']");
		assert.ok(button);
		return button;
	});
	await page.user.click(key);
	assert.deepEqual(socketInputs, ["\u0003"]);
	assert.deepEqual(page.terminalCalls(), [attachCall()]);
	const input = document.querySelector<HTMLInputElement>("[data-webterm-pane] input[type=file]");
	assert.ok(input);
	try {
		fireEvent.change(input, { target: { files: [new File(["hi"], "notes.txt")] } });
		await waitFor(() => assert.equal(page.terminalCalls().at(-1)?.method, "uploadFiles"));
		page.list.set([]);
		await waitFor(() => assert.equal(aborted, true));
	} finally {
		uploadDelay.resolve();
	}
	assert.deepEqual(socketInputs, ["\u0003"]);
	assert.ok(page.screen.queryByRole("button", { name: "Copy quoted paths" }) === null);
});

it("pastes POSIX upload paths through the driver socket without Enter", async (test) => {
	const socketInputs: string[] = [];
	const page = await openWebtermPane(test, { allowUpload: true, pastePaths: true, socketInputs });
	page.render(<PaneHarness />);
	await page.screen.findByRole("textbox", { name: "Webterm input" });
	const input = await waitFor(() => {
		const field = document.querySelector<HTMLInputElement>("[data-webterm-pane] input[type=file]");
		assert.ok(field);
		return field;
	});
	fireEvent.change(input, { target: { files: [new File(["hi"], "notes.txt")] } });
	await waitFor(() => assert.deepEqual(socketInputs, ["'/fixture/notes.txt'"]));
	assert.ok(page.screen.queryByRole("button", { name: "Copy quoted paths" }) === null);
});

it("refuses an oversized local paste without losing the attached terminal", async (test) => {
	const socketInputs: string[] = [];
	const page = await openWebtermPane(test, { viewport: PHONE, socketInputs });
	page.render(<PaneHarness />);
	const input = await page.screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Webterm input" });
	fireEvent.input(input, { target: { value: "é".repeat(131073) } });
	await page.screen.findByText("Nothing was sent. Paste up to 256 KiB at a time.");
	assert.deepEqual(socketInputs, []);
	fireEvent.input(input, { target: { value: "ok" } });
	assert.deepEqual(socketInputs, ["ok"]);
	await waitFor(() => assert.equal(page.screen.queryByText(/Nothing was sent/) === null, true));
	assert.deepEqual(page.terminalCalls(), [attachCall()]);
	assert.deepEqual(page.errors, []);
});

for (const activated of [false, true]) {
	it(`offers a folder terminal only with Ghostty ${activated ? "enabled" : "off"}`, async (t) => {
		const page = await openWebtermPane(t, { activated, allowOpen: true, refuseFirstOpen: true });
		await page.behavior.setViewport(DESKTOP, "light");
		const opened: unknown[][] = [];
		const folder = "/fixture/a folder with spaces";
		page.render(
			<SessionSideProvider value={{ area: "fixture-area", open: (...args: unknown[]) => opened.push(args) }}>
				<button type="button">Fixture ready</button>
				<FolderTerminalAction session={testSession} machine={remoteMachine} folder={folder} />
			</SessionSideProvider>,
		);
		await page.screen.findByRole("button", { name: "Fixture ready" });
		if (!activated) {
			assert.ok(!page.screen.queryByRole("button", { name: /^Open in Ghostty/ }));
			assert.deepEqual(page.terminalCalls(), []);
			return;
		}
		const trigger = await page.screen.findByRole<HTMLButtonElement>("button", {
			name: `Open in Ghostty: ${folder}`,
		});
		assert.equal(trigger.textContent?.trim(), "");
		await waitFor(() => assert.equal(trigger.disabled, false));
		await page.user.click(trigger);
		await page.screen.findByText(/Selected machine cannot be reached/);
		assert.equal(opened.length, 0);
		await page.user.click(trigger);
		await waitFor(() => assert.deepEqual(opened, [[WebtermPane, "wt_new"]]));
		assert.deepEqual(
			page.terminalCalls(),
			Array.from({ length: 2 }, () => ({
				method: "openTerminal",
				args: { session: testSession, machine: remoteMachine, cwd: folder, scheme: "light" },
			})),
		);
		page.machines.set({
			rows: choices.map((row) => (row.machine === remoteMachine ? { ...row, access: "read" as const } : row)),
			moreAfter: false,
		});
		await waitFor(() =>
			assert.equal(Boolean(page.screen.queryByRole("button", { name: /^Open in Ghostty/ })), false),
		);
	});
}
