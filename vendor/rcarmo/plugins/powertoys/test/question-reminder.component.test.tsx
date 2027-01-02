// catalogue-test: preferences
import assert from "node:assert/strict";
import { it } from "node:test";
import {
	allow,
	constant,
	BACKGROUND_CONTEXT as context,
	defineFacet,
	type JsonValue,
	Question,
	RequestInbox,
	Translations,
} from "@earendil-works/pi-roam/v1";
import { ROOT_MAIN } from "@earendil-works/pi-roam/v1/sessions";
import { ids } from "@earendil-works/pi-roam/v1/testing";
import { Components, componentOf, useRegistry } from "@earendil-works/pi-roam/v1/web";
import { ComposerParts, TranscriptEntryLink } from "@earendil-works/pi-roam/v1/web/transcript";
import { waitFor } from "@testing-library/dom";
import { fixturePage, standInValue } from "../../../shared/test/component.ts";
import { QuestionReminderPreference } from "../contract.ts";
import { messages } from "../messages.ts";
import { contributeQuestionReminder, questionReminderSlot } from "../question-reminder.tsx";

const chat = ids.session("chat");
const reminderWeb = defineFacet((host, self) => {
	contributeQuestionReminder(host, self);
	self.contribute(Translations, messages.translations);
	self.contribute(Components, [
		componentOf(TranscriptEntryLink, ({ session, conversation, entry, children }) =>
			children(`/fixture/${session}/${conversation}/${entry}`),
		),
	]);
});

function Root() {
	const part = useRegistry(ComposerParts)?.get(questionReminderSlot)?.value;
	const Below = part?.slot === "below" ? part.component : undefined;
	return (
		<div data-reminder-slot={Below ? "on" : "off"}>
			{Below && (
				<Below
					where={{ workspace: chat, session: chat, conversation: ROOT_MAIN }}
					focus={() => {}}
					insert={() => {}}
				/>
			)}
		</div>
	);
}

const row = (request: string, entry: string | undefined, session = chat, type = Question.name) => ({
	request: request as never,
	type,
	workspace: session,
	place: "Chat",
	asker: "Agent",
	why: "",
	input: { question: "Which?" },
	description: "Which?",
	rule: { kind: "first" },
	atLeast: "participant",
	raisedAt: 1,
	expiresAt: 9,
	eligible: 1,
	answered: 0,
	canAnswer: true,
	canWithdraw: false,
	outcome: null,
	available: true,
	youAnswered: false,
	conversation:
		entry === undefined && type !== Question.name
			? undefined
			: { session, key: ROOT_MAIN, ...(entry === undefined ? {} : { entry }) },
});

async function open(on: boolean) {
	const revision = standInValue<string>("r1");
	const rows = standInValue<JsonValue[]>([]);
	const reads = { pages: 0 };
	const page = await fixturePage(
		{
			as: { person: ids.person("owner"), name: "Alex", owner: true },
			preferences: [[QuestionReminderPreference, on]],
			builtIns: ["things", "preferences", "transcript"],
			facets: [{ name: "rcarmo.powertoys", facet: reminderWeb }],
			serve: [
				{
					serve(host) {
						host.serve(
							RequestInbox,
							(_params, _principal, _admitted, self) => ({
								revision: self.derive([revision.watch(self)], ([value]) => value),
								count: async () => 0,
								page: async () => ({ rows: [] }),
								actionablePage: async () => {
									reads.pages++;
									return { rows: rows.value as never };
								},
							}),
							{ admit: () => constant(allow({})) },
						);
					},
				},
			],
		},
		context,
	);
	page.render(<Root />);
	return { page, revision, rows, reads };
}

it("off adds no Inbox read and shows nothing", { timeout: 30_000 }, async () => {
	const { page, reads } = await open(false);
	await page.loaded();
	assert.equal(reads.pages, 0);
	assert.equal(document.querySelector("[data-reminder-slot]")?.getAttribute("data-reminder-slot"), "off");
	assert.ok(document.querySelector("[data-powertoys-question-reminder]") === null);
	await page.close(context);
});

it(
	"on shows only this chat's Questions, links the exact entry, and fails closed on a new revision",
	{ timeout: 30_000 },
	async () => {
		const { page, revision, rows, reads } = await open(true);
		rows.set([
			row("q2", "9"),
			row("q1", "4"),
			row("approval", "5", chat, "pi.things.role"),
			row("elsewhere", "2", ids.session("other")),
		] as never as JsonValue[]);
		revision.set("r2");
		const note = await waitFor(() => {
			const element = document.querySelector<HTMLElement>("[data-powertoys-question-reminder]");
			assert.ok(element);
			return element;
		});
		assert.match(note.textContent ?? "", /2 questions are waiting/);
		assert.equal(note.querySelector("a")?.getAttribute("href"), `/fixture/${chat}/${ROOT_MAIN}/9`);
		assert.ok(reads.pages >= 1);
		// A new revision with nothing waiting (or lost Read) leaves no reminder.
		rows.set([]);
		revision.set("r3");
		await waitFor(() => assert.ok(document.querySelector("[data-powertoys-question-reminder]") === null));
		await page.close(context);
	},
);
