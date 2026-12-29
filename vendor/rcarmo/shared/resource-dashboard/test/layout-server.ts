import assert from "node:assert/strict";
import {
	BACKGROUND_CONTEXT as context,
	type JsonValue,
	type PiRoamPrincipal,
	type Preference,
} from "@earendil-works/pi-roam/v1";
import { MyPreferences } from "@earendil-works/pi-roam/v1/preferences";
import { ids, type TestServer } from "@earendil-works/pi-roam/v1/testing";

/** Exercise a declaration from the staged production server, without a preference fixture. */
export async function checkLayoutAdmission(
	server: TestServer,
	preference: Preference,
	viewer: PiRoamPrincipal,
	peer: PiRoamPrincipal,
	row: Record<string, JsonValue>,
) {
	const params = { key: preference.name };
	const read = (principal: PiRoamPrincipal) =>
		server.host.root(
			async (ctx) => {
				const ref = await ctx.get(MyPreferences, params);
				try {
					const current = await ref.current.watch(ctx);
					try {
						return current.value;
					} finally {
						await current.stop();
					}
				} finally {
					ref.release();
				}
			},
			context,
			{ principal },
		);
	const { version } = preference;
	const empty = { version, value: [] };
	assert.deepEqual(await read(viewer), empty);
	await server.host.root(
		async (ctx) => {
			const ref = await ctx.get(MyPreferences, params);
			try {
				await ref.set({ version, value: [row] }, ctx);
				await assert.rejects(() => ref.set({ version, value: [{ ...row, name: "Private display name" }] }, ctx));
			} finally {
				ref.release();
			}
		},
		context,
		{ principal: viewer },
	);
	assert.deepEqual(await read(viewer), { version, value: [row] });
	assert.deepEqual(await read(peer), empty);
	await assert.rejects(() => read({ kind: "worker", session: ids.session("unrelated-session") }));
}
