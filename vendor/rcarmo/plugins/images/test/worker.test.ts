import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { fileURLToPath } from "node:url";
import {
	BACKGROUND_CONTEXT as context,
	type FolderPath,
	idOf,
	PI_WORKSPACE,
	ThingsList,
} from "@earendil-works/pi-roam/v1";
import { Machine } from "@earendil-works/pi-roam/v1/environments";
import {
	builtInPlugin,
	owner,
	TEST_MODEL_PROVIDER,
	TEST_PLACES,
	testHarness,
	testServer,
} from "@earendil-works/pi-roam/v1/testing";
import {
	CODEMODE_TOOL_NAME,
	fauxAssistantMessage,
	fauxToolCall,
	NodeExecutionEnv,
} from "@earendil-works/pi-roam/v1/worker";
import { PNG } from "pngjs";
import { stagePlugin } from "../../../scripts/lib/stage-plugin.ts";
import { MAX_FONT } from "../codec/font-types.ts";
import { processImage } from "../process.ts";
import { codecRunner } from "../run-codec.ts";
import { relativeNames, SessionFiles } from "../session-files.ts";

const dir = fileURLToPath(new URL("../", import.meta.url));
const image = new PNG({ width: 12, height: 8 });
image.data.fill(255);
const original = PNG.sync.write(image);

it("uses the conversation working folder and refuses existing, symlinked and stale output", async (test) => {
	const root = await mkdtemp(join(tmpdir(), "images-files-"));
	test.after(() => rm(root, { recursive: true, force: true }));
	const inside = join(root, "inside");
	await mkdir(inside);
	await writeFile(join(inside, "source.png"), original);
	await symlink(inside, join(inside, "alias"));
	await symlink(join(inside, "source.png"), join(inside, "alias.png"));
	const env = new NodeExecutionEnv({ cwd: inside });
	let current = true;
	const files = await SessionFiles.open(env, context, async () => {
		if (!current) throw Error("Session moved");
	});
	const run = codecRunner(dir);
	const result = await processImage(
		{ action: "resize", input: "source.png", output: "new/tiny.png", width: 6 },
		files,
		run,
	);
	assert.equal(result.kind, "image");
	assert.equal(PNG.sync.read(await readFile(join(inside, "new", "tiny.png"))).width, 6);
	assert.deepEqual(await readFile(join(inside, "source.png")), original);
	await assert.rejects(
		processImage({ action: "resize", input: "source.png", output: "new/tiny.png", width: 5 }, files, run),
		/Output exists/,
	);
	await assert.rejects(
		processImage({ action: "resize", input: "source.png", output: "alias/tiny.png", width: 5 }, files, run),
		/ancestor|symbolic/,
	);
	await assert.rejects(processImage({ action: "info", input: "alias.png" }, files, run), /symbolic/);
	await assert.rejects(processImage({ action: "info", input: "alias/source.png" }, files, run), /symbolic/);
	await processImage(
		{ action: "resize", input: "source.png", output: "source.png", width: 4, overwrite: true },
		files,
		run,
	);
	assert.equal(PNG.sync.read(await readFile(join(inside, "source.png"))).width, 4);
	await assert.rejects(
		processImage({ action: "convert", input: "source.png", output: "stale.png" }, files, async (...args) => {
			const answer = await run(...args);
			current = false;
			return answer;
		}),
		/Session moved/,
	);
	assert.equal((await readdir(inside)).includes("stale.png"), false);
	assert.equal(
		(await readdir(inside)).some((name) => name.startsWith(".pi-images-")),
		false,
	);
	for (const bad of ["../foo", "a/../foo", "/etc/foo", "C:\\foo", "\\\\server\\file", "~/foo", "a:stream", "CON.jpg"])
		assert.throws(() => relativeNames(bad));
});

it("bounds workspace fonts before transfer and never sends font paths", async (test) => {
	const root = await mkdtemp(join(tmpdir(), "images-font-files-"));
	test.after(() => rm(root, { recursive: true, force: true }));
	const png = new PNG({ width: 100, height: 56 });
	png.data.fill(255);
	const asset = await readFile(new URL("./fixtures/fonts/workspace-sans.ttf", import.meta.url));
	await writeFile(join(root, "input.png"), PNG.sync.write(png));
	await writeFile(join(root, "private-font-name.ttf"), asset);
	await writeFile(join(root, "oversize.ttf"), asset);
	await truncate(join(root, "oversize.ttf"), MAX_FONT + 1);
	await symlink("private-font-name.ttf", join(root, "alias.ttf"));
	const env = new NodeExecutionEnv({ cwd: root });
	let current = true;
	const files = await SessionFiles.open(env, context, async () => {
		if (!current) throw Error("Session moved");
	});
	const input = {
		action: "text" as const,
		input: "input.png",
		text: "HH",
		text_size: 12,
		text_color: "#151515",
		text_font_id: "brand",
		output: "label.png",
	};
	const invoke = codecRunner(dir);
	const refusal = () => {
		throw Error("unexpected codec transfer");
	};
	for (const [path, message] of [
		["../private-font-name.ttf", /workspace-relative/],
		["missing.ttf", /symbolic link|regular workspace font/],
		["alias.ttf", /symbolic link/],
		["oversize.ttf", /byte budget/],
	] as const) {
		await assert.rejects(processImage({ ...input, fonts: [{ id: "brand", path }] }, files, refusal), message);
	}
	await assert.rejects(
		processImage({ ...input, fonts: [{ id: "other", path: "private-font-name.ttf" }] }, files, refusal),
		/fontId is not declared/,
	);
	await assert.rejects(
		processImage(
			{ ...input, text_family: "inter", fonts: [{ id: "brand", path: "private-font-name.ttf" }] },
			files,
			refusal,
		),
		/fontId alone/,
	);
	const payload = { ...input, fonts: [{ id: "brand", path: "private-font-name.ttf" }] };
	assert.equal(
		(
			await processImage(payload, files, async (job, bytes, overlay, signal, fonts) => {
				assert.equal(JSON.stringify(job).includes("private-font-name"), false);
				assert.deepEqual(job.fonts, [{ id: "brand", kind: "ttf", length: asset.length }]);
				assert.deepEqual(fonts, [asset]);
				return invoke(job, bytes, overlay, signal, fonts);
			})
		).kind,
		"image",
	);
	const old = files.read.bind(files);
	files.read = async (path, limit, kind) => {
		const data = await old(path, limit, kind);
		if (kind === "font") current = false;
		return data;
	};
	await assert.rejects(processImage({ ...payload, output: "stale-font.png" }, files, refusal), /Session moved/);
	assert.equal((await readdir(root)).includes("stale-font.png"), false);
});

it("discovers and invokes Images tools through actual staged Code Mode", { timeout: 90_000 }, async (test) => {
	const isolated = await mkdtemp(join(tmpdir(), "images-stage-"));
	test.after(() => rm(isolated, { recursive: true, force: true }));
	await stagePlugin(isolated, "images", [
		"@imagemagick/magick-wasm",
		"@resvg/resvg-wasm",
		"pngjs",
		"saxes",
		"xmlchars",
	]);
	const server = await testServer({ plugins: [isolated, TEST_MODEL_PROVIDER, TEST_PLACES] }, context);
	try {
		const admin = await server.client(await owner(server, context), context);
		const machine = await admin.root(async (call) => {
			const ref = await call.get(ThingsList, { workspace: PI_WORKSPACE, kind: Machine.name, from: "" });
			const list = await ref.list.watch(call);
			try {
				const machine = list.value.rows.map((row) => idOf(Machine, row)).find(Boolean);
				assert.ok(machine);
				return machine;
			} finally {
				await list.stop();
			}
		}, context);
		const folder = join(server.home, "images-work");
		await mkdir(folder);
		const harness = await testHarness(
			server,
			{
				plugins: [isolated, TEST_PLACES, builtInPlugin("environments")],
				settings: "agent thing",
				location: { machine, folder: folder as FolderPath },
			},
			context,
		);
		try {
			await writeFile(join(folder, "shape.png"), original);
			await writeFile(
				join(folder, "workspace.otf"),
				await readFile(new URL("./fixtures/fonts/workspace-cff.otf", import.meta.url)),
			);
			let result = "";
			harness.respond([
				fauxAssistantMessage(
					fauxToolCall(CODEMODE_TOOL_NAME, {
						code: `
					const help = await tools.rcarmo__images__tools__help({operation:"resize"});
					const inspected=await tools.rcarmo__images__tools__process({action:"info",input:"shape.png"});
					const resized=await tools.rcarmo__images__tools__process({action:"resize",input:"shape.png",output:"output.webp",width:6});
					const primitive = await tools.rcarmo__images__tools__help({primitive:"image.crop"});
					const pipeline = await tools.rcarmo__images__tools__magick({input:"shape.png",output:"pipeline.png",steps:[{op:"image.rotate",args:{degrees:90}},{op:"image.crop",args:{width:4,height:3}},{op:"image.statistics"}]});
					const refusal = await tools.rcarmo__images__tools__magick({input:"shape.png",output:"not-written.png",steps:[{op:"image.read"}]});
					const drawing = await tools.rcarmo__images__tools__help({primitive:"drawables.line"});
					const line = drawing.example;
					const drawingResult = await tools.rcarmo__images__tools__magick({canvas:{width:48,height:32,color:"#ffffff"},output:"drawn.png",steps:[line,{op:"image.annotate",args:{x:4,y:23,text:"Café",weight:"bold"}},{op:"drawables.fontTypeMetrics",args:{text:"Café",weight:"bold"}}]});
					const collection = await tools.rcarmo__images__tools__magick({input:["shape.png","pipeline.png"],output:"joined.png",steps:[{op:"collection.appendHorizontally"}]});
					const external = await tools.rcarmo__images__tools__magick({canvas:{width:96,height:48,color:"#ffffff"},fonts:[{id:"brand",path:"workspace.otf"}],output:"custom.png",steps:[{op:"image.annotate",args:{x:4,y:26,text:"HH",fontId:"brand"}}]});
					return {help, inspected, resized, primitive, pipeline, refusal, drawing, drawingResult, collection, external};
				`,
					}),
					{ stopReason: "toolUse" },
				),
				(req) => {
					result = JSON.stringify(req.messages.at(-1));
					return fauxAssistantMessage("Done.");
				},
			]);
			await harness.ask("Inspect and resize shape.png", context);
			assert.match(result, /Inside fits without enlargement/);
			assert.match(result, /inspection/);
			assert.match(result, /output\.webp/);
			assert.ok((await readFile(join(folder, "output.webp"))).length > 20);
			assert.match(result, /Crop a rectangle inside/);
			assert.match(result, /image primitive unavailable/);
			assert.match(result, /standardDeviation/);
			assert.equal(PNG.sync.read(await readFile(join(folder, "pipeline.png"))).height, 3);
			assert.equal((await readdir(folder)).includes("not-written.png"), false);
			assert.match(result, /textWidth/);
			assert.match(result, /callAs/);
			assert.ok(PNG.sync.read(await readFile(join(folder, "custom.png"))).data.some((value) => value < 128));
			assert.ok(PNG.sync.read(await readFile(join(folder, "drawn.png"))).data.some((value) => value < 128));
			assert.equal(
				PNG.sync.read(await readFile(join(folder, "joined.png"))).width,
				PNG.sync.read(original).width + 4,
			);
		} finally {
			await harness.close(context);
		}
	} finally {
		await server.close(context);
	}
});
