// A thin HTTP client for the self-hosted Vercel Board's `/api/board` routes (DEPLOYMENT.md §5). Pure and injectable:
// the token and `fetch` are parameters, so every request's shape (method, path, headers, body) unit-tests against a
// mock without a live board. The Pi server (which cannot call MCP but can make plain HTTP) uses this against
// `http://127.0.0.1:4100/api/board` with the local owner token (`local:user:viperfx`, the board owner).
//
// Identity: every write carries `x-board-profile: <prefix>/<session>` so the board shows "pi via viperfx" and each
// Roam session is its own actor. Reads (list/get/inbox) need no profile and run as the bare owner, which owns every
// task — so the deliver-back loop can read any task it created regardless of the profile that created it.

/** The part of a board task message this plugin reads. The board returns much more; we keep only what we use. */
export interface BoardTask {
	readonly id: string;
	readonly channel: string;
	readonly text: string;
	readonly thread: string;
	readonly labels: Readonly<Record<string, string>>;
	readonly createdAt: string;
	readonly state: string;
	readonly result: string | null;
	readonly reason: string | null;
	readonly epoch: number;
	/** When the current claim's lease expires (ISO), or `null` when the task is unclaimed / the board omits it. */
	readonly claimUntil: string | null;
	/** The task creator's board actor (the delegating profile, e.g. `local:user:viperfx+pi/<session>`); `""` if absent. */
	readonly creator: string;
}

/** A reply in a task's thread (used when delivering a completion back to the origin session). */
export interface BoardReply {
	readonly id: string;
	readonly text: string;
	readonly author: string;
	readonly createdAt: string;
}

/** A task with its thread replies, as `getTask` returns it. */
export interface BoardTaskDetail extends BoardTask {
	readonly replies: readonly BoardReply[];
}

/** The claim a successful claim returns: `epoch` + `token` go on every write the claim then makes, until `until`. */
export interface BoardClaim {
	readonly epoch: number;
	readonly token: string;
	readonly until: string;
}

/** A page of inbox events (the doorbell): a generic "something changed" signal plus the cursor to resume from. */
export interface InboxEventsPage {
	readonly events: readonly unknown[];
	readonly cursor: string;
}

export interface BoardClientOptions {
	/** The API base, e.g. `http://127.0.0.1:4100/api/board` (no trailing slash). */
	readonly base: string;
	/** Reads the owner token fresh per call (it rotates on each `vb serve` restart). */
	readonly token: () => string;
	/** Injectable for tests; defaults to the global `fetch`. */
	readonly fetchImpl?: typeof fetch;
}

interface RequestOptions {
	readonly method?: "GET" | "POST";
	readonly body?: unknown;
	/** The `x-board-profile` for a write, e.g. `pi/<session>`. Omitted for reads (bare owner). */
	readonly profile?: string;
	/** A per-request deadline; on timeout the request aborts and the call rejects. */
	readonly timeoutMs?: number;
}

/** Extracts the fields this plugin reads from a board message-with-task view. */
function toTask(message: {
	id: string;
	channel: string;
	text: string;
	thread: string;
	labels?: Record<string, string>;
	createdAt: string;
	by?: { actor?: string } | null;
	task?: {
		state?: string;
		result?: string | null;
		reason?: string | null;
		epoch?: number;
		// The board may carry the live claim lease under a few shapes; read best-effort and tolerate its absence.
		until?: string | null;
		claim?: { until?: string | null } | null;
		claimUntil?: string | null;
	} | null;
}): BoardTask {
	return {
		id: String(message.id),
		channel: message.channel,
		text: message.text ?? "",
		thread: message.thread,
		labels: message.labels ?? {},
		createdAt: message.createdAt,
		state: message.task?.state ?? "open",
		result: message.task?.result ?? null,
		reason: message.task?.reason ?? null,
		epoch: message.task?.epoch ?? 0,
		claimUntil: message.task?.claim?.until ?? message.task?.claimUntil ?? message.task?.until ?? null,
		creator: message.by?.actor ?? "",
	};
}

export class BoardClient {
	readonly #base: string;
	readonly #token: () => string;
	readonly #fetch: typeof fetch;

	constructor(opts: BoardClientOptions) {
		this.#base = opts.base.replace(/\/+$/, "");
		this.#token = opts.token;
		this.#fetch = opts.fetchImpl ?? fetch;
	}

	async #request<T>(path: string, opts: RequestOptions = {}): Promise<T> {
		const headers: Record<string, string> = {
			authorization: `Bearer ${this.#token()}`,
			"content-type": "application/json",
		};
		if (opts.profile) headers["x-board-profile"] = opts.profile;

		const controller = opts.timeoutMs !== undefined ? new AbortController() : undefined;
		const timer =
			controller && opts.timeoutMs !== undefined ? setTimeout(() => controller.abort(), opts.timeoutMs) : undefined;
		try {
			const res = await this.#fetch(`${this.#base}${path}`, {
				method: opts.method ?? "GET",
				headers,
				body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
				signal: controller?.signal,
			});
			if (!res.ok) {
				const detail = await res.text().catch(() => "");
				throw new Error(`viperfx.board: ${opts.method ?? "GET"} ${path} -> ${res.status} ${detail}`.trim());
			}
			return (await res.json()) as T;
		} finally {
			if (timer !== undefined) clearTimeout(timer);
		}
	}

	/** Who the token authenticates as (`GET /me`). */
	async me(): Promise<{ actor: string; handle: string }> {
		return this.#request("/me");
	}

	/** Creates a task (a new thread) in `channel` with `labels` (`POST /tasks`), as `profile`. */
	async createTask(args: {
		readonly channel: string;
		readonly text: string;
		readonly labels?: Readonly<Record<string, string>>;
		readonly needs?: readonly string[];
		readonly profile: string;
		readonly timeoutMs?: number;
	}): Promise<BoardTask> {
		const body: Record<string, unknown> = { channel: args.channel, text: args.text };
		if (args.labels && Object.keys(args.labels).length > 0) body.labels = args.labels;
		if (args.needs && args.needs.length > 0) body.needs = args.needs;
		const res = await this.#request<Record<string, unknown>>("/tasks", {
			method: "POST",
			body,
			profile: args.profile,
			...(args.timeoutMs !== undefined ? { timeoutMs: args.timeoutMs } : {}),
		});
		// The board returns the created task; tolerate a `{ task }` wrapper, a `{ message }` wrapper, or a bare
		// message-with-task view. Pick the first candidate that actually carries a message `id` (the nested `.task`
		// field — the task's state — is not a message view, so a bare response is not mistaken for a wrapper).
		const hasId = (v: unknown): v is Parameters<typeof toTask>[0] => typeof v === "object" && v !== null && "id" in v;
		const view = [res.task, res.message, res].find(hasId);
		if (!view) throw new Error("viperfx.board: POST /tasks returned no task");
		return toTask(view);
	}

	/** Lists tasks in `channel` (`GET /tasks`); `state` defaults to open, `all` for every state. */
	async listTasks(args: {
		readonly channel: string;
		readonly state?: string;
		readonly labels?: Readonly<Record<string, string>>;
		readonly timeoutMs?: number;
	}): Promise<BoardTask[]> {
		const params = new URLSearchParams({ channel: args.channel });
		if (args.state) params.set("state", args.state);
		for (const [k, v] of Object.entries(args.labels ?? {})) params.append("label", `${k}=${v}`);
		const res = await this.#request<{ tasks?: { message: Parameters<typeof toTask>[0] }[] }>(
			`/tasks?${params.toString()}`,
			args.timeoutMs !== undefined ? { timeoutMs: args.timeoutMs } : {},
		);
		return (res.tasks ?? []).map((t) => toTask(t.message));
	}

	/** Reads one task and its thread replies (`GET /messages/:id`; a task's id is its root message's id). */
	async getTask(id: string, opts: { readonly timeoutMs?: number } = {}): Promise<BoardTaskDetail> {
		const res = await this.#request<{
			message: Parameters<typeof toTask>[0];
			replies?: { id: string; text: string; by?: { actor?: string }; createdAt: string }[];
		}>(`/messages/${encodeURIComponent(id)}`, opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {});
		const task = toTask(res.message);
		const replies: BoardReply[] = (res.replies ?? []).map((r) => ({
			id: String(r.id),
			text: r.text ?? "",
			author: r.by?.actor ?? "",
			createdAt: r.createdAt,
		}));
		return { ...task, replies };
	}

	/**
	 * Posts a reply on a task's thread (`POST /messages { re, text }`), as `profile`. A task's id is its root
	 * message's id, so `re` is the task id. Returns the new reply's id (best-effort; `""` if the board omits it).
	 */
	async replyToTask(
		id: string,
		args: { readonly text: string; readonly profile: string; readonly timeoutMs?: number },
	): Promise<{ id: string }> {
		const res = await this.#request<{ message?: { id?: string | number }; id?: string | number }>("/messages", {
			method: "POST",
			body: { re: id, text: args.text },
			profile: args.profile,
			...(args.timeoutMs !== undefined ? { timeoutMs: args.timeoutMs } : {}),
		});
		const replyId = res.message?.id ?? res.id;
		return { id: replyId === undefined || replyId === null ? "" : String(replyId) };
	}

	/** Claims a task by id (`POST /tasks/:id/claim`), returning the claim fence (`epoch` + `token`). */
	async claimTask(id: string, args: { readonly profile: string; readonly timeoutMs?: number }): Promise<BoardClaim> {
		const res = await this.#request<{ claim: BoardClaim }>(`/tasks/${encodeURIComponent(id)}/claim`, {
			method: "POST",
			body: {},
			profile: args.profile,
			...(args.timeoutMs !== undefined ? { timeoutMs: args.timeoutMs } : {}),
		});
		return res.claim;
	}

	/** Completes a claimed task (`POST /tasks/:id/complete`), fenced with the claim's `epoch` + `token`. */
	async completeTask(
		id: string,
		args: { readonly epoch: number; readonly token: string; readonly result?: string; readonly profile: string },
	): Promise<void> {
		const body: Record<string, unknown> = { epoch: args.epoch, token: args.token };
		if (args.result !== undefined) body.result = args.result;
		await this.#request(`/tasks/${encodeURIComponent(id)}/complete`, {
			method: "POST",
			body,
			profile: args.profile,
		});
	}

	/** Fails a claimed task (`POST /tasks/:id/fail`), fenced with the claim's `epoch` + `token`. */
	async failTask(
		id: string,
		args: { readonly epoch: number; readonly token: string; readonly reason: string; readonly profile: string },
	): Promise<void> {
		await this.#request(`/tasks/${encodeURIComponent(id)}/fail`, {
			method: "POST",
			body: { epoch: args.epoch, token: args.token, reason: args.reason },
			profile: args.profile,
		});
	}

	/** The doorbell: long-polls the caller's inbox for the next change (`GET /me/inbox/events?wait=…&after=…`). */
	async inboxEvents(args: { readonly after?: string; readonly waitSeconds: number }): Promise<InboxEventsPage> {
		const params = new URLSearchParams({ wait: String(args.waitSeconds) });
		if (args.after) params.set("after", args.after);
		return this.#request<InboxEventsPage>(`/me/inbox/events?${params.toString()}`, {
			// Allow the server-side long-poll to complete, plus a margin.
			timeoutMs: (args.waitSeconds + 10) * 1000,
		});
	}
}
