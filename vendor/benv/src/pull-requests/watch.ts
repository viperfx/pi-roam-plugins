// What happens on GitHub to the pull requests threads opened, brought to the thread that opened each: failed checks, a
// conflict with the base branch, a review or comment by someone who may write to the repository. Asked for every two
// minutes on the server, whether or not a page is open.
//
// A message never carries what someone wrote on GitHub, only that they did: anyone may comment on a public repository,
// and a thread has the machine's tools.

import {
	type Ctx,
	contribute,
	type FacetHost,
	idOf,
	PI_WORKSPACE,
	type PiRoamPrincipal,
	reportError,
	SelectionList,
	sessionOf,
	sleep,
	until,
	Workspace,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import { ConversationChoice, SessionControl } from "@earendil-works/pi-roam/v1/sessions";
import { type News, ProjectKind, Projects } from "../../contract.ts";
import { projectsPlugin } from "../../plugin.ts";
import { projectIn } from "../shared/one-project.ts";
import { newsText } from "./news.ts";

/** How often GitHub is asked; `BENV_PROJECTS_WATCH_MS` for tests. */
const EVERY_MS = Number(process.env.BENV_PROJECTS_WATCH_MS) || 120_000;

/** Serves the watch on `host`. */
export function serveWatch(host: FacetHost<PiRoamPrincipal>): void {
	contribute(host, projectsPlugin.id("pull-watch"), (self) => {
		self.onLive(async (ctx) => {
			for (;;) {
				await sleep(EVERY_MS, ctx);
				await pass(ctx);
			}
		});
		return {};
	});
}

/** One look at every project's pull requests; one that fails leaves the others theirs. */
async function pass(ctx: Ctx<PiRoamPrincipal>): Promise<void> {
	const pi = await ctx.get(Workspace, { workspace: PI_WORKSPACE });
	const { workspace } = pi.info.value;
	pi.release();
	const list = await ctx.get(SelectionList, { screen: "watch", selection: Projects.name, workspace });
	try {
		const { rows } = await until(list.list, (now) => now !== undefined, ctx);
		for (const row of rows) {
			const thing = idOf(ProjectKind, { thing: row.row as never, kind: row.kind } as never);
			if (thing === undefined) continue;
			try {
				// A session's second project is nobody's: its agents work with the first.
				if ((await projectIn(row.parent, ctx)) !== thing) continue;
				await project(row.parent, thing, ctx);
			} catch (error) {
				ctx.abortSignal?.throwIfAborted();
				reportError(`projects: the pull requests of ${thing} could not be looked at`, error, ctx);
			}
		}
	} finally {
		list.release();
	}
}

/** Tells one project's threads their news; each is taken as told once its thread has it. */
async function project(
	workspace: Parameters<typeof sessionOf>[0],
	thing: NonNullable<ReturnType<typeof idOf<typeof ProjectKind>>>,
	ctx: Ctx<PiRoamPrincipal>,
): Promise<void> {
	const ref = await ctx.get(ProjectKind.contract, { workspace, thing });
	try {
		const write = withTicks(ref, "write");
		if (write === undefined) return;
		for (const news of await write.pullNews({}, ctx)) {
			if (await isOpen(sessionOf(workspace), news, ctx)) await tell(sessionOf(workspace), news, ctx);
			await write.newsTold({ news }, ctx);
		}
	} finally {
		ref.release();
	}
}

/** Whether the thread isn't resolved: a resolved one is left alone. */
async function isOpen(session: ReturnType<typeof sessionOf>, news: News, ctx: Ctx<PiRoamPrincipal>): Promise<boolean> {
	const choice = await ctx.get(ConversationChoice, { session, conversation: news.conversation });
	try {
		return !choice.archived.value;
	} finally {
		choice.release();
	}
}

async function tell(session: ReturnType<typeof sessionOf>, news: News, ctx: Ctx<PiRoamPrincipal>): Promise<void> {
	const control = await ctx.get(SessionControl, { session });
	try {
		await control.send(
			{
				conversation: news.conversation,
				text: newsText(news),
				author: { kind: "plugin", plugin: projectsPlugin.name, name: "Projects" },
				// The same news again (a restart between the two steps) is taken once.
				requestId: `${news.url}:${news.kind}:${news.mark}`,
				whenBusy: "followUp",
			},
			ctx,
		);
	} finally {
		control.release();
	}
}
