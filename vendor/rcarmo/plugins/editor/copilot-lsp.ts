import { PassThrough, Writable } from "node:stream";
import {
	CancellationStrategy,
	CancellationTokenSource,
	createMessageConnection,
	type DataCallback,
	type MessageConnection,
	type ResponseMessage,
	StreamMessageReader,
	StreamMessageWriter,
} from "vscode-jsonrpc/node";
import type { Status, Suggestion } from "./copilot.ts";

export interface Pipe {
	write(data: Uint8Array): void;
	close(): void;
	readonly exited: Promise<number>;
}
type Position = { line: number; character: number };
type Command = { command: string; arguments?: unknown[] };
type Item = { range?: { start: Position; end: Position }; insertText: string; command?: Command };

// CodeMirror splits on LF and retains CR. LSP counts CRLF as a single line
// ending (and a lone CR as a break), never a column between CR and LF.
export function position(text: string, offset: number): Position {
	const breaks = /\r\n?|\n/g;
	let line = 0,
		start = 0;
	for (let br = breaks.exec(text); br; br = breaks.exec(text)) {
		if (offset < breaks.lastIndex) return { line, character: Math.min(offset, br.index) - start };
		start = breaks.lastIndex;
		line++;
	}
	return { line, character: offset - start };
}
function offset(text: string, point: Position) {
	if (
		!Number.isSafeInteger(point?.line) ||
		!Number.isSafeInteger(point?.character) ||
		point.line < 0 ||
		point.character < 0
	)
		return -1;
	const breaks = /\r\n?|\n/g;
	for (let line = 0; line < point.line; line++) if (!breaks.exec(text)) return -1;
	const index = breaks.lastIndex + point.character;
	return index <= (breaks.exec(text)?.index ?? text.length) ? index : -1;
}
// Even a small document must use incremental sync. Send one ranged change for a batch of edits.
export function change(before: string, after: string) {
	let from = 0,
		tail = 0;
	while (from < before.length && before[from] === after[from]) from++;
	if (from && /[\uD800-\uDBFF\r]/.test(before[from - 1]!)) from--;
	while (tail < Math.min(before.length, after.length) - from && before.at(-1 - tail) === after.at(-1 - tail)) tail++;
	if (tail && /[\uDC00-\uDFFF\n]/.test(before.at(-tail)!)) tail--;
	return {
		range: { start: position(before, from), end: position(before, before.length - tail) },
		text: after.slice(from, after.length - tail),
	};
}
export function suggestion(item: Item, source: string, cursor: number, id: number): Suggestion | null {
	if (
		typeof item?.insertText !== "string" ||
		item.insertText.length > 16384 ||
		/\r(?!\n)|\0|[\u202A-\u202E\u2066-\u2069]/.test(item.insertText)
	)
		return null;
	const from = item.range ? offset(source, item.range.start) : cursor;
	const to = item.range ? offset(source, item.range.end) : cursor;
	if (from < 0 || from > cursor || to < cursor) return null;
	const text = item.insertText.replace(/\r?\n/g, source.includes("\r\n") ? "\r\n" : "\n");
	// Only offer edits fully representable by ghost text. Never accept a hidden deletion.
	if (
		!text.startsWith(source.slice(from, cursor)) ||
		!text.endsWith(source.slice(cursor, to)) ||
		text.length <= to - from ||
		text.length > 16384
	)
		return null;
	return { id, from, to, text };
}
// vscode-jsonrpc retains each outgoing request until it reads a matching reply.
// Deliver a local cancellation reply through the public reader as well as sending
// $/cancelRequest. A late server reply has no pending id and is ignored.
class CopilotReader extends StreamMessageReader {
	private deliver: DataCallback | undefined;
	override listen(callback: DataCallback) {
		this.deliver = callback;
		return super.listen(callback);
	}
	cancel(id: number | string) {
		const reply: ResponseMessage = {
			jsonrpc: "2.0",
			id,
			error: { code: -32800, message: "Request cancelled" },
		};
		this.deliver?.(reply);
	}
}

async function bounded<T>(pending: Promise<T>, ms: number): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			pending,
			new Promise<never>((_, reject) => {
				timer = setTimeout(() => reject(new Error("Copilot timeout")), ms);
			}),
		]);
	} finally {
		clearTimeout(timer);
	}
}

export class CopilotLsp {
	private rpc: MessageConnection;
	private initialized = false;
	private closed = false;
	private closing: Promise<void> | undefined;
	private readonly retirement = Promise.withResolvers<void>();
	private signingOut = false;
	private opening: Promise<Pipe> | undefined;
	private launchAbort = new AbortController();
	private doc: string | undefined;
	private version = 0;
	private active: CancellationTokenSource | undefined;
	private current: { id: number; item: Item; shown: boolean } | undefined;
	private command: Command | undefined;
	private sequence = 0;
	private status: Status = { kind: "starting" };
	private pipe: Pipe | undefined;
	private input = new PassThrough();
	private output = new Writable({
		write: (chunk, _encoding, done) => {
			try {
				this.pipe?.write(chunk);
				done();
			} catch {
				done(new Error("Copilot pipe closed"));
			}
		},
	});
	private uri: string;
	private update: (status: Status) => void;
	constructor(uri: string, update: (status: Status) => void, notice: (message: string) => void) {
		this.uri = uri;
		this.update = update;
		const reader = new CopilotReader(this.input);
		const defaults = CancellationStrategy.Message;
		this.rpc = createMessageConnection(reader, new StreamMessageWriter(this.output), undefined, {
			cancellationStrategy: {
				receiver: defaults.receiver,
				sender: {
					...defaults.sender,
					sendCancellation(conn, id) {
						reader.cancel(id);
						return defaults.sender.sendCancellation(conn, id);
					},
				},
			},
		});
		this.rpc.onNotification("didChangeStatus", ({ kind, busy }: { kind: string; busy: boolean }) => {
			if (busy || this.signingOut) return;
			if (kind === "Normal") this.set({ kind: "ready" });
			else if (kind === "Inactive") this.set({ kind: "inactive" });
			else if (kind === "Error" && !this.status.code) this.set({ kind: "login" });
			else if (kind === "Warning" && !this.status.code) this.set({ kind: "error" });
		});
		this.rpc.onRequest("window/showDocument", ({ uri }: { uri: string }) => ({
			success: this.status.kind === "waiting" && uri === "https://github.com/login/device",
		}));
		this.rpc.onRequest("window/showMessageRequest", ({ message }: { message: string }) => {
			if (!this.closed && typeof message === "string") notice(message.slice(0, 500));
			return null;
		});
		this.rpc.onRequest("workspace/configuration", ({ items }: { items: unknown[] }) => items.map(() => null));
		this.output.on("error", () => this.fail());
		this.rpc.onError(() => this.fail());
	}
	private set(status: Status) {
		if (!this.closed) {
			this.status = status;
			this.update(status);
		}
	}
	private fail() {
		if (!this.closed) {
			this.set({ kind: "error" });
			this.close();
		}
	}
	// A close deadline bounds the caller's wait, not the lifetime of the child.
	get retired() {
		return this.retirement.promise;
	}
	get stopped() {
		return this.closed;
	}
	private async request<T>(
		method: string,
		params: unknown,
		ms = 12000,
		token = new CancellationTokenSource(),
	): Promise<T> {
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			return await Promise.race([
				this.rpc.sendRequest<T>(method, params, token.token),
				new Promise<never>((_, reject) => {
					// The reader settles the RPC on the next dispatch turn.
					token.token.onCancellationRequested(() => clearTimeout(timer));
					timer = setTimeout(() => {
						reject(new Error("Copilot timeout"));
						token.cancel();
						this.fail();
					}, ms);
				}),
			]);
		} finally {
			clearTimeout(timer);
			token.dispose();
		}
	}
	async start(open: (stdout: (bytes: Uint8Array) => void, signal: AbortSignal) => Promise<Pipe>) {
		if (this.closed || this.opening) return;
		const { signal } = this.launchAbort;
		this.opening = open((bytes) => {
			if (!this.input.destroyed) this.input.write(bytes);
		}, signal);
		try {
			const pipe = await bounded(
				Promise.race([
					this.opening,
					new Promise<undefined>((resolve) =>
						signal.addEventListener("abort", () => resolve(undefined), { once: true }),
					),
				]),
				12000,
			);
			if (!pipe || this.closed) return this.closing;
			this.pipe = pipe;
			void pipe.exited.then(
				() => this.fail(),
				() => this.fail(),
			);
		} catch (error) {
			if (this.closed) return this.closing;
			this.fail();
			throw error;
		}
		this.rpc.listen();
		await this.request("initialize", {
			processId: null,
			rootUri: null,
			capabilities: { window: { showDocument: { support: true } }, textDocument: { inlineCompletion: {} } },
			initializationOptions: {
				editorInfo: { name: "Pi Roam", version: "1.12.0" },
				editorPluginInfo: { name: "rcarmo.editor", version: "1.1.0" },
			},
		});
		await this.rpc.sendNotification("initialized", {});
		this.initialized = true;
		await this.rpc.sendNotification("workspace/didChangeConfiguration", {
			settings: { telemetry: { telemetryLevel: "off" } },
		});
		if (this.status.kind === "starting") this.set({ kind: "login" });
	}
	beginSignOut() {
		this.signingOut = true;
		this.current = undefined;
		this.active?.cancel();
		this.set({ kind: "signingOut" });
	}
	async auth(action: "signIn" | "confirm" | "signOut") {
		if (action === "signOut") {
			if (!this.signingOut) this.beginSignOut();
			await this.request("signOut", {});
			this.signingOut = false;
			this.set({ kind: "login" });
			return;
		}
		if (action === "signIn") {
			if (this.status.kind !== "login") return;
			this.set({ kind: "starting" });
			const result = await this.request<{ status?: string; userCode?: string; command?: Command }>("signIn", {});
			if (result?.status === "AlreadySignedIn") {
				this.set({ kind: "ready" });
				return;
			}
			if (
				result?.userCode &&
				/^[A-Z0-9-]{4,32}$/.test(result.userCode) &&
				result.command?.command === "github.copilot.finishDeviceFlow"
			) {
				this.command = result.command;
				this.set({ kind: "device", code: result.userCode });
			} else this.set({ kind: "error" });
			return;
		}
		if (!this.command || this.status.kind !== "device") return;
		const command = this.command;
		this.command = undefined;
		this.set({ ...this.status, kind: "waiting" });
		const result = await this.request<{ status?: string } | null>("workspace/executeCommand", command, 900000);
		this.finish(result?.status);
	}
	private finish(status: string | undefined) {
		// The command is terminal, even when didChangeStatus sent an Error while
		// the code was still displayed. Never keep a completed flow in waiting.
		if (status === "OK" || status === "AlreadySignedIn") {
			if (this.status.kind !== "inactive") this.set({ kind: "ready" });
		} else if (status === "NotSignedIn") this.set({ kind: "login" });
		else if (status !== undefined || this.status.code) this.set({ kind: "error" });
	}
	async complete(source: string, cursor: number, language: string, tabSize: number, signal?: AbortSignal) {
		if (
			this.closed ||
			this.signingOut ||
			!this.initialized ||
			signal?.aborted ||
			cursor > source.length ||
			!["ready", "inactive"].includes(this.status.kind)
		)
			return null;
		if (source[cursor - 1] === "\r" && source[cursor] === "\n") cursor--;
		this.active?.cancel();
		this.current = undefined;
		const token = new CancellationTokenSource();
		this.active = token;
		const cancel = () => token.cancel();
		signal?.addEventListener("abort", cancel, { once: true });
		try {
			const textDocument = { uri: this.uri, version: ++this.version };
			const previous = this.doc;
			this.doc = source;
			if (previous === undefined) {
				const aliases: Record<string, string> = {
					ts: "typescript",
					tsx: "typescriptreact",
					js: "javascript",
					jsx: "javascriptreact",
					py: "python",
					rs: "rust",
					md: "markdown",
					sh: "shellscript",
					cs: "csharp",
				};
				const languageId = Object.hasOwn(aliases, language) ? aliases[language] : language || "plaintext";
				await this.rpc.sendNotification("textDocument/didOpen", {
					textDocument: { ...textDocument, languageId, text: source },
				});
				await this.rpc.sendNotification("textDocument/didFocus", { textDocument: { uri: this.uri } });
			} else {
				await this.rpc.sendNotification("textDocument/didChange", {
					textDocument,
					contentChanges: [change(previous, source)],
				});
			}
			if (token.token.isCancellationRequested || signal?.aborted || this.active !== token || this.closed)
				return null;
			const result = await this.request<{ items: Item[] }>(
				"textDocument/inlineCompletion",
				{
					textDocument,
					position: position(source, cursor),
					context: { triggerKind: 2 },
					formattingOptions: { tabSize, insertSpaces: true },
				},
				10000,
				token,
			);
			if (
				token.token.isCancellationRequested ||
				signal?.aborted ||
				this.closed ||
				this.active !== token ||
				this.status.kind !== "ready"
			)
				return null;
			const item = result?.items?.[0];
			if (!item) return null;
			const offer = suggestion(item, source, cursor, ++this.sequence);
			if (offer) this.current = { item, id: offer.id, shown: false };
			return offer;
		} catch {
			return null;
		} finally {
			signal?.removeEventListener("abort", cancel);
			if (this.active === token) this.active = undefined;
			token.dispose();
		}
	}
	async feedback(id: number, event: "shown" | "accepted") {
		const current = this.current;
		if (!current || current.id !== id || this.closed) return;
		if (event === "shown" && !current.shown) {
			current.shown = true;
			await this.rpc.sendNotification("textDocument/didShowCompletion", { item: current.item });
		} else if (event === "accepted" && current.shown) {
			this.current = undefined;
			const command = current.item.command;
			if (command?.command === "github.copilot.didAcceptCompletionItem")
				await this.request("workspace/executeCommand", command);
		}
	}
	// This continues even if close() times out. After initialisation only a
	// daemon exit result (normal or forced), never an abort, clears the fence.
	private async retire() {
		const child = await this.opening?.catch(() => undefined);
		if (child && this.initialized) {
			try {
				await bounded(child.exited, 500);
			} catch {
				child.close();
				await child.exited;
			}
		} else if (child) {
			// A late child has received no input and cannot have started authentication.
			child.close();
			await child.exited.catch(() => {});
		}
		this.retirement.resolve();
	}
	close(): Promise<void> {
		if (this.closing) return this.closing;
		this.closed = true;
		this.launchAbort.abort();
		this.active?.cancel();
		this.current = undefined;
		this.command = undefined;
		const shutdown = async () => {
			if (this.initialized) {
				if (this.doc !== undefined)
					await this.rpc.sendNotification("textDocument/didClose", { textDocument: { uri: this.uri } });
				await this.request("shutdown", null, 1000);
				await this.rpc.sendNotification("exit");
			}
		};
		this.closing = bounded(shutdown(), 1500)
			.catch(() => {})
			.finally(async () => {
				this.rpc.dispose();
				this.input.destroy();
				this.output.destroy();
				this.doc = undefined;
				await bounded(this.retire(), 3000).catch(() => {});
			});
		return this.closing;
	}
}
