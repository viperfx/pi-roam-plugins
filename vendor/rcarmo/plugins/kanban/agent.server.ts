import {
	allow,
	type Ctx,
	constant,
	deny,
	type FacetHost,
	invalid,
	type PiRoamPrincipal,
} from "@earendil-works/pi-roam/v1";
import { switchesValue } from "@earendil-works/pi-roam/v1/harness";
import { Things } from "@earendil-works/pi-roam/v1/server";
import { MachineConnections } from "@earendil-works/pi-roam/v1/server/environments";
import { serveToolSwitches } from "@earendil-works/pi-roam/v1/server/harness";
import {
	decodeStrictUtf8,
	type FileRevisionGuard,
	fileRevision,
	readRevisionText,
} from "../../shared/file-revision/server.ts";
import { authorizeAgent } from "./authority.server.ts";
import {
	type AgentReadBoardResult,
	applyKanbanOperations,
	KANBAN_MAX_BYTES,
	KANBAN_SWITCHES,
	KanbanAgentService,
	type KanbanSpot,
	type KanbanSwitch,
	KanbanToolsKind,
	parseKanbanMarkdown,
	readKanbanOutline,
} from "./contract.ts";
import { actor, type Rooms } from "./live.server.ts";
import { kanbanPlugin } from "./plugin.ts";

const switches = kanbanPlugin.thingValue(KanbanToolsKind, "switches", switchesValue(KANBAN_SWITCHES));
export function serveAgent(host: FacetHost<PiRoamPrincipal>, guard: FileRevisionGuard, rooms: Rooms) {
	serveToolSwitches(host, KanbanToolsKind, KANBAN_SWITCHES, switches);
	const creating = new Set<string>();
	host.serve(
		KanbanAgentService,
		({ session }, p, _admitted, self) => {
			const things = self.get(Things, {});
			const keep = self.registry(MachineConnections);
			const who = actor(p);
			const access = (spot: KanbanSpot, tool: KanbanSwitch, ctx: Ctx<PiRoamPrincipal>) =>
				authorizeAgent(session, spot, tool, things, keep.value, ctx);
			async function read(spot: KanbanSpot, tool: "read" | "guide", ctx: Ctx<PiRoamPrincipal>) {
				rooms.budget(who.by, 24);
				const { host, path } = await access(spot, tool, ctx);
				const room = rooms.at({ workspace: session, machine: spot.machine, path });
				const gen = room.generation;
				const snapshot = await readRevisionText(host.env, path, KANBAN_MAX_BYTES, ctx);
				if (!snapshot) throw invalid("args", "Board missing.");
				const latest = await access(spot, tool, ctx);
				if (latest.path !== path || latest.host.env.id !== host.env.id)
					throw invalid("args", "Board target changed; read again.");
				if ((gen !== room.generation && snapshot.revision !== room.revision) || guard.isSaving(host.env.id, path))
					throw invalid("args", "Board changed; read again.");
				room.observe(snapshot);
				return { path, snapshot, room };
			}
			return {
				openTarget: async (spot, ctx) => {
					rooms.budget(who.by, 24);
					const { host, path } = await access(spot, "open", ctx);
					// Read metadata only after the first grant, then recheck the original
					// requested path (which may be an alias) and its live switch.
					const info = await host.env.fileInfo(path, ctx).finally(async () => {
						const latest = await access(spot, "open", ctx);
						if (latest.host.env.id !== host.env.id || latest.path !== path)
							throw invalid("args", "Board target changed during lookup. Try again.");
					});
					if (!info.ok || info.value.kind !== "file") throw invalid("args", "Expected existing board.");
					return { machine: spot.machine, path };
				},
				readBoard: async (spot, ctx) => {
					const { path, snapshot, room } = await read(spot, "read", ctx);
					if (snapshot.size > 256 * 1024) throw invalid("args", "Board too large for structured read (256 KiB).");
					const outline = readKanbanOutline(parseKanbanMarkdown(snapshot.content), snapshot.revision);
					const card = (c: (typeof outline.archive)[number]) => ({ ...c, links: [...c.links] });
					const result: AgentReadBoardResult = {
						...outline,
						machine: spot.machine,
						path,
						size: snapshot.size,
						mtimeMs: snapshot.mtimeMs,
						views: room.list(),
						lanes: outline.lanes.map((l) => ({ ...l, cards: l.cards.map(card) })),
						archive: outline.archive.map(card),
					};
					if (new TextEncoder().encode(JSON.stringify(result)).byteLength > 512 * 1024)
						throw invalid("args", "Structured board exceeds 512 KiB.");
					return result;
				},
				guideBoard: async ({ guide, ...spot }, ctx) => {
					const { path, room } = await read(spot, "guide", ctx);
					ctx.abortSignal?.throwIfAborted();
					room.guide(who, guide);
					return { guided: true as const, machine: spot.machine, path, revision: guide.revision };
				},
				createBoard: async ({ lanes, ...spot }, ctx) => {
					rooms.budget(who.by, 24);
					const { result } = await authorizeAgent(
						session,
						spot,
						"change",
						things,
						keep.value,
						ctx,
						async ({ env }, path) => {
							const key = `${env.id}\0${path}`;
							if (creating.has(key)) throw invalid("args", "This board is already being created.");
							creating.add(key);
							try {
								let markdown: string;
								try {
									markdown = applyKanbanOperations(
										parseKanbanMarkdown(""),
										fileRevision(path, new Uint8Array()),
										lanes.map((title) => ({ op: "add_lane", title })),
									).markdown;
								} catch (error) {
									throw invalid("args", error instanceof Error ? error.message : "Invalid starter lanes.");
								}
								const bytes = new TextEncoder().encode(markdown);
								const found = await env.fileInfo(path, ctx);
								if (found.ok || found.error.code !== "not_found")
									throw invalid("args", "The board already exists or cannot be inspected.");
								const wrote = await env.writeFile(path, bytes, ctx);
								if (!wrote.ok) throw invalid("args", wrote.error.message);
								return { machine: spot.machine, path, revision: fileRevision(path, bytes) };
							} finally {
								creating.delete(key);
							}
						},
						true,
					);
					return result!;
				},
				changeBoard: async ({ expectedRevision, operations, ...spot }, ctx) => {
					rooms.budget(who.by, 24);
					const { host, path } = await access(spot, "change", ctx);
					// The guard compares all 64 revision characters before parsing or selecting anything.
					const outcome = await guard.checkAndWrite({
						env: host.env,
						path,
						expectedRevision,
						maxBytes: KANBAN_MAX_BYTES,
						ctx,
						write: async (current) => {
							const before = decodeStrictUtf8(current.bytes, KANBAN_MAX_BYTES);
							let result: ReturnType<typeof applyKanbanOperations>;
							try {
								result = applyKanbanOperations(parseKanbanMarkdown(before), current.revision, operations);
							} catch (error) {
								throw invalid("args", error instanceof Error ? error.message : "Invalid operations.");
							}
							const encoded = new TextEncoder().encode(result.markdown);
							if (decodeStrictUtf8(encoded, KANBAN_MAX_BYTES) !== result.markdown)
								throw invalid("args", "Invalid board encoding.");
							const revision = fileRevision(path, encoded);
							const { result: written } = await authorizeAgent(
								session,
								spot,
								"change",
								things,
								keep.value,
								ctx,
								async (live, canonical) => {
									if (live.env.id !== host.env.id || canonical !== path)
										throw invalid("args", "Board machine changed.");
									return revision === current.revision
										? { ok: true as const, value: undefined }
										: live.env.writeFile(path, encoded, ctx);
								},
							);
							if (!written?.ok) throw invalid("args", written?.error.message ?? "Write failed.");
							const room = rooms.at({ workspace: session, machine: spot.machine, path });
							room.observe({ revision: current.revision, content: before });
							const diff =
								revision === current.revision
									? { summary: "No board changes", totalChanges: 0, items: [] }
									: result.diff;
							room.observe({ revision, content: result.markdown }, who, diff);
							const info = await host.env.fileInfo(path, ctx);
							return {
								ok: true as const,
								machine: spot.machine,
								path,
								revision,
								previousRevision: current.revision,
								size: encoded.byteLength,
								mtimeMs: info.ok ? info.value.mtimeMs : Date.now(),
								appliedCount: result.appliedCount,
								...diff,
								items: [...diff.items],
							};
						},
					});
					if (outcome.ok) return outcome.value;
					if (outcome.reason === "stale") {
						const live = await access(spot, "change", ctx);
						if (live.host.env.id !== host.env.id || live.path !== path)
							throw invalid("args", "Board target changed; read again.");
						return {
							ok: false as const,
							reason: "conflict" as const,
							error: "Read the current board before changing it.",
							currentRevision: outcome.current.revision,
							mtimeMs: outcome.current.mtimeMs,
						};
					}
					return { ok: false as const, reason: outcome.reason, error: "Board is busy or missing." };
				},
			};
		},
		{
			admit: ({ session }, p) =>
				constant(
					p?.kind === "worker" && p.session === session
						? allow({})
						: deny("Kanban requires this session’s worker."),
				),
		},
	);
}
