import { createHash } from "node:crypto";
import { posix, win32 } from "node:path";
import { pathToFileURL } from "node:url";
import {
	allow,
	type Context,
	type Ctx,
	constant,
	deny,
	type FacetHost,
	forbidden,
	type PiRoamPrincipal,
	untilAborted,
	withAbortSignal,
} from "@earendil-works/pi-roam/v1";
import { ThisDevice } from "@earendil-works/pi-roam/v1/environments";
import { MyPreferences, readPreferenceValue } from "@earendil-works/pi-roam/v1/preferences";
import {
	Connection,
	callerOfPrincipal,
	piEnvDaemons,
	RemoteExecutionEnv,
	Things,
} from "@earendil-works/pi-roam/v1/server";
import { MachineConnections, type MachineHost, reachMachine } from "@earendil-works/pi-roam/v1/server/environments";
import { placeAccess, placeReachNow, reachablePath } from "@earendil-works/pi-roam/v1/server/files";
import { EditorCopilotPreference } from "./contract.ts";
import { Copilot, canSuggest, type Status } from "./copilot.ts";
import { CopilotLsp, type Pipe } from "./copilot-lsp.ts";
import { canWriteEditorFile } from "./file-ops.ts";

// pi-env protocol.md: cancelling a process with mode "kill" preserves its
// terminal result. RemoteProcess.close() instead aborts the request and its
// local timeout is indistinguishable from an acknowledged abort. Keep the
// original request alive and pin writes and termination to its daemon session.
async function processPipe(
	connection: Connection,
	options: { argv: string[]; cwd: string; env: Record<string, string>; inheritEnv: false },
	onStdout: (data: Uint8Array) => void,
	signal: AbortSignal | undefined,
): Promise<Pipe & { pid: number }> {
	if (!(await connection.info(signal)).features?.includes("process")) throw new Error("No machine process transport");
	signal?.throwIfAborted();
	const started = Promise.withResolvers<number>();
	let target: number, session: number;
	const exited = connection
		.request("process", options, {
			onStart(id, owner) {
				target = id;
				session = owner;
			},
			onEvent(event, bytes) {
				if (event.kind === "started" && typeof event.pid === "number") started.resolve(event.pid);
				else if (event.kind === "output" && event.stream === "stdout") onStdout(bytes);
			},
		})
		.then((reply) => {
			const code = reply.json.exitCode;
			if (reply.session !== session || typeof code !== "number" || !Number.isSafeInteger(code))
				throw new Error("Unconfirmed Copilot exit");
			return code;
		});
	void exited.then(() => started.reject(new Error("Copilot exited before starting")), started.reject);
	const pid = await started.promise;
	return {
		pid,
		exited,
		close: () => connection.kill(target, session),
		write(data) {
			// Keep requests within pi-env's frame limit, including large UTF-8 edits.
			const chunk = 1024 * 1024;
			for (let offset = 0; offset < data.length; offset += chunk) {
				const payload = data.subarray(offset, offset + chunk);
				void connection.request("processWrite", { target }, { session, payload }).catch(() => {});
			}
		},
	};
}

// A borrowed connection's pending start must not be aborted. Serialise
// starts per transport and profile. A timed-out waiter detaches without adding
// a continuation to the stalled request or closing the machine connection.
const launching = new WeakMap<Connection, Map<string, AbortController>>();
async function reserve(connection: Connection, profile: string, signal: AbortSignal | undefined) {
	const slots = launching.get(connection) ?? new Map<string, AbortController>();
	launching.set(connection, slots);
	for (;;) {
		signal?.throwIfAborted();
		const current = slots.get(profile);
		if (!current) break;
		const wake = signal ? AbortSignal.any([signal, current.signal]) : current.signal;
		await new Promise<void>((resolve) => wake.addEventListener("abort", () => resolve(), { once: true }));
	}
	const slot = new AbortController();
	slots.set(profile, slot);
	return () => {
		slots.delete(profile);
		slot.abort();
	};
}

// MachineHost has no generic process starter. Borrow only a public RemoteExecutionEnv
// connection. For verified This device only, own a local daemon (no worker/agent grant).
export async function launch(
	at: Pick<MachineHost, "home" | "platform" | "env">,
	local: boolean,
	path: string,
	profileKey: string,
	onStdout: (data: Uint8Array) => void,
	ctx: Context,
): Promise<Pipe> {
	const windows = at.platform === "windows";
	const paths = windows ? win32 : posix;
	const program = paths.join(at.home, ".local", "bin", `copilot-language-server${windows ? ".exe" : ""}`);
	const home = paths.join(
		at.home,
		".local",
		"share",
		"rcarmo-editor",
		"copilot",
		createHash("sha256").update(profileKey).digest("hex"),
	);
	const borrowed = at.env instanceof RemoteExecutionEnv ? at.env.connection : undefined;
	const daemon = !borrowed && local ? piEnvDaemons().local : undefined;
	if (!borrowed && !daemon) throw new Error("No machine process transport");
	const made = await at.env.createDir(home, { recursive: true }, ctx);
	if (!made.ok || ctx.abortSignal?.aborted) throw new Error("Profile unavailable");
	const unlock = borrowed ? await reserve(borrowed, profileKey, ctx.abortSignal) : undefined;
	const owned = daemon ? new Connection({ command: [daemon] }) : undefined;
	const connection = borrowed ?? owned!;
	const release = () => {
		void owned?.close().catch(() => {});
	};
	// Only an owned daemon may be interrupted if the launch stalls.
	ctx.abortSignal?.addEventListener("abort", release, { once: true });
	try {
		ctx.abortSignal?.throwIfAborted();
		const child = await processPipe(
			connection,
			{
				argv: [program, "--stdio"],
				cwd: paths.dirname(path),
				inheritEnv: false,
				env: {
					HOME: home,
					USERPROFILE: home,
					XDG_CONFIG_HOME: paths.join(home, ".config"),
					XDG_CACHE_HOME: paths.join(home, ".cache"),
					XDG_DATA_HOME: paths.join(home, ".local", "share"),
					APPDATA: paths.join(home, "AppData", "Roaming"),
					LOCALAPPDATA: paths.join(home, "AppData", "Local"),
					...(windows ? {} : { PATH: "/usr/bin:/bin", LANG: "C.UTF-8" }),
				},
			},
			onStdout,
			ctx.abortSignal,
		);
		void child.exited.then(release, release);
		return child;
	} catch {
		release();
		throw new Error("Cannot start Copilot");
	} finally {
		unlock?.();
		ctx.abortSignal?.removeEventListener("abort", release);
	}
}

// Reserve the whole device flow, not just each RPC. Sign-out takes precedence
// over a pending flow in a sibling; never queue a stale sign-in after sign-out.
class Profile {
	readonly members = new Set<() => void>();
	readonly retiring = new Set<CopilotLsp>();
	async drained() {
		// close() has a deadline. The session remains quarantined until retired.
		await Promise.all([...this.retiring].map((session) => session.close()));
		return !this.retiring.size;
	}
	owner: CopilotLsp | undefined;
	signingOut = false;
}

export function serveCopilot(host: FacetHost<PiRoamPrincipal>, start = launch) {
	const profiles = new Map<string, Profile>();
	host.serve(
		Copilot,
		(params, principal, { person }, self) => {
			const things = self.get(Things, {});
			const keep = self.registry(MachineConnections);
			const preference = self.get(MyPreferences, { key: EditorCopilotPreference.name });
			const status = self.writable<Status>({ kind: "idle" });
			const notice = self.writable("");
			const { workspace, machine, path } = params;
			const caller = callerOfPrincipal(principal);
			const profile = JSON.stringify([person, machine]);
			let generation = 0;
			let lsp: CopilotLsp | undefined;
			let environment: MachineHost["env"] | undefined;
			let pending: Promise<void> | undefined;
			let authenticating: CopilotLsp | undefined;
			let timer: ReturnType<typeof setTimeout> | undefined;
			const release = (group: Profile) => {
				if (!group.members.size && !group.retiring.size && !group.signingOut && profiles.get(profile) === group)
					profiles.delete(profile);
			};
			const stop = (kind: "error" | "idle" | "signOutFailed" = "idle") => {
				generation++;
				clearTimeout(timer);
				const old = lsp;
				lsp = undefined;
				environment = undefined;
				pending = undefined;
				const group = profiles.get(profile);
				group?.members.delete(stop);
				if (group && old) {
					// Keep retiring sessions in the sign-out barrier even if their tabs
					// just disappeared. A starting process must also finish shutting down.
					group.retiring.add(old);
					void old.close();
					void old.retired.then(() => {
						group.retiring.delete(old);
						if (group.owner === old) group.owner = undefined;
						release(group);
					});
				}
				if (group) release(group);
				notice.set("");
				status.set({ kind });
			};
			self.onLive(async (ctx) => {
				const watch = await preference.current.watch(ctx);
				try {
					watch.start(async (call) => {
						if (call.kind !== "value" || !readPreferenceValue(EditorCopilotPreference, call.value)) stop();
					});
					await untilAborted(ctx);
				} finally {
					stop();
					await watch.stop();
				}
			});
			const checked = async (ctx: Ctx<PiRoamPrincipal>) => {
				const before = generation;
				try {
					const reach = await placeReachNow(things, params, caller, ctx);
					const watch = await preference.current.watch(ctx);
					const optedIn = readPreferenceValue(EditorCopilotPreference, watch.value);
					await watch.stop();
					if (reach.kind === "use" && canSuggest(path, "") && optedIn) {
						const at = await reachMachine(things, keep.value, workspace, machine, ctx);
						if (
							at &&
							(!environment || environment === at.env) &&
							(await reachablePath(at, reach, workspace, path, ctx)) === path &&
							(await canWriteEditorFile(at.env, path, ctx)) &&
							!ctx.abortSignal?.aborted &&
							before === generation
						) {
							clearTimeout(timer);
							timer = setTimeout(() => stop(), 16 * 60_000);
							return at;
						}
					}
				} catch {
					/* Fail closed, without exposing machine paths or process errors. */
				}
				if (!ctx.abortSignal?.aborted && generation === before) stop();
				throw forbidden("Copilot requires opt-in and a writable file on the selected machine");
			};
			async function connect(ctx: Ctx<PiRoamPrincipal>, signOut = false) {
				if (lsp?.stopped) stop(signOut ? "signOutFailed" : "error");
				const group = profiles.get(profile) ?? new Profile();
				if (group.signingOut) return;
				profiles.set(profile, group);
				group.members.add(stop);
				const before = generation;
				const at = await checked(ctx);
				if (!lsp || lsp.stopped) {
					const windows = at.platform === "windows";
					const local = (await things.kindOf({ thing: machine }, ctx)) === ThisDevice.name;
					if (ctx.abortSignal?.aborted || generation !== before) return;
					if (group.retiring.size) {
						const safe = await group.drained();
						if (ctx.abortSignal?.aborted || generation !== before || group.signingOut) return;
						if (!safe || group.retiring.size) {
							stop(signOut ? "signOutFailed" : "error");
							return;
						}
					}
					if (!lsp) {
						const session = new CopilotLsp(
							pathToFileURL(path, { windows }).href,
							(state) => {
								if (lsp !== session) return;
								status.set(state);
								if (
									group.owner === session &&
									authenticating !== session &&
									(state.kind === "ready" || state.kind === "inactive" || state.kind === "error")
								)
									group.owner = undefined;
							},
							(message) => {
								if (lsp === session) notice.set(message);
							},
						);
						lsp = session;
						environment = at.env;
						status.set({ kind: "starting" });
						pending = session
							.start((stdout, signal) => start(at, local, path, profile, stdout, withAbortSignal(signal, ctx)))
							.catch(() => {
								if (lsp === session) stop(signOut ? "signOutFailed" : "error");
							});
					}
				}
				await pending;
				return ctx.abortSignal?.aborted || generation !== before ? undefined : lsp;
			}
			return {
				status: self.derive([status], ([value]) => value),
				notice: self.derive([notice], ([value]) => value),
				control: async ({ action }, ctx) => {
					if (action === "stop") {
						stop();
						return null;
					}
					if (action === "dismiss") {
						notice.set("");
						return null;
					}
					if (action === "start" && status.value.kind === "error") stop();
					const session = await connect(ctx, action === "signOut");
					const group = profiles.get(profile);
					if (!session || session !== lsp || !group || group.signingOut || action === "start") return null;
					if (action !== "signOut" && group.retiring.size) {
						const safe = await group.drained();
						if (lsp !== session || group.signingOut || !safe || group.retiring.size) return null;
					}
					if (action === "signIn") {
						if (status.value.kind !== "login" || group.owner === session) return null;
						if (group.owner) {
							stop("error");
							return null;
						}
						group.owner = session;
					} else if (action === "confirm") {
						if (group.owner !== session || authenticating === session || status.value.kind !== "device")
							return null;
					} else {
						// A tab in the device flow can cancel it, but cannot sign itself out.
						if (group.owner === session) return null;
						group.signingOut = true;
						session.beginSignOut();
						for (const end of group.members) if (end !== stop) end();
					}
					try {
						if (action === "signOut") {
							if (!(await group.drained())) throw new Error("Copilot shutdown incomplete");
							if (lsp !== session) return null;
							await checked(ctx);
						}
						if (lsp !== session) return null;
						authenticating = session;
						await session.auth(action);
						if (action === "signOut" && lsp === session) stop();
					} catch {
						if (lsp === session) stop(action === "signOut" ? "signOutFailed" : "error");
					} finally {
						if (authenticating === session) authenticating = undefined;
						if (
							lsp === session &&
							group.owner === session &&
							status.value.kind !== "waiting" &&
							status.value.kind !== "device"
						)
							group.owner = undefined;
						if (action === "signOut") {
							group.signingOut = false;
							release(group);
						}
					}
					return null;
				},
				suggest: async ({ source, cursor, language, tabSize }, ctx) => {
					if (!canSuggest(path, source) || cursor > source.length) return null;
					const session = await connect(ctx);
					return (await session?.complete(source, cursor, language, tabSize, ctx.abortSignal)) ?? null;
				},
				feedback: async ({ id, event }, ctx) => {
					await checked(ctx);
					await lsp?.feedback(id, event).catch(() => {});
					return null;
				},
			};
		},
		{
			admit: (params, principal, self) => {
				if (principal.kind !== "person") return constant(deny("People only"));
				return self.derive([placeAccess(params, callerOfPrincipal(principal), self)], ([access]) =>
					access.kind === "use" ? allow({ person: principal.person }) : deny("Machine Use required"),
				);
			},
		},
	);
}
