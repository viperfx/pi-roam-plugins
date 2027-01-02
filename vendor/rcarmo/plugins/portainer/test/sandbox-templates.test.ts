import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { it } from "node:test";
import {
	type Context,
	checkValue,
	BACKGROUND_CONTEXT as context,
	type PiRoamPrincipal,
	type Reference,
} from "@earendil-works/pi-roam/v1";
import { MyPreferences } from "@earendil-works/pi-roam/v1/preferences";
import { ids, owner, person, testServer } from "@earendil-works/pi-roam/v1/testing";
import { stagePlugin } from "../../../scripts/lib/stage-plugin.ts";
import { PortainerSandboxTemplatesPreference as preference, SandboxImageTemplate } from "../sandbox-templates.ts";

const defaults = [
	{ name: "Alpine", image: "docker.io/library/alpine:latest" },
	{ name: "Debian", image: "docker.io/library/debian:latest" },
	{ name: "Fedora", image: "docker.io/library/fedora:latest" },
	{ name: "Ubuntu", image: "docker.io/library/ubuntu:latest" },
	{ name: "Nix", image: "docker.io/nixos/nix:latest" },
];

it("validates bounded template data without accepting URLs, secrets fields or commands", () => {
	assert.deepEqual(preference.default, defaults);
	assert.equal(checkValue(preference.schema, []), undefined);
	assert.equal(checkValue(preference.schema, defaults), undefined);
	for (const image of ["example.invalid:5000/team/debian:test-1", `team/debian@sha256:${"a".repeat(64)}`])
		assert.equal(checkValue(SandboxImageTemplate, { name: "Fixture image", image }), undefined);
	for (const image of [
		"https://example.invalid/team/debian:latest",
		"user:pass@example.invalid/team/debian:test",
		"docker run alpine:latest",
		"alpine:latest\n",
		"alpine",
		"alpine:",
		"alpine:latest?token=redacted",
		"../../alpine:test",
		"alpine@sha256:0123",
		`team/${"a".repeat(255)}:test`,
	])
		assert.notEqual(checkValue(SandboxImageTemplate, { name: "Fixture image", image }), undefined, image);
	for (const name of ["", "  ", "Stock\nDebian", "c".repeat(49)])
		assert.notEqual(checkValue(SandboxImageTemplate, { name, image: "alpine:latest" }), undefined);
	assert.notEqual(
		checkValue(SandboxImageTemplate, { name: "Fixture", image: "alpine:latest", command: "sleep infinity" }),
		undefined,
	);
	assert.notEqual(
		checkValue(
			preference.schema,
			Array.from({ length: 17 }, () => defaults[0]!),
		),
		undefined,
	);
});

it("serves sandbox templates from the production personal preference registry, preserving an explicit empty list", async (t) => {
	const root = await mkdtemp(`${tmpdir()}/portainer-template-test-`);
	t.after(() => rm(root, { force: true, recursive: true }));
	await stagePlugin(root, "portainer");
	const server = await testServer({ plugins: [root] }, context);
	try {
		const admin = await owner(server, context);
		const viewer = await person(server, { name: "Template viewer", in: [], role: "viewer" }, context);
		const withPref = <T>(
			principal: PiRoamPrincipal,
			run: (ref: Reference<typeof MyPreferences>, ctx: Context) => Promise<T>,
		) =>
			server.host.root(
				async (ctx) => {
					const ref = await ctx.get(MyPreferences, { key: preference.name });
					try {
						return await run(ref, ctx);
					} finally {
						ref.release();
					}
				},
				context,
				{ principal },
			);
		const read = (principal: PiRoamPrincipal) =>
			withPref(principal, async (ref, ctx) => {
				const current = await ref.current.watch(ctx);
				try {
					return current.value;
				} finally {
					await current.stop();
				}
			});
		const write = (value: unknown) =>
			withPref(viewer, (ref, ctx) => ref.set({ version: preference.version, value }, ctx));
		assert.deepEqual(await read(viewer), { version: 1, value: defaults });
		const custom = [{ name: "Private base name", image: "registry.example:5000/testing/base:2026" }];
		await write(custom);
		await assert.rejects(() => write([{ ...custom[0], image: "https://user:secret@example.invalid/image:tag" }]));
		await assert.rejects(() => write([{ ...custom[0], recipe: "arbitrary instructions" }]));
		assert.deepEqual(await read(viewer), { version: 1, value: custom });
		assert.deepEqual(
			await read(admin),
			{ version: 1, value: defaults },
			"another person sees only their own preference",
		);
		await write([]);
		assert.deepEqual(await read(viewer), { version: 1, value: [] });
		await assert.rejects(() => read({ kind: "worker", session: ids.session("no-personal-templates") }));
	} finally {
		await server.close(context);
	}
});
