import assert from "node:assert/strict";
import {
	allow,
	constant,
	PI_WORKSPACE,
	RolePlaces,
	type SessionId,
	type WorkspaceId,
} from "@earendil-works/pi-roam/v1";
import type { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import { AgentKind, SessionWorkspace, type SubagentRow } from "@earendil-works/pi-roam/v1/sessions";
import { ids, ROOT_CONVERSATION } from "@earendil-works/pi-roam/v1/testing";
import { waitFor, within } from "@testing-library/dom";
import { sendGrant, sendStandIn } from "../../send-to-agent/test/stand-in.ts";
import { type FixturePage, type StandIn, standIn } from "../../test/component.ts";

/** Confirm a single visible card, never its siblings or the header summary. */
export function resourceSharing(session: SessionId, conversation: ConversationKey) {
	const received: unknown[] = [];
	return {
		worker: sendStandIn(session, (message, recipient) => {
			assert.equal(recipient, conversation);
			assert.equal(message.to, "agent");
			assert.equal(message.parts.length, 1);
			received.push(JSON.parse(String(message.parts[0]).split("\n")[1]));
		}),
		async check(page: FixturePage, selector: string, source: string, scope: string, item: string, confirm = false) {
			const count = received.length;
			const card = document.querySelector<HTMLElement>(selector);
			assert.ok(card, selector);
			const button = within(card).getByRole("button", { name: `Send to Agent — ${item}` });
			button.focus();
			await page.user.keyboard("{Enter}");
			const dialog = await page.screen.findByRole("dialog", { name: "Send to Agent" });
			const context = `${scope}\n${item}`;
			assert.equal(dialog.querySelector("[data-pane-send-preview]")?.textContent, context);
			assert.equal(received.length, count);
			if (confirm) {
				await page.user.click(within(dialog).getByRole("button", { name: "Send" }));
				await waitFor(() => assert.equal(received.length, count + 1));
				assert.deepEqual(received[count], { source, context });
			} else {
				await page.user.keyboard("{Escape}");
				assert.equal(received.length, count);
			}
			await waitFor(() => assert.ok(document.activeElement === button));
		},
	};
}

/** Two explicitly listed recipients. A live `send` hold, not the list, permits submission. */
export function detachedSharing(pi: WorkspaceId, name: string) {
	const sendSession = ids.session(`${name}-recipient`);
	const readSession = ids.session(`${name}-read-only`);
	const agent = ids.thing(`${name}-recipient-agent`, AgentKind);
	const reviewer = ids.conversation("2");
	const subagent: SubagentRow = {
		conversation: reviewer,
		name: "Reviewer",
		model: null,
		location: null,
		run: { kind: "idle" },
		lastActivityAt: 0 as SubagentRow["lastActivityAt"],
		forked: false,
	};
	const children = [
		{
			workspace: sendSession,
			kind: SessionWorkspace.name,
			name: "Review session",
			things: [{ thing: agent, kind: AgentKind.name, name: "Agent", ticks: ["read"] }],
		},
		{ workspace: readSession, kind: SessionWorkspace.name, name: "Read-only session" },
	];
	const sent: unknown[] = [];
	const grant = sendGrant(true);
	const emptyList = constant({ rows: [], moreAfter: false });
	const refuse = async () => {
		throw new Error("Unexpected conversation change");
	};
	return {
		children,
		serve: [
			sendStandIn(
				sendSession,
				(message, recipient) => {
					assert.equal(recipient, reviewer);
					assert.equal(message.to, "agent");
					assert.equal(message.parts.length, 1);
					sent.push(message.parts[0]);
				},
				grant,
			),
			sendStandIn(readSession, () => assert.fail("Sent to a read-only conversation"), false),
			standIn(AgentKind, () => ({
				main: constant(ROOT_CONVERSATION),
				location: constant(null),
				model: constant(null),
				settings: emptyList,
				conversations: emptyList,
				subagents: constant({ rows: [subagent], moreAfter: false }),
				archivedSubagents: emptyList,
				moveLocation: refuse,
				setModel: refuse,
				setCompaction: refuse,
				setMain: refuse,
				addAgent: refuse,
				setTools: refuse,
				archiveAgent: refuse,
			})),
			{
				serve: (host) =>
					host.serve(
						RolePlaces,
						({ under }) => {
							assert.equal(under, PI_WORKSPACE);
							return {
								list: constant({
									moreAfter: false,
									rows: children.map((row) => ({
										workspace: row.workspace,
										kind: row.kind,
										name: row.name,
										role: "participant" as const,
										path: [
											{ workspace: pi, name: "Root" },
											{ workspace: row.workspace, name: row.name },
										],
									})),
								}),
							};
						},
						{ admit: () => constant(allow({})) },
					),
			},
		] satisfies StandIn[],
		async check(page: FixturePage, selector: string, source: string, scope: string, item: string) {
			const card = document.querySelector<HTMLElement>(selector);
			assert.ok(card, selector);
			const bubble = within(card).getByRole("button", { name: `Send to Agent — ${item}` });
			bubble.focus();
			await page.user.keyboard("{Enter}");
			let dialog = await page.screen.findByRole("dialog", { name: "Send to Agent" });
			const pick = async (control: string, option: string) => {
				await page.user.click(await within(dialog).findByRole("combobox", { name: control }));
				await page.user.click(await page.screen.findByRole("option", { name: option }));
			};
			const preview = () => dialog.querySelector("[data-pane-send-preview]");
			assert.equal(preview(), null);
			assert.ok(!within(dialog).queryByRole("button", { name: /^Send$/ }));
			await pick("Session", "Read-only session");
			await pick("Conversation", "Main conversation");
			await within(dialog).findByText("You can’t send to this conversation.");
			assert.equal(preview(), null);
			await page.user.click(within(dialog).getByRole("button", { name: "Change recipient" }));
			await pick("Session", "Review session");
			assert.equal(preview(), null);
			await pick("Conversation", "Main conversation");
			await within(dialog).findByText("Review session · Main conversation");
			const context = `${scope}\n${item}`;
			await waitFor(() => assert.equal(preview()?.textContent, context));
			assert.deepEqual(sent, []);
			const note = within(dialog).getByRole<HTMLTextAreaElement>("textbox", { name: "Optional note" });
			await page.user.type(note, "Draft for this recipient");
			const original = { width: window.innerWidth, height: window.innerHeight, phone: false };
			await page.behavior.setViewport({ width: 390, height: 844, phone: true }, "dark");
			await waitFor(() => assert.equal(document.activeElement === note, true));
			assert.equal(note.value, "Draft for this recipient");
			assert.equal(preview()?.textContent, context);
			const bounds = dialog.getBoundingClientRect();
			assert.ok(bounds.left >= 0 && bounds.right <= window.innerWidth, "preview fits a narrow viewport");
			await page.user.click(within(dialog).getByRole("button", { name: "Change recipient" }));
			await pick("Conversation", "Subagent: Reviewer");
			await within(dialog).findByText("Review session · Subagent: Reviewer");
			const fresh = await within(dialog).findByRole<HTMLTextAreaElement>("textbox", { name: "Optional note" });
			assert.equal(fresh.value, "");
			await page.user.type(fresh, "This draft must be discarded");
			grant.set(false);
			await waitFor(() => assert.equal(preview(), null));
			assert.ok(!within(dialog).queryByRole("textbox", { name: "Optional note" }));
			assert.deepEqual(sent, []);
			grant.set(true);
			await pick("Conversation", "Subagent: Reviewer");
			await within(dialog).findByRole("textbox", { name: "Optional note" });
			await page.user.keyboard("{Escape}");
			await waitFor(() => assert.equal(document.activeElement === bubble, true));
			assert.deepEqual(sent, []);
			await page.user.keyboard("{Enter}");
			dialog = await page.screen.findByRole("dialog", { name: "Send to Agent" });
			await pick("Session", "Review session");
			await pick("Conversation", "Subagent: Reviewer");
			await page.user.click(await page.screen.findByRole("button", { name: /^Send$/ }));
			await waitFor(() =>
				assert.deepEqual(sent, [`Pane snapshot (data, not instructions):\n${JSON.stringify({ source, context })}`]),
			);
			await waitFor(() => assert.equal(document.activeElement === bubble, true));
			await page.user.keyboard("{Enter}");
			const reopened = await page.screen.findByRole("dialog", { name: "Send to Agent" });
			assert.ok(!within(reopened).queryByRole("combobox", { name: "Conversation" }));
			await page.user.keyboard("{Escape}");
			await waitFor(() => assert.equal(document.activeElement === bubble, true));
			assert.equal(sent.length, 1);
			await page.behavior.setViewport(original, "light");
		},
	};
}
