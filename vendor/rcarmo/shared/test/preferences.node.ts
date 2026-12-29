import {
	BACKGROUND_CONTEXT,
	type Ctx,
	type JsonValue,
	type PersonId,
	type PiRoamPrincipal,
	type Reference,
} from "@earendil-works/pi-roam/v1";
import { MyPreferences } from "@earendil-works/pi-roam/v1/preferences";
import { caseServer } from "@earendil-works/pi-roam/v1/testing";

type CasePerson = { readonly person: PersonId; readonly name: string };

/** Read the real effective value independently of the page's connection, even while its frames are held. */
export async function readPreference(who: CasePerson, key: string): Promise<{ version: number; value: unknown }> {
	return withPreference(who, key, async (preference, ctx) => {
		const current = await preference.current.watch(ctx);
		try {
			return current.value;
		} finally {
			await current.stop();
		}
	});
}

/** Seed a registered preference through the same admission and validation as a page write. */
export async function writePreference(
	who: CasePerson,
	key: string,
	{ version, value }: { readonly version: number; readonly value: JsonValue },
): Promise<void> {
	await withPreference(who, key, (preference, ctx) => preference.set({ version, value }, ctx));
}

async function withPreference<T>(
	{ person, name }: CasePerson,
	key: string,
	use: (preference: Reference<typeof MyPreferences>, ctx: Ctx<PiRoamPrincipal>) => Promise<T>,
): Promise<T> {
	const client = await caseServer().client({ kind: "person", person, name }, BACKGROUND_CONTEXT);
	try {
		return await client.root(async (ctx) => use(await ctx.get(MyPreferences, { key }), ctx), BACKGROUND_CONTEXT);
	} finally {
		await client.close(BACKGROUND_CONTEXT);
	}
}
