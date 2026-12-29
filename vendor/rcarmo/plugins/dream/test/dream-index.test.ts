import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { it } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/pi-roam/v1";
import type { ModelId } from "@earendil-works/pi-roam/v1/providers";
import { Things } from "@earendil-works/pi-roam/v1/server";
import {
	ids,
	owner,
	TEST_MODEL_PROVIDER,
	TEST_PLACES,
	testHarness,
	testModelProvider,
	testServer,
} from "@earendil-works/pi-roam/v1/testing";
import { CODEMODE_TOOL_NAME, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-roam/v1/worker";
import { stagePlugin } from "../../../scripts/lib/stage-plugin.ts";
import { UsageAdmin } from "../../usage/contract.ts";
import { DEFAULT_DREAM_PROMPT, DreamService } from "../contract.ts";
import { chunkMarkdownDocument, DreamIndexStore, SourceStaleError } from "../index-store.ts";

it("indexes Markdown with exact 1-based line ranges, fails closed on source_stale, skips synthesis on idle runs, and tracks model tokens", async () => {
	const dir = await mkdtemp(join(tmpdir(), "dream-store-"));
	const notesDir = join(dir, "notes");
	const dbPath = join(dir, "index.sqlite");
	let synthCalls = 0;

	const store = new DreamIndexStore(dbPath, notesDir, {
		synthesize: async ({ choice }) => {
			synthCalls += 1;
			return {
				synthesizedMarkdown: `### Synthesized by \`${choice.model}\`\n- Consolidated revision-cited recall check.`,
				spend: {
					providerRef: choice.provider,
					providerKind: "pi.providers.openai",
					providerName: "OpenAI",
					model: choice.model,
					input: 64,
					output: 24,
					cacheRead: 0,
					cacheWrite: 0,
					reasoning: 0,
					total: 88,
					costUSD: 0.0008,
				},
			};
		},
	});

	try {
		assert.equal(store.status().synthesizer.enabled, false);
		assert.equal(store.status().synthesizer.model, null);
		assert.equal(store.status().synthesizer.prompt, DEFAULT_DREAM_PROMPT);
		assert.equal(store.status().synthesizerUsage.totalTokens, 0);

		await writeFile(
			join(notesDir, "architecture.md"),
			[
				"# Architecture Notes",
				"Line two overview of the storage layer.",
				"",
				"## Raft Consensus",
				"Quorum leases prevent split-brain writes during failover.",
				"Heartbeat timeout is 300ms.",
			].join("\n"),
			"utf8",
		);

		const st = store.rebuildIndex();
		assert.equal(st.filesIndexed, 1);
		assert.equal(st.chunksIndexed, 2);

		const hits = store.queryNotes("quorum split-brain");
		assert.equal(hits.length, 1);
		assert.equal(hits[0]!.path, "architecture.md");
		assert.equal(hits[0]!.startLine, 4);
		assert.equal(hits[0]!.endLine, 6);

		const chunk = store.getNoteChunk(hits[0]!.chunkId, hits[0]!.sourceRevision);
		assert.match(chunk.text, /Heartbeat timeout is 300ms/);

		// Mutate underlying Markdown file without rebuilding -> must fail closed with `SourceStaleError` (`source_stale`)!
		await writeFile(join(notesDir, "architecture.md"), "# Mutated\nChanged underneath!\n", "utf8");
		assert.throws(
			() => store.getNoteChunk(hits[0]!.chunkId),
			(err: unknown) => {
				assert.ok(err instanceof SourceStaleError);
				assert.match(err.message, /source_stale/);
				return true;
			},
		);

		// Enable Dream synthesizer; scheduled run with zero signals must skip without calling the model!
		store.setSynthesizer({
			enabled: true,
			model: {
				provider: ids.thing("openai") as never,
				model: "gpt-6.2-sol" as ModelId,
				thinking: "off",
			},
			prompt: "Summarize key architecture decisions.",
		});

		const skipped = await store.runDream({ days: 1, force: false, trigger: "scheduled" });
		assert.equal(skipped.run.status, "skipped_no_activity");
		assert.equal(synthCalls, 0);

		// Record a session signal -> Dream synthesizes with the model, tracks tokens, and rebuilds FTS5!
		const nowMs = Date.parse("2026-12-24T04:00:00Z");
		store.recordSignal("01a29f30-8cb2-73c8-8265-a086e56a06b3", "Verified FTS5 revision-cited recall.", nowMs - 1000);
		const consolidated = await store.runDream({ days: 1, force: false, trigger: "scheduled", nowMs });
		assert.equal(consolidated.run.status, "consolidated");
		assert.equal(consolidated.run.synthesized, true);
		assert.equal(consolidated.run.dreamTokens, 88);
		assert.equal(synthCalls, 1);
		assert.equal(store.status().synthesizerUsage.calls, 1);
		assert.equal(store.status().synthesizerUsage.totalTokens, 88);

		const journalHits = store.queryNotes("revision-cited");
		assert.ok(journalHits.some((h) => h.path === "daily/2026-12-24.md"));
	} finally {
		store.close();
		await rm(dir, { recursive: true, force: true });
	}
});

it("synthesizes Dream consolidations via a selected ModelProvider and tracks spent tokens in rcarmo.usage", async () => {
	const isolated = await mkdtemp(join(tmpdir(), "dream-isolated-"));
	const dreamDir = await stagePlugin(isolated, "dream");
	const usageDir = await stagePlugin(isolated, "usage");

	const server = await testServer({ plugins: [isolated, TEST_MODEL_PROVIDER, TEST_PLACES] }, context);
	try {
		const user = await owner(server, context);
		const pi = await server.host.root(async (ctx) => (await ctx.get(Things, {})).pi({}, ctx), context);
		const fauxProviderId = await testModelProvider(
			server,
			{
				workspace: pi,
				by: user,
				script: ["### Consolidated Memory\n- Synthesized quorum lease notes."],
			},
			context,
		);

		await server.host.root(
			async (ctx) => {
				const svc = await ctx.get(DreamService, {});
				try {
					assert.equal((await svc.status({}, ctx)).synthesizer.enabled, false);
					await svc.configure(
						{
							synthesizer: {
								enabled: true,
								model: {
									provider: fauxProviderId,
									model: "faux-1" as ModelId,
									thinking: "off",
								},
								prompt: "Consolidate into Markdown bullets.",
							},
						},
						ctx,
					);
				} finally {
					svc.release();
				}
			},
			context,
			{ principal: user },
		);

		const harness = await testHarness(server, { plugins: [dreamDir, usageDir, TEST_PLACES] }, context);
		try {
			// A worker can report its own activity, but cannot change owner settings or start maintenance.
			await server.host.root(
				async (ctx) => {
					const svc = await ctx.get(DreamService, {});
					try {
						await assert.rejects(svc.configure({ autoDreamEnabled: false }, ctx), /only the machine owner/);
						await assert.rejects(svc.rebuildIndex({}, ctx), /only the machine owner/);
						await assert.rejects(svc.runDream({ force: true }, ctx), /only the machine owner/);
						await assert.rejects(
							svc.recordSignal({ session: ids.session("another-session"), excerpt: "Out of scope" }, ctx),
							/own session/,
						);
						assert.deepEqual(
							await svc.recordSignal(
								{ session: harness.session, excerpt: "Implemented quorum lease handoff." },
								ctx,
							),
							{ recorded: true },
						);
					} finally {
						svc.release();
					}
				},
				context,
				{ principal: { kind: "worker", session: harness.session } },
			);

			const dreamTokens = await server.host.root(
				async (ctx) => {
					const svc = await ctx.get(DreamService, {});
					try {
						const ran = await svc.runDream({ days: 1, force: true, trigger: "scheduled" }, ctx);
						assert.equal(ran.run.trigger, "manual", "only Scheduler can initiate a scheduled run");
						assert.equal(ran.run.status, "consolidated");
						assert.equal(ran.run.synthesized, true);
						assert.equal(ran.status.synthesizerUsage.calls, 1);
						const tokens = ran.run.dreamTokens;
						assert.ok(tokens !== undefined && tokens > 0);
						return tokens;
					} finally {
						svc.release();
					}
				},
				context,
				{ principal: user },
			);

			// Don't let usage from the subsequent recall turn satisfy Dream's ledger assertion.
			const usageReport = await server.host.root(
				async (ctx) => {
					const usageAdmin = await ctx.get(UsageAdmin, {});
					try {
						return await usageAdmin.queryUsage({ scope: "instance", windowDays: 7 }, ctx);
					} finally {
						usageAdmin.release();
					}
				},
				context,
				{ principal: user },
			);
			const fauxSeries = usageReport.series.find((s) => s.model === "faux-1");
			assert.equal(fauxSeries?.total, dreamTokens, "expected the consolidation's tokens in Usage ledger");

			let toolOutput = "";
			harness.respond([
				() =>
					fauxAssistantMessage(
						fauxToolCall(CODEMODE_TOOL_NAME, {
							code: `
								const queried = await tools.rcarmo__dream__notes__query({ query: "Synthesized quorum" });
								const chunk = await tools.rcarmo__dream__notes__get({
									chunkId: queried.results[0].chunkId,
									expectedRevision: queried.results[0].sourceRevision
								});
								await tools.rcarmo__dream__pane__open({});
								await tools.rcarmo__dream__pane__close({});
								return {
									hits: queried.results.length,
									startLine: chunk.startLine
								};
							`,
						}),
						{ stopReason: "toolUse" },
					),
				(req) => {
					toolOutput = JSON.stringify(req.messages.at(-1));
					return fauxAssistantMessage("Dream recall verified.");
				},
			]);

			const turn = await harness.ask("Run Dream and query notes", context);
			assert.equal(turn.status, "done");
			assert.match(toolOutput, /\\"hits\\":1/);
		} finally {
			await harness.close(context);
		}
	} finally {
		await server.close(context);
		await rm(isolated, { recursive: true, force: true });
	}
});

it("confines notesDir, filters stale query hits, coalesces concurrent runs, and caps rebuild input", async () => {
	const dir = await mkdtemp(join(tmpdir(), "dream-guard-"));
	const notesDir = join(dir, "notes");
	let synthCalls = 0;
	const store = new DreamIndexStore(join(dir, "index.sqlite"), notesDir, {
		notesRoot: dir,
		synthesize: async () => {
			synthCalls += 1;
			await new Promise((r) => setTimeout(r, 30));
			return { synthesizedMarkdown: "- Guarded consolidation.", spend: null };
		},
	});
	try {
		assert.throws(() => store.configure({ notesDir: "/etc" }), /must stay inside/);
		assert.throws(() => store.configure({ notesDir: join(dir, "..", "escape") }), /must stay inside/);

		await writeFile(join(notesDir, "a.md"), "# A\nQuorum alpha notes.\n", "utf8");
		await writeFile(join(notesDir, "b.md"), "# B\nQuorum beta notes.\n", "utf8");
		await writeFile(join(notesDir, "big.md"), `# Big\n${"x".repeat(3 * 1024 * 1024)}\n`, "utf8");
		const st = store.rebuildIndex();
		assert.equal(st.filesIndexed, 2, "oversized file skipped, not fatal");

		// One stale file must not fail the whole query.
		await writeFile(join(notesDir, "a.md"), "# A\nChanged underneath.\n", "utf8");
		const hits = store.queryNotes("quorum");
		assert.deepEqual(
			hits.map((h) => h.path),
			["b.md"],
		);

		store.setSynthesizer({
			enabled: true,
			model: { provider: ids.thing("openai") as never, model: "gpt-6.2-sol" as ModelId, thinking: "off" },
			prompt: "Summarize.",
		});
		store.recordSignal("sess-1", "Guarded signal.", Date.now() + 86_400_000);
		const [r1, r2] = await Promise.all([
			store.runDream({ days: 1, force: true, trigger: "manual" }),
			store.runDream({ days: 1, force: true, trigger: "manual" }),
		]);
		assert.equal(r1.run.runId, r2.run.runId, "concurrent runs coalesce");
		assert.equal(synthCalls, 1);
	} finally {
		store.close();
		await rm(dir, { recursive: true, force: true });
	}
});

it("pauses legacy storage without moving notes and resumes only after confirmation", async () => {
	const dir = await mkdtemp(join(tmpdir(), "dream-migration-"));
	try {
		const legacy = join(dir, "old-notes");
		const managed = join(dir, "dream");
		const notes = join(managed, "notes");
		const db = join(managed, "index.sqlite");
		await mkdir(legacy);
		const old = join(legacy, "keeper.md");
		await writeFile(old, "# Saved journal\nPrivate project notes.\n");
		new DreamIndexStore(db, notes, { notesRoot: managed }).close();
		const seed = new DatabaseSync(db);
		seed.prepare("UPDATE dream_config SET value = ? WHERE key = 'notes_dir'").run(legacy);
		seed.close();
		for (const confirm of [false, true]) {
			const store = new DreamIndexStore(db, notes, { notesRoot: managed });
			try {
				assert.equal(store.status().storageNeedsReview, true);
				assert.equal(store.status().notesDir, notes);
				assert.deepEqual(store.queryNotes("Private project"), []);
				await assert.rejects(store.runDream({ force: true }), /Confirm a managed notes directory/);
				if (confirm) {
					assert.equal(store.configure({ notesDir: notes }).storageNeedsReview, undefined);
					assert.equal((await store.runDream({ force: true })).run.status, "consolidated");
				}
			} finally {
				store.close();
			}
		}
		assert.equal(await readFile(old, "utf8"), "# Saved journal\nPrivate project notes.\n");
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

it("skips linked notes instead of indexing them and budgets failed synthesis attempts", async () => {
	const dir = await mkdtemp(join(tmpdir(), "dream-budgets-"));
	const notes = join(dir, "notes");
	let syntheses = 0;
	const store = new DreamIndexStore(join(dir, "index.sqlite"), notes, {
		synthesize: async () => {
			syntheses += 1;
			throw new Error("Synthetic provider failure");
		},
	});
	try {
		await writeFile(join(dir, "synthetic.md"), "# Stand-in file\nFixture text.\n");
		await symlink(join(dir, "synthetic.md"), join(notes, "link.md"));
		assert.equal(store.rebuildIndex().filesIndexed, 0);
		store.setSynthesizer({
			enabled: true,
			model: { provider: ids.thing("fixture") as never, model: "faux-1" as ModelId, thinking: "off" },
			prompt: "Summarize.",
		});
		const nowMs = Date.now();
		store.recordSignal("fixture", "Activity.", nowMs - 1000);
		for (let i = 0; i < 12; i++)
			await assert.rejects(store.runDream({ days: 2, force: true, nowMs }), /Synthetic provider failure/);
		await assert.rejects(store.runDream({ days: 2, force: true, nowMs }), /cap reached/);
		assert.equal(syntheses, 12);
	} finally {
		store.close();
		await rm(dir, { recursive: true, force: true });
	}
});

it("uses a valid saved directory without opening the default, and lets the owner recover a paused default", async () => {
	const dir = await mkdtemp(join(tmpdir(), "dream-default-"));
	const notes = join(dir, "notes");
	const db = join(dir, "index.sqlite");
	try {
		await writeFile(notes, "The default path is unavailable.");
		const paused = new DreamIndexStore(db, notes, { notesRoot: dir });
		const active = join(dir, "owner-confirmed");
		try {
			assert.equal(paused.status().storageNeedsReview, true);
			assert.equal(paused.configure({ notesDir: active }).storageNeedsReview, undefined);
		} finally {
			paused.close();
		}
		const restarted = new DreamIndexStore(db, notes, { notesRoot: dir });
		try {
			assert.equal(restarted.notesDir, active);
		} finally {
			restarted.close();
		}
		assert.equal(await readFile(notes, "utf8"), "The default path is unavailable.");
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

it(
	"indexes paths exactly as stored by the filesystem and limits chunking at emission",
	{ skip: process.platform === "win32" },
	async () => {
		const dir = await mkdtemp(join(tmpdir(), "dream-names-"));
		const notes = join(dir, "notes");
		const store = new DreamIndexStore(join(dir, "index.sqlite"), notes);
		try {
			const subdir = join(notes, "space ");
			await mkdir(subdir);
			const name = "literal\\name.md";
			await writeFile(join(subdir, name), "# Stand-in\nA literal path.\n");
			assert.equal(store.rebuildIndex().filesIndexed, 1);
			const [hit] = store.queryNotes("literal path");
			assert.equal(hit?.path, `space /${name}`);
			assert.equal(hit && store.getNoteChunk(hit.chunkId).text, "# Stand-in\nA literal path.");
			const body = `# First\nvalue\n${"# Later\nsuppressed\n".repeat(5000)}`;
			assert.deepEqual(
				chunkMarkdownDocument("test.md", body, 1).map(({ text, endLine }) => [text, endLine]),
				[["# First\nvalue", 2]],
			);
			assert.deepEqual(chunkMarkdownDocument("test.md", body, 0), []);
		} finally {
			store.close();
			await rm(dir, { recursive: true, force: true });
		}
	},
);

it("validates managed storage before opening the index database", async () => {
	const dir = await mkdtemp(join(tmpdir(), "dream-root-"));
	try {
		const real = join(dir, "existing");
		const blocked = join(dir, "managed");
		await mkdir(real);
		await symlink(real, blocked, "dir");
		assert.throws(
			() => new DreamIndexStore(join(blocked, "index.sqlite"), join(blocked, "notes"), { notesRoot: blocked }),
			/must not traverse symlinks/,
		);
		await assert.rejects(readFile(join(real, "index.sqlite")), { code: "ENOENT" });
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
