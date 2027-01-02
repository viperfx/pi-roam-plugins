import assert from "node:assert/strict";
import { mkdir, readFile, symlink, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { it } from "node:test";
import { BACKGROUND_CONTEXT as ctx, type FolderPath, idOf, PI_WORKSPACE, ThingsList } from "@earendil-works/pi-roam/v1";
import { Machine } from "@earendil-works/pi-roam/v1/environments";
import {
	builtInPlugin,
	ids,
	owner,
	person,
	TEST_MODEL_PROVIDER,
	TEST_PLACES,
	testHarness,
	testServer,
} from "@earendil-works/pi-roam/v1/testing";
import { CODEMODE_TOOL_NAME, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-roam/v1/worker";
import { encodeMindmapShowSpot, MindmapService } from "../contract.ts";
import { mindmapPaneKey, mindmapPaneRoute } from "../contract.web.ts";
import { stageMindmap } from "./stage.ts";

const sampleYaml = await readFile(new URL("fixtures/getting-started.mindmap.yaml", import.meta.url), "utf8");

it("normalizes UI spots and Shows.showPart strings to one canonical per-(machine, path) route piece", () => {
	const machine = ids.thing("dev-host", Machine);
	const spot = { machine, path: "/workspace/maps/architecture.mindmap.yaml" };
	const fromObject = mindmapPaneRoute.format(spot);
	const fromShowString = mindmapPaneRoute.format(encodeMindmapShowSpot(spot) as unknown as typeof spot);
	assert.deepEqual(fromShowString, fromObject);
	assert.deepEqual(mindmapPaneRoute.parse(fromObject)?.value, spot);
	assert.deepEqual(mindmapPaneRoute.parse([encodeMindmapShowSpot(spot)])?.value, spot);
	assert.equal(mindmapPaneKey(spot), `${machine}:/workspace/maps/architecture.mindmap.yaml`);
	assert.deepEqual(mindmapPaneRoute.parse([]), { value: undefined, inner: [] });
});

it("enforces RBAC, suffix canonicalization, BOM/byte safety, optimistic conflict checks, path queries, and Code Mode pane controls", async (test) => {
	const { root, close } = await stageMindmap();
	test.after(close);

	const server = await testServer({ plugins: [root, TEST_MODEL_PROVIDER, TEST_PLACES] }, ctx);
	try {
		const admin = await server.client(await owner(server, ctx), ctx);
		const machine = await admin.root(async (call) => {
			const ref = await call.get(ThingsList, { workspace: PI_WORKSPACE, kind: Machine.name, from: "" });
			const list = await ref.list.watch(call);
			try {
				const found = list.value.rows.map((row) => idOf(Machine, row)).find(Boolean);
				assert.ok(found);
				return found;
			} finally {
				await list.stop();
			}
		}, ctx);

		const folder = join(server.home, "maps");
		await mkdir(folder, { recursive: true });

		const yamlPath = join(folder, "getting-started.mindmap.yaml");
		const ymlBomPath = join(folder, "roadmap.mindmap.yml");
		const plainYamlPath = join(folder, "docker-compose.yaml");
		const malformedPath = join(folder, "broken.mindmap.yaml");
		const danglingPath = join(folder, "dangling.mindmap.yaml");
		const symlinkToPlain = join(folder, "sneaky.mindmap.yaml");
		const outsideMap = join(server.home, "outside.mindmap.yaml");
		const escapedLink = join(folder, "escaped.mindmap.yaml");
		const longDir = join(folder, "deep", "nested".repeat(32));
		await mkdir(longDir, { recursive: true });
		const longMapPath = join(longDir, "over-two-hundred-chars.mindmap.yaml");

		const bomInitial = `\uFEFFversion: 1\r\nlayout: vertical-tree\r\nroot:\r\n  id: root\r\n  text: Q1 Plan\r\n  children:\r\n    - id: m1\r\n      text: Milestone 1\r\n`;
		const plainYamlContent = "services:\n  api:\n    image: node:22\n";
		const malformedContent = "title: Unclosed\nchildren:\n  - [oops\n";
		const danglingContent = "version: 1\nroot:\n  id: root\n  text: Root\nlinks:\n  - from: root\n    to: missing\n";

		await Promise.all([
			writeFile(yamlPath, sampleYaml),
			writeFile(ymlBomPath, bomInitial),
			writeFile(plainYamlPath, plainYamlContent),
			writeFile(malformedPath, malformedContent),
			writeFile(danglingPath, danglingContent),
			writeFile(outsideMap, sampleYaml),
			writeFile(longMapPath, sampleYaml),
			symlink(plainYamlPath, symlinkToPlain),
			symlink(outsideMap, escapedLink),
		]);

		const harness = await testHarness(
			server,
			{
				plugins: [root, TEST_PLACES, builtInPlugin("environments")],
				settings: "agent thing",
				location: { machine, folder: folder as FolderPath },
			},
			ctx,
		);

		try {
			const workspace = harness.workspace;
			const reader = await server.client(
				await person(server, { name: "Reader", in: [workspace], role: "viewer" }, ctx),
				ctx,
			);
			const outsider = await server.client(await person(server, { name: "Outsider" }, ctx), ctx);

			await admin.root(async (call) => {
				const svc = await call.get(MindmapService, {});

				// Search returns mindmap suffixes and directories, excluding plain YAML
				const searchRes = await svc.findFiles({ workspace, machine, folder, query: "" }, call);
				assert.ok(searchRes.items.some((item) => item.path.endsWith("getting-started.mindmap.yaml")));
				assert.ok(searchRes.items.some((item) => item.path.endsWith("roadmap.mindmap.yml")));
				assert.equal(
					searchRes.items.some((item) => item.path.endsWith("docker-compose.yaml")),
					false,
				);

				for (const query of [`${folder}/road`, `~/${folder.slice(server.home.length + 1)}/road`]) {
					const matching = await svc.findFiles({ workspace, machine, folder: "/unrelated", query }, call);
					assert.equal(matching.rootFolder, folder);
					assert.ok(matching.items.some((item) => item.path.endsWith("roadmap.mindmap.yml")));
					assert.ok(!matching.items.some((item) => item.path.endsWith("getting-started.mindmap.yaml")));
				}

				const homeStep = await svc.findFiles(
					{ workspace, machine, query: `~/${folder.slice(server.home.length + 1)}/` },
					call,
				);
				assert.equal(homeStep.rootFolder, folder);
				assert.ok(homeStep.items.some(({ path }) => path.endsWith("roadmap.mindmap.yml")));

				// The Mindmap picker checks the full requested and resolved suffixes, not just the final extension.
				for (const [name, kind] of [
					["Plan.MINDMAP.YAML", "mindmap"],
					["preview.MyAmL", "mindmap"],
					[".myaml", "other-file"],
					["Plan.MindMap.YmL", "mindmap"],
					["settings.YML", "other-file"],
					["plain.YAML", "other-file"],
					["map.mindmap.yaml.bak", "other-file"],
				] as const) {
					const path = join(folder, name);
					await writeFile(path, sampleYaml);
					const resolved = await svc.resolveTarget({ workspace, machine, folder, path: name }, call);
					assert.equal(resolved.kind, kind);
					assert.equal(resolved.resolvedPath, path);
				}
				const shortAlias = join(folder, "mirror.myaml");
				await symlink(yamlPath, shortAlias);
				await assert.rejects(
					svc.readFile({ workspace, machine, path: shortAlias, expectedCanonicalPath: shortAlias }, call),
					/refusing to retarget/,
				);
				const alias = join(folder, "ordinary.yml");
				await symlink(yamlPath, alias);
				assert.equal((await svc.resolveTarget({ workspace, machine, path: alias }, call)).kind, "other-file");

				// Plain YAML resolves to "other-file" and refuses readFile / saveFile
				const plainResolved = await svc.resolveTarget(
					{ workspace, machine, folder, path: "docker-compose.yaml" },
					call,
				);
				assert.equal(plainResolved.kind, "other-file");
				await assert.rejects(
					svc.readFile({ workspace, machine, folder, path: plainYamlPath }, call),
					/only \.mindmap\.yaml, \.mindmap\.yml and \.myaml/,
				);

				// Symlink changing suffix from .mindmap.yaml -> plain .yaml is caught!
				const sneakyResolved = await svc.resolveTarget({ workspace, machine, folder, path: symlinkToPlain }, call);
				assert.equal(sneakyResolved.kind, "other-file");
				await assert.rejects(
					svc.readFile({ workspace, machine, folder, path: symlinkToPlain }, call),
					/symbolic link to a non-mindmap file/,
				);

				// Malformed and inconsistent-reference files return diagnostics without modifying source bytes
				const brokenSnap = await svc.readFile({ workspace, machine, path: malformedPath }, call);
				assert.equal(brokenSnap.valid, false);
				assert.ok(brokenSnap.diagnostics.length >= 1);
				assert.equal(brokenSnap.content, malformedContent);

				const danglingSnap = await svc.readFile({ workspace, machine, path: danglingPath }, call);
				assert.equal(danglingSnap.valid, false);
				assert.ok(danglingSnap.diagnostics.some((d) => d.message.includes("missing")));

				// Even with valid outgoing YAML and a matching expectedRevision, saveFile must refuse to overwrite
				// malformed or unsupported/commented YAML currently on disk!
				await assert.rejects(
					svc.saveFile(
						{
							workspace,
							machine,
							path: malformedPath,
							content: sampleYaml,
							expectedRevision: brokenSnap.revision,
						},
						call,
					),
					/Refusing to overwrite malformed or unsupported mind map YAML on disk/,
				);

				await assert.rejects(
					svc.saveFile(
						{
							workspace,
							machine,
							path: malformedPath,
							content: malformedContent,
							expectedRevision: brokenSnap.revision,
						},
						call,
					),
					/Refusing to save invalid mind map YAML/,
				);
				assert.equal(await readFile(malformedPath, "utf8"), malformedContent);
				assert.equal(await readFile(danglingPath, "utf8"), danglingContent);
				assert.equal(await readFile(plainYamlPath, "utf8"), plainYamlContent);

				// Valid .mindmap.yml with UTF-8 BOM + CRLF round-trips and detects stale external edits
				const bomSnap = await svc.readFile({ workspace, machine, path: ymlBomPath }, call);
				assert.equal(bomSnap.valid, true);
				assert.equal(bomSnap.writable, true);
				assert.equal(bomSnap.content.startsWith("\uFEFF"), true);

				const updatedBom = bomInitial.replace("Milestone 1", "Milestone 1 — Shipped");
				const saved = await svc.saveFile(
					{
						workspace,
						machine,
						path: ymlBomPath,
						content: updatedBom,
						expectedRevision: bomSnap.revision,
					},
					call,
				);
				assert.equal(saved.ok, true);
				if (!saved.ok) return;
				assert.equal(await readFile(ymlBomPath, "utf8"), updatedBom);

				// Stale save with old revision returns conflict with remoteContent and leaves disk bytes unchanged
				const staleAttempt = await svc.saveFile(
					{
						workspace,
						machine,
						path: ymlBomPath,
						content: bomInitial,
						expectedRevision: bomSnap.revision,
					},
					call,
				);
				assert.equal(staleAttempt.ok, false);
				if (!staleAttempt.ok) {
					assert.equal(staleAttempt.reason, "stale");
					assert.equal(staleAttempt.remoteContent, updatedBom);
					assert.equal(staleAttempt.remoteRevision, saved.revision);
					assert.equal(staleAttempt.remoteValid, true);
				}
				assert.equal(await readFile(ymlBomPath, "utf8"), updatedBom);

				// Formatting alone does not invalidate a conflict target. The original revision still matters.
				const prettyPath = join(folder, "pretty.mindmap.yaml");
				const prettySpot = { workspace, machine, path: prettyPath };
				await writeFile(prettyPath, sampleYaml);
				const prior = await svc.readFile(prettySpot, call);
				const pretty = "{title:   'Map', children: [ {text: Leaf} ]}\n\n";
				await writeFile(prettyPath, pretty);
				const remote = await svc.readFile(prettySpot, call);
				assert.equal(remote.writable, true);
				const replace = {
					...prettySpot,
					content: "title: Map\nchildren:\n  - text: Edited\n",
					expectedRevision: prior.revision,
				};
				const conflict = await svc.saveFile(replace, call);
				assert.ok(!conflict.ok && conflict.remoteValid && conflict.remoteRevision === remote.revision);
				assert.equal(await readFile(prettyPath, "utf8"), pretty);
				assert.ok((await svc.saveFile({ ...replace, expectedRevision: remote.revision }, call)).ok);
				assert.equal(await readFile(prettyPath, "utf8"), replace.content);

				// External write corrupting a valid file (both syntax error and lossy comment) produces remoteValid: false on stale save and refuses overwrite with remoteRevision
				for (const externalInvalid of [
					"title: [broken-syntax\n",
					"# comment added externally\ntitle: External\n",
					"title: External\nmetadata: Important\n",
					"title: &name External\nchildren: [{title: *name}]\n",
					"title: External\nposition: {x: 1.0000000000000000001, y: 0}\n",
				]) {
					const corruptiblePath = join(folder, "corrupted-later.mindmap.yaml");
					await writeFile(corruptiblePath, sampleYaml);
					const cleanSnap = await svc.readFile({ workspace, machine, path: corruptiblePath }, call);
					await writeFile(corruptiblePath, externalInvalid);
					const staleMalformed = await svc.saveFile(
						{
							workspace,
							machine,
							path: corruptiblePath,
							content: sampleYaml,
							expectedRevision: cleanSnap.revision,
						},
						call,
					);
					assert.equal(staleMalformed.ok, false);
					if (!staleMalformed.ok) {
						assert.equal(staleMalformed.reason, "stale");
						assert.equal(staleMalformed.remoteValid, false);
						await assert.rejects(
							svc.saveFile(
								{
									workspace,
									machine,
									path: corruptiblePath,
									content: sampleYaml,
									expectedRevision: staleMalformed.remoteRevision!,
								},
								call,
							),
							/Refusing to overwrite malformed or unsupported mind map YAML on disk/,
						);
					}
					assert.equal(await readFile(corruptiblePath, "utf8"), externalInvalid);
				}

				// Missing file on save returns reason: "missing" without recreating the deleted file
				const tempPath = join(folder, "ephemeral.mindmap.yaml");
				await writeFile(tempPath, sampleYaml);
				const tempSnap = await svc.readFile({ workspace, machine, path: tempPath }, call);
				await unlink(tempPath);
				const missingSave = await svc.saveFile(
					{
						workspace,
						machine,
						path: tempPath,
						content: sampleYaml,
						expectedRevision: tempSnap.revision,
					},
					call,
				);
				assert.equal(missingSave.ok, false);
				if (!missingSave.ok) {
					assert.equal(missingSave.reason, "missing");
				}
				await assert.rejects(readFile(tempPath, "utf8"), /ENOENT/);

				// Canonical target pinning: externally replacing canonical `A.mindmap.yaml` with an in-workspace
				// symlink to `B.mindmap.yaml` must refuse stale save, direct/overwrite save with B's revision,
				// AND pinned reload — leaving `B.mindmap.yaml` completely untouched!
				const pathA = join(folder, "target-a.mindmap.yaml");
				const pathB = join(folder, "target-b.mindmap.yaml");
				const yamlA = "version: 1\nroot:\n  id: root\n  text: Map A Original\n";
				const yamlB = "version: 1\nroot:\n  id: root\n  text: Map B Protected\n";
				await writeFile(pathA, yamlA);
				await writeFile(pathB, yamlB);

				const snapA = await svc.readFile({ workspace, machine, path: pathA, expectedCanonicalPath: pathA }, call);
				const snapB = await svc.readFile({ workspace, machine, path: pathB, expectedCanonicalPath: pathB }, call);

				// External attacker/process replaces A with a symlink pointing to B!
				await unlink(pathA);
				await symlink(pathB, pathA);

				// 1. Stale save on A must reject before returning B's revision/content as `remoteValid: true`
				await assert.rejects(
					svc.saveFile(
						{
							workspace,
							machine,
							path: pathA,
							content: "version: 1\nroot:\n  id: root\n  text: Draft from A\n",
							expectedRevision: snapA.revision,
							expectedCanonicalPath: pathA,
						},
						call,
					),
					/symbolic link or path replacement/,
				);

				// 2. Direct / overwrite save on A even when supplying B's exact revision (and even without optional expectedCanonicalPath) must reject!
				await assert.rejects(
					svc.saveFile(
						{
							workspace,
							machine,
							path: pathA,
							content: "version: 1\nroot:\n  id: root\n  text: Overwrite attempt from A\n",
							expectedRevision: snapB.revision,
						},
						call,
					),
					/symbolic link or path replacement/,
				);

				// 3. Pinned reload and restored-route resolveTarget on A must reject instead of silently retargeting tab A onto B!
				await assert.rejects(
					svc.resolveTarget({ workspace, machine, path: pathA, expectedCanonicalPath: pathA }, call),
					/symbolic link or path replacement/,
				);
				await assert.rejects(
					svc.readFile({ workspace, machine, path: pathA, expectedCanonicalPath: pathA }, call),
					/symbolic link or path replacement/,
				);

				assert.equal(await readFile(pathB, "utf8"), yamlB);
			}, ctx);

			// Read-only viewer can read within place folders (writable: false), cannot save, and cannot escape folders
			await reader.root(async (call) => {
				const svc = await call.get(MindmapService, {});
				const roSnap = await svc.readFile({ workspace, machine, path: yamlPath }, call);
				assert.equal(roSnap.writable, false);
				assert.equal(roSnap.valid, true);

				await assert.rejects(
					svc.saveFile(
						{
							workspace,
							machine,
							path: yamlPath,
							content: sampleYaml,
							expectedRevision: roSnap.revision,
						},
						call,
					),
					/requires Use/,
				);
				await assert.rejects(
					svc.readFile({ workspace, machine, path: outsideMap }, call),
					/outside this place's folders/,
				);
				await assert.rejects(
					svc.readFile({ workspace, machine, path: escapedLink }, call),
					/outside this place's folders/,
				);
				// Missing and existing paths outside authorized folders must produce identical denials without leaking existence
				const missingOutside = join(server.home, "nonexistent-secret.mindmap.yaml");
				let existingErr = "";
				let missingErr = "";
				try {
					await svc.resolveTarget({ workspace, machine, path: outsideMap }, call);
				} catch (err) {
					existingErr = err instanceof Error ? err.message : String(err);
				}
				try {
					await svc.resolveTarget({ workspace, machine, path: missingOutside }, call);
				} catch (err) {
					missingErr = err instanceof Error ? err.message : String(err);
				}
				assert.match(existingErr, /outside this place's folders/);
				assert.equal(missingErr.replace(missingOutside, "<path>"), existingErr.replace(outsideMap, "<path>"));
			}, ctx);
			assert.equal(await readFile(yamlPath, "utf8"), sampleYaml);

			// Principal outside workspace is denied
			await outsider.root(async (call) => {
				const svc = await call.get(MindmapService, {});
				await assert.rejects(svc.readFile({ workspace, machine, path: yamlPath }, call), /machine|access/i);
			}, ctx);

			// Exercise Code Mode worker tools: pane__open, pane__close, and verify no write tools exist
			harness.respond([
				() =>
					fauxAssistantMessage(
						fauxToolCall(CODEMODE_TOOL_NAME, {
							code: `
								const docs = await api("rcarmo__mindmap");
								const openedPicker = await tools.rcarmo__mindmap__pane__open({});
								const opened = await tools.rcarmo__mindmap__pane__open({ path: "getting-started.mindmap.yaml" });
								const openedYml = await tools.rcarmo__mindmap__pane__open({ path: "roadmap.mindmap.yml" });
								const openedLong = await tools.rcarmo__mindmap__pane__open({ path: ${JSON.stringify(longMapPath)} });
								let plainRefused = false;
								try {
									await tools.rcarmo__mindmap__pane__open({ path: "docker-compose.yaml" });
								} catch (err) {
									plainRefused = String(err).includes(".mindmap.yaml");
								}
								let sneakyRefused = false;
								try {
									await tools.rcarmo__mindmap__pane__open({ path: "sneaky.mindmap.yaml" });
								} catch (err) {
									sneakyRefused = String(err).includes("non-mindmap");
								}
								const closed = await tools.rcarmo__mindmap__pane__close({ path: "getting-started.mindmap.yaml" });
								return { docs, openedPicker, opened, openedYml, openedLong, plainRefused, sneakyRefused, closed };
							`,
						}),
						{ stopReason: "toolUse" },
					),
				() => fauxAssistantMessage("Mindmap pane tools verified."),
			]);

			assert.equal((await harness.ask("Test mindmap pane tools", ctx)).status, "done");
			const toolOutput = harness.results().at(-1);
			assert.ok(toolOutput && !toolOutput.isError, toolOutput?.text);
			const brace = toolOutput.text.indexOf("{");
			assert.ok(brace >= 0, toolOutput.text);
			const parsedOut = JSON.parse(toolOutput.text.slice(brace)) as {
				docs: string;
				openedPicker: { opened: boolean; machine?: string; path?: string };
				opened: { opened: boolean; path: string; pickerFallback?: boolean };
				openedYml: { opened: boolean; path: string };
				openedLong: { opened: boolean; path: string; pickerFallback?: boolean };
				plainRefused: boolean;
				sneakyRefused: boolean;
				closed: { requested: boolean };
			};
			assert.equal(parsedOut.openedPicker.opened, true);
			assert.equal(parsedOut.openedPicker.path, undefined);
			assert.equal(parsedOut.opened.opened, true);
			assert.equal(parsedOut.opened.pickerFallback, undefined);
			assert.equal(parsedOut.openedYml.opened, true);
			assert.equal(parsedOut.openedLong.opened, true);
			assert.equal(parsedOut.openedLong.pickerFallback, true);
			assert.equal(parsedOut.plainRefused, true);
			assert.equal(parsedOut.sneakyRefused, true);
			assert.deepEqual(parsedOut.closed, { requested: true });
			assert.equal(parsedOut.docs.includes("write"), false);
			assert.deepEqual(server.errors, []);
		} finally {
			await harness.close(ctx);
		}
	} finally {
		await server.close(ctx);
	}
});
