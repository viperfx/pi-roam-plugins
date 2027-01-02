import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import {
	BACKGROUND_CONTEXT as ctx,
	type FolderPath,
	idOf,
	PI_WORKSPACE,
	type ThingId,
	ThingsList,
	withAbortSignal,
} from "@earendil-works/pi-roam/v1";
import { Machine } from "@earendil-works/pi-roam/v1/environments";
import { MyPreferences } from "@earendil-works/pi-roam/v1/preferences";
import {
	Connection,
	makeWorkspace,
	NodeExecutionEnv,
	piEnvDaemons,
	RemoteExecutionEnv,
	Things,
} from "@earendil-works/pi-roam/v1/server";
import { SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import {
	owner,
	person,
	TEST_MODEL_PROVIDER,
	TEST_PLACES,
	testServer,
	thingsStore,
} from "@earendil-works/pi-roam/v1/testing";
import { stagePlugin } from "../../../scripts/lib/stage-plugin.ts";
import { EditorCopilotPreference } from "../contract.ts";
import { launch } from "../copilot.server.ts";
import { Copilot, canSuggest } from "../copilot.ts";
import { CopilotLsp, change, type Pipe, position, suggestion } from "../copilot-lsp.ts";
import { editorPlugin } from "../plugin.ts";

it("bounds private source and preserves UTF-16 ranges, CRLF and suffixes", () => {
	assert.equal(EditorCopilotPreference.default, false);
	assert.equal(canSuggest("/project/.env.local", "foo"), false);
	assert.equal(canSuggest("/users/demo/.config/github-copilot/apps.json", "{}"), false);
	assert.equal(canSuggest(String.raw`C:\Users\demo\.local\share\rcarmo-editor\copilot\test\hosts.json`, "{}"), false);
	assert.equal(canSuggest("/project/file.ts", 'const password = "fake"'), false);
	assert.equal(canSuggest("/project/file.ts", "a".repeat(262145)), false);
	assert.deepEqual(change("a🚦\r\nb", "a🚨\r\nb"), {
		range: { start: { line: 0, character: 1 }, end: { line: 0, character: 3 } },
		text: "🚨",
	});
	const source = "🚲\r\nfoo()";
	const range = { start: { line: 1, character: 0 }, end: { line: 1, character: 5 } };
	assert.deepEqual(suggestion({ insertText: "foobar()", range }, source, 7, 9), {
		id: 9,
		from: 4,
		to: 9,
		text: "foobar()",
	});
	assert.equal(suggestion({ insertText: "oops", range }, source, 7, 9), null);
	assert.equal(suggestion({ insertText: "foobar", range }, source, 7, 9), null);
	assert.equal(suggestion({ insertText: "a\nb" }, source, 7, 1)?.text, "a\r\nb");
});

it("keeps UTF-16 columns and edit ranges outside line terminators", () => {
	const doc = "a🚴\r\nrest";
	const end = { line: 0, character: 3 };
	assert.deepEqual(position(doc, 3), end);
	assert.deepEqual(position(doc, 4), end);
	assert.deepEqual(position(doc, 5), { line: 1, character: 0 });
	assert.deepEqual(change(doc, "a🚴!\r\nrest"), { range: { start: end, end }, text: "!" });
	assert.deepEqual(position("a🚴\r!\nrest", 5), { line: 1, character: 1 });
	assert.deepEqual(change(doc, "a🚴\r!\nrest"), {
		range: { start: end, end: { line: 1, character: 0 } },
		text: "\r!\n",
	});
	const range = { start: end, end: { line: 1, character: 4 } };
	const offer = suggestion({ insertText: "foo\nbar\nrest", range }, doc, 3, 7);
	assert.deepEqual(offer, { id: 7, from: 3, to: 9, text: "foo\r\nbar\r\nrest" });
	assert.equal(
		suggestion({ insertText: "invalid", range: { start: end, end: { line: 0, character: 4 } } }, doc, 3, 7),
		null,
	);
});

// A real native pi-env process, not a local in-memory transport. No credentials or external requests.
const fake = `#!${process.execPath}
const assert = require('node:assert/strict');
const fs=require('node:fs');
assert.deepEqual(process.argv.slice(2),['--stdio']);
assert.ok(process.env.HOME.includes('rcarmo-editor'));
require('node:fs').writeFileSync('started',String(process.pid));
let version=0,data=Buffer.alloc(0), shown=false, accepted=false, opened=false, changed=false;
function send(frame){const json=JSON.stringify({jsonrpc:'2.0',...frame});process.stdout.write('Content-Length: '+Buffer.byteLength(json)+'\\r\\n\\r\\n'+json);}
process.stdin.on('data',bytes=>{
 data=Buffer.concat([data,bytes]);
 for(;;){
  const end=data.indexOf('\\r\\n\\r\\n');if(end<0)return;
  const len=Number(/Content-Length: (\\d+)/i.exec(data.subarray(0,end).toString())[1]);if(data.length<end+4+len)return;
  const {id,method,params,result}=JSON.parse(data.subarray(end+4,end+4+len));data=data.subarray(end+4+len);
  if(id==='open'){
   assert.equal(result.success,true);send({method:'didChangeStatus',params:{kind:'Normal',busy:false}});
  }
  if(method==='initialize')send({id,result:{capabilities:{textDocumentSync:2,inlineCompletionProvider:{}}}});
  if(method==='signIn'&&fs.existsSync('already')){
   send({id,result:{status:'AlreadySignedIn',user:'fixture'}});continue;
  }
  if(method==='signIn')send({id,result:{userCode:'A123-B456',command:{command:'github.copilot.finishDeviceFlow',arguments:[]}}});
  if(method==='workspace/executeCommand'){
   if(params.command==='github.copilot.finishDeviceFlow'&&fs.existsSync('denied')){
    send({method:'didChangeStatus',params:{kind:'Error',busy:false}});
    send({id,result:{status:'NotAuthorized'}});continue;
   }
   if(params.command==='github.copilot.finishDeviceFlow'&&fs.existsSync('hold')){
    fs.writeFileSync('flow',String(process.pid));continue;
   }
   if(params.command==='github.copilot.finishDeviceFlow')send({id:'open',method:'window/showDocument',params:{uri:'https://github.com/login/device',external:true}});
   else{assert.ok(shown);assert.equal(params.command,'github.copilot.didAcceptCompletionItem');accepted=true;}
   send({id,result:params.command==='github.copilot.finishDeviceFlow'?{status:'OK'}:null});
  }
  if(method==='textDocument/didOpen'){assert.equal(params.textDocument.text,'a🚴');opened=true;}
  if(method==='textDocument/didChange'){assert.equal(params.contentChanges[0].range.start.character,3);changed=true;}
  if(method==='$/cancelRequest'){
   fs.writeFileSync('cancelled','done');continue;
  }
  if(method==='textDocument/inlineCompletion'){
   assert.equal(params.textDocument.version,++version);
   if(params.formattingOptions.tabSize===4){
    send({id:'notice',method:'window/showMessageRequest',params:{message:'Waiting'}});
    const timer=setInterval(()=>{
     if(fs.existsSync('reply')){clearInterval(timer);send({id,result:{items:[{insertText:'stale'}]}});}
    },10);continue;
   }
   if(params.formattingOptions.tabSize===8){
    send({id:'notice',method:'window/showMessageRequest',params:{message:'Waiting'}});continue;
   }
   assert.ok(opened);assert.equal(params.position.character,changed?4:3);
   send({id,result:{items:[{insertText:changed&&accepted?'second':'first',command:{command:'github.copilot.didAcceptCompletionItem',arguments:['fixture']}}]}});
  }
  if(method==='textDocument/didShowCompletion')shown=true;
  if(method==='shutdown')require('node:fs').writeFileSync('closed-'+process.pid,'done');
  if(method==='signOut'&&fs.existsSync('flow')){
   assert.ok(fs.existsSync('closed-'+fs.readFileSync('flow','utf8')));
   fs.writeFileSync('signed-out','done');
  }
  if(method==='signOut'||method==='shutdown')send({id,result:null});
  if(method==='exit'){
   if(!fs.existsSync('stall-'+process.pid))process.exit(0);
   // Ignore graceful exit: only the daemon can terminate this child.
   setInterval(()=>{},1000);
  }
 }
});`;

it(
	"gates the machine process, signs in, synchronises drafts and reports acceptance over stdio",
	{ skip: process.platform === "win32" },
	async (test) => {
		const dir = await mkdtemp(join(tmpdir(), "editor-copilot-"));
		test.after(() => rm(dir, { recursive: true, force: true }));
		const plugin = await stagePlugin(dir, "editor", ["vscode-jsonrpc"]);
		// Hold a real device-flow child alive beyond the close deadline. Only the
		// fixture's kill delivery is delayed; exit and all RPCs use real pi-env pipes.
		await writeFile(
			join(plugin, "server.ts"),
			`
import {existsSync} from "node:fs";
import {join} from "node:path";
import {defineFacet} from "@earendil-works/pi-roam/v1";
import {Preferences} from "@earendil-works/pi-roam/v1/server/preferences";
import {EditorCopilotPreference} from "./contract.ts";
import {launch,serveCopilot} from "./copilot.server.ts";
export default defineFacet((host,self)=>{
 self.contribute(Preferences,[EditorCopilotPreference]);
 serveCopilot(host,async (...args)=>{
  const pipe=await launch(...args);
  const stalled=join(args[0].home,"stall-"+pipe.pid);
  const uncertain=join(args[0].home,"uncertain-"+pipe.pid);
  const exited=pipe.exited.then(code=>{
   if(existsSync(uncertain))throw Object.assign(new Error("aborted"),{code:"aborted"});
   return code;
  });
  return {write:bytes=>pipe.write(bytes),exited,close(){
   if(!existsSync(stalled))return pipe.close();
   const check=setInterval(()=>{
    if(existsSync(stalled))return;
    clearInterval(check);pipe.close();
   },10);
  }};
 });
});`,
		);
		const server = await testServer({ plugins: [dir, TEST_MODEL_PROVIDER, TEST_PLACES] }, ctx);
		try {
			const as = await owner(server, ctx);
			const admin = await server.client(as, ctx);
			const workspace = await server.host.root(async (call) => (await call.get(Things, {})).pi({}, call), ctx);
			const bin = join(server.home, ".local", "bin");
			await mkdir(bin, { recursive: true });
			await writeFile(join(bin, "copilot-language-server"), fake, { mode: 0o700 });
			const path = join(server.home, "file.ts");
			await writeFile(path, "file");
			await admin.root(async (call) => {
				const things = await call.get(ThingsList, { workspace: PI_WORKSPACE, kind: Machine.name, from: "" });
				const list = await things.list.watch(call);
				const machine = list.value.rows.map((row) => idOf(Machine, row)).find(Boolean);
				await list.stop();
				assert.ok(machine);
				const shared = await server.host.root(
					async (c) =>
						(
							await makeWorkspace(
								await c.get(Things, {}),
								SessionWorkspace,
								{
									workspace,
									name: "Copilot fixture",
									input: { shared: true, location: null, model: null },
									by: { kind: "person", person: as.person },
								},
								c,
							)
						).workspace,
					ctx,
				);
				const store = await thingsStore(server.host, ctx);
				await store.setSwitch(
					{ workspace: shared, item: { kind: "thing", thing: machine as ThingId }, shown: true },
					ctx,
				);
				const user = await person(server, { name: "Editor", in: [shared], role: "editor" }, ctx);
				const who = await server.client(user, ctx);
				const by = { kind: "plugin", plugin: editorPlugin.name } as const;
				const role = (role: "editor" | "viewer") =>
					store.setRole(
						{ workspace: shared, party: { kind: "person", person: user.person }, role, source: by, by },
						ctx,
					);
				await role("editor");
				await who.root(async (c) => {
					const service = await c.get(Copilot, { workspace: shared, machine, path, buffer: "revoked" });
					const watch = await service.status.watch(c);
					try {
						const prefs = await c.get(MyPreferences, { key: EditorCopilotPreference.name });
						await prefs.set({ version: 1, value: true }, c);
						await service.control({ action: "start" }, c);
						assert.equal(service.status.value.kind, "login");
						const pid = await readFile(join(server.home, "started"), "utf8");
						await role("viewer");
						const closed = join(server.home, `closed-${pid}`);
						for (let t = 0; t < 100; t++) {
							if (
								await access(closed).then(
									() => true,
									() => false,
								)
							)
								break;
							await delay(25);
						}
						await access(closed);
						await assert.rejects(service.control({ action: "start" }, c));
					} finally {
						await watch.stop();
					}
				}, ctx);
				const service = await call.get(Copilot, { workspace, machine, path, buffer: "test" });
				const status = await service.status.watch(call);
				try {
					const settings = await call.get(MyPreferences, { key: EditorCopilotPreference.name });
					const ask = (source: string) =>
						service.suggest({ source, cursor: source.length, tabSize: 2, language: "ts" }, call);
					await assert.rejects(ask("a🚴"), /opt-in/);
					await settings.set({ version: 1, value: true }, call);
					await service.control({ action: "start" }, call);
					assert.equal(service.status.value.kind, "login");
					await service.control({ action: "signIn" }, call);
					assert.equal(service.status.value.code, "A123-B456");
					assert.equal(await ask("a🚴"), null);
					await service.control({ action: "confirm" }, call);
					for (let i = 0; i < 30 && String(service.status.value.kind) !== "ready"; i++) await delay(20);
					assert.equal(service.status.value.kind, "ready");
					const item = await ask("a🚴");
					assert.equal(item?.text, "first");
					assert.ok(item);
					await service.feedback({ id: item.id, event: "shown" }, call);
					await service.feedback({ id: item.id, event: "accepted" }, call);
					assert.equal((await ask("a🚴b"))?.text, "second");
					// An already signed-in sibling must not fall through to a device prompt.
					const sibling = await call.get(Copilot, { workspace, machine, path, buffer: "another" });
					const siblingStatus = await sibling.status.watch(call);
					try {
						// An unsuccessful terminal command must release the profile for a different tab.
						const denied = await call.get(Copilot, { workspace, machine, path, buffer: "denied" });
						const deniedStatus = await denied.status.watch(call);
						try {
							await writeFile(join(server.home, "denied"), "");
							await denied.control({ action: "signIn" }, call);
							assert.equal(denied.status.value.kind, "device");
							await denied.control({ action: "confirm" }, call);
							assert.equal(denied.status.value.kind, "error");
							assert.equal(denied.status.value.code, undefined);
							await rm(join(server.home, "denied"));
							await writeFile(join(server.home, "already"), "");
							await sibling.control({ action: "signIn" }, call);
							assert.equal(sibling.status.value.kind, "ready");
						} finally {
							await deniedStatus.stop();
						}
						await sibling.control({ action: "stop" }, call);
						await rm(join(server.home, "already"));
						await writeFile(join(server.home, "hold"), "");
						await sibling.control({ action: "signIn" }, call);
						assert.equal(sibling.status.value.kind, "device");
						const competing = await call.get(Copilot, { workspace, machine, path, buffer: "competing" });
						const competingStatus = await competing.status.watch(call);
						try {
							await competing.control({ action: "signIn" }, call);
							assert.equal(competing.status.value.kind, "error");
						} finally {
							await competingStatus.stop();
						}
						const confirming = sibling.control({ action: "confirm" }, call);
						const flow = join(server.home, "flow");
						for (let t = 0; t < 100; t++) {
							if (
								await access(flow).then(
									() => true,
									() => false,
								)
							)
								break;
							await delay(20);
						}
						await access(flow);
						const pid = Number(await readFile(flow, "utf8"));
						const stalled = join(server.home, `stall-${pid}`);
						const signedOut = join(server.home, "signed-out");
						await writeFile(stalled, "");
						try {
							await service.control({ action: "signOut" }, call);
							await confirming;
							assert.equal(service.status.value.kind, "signOutFailed");
							await assert.rejects(access(signedOut));
							assert.doesNotThrow(() => process.kill(pid, 0));
							const lastProcess = await readFile(join(server.home, "started"), "utf8");
							await sibling.control({ action: "signIn" }, call);
							assert.equal(sibling.status.value.kind, "error");
							await service.control({ action: "signOut" }, call);
							assert.equal(service.status.value.kind, "signOutFailed");
							assert.equal(await readFile(join(server.home, "started"), "utf8"), lastProcess);
							await assert.rejects(access(signedOut));
						} finally {
							await rm(stalled, { force: true });
						}
						for (let retry = 0; retry < 30; retry++) {
							await delay(30);
							await service.control({ action: "signOut" }, call);
							if (String(service.status.value.kind) === "idle") break;
						}
						assert.equal(service.status.value.kind, "idle");
						await access(signedOut);
						assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
						await sibling.control({ action: "stop" }, call);
						assert.equal(sibling.status.value.kind, "idle");
					} finally {
						await siblingStatus.stop();
					}
					await service.control({ action: "start" }, call);
					assert.equal(service.status.value.kind, "login");
					await settings.set({ version: 1, value: false }, call);
					for (let i = 0; i < 50 && String(service.status.value.kind) !== "idle"; i++) await delay(20);
					assert.equal(service.status.value.kind, "idle");
					await assert.rejects(ask("a🚴b"), /opt-in/);
					// Even a dead PID is not evidence available to the remote client. Suppress
					// the daemon's result and report the same ambiguous abort as a local timeout.
					await rm(join(server.home, "signed-out"));
					await settings.set({ version: 1, value: true }, call);
					await service.control({ action: "start" }, call);
					const uncertain = await call.get(Copilot, { workspace, machine, path, buffer: "uncertain" });
					const watched = await uncertain.status.watch(call);
					try {
						await uncertain.control({ action: "signIn" }, call);
						assert.equal(uncertain.status.value.kind, "device");
						const pid = await readFile(join(server.home, "started"), "utf8");
						await writeFile(join(server.home, `uncertain-${pid}`), "");
						for (let retry = 0; retry < 2; retry++) {
							await service.control({ action: "signOut" }, call);
							assert.equal(service.status.value.kind, "signOutFailed");
							await assert.rejects(access(join(server.home, "signed-out")));
						}
						await uncertain.control({ action: "signIn" }, call);
						assert.equal(uncertain.status.value.kind, "error");
					} finally {
						await watched.stop();
					}
				} finally {
					await status.stop();
				}
			}, ctx);
		} finally {
			await server.close(ctx);
		}
	},
);

it(
	"cancels a stale request over borrowed remote pipes without closing the machine or falling back to local execution",
	{ skip: process.platform === "win32" },
	async (test) => {
		const daemon = piEnvDaemons().local;
		assert.ok(daemon);
		const dir = await mkdtemp(join(tmpdir(), "editor-machine-"));
		const connection = new Connection({ command: [daemon] });
		try {
			const env = new RemoteExecutionEnv({ connection, id: "test", cwd: dir });
			const at = { env, home: dir as FolderPath, platform: "posix" as const };
			const file = join(dir, "draft.ts");
			const bin = join(dir, ".local", "bin");
			await mkdir(bin, { recursive: true });
			await writeFile(join(bin, "copilot-language-server"), fake, { mode: 0o700 });
			await assert.rejects(
				launch({ ...at, env: new NodeExecutionEnv({ cwd: dir }) }, false, file, "test", () => {}, ctx),
				/No machine process transport/,
			);
			const ready = Promise.withResolvers<void>();
			let asked = Promise.withResolvers<void>();
			const lsp = new CopilotLsp(
				"file:///draft.ts",
				(state) => {
					if (state.kind === "ready") ready.resolve();
				},
				(message) => {
					if (message === "Waiting") asked.resolve();
				},
			);
			let exit: Promise<number> | undefined;
			try {
				await lsp.start(async (out) => {
					const pipe = await launch(at, false, file, "test", out, ctx);
					exit = pipe.exited;
					return pipe;
				});
				await lsp.auth("signIn");
				await lsp.auth("confirm");
				await ready.promise;
				test.mock.timers.enable({ apis: ["setTimeout"] });
				// Verify the underlying library promise, not just complete()'s local race.
				// biome-ignore lint/complexity/useLiteralKeys: Observe private RPC promises without exposing a production API.
				const requests = test.mock.method(lsp["rpc"], "sendRequest");
				for (let i = 0; i < 32; i++) {
					asked = Promise.withResolvers<void>();
					const cancel = new AbortController();
					const pending = lsp.complete("a🚴", 3, "ts", 8, cancel.signal);
					await asked.promise;
					cancel.abort();
					assert.equal(await Promise.race([pending, delay(1000, "still waiting")]), null);
					const rpc = requests.mock.calls.at(-1)!;
					assert.equal(rpc.arguments[0], "textDocument/inlineCompletion");
					await assert.rejects(Promise.race([rpc.result, delay(1000, "leaked")]), { code: -32800 });
				}
				test.mock.timers.tick(10001);
				test.mock.timers.reset();
				const offered = await lsp.complete("a🚴b", 4, "ts", 2);
				assert.equal(offered?.text, "first");
				assert.ok(offered);
				// Start sign-out in the microtask between the library resolving the RPC and
				// complete() consuming the result. The reply won the RPC race, not the lease.
				asked = Promise.withResolvers<void>();
				const queued = lsp.complete("a🚴c", 4, "ts", 4);
				await asked.promise;
				const reply = requests.mock.calls.at(-1)!;
				assert.equal(reply.arguments[0], "textDocument/inlineCompletion");
				const signingOut = reply.result!.then(() => lsp.auth("signOut"));
				await writeFile(join(dir, "reply"), "");
				assert.equal(await queued, null);
				await signingOut;
				// A previously shown offer must not send acceptance feedback during sign-out.
				await lsp.auth("signIn");
				await lsp.auth("confirm");
				const current = await lsp.complete("a🚴d", 4, "ts", 2);
				assert.ok(current);
				await lsp.feedback(current.id, "shown");
				lsp.beginSignOut();
				const count = requests.mock.calls.length;
				await lsp.feedback(current.id, "accepted");
				assert.equal(requests.mock.calls.length, count);
				await access(join(dir, "cancelled"));
				assert.equal(lsp.stopped, false);
				// The fake will ignore exit indefinitely. Kill through the borrowed
				// daemon and require its terminal result, not a local cancellation.
				const pid = Number(await readFile(join(dir, "started"), "utf8"));
				await writeFile(join(dir, `stall-${pid}`), "");
				await lsp.close();
				assert.ok(exit);
				assert.equal(await exit, 137);
				assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
				assert.equal(await Promise.race([lsp.retired, delay(500, "blocked")]), undefined);
			} finally {
				await lsp.close();
			}
			assert.equal((await env.fileInfo(bin, ctx)).ok, true);
		} finally {
			await connection.close();
			await rm(dir, { recursive: true, force: true });
		}
	},
);

function deferredLaunch() {
	const open = Promise.withResolvers<Pipe>();
	const exit = Promise.withResolvers<number>();
	const closed = Promise.withResolvers<void>();
	const lsp = new CopilotLsp(
		"file:///test.ts",
		() => {},
		() => {},
	);
	const start = lsp.start(() => open.promise);
	const arrive = () =>
		open.resolve({
			write: () => assert.fail("late child received input"),
			close: () => closed.resolve(),
			exited: exit.promise,
		});
	return { lsp, arrive, start, exit, closed };
}

it("keeps the profile retirement barrier until a late child exits", async () => {
	const { lsp, arrive, start, exit, closed } = deferredLaunch();
	const barrier = Promise.all([lsp.close(), start]);
	arrive();
	await closed.promise;
	assert.equal(await Promise.race([barrier, delay(10, "pending")]), "pending");
	exit.resolve(0);
	await barrier;
});

it("bounds a stalled launch and still disposes a child arriving after the deadline", async (test) => {
	test.mock.timers.enable({ apis: ["setTimeout"] });
	const { lsp, arrive, start, exit, closed } = deferredLaunch();
	const timeout = assert.rejects(start, /timeout/);
	test.mock.timers.tick(12001);
	await timeout;
	assert.ok(lsp.stopped);
	await new Promise<void>((resolve) => setImmediate(resolve));
	test.mock.timers.tick(3001);
	await lsp.close();
	arrive();
	await closed.promise;
	exit.resolve(0);
});

it("bounds sign-out retirement during a hung launch or a hung exit", async (test) => {
	test.mock.timers.enable({ apis: ["setTimeout"] });
	for (const hangs of ["open", "exit"]) {
		const { lsp, arrive, start, exit, closed } = deferredLaunch();
		const barrier = Promise.all([lsp.close(), start]);
		if (hangs === "exit") {
			arrive();
			await closed.promise;
		}
		await new Promise<void>((resolve) => setImmediate(resolve));
		test.mock.timers.tick(3001);
		await barrier;
		if (hangs === "open") {
			arrive();
			await closed.promise;
		}
		exit.resolve(0);
	}
});

it("bounds unresolved borrowed process starts across repeated timeouts and kills the late child", async (test) => {
	const connection = new Connection({ command: ["unused"] });
	const env = new RemoteExecutionEnv({ connection, id: "test", cwd: "/work" });
	const at = { env, home: "/work" as FolderPath, platform: "posix" as const };
	type Options = NonNullable<Parameters<Connection["request"]>[2]>;
	const opens: Options[] = [];
	const killed: Array<ReturnType<typeof Promise.withResolvers<void>>> = [];
	test.mock.method(connection, "kill", (id: number, session: number) => {
		assert.equal(session, 1);
		killed[id - 1]!.resolve();
	});
	test.mock.method(env, "createDir", async () => ({ ok: true }));
	test.mock.method(connection, "info", async () => ({ features: ["process"] }));
	test.mock.method(connection, "request", async (op: string, _params: unknown, options: Options) => {
		assert.equal(op, "process");
		opens.push(options);
		options.onStart?.(opens.length, 1);
		const result = Promise.withResolvers<void>();
		killed.push(result);
		await result.promise;
		return { json: { exitCode: 0 }, session: 1, payload: new Uint8Array() };
	});
	test.mock.timers.enable({ apis: ["setTimeout"] });
	const turn = () => new Promise<void>((resolve) => setImmediate(resolve));
	const attempt = async () => {
		const lsp = new CopilotLsp(
			"file:///work/test.ts",
			() => {},
			() => {},
		);
		const start = lsp.start((stdout, signal) =>
			launch(at, false, "/work/test.ts", "profile", stdout, withAbortSignal(signal, ctx)),
		);
		const failed = assert.rejects(start, /timeout/);
		await turn();
		test.mock.timers.tick(12001);
		await failed;
		await turn();
		test.mock.timers.tick(3001);
		await lsp.close();
		return lsp;
	};
	const first = await attempt();
	for (let i = 0; i < 8; i++) await attempt();
	assert.equal(opens.length, 1);
	const arrive = async (index: number, lsp: CopilotLsp) => {
		const opening = opens[index]!;
		assert.equal(opening.signal, undefined);
		opening.onEvent?.({ kind: "started", pid: 42 }, new Uint8Array());
		await lsp.retired;
		await killed[index]!.promise;
	};
	await arrive(0, first);
	const retry = await attempt();
	assert.equal(opens.length, 2);
	await arrive(1, retry);
	await connection.close();
});
