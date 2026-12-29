# File revision guard

Use `readRevisionText` and `createFileRevisionGuard` in a server facet that opens and saves bounded UTF-8 workspace files with optimistic revision checks. Each plugin still owns caller admission, live `placeReachNow` checks, pre- and post-canonicalisation suffix checks, format parsing and the write call itself.

## Adopt it

Create one `createFileRevisionGuard()` instance per server facet so concurrent holds on that facet share the same in-flight target set. Freeze `{ workspace, machine, path }` with each opened draft and reject target changes before saving. Re-check the caller's live machine reach and canonical path with `reachablePath` on every read and save before calling the helper:

```ts
import {
    createFileRevisionGuard,
    decodeStrictUtf8,
    fileRevision,
    readRevisionText,
} from "../../shared/file-revision/server.ts";

const saves = createFileRevisionGuard();

const opened = await readRevisionText(host.env, canonicalPath, MAX_BYTES, ctx);
// Later, after re-checking Use access, canonicalPath, suffix and domain format:
const encoded = new TextEncoder().encode(nextContent);
decodeStrictUtf8(encoded, MAX_BYTES); // enforce outgoing UTF-8, NUL and byte-size limits
const saved = await saves.checkAndWrite({
    env: host.env,
    path: canonicalPath,
    expectedRevision,
    maxBytes: MAX_BYTES,
    ctx,
    write: async () => {
        const res = await host.env.writeFile(canonicalPath, encoded, ctx);
        if (!res.ok) throw new Error(res.error.message);
        return fileRevision(canonicalPath, encoded);
    },
});
```

- `readRevisionBytes` and `readRevisionText` open regular files with `{ noFollow: true }`, close the reader on every exit path, return `undefined` for `not_found`, and reject files that exceed `maxBytes` or change size or modification time mid-read.
- `maxBytes` on `readRevisionBytes`, `readRevisionText` and `checkAndWrite` bounds **reads** of the existing file only. Consumers must independently validate outgoing encoded byte size, UTF-8 / NUL-byte invariants and domain format validity before writing.
- `decodeStrictUtf8` rejects NUL bytes and malformed UTF-8 while keeping a leading UTF-8 byte-order mark (`ignoreBOM: true`) and exact `\r\n` or `\n` line endings intact.
- `fileRevision` hashes `canonicalPath + "\0" + rawBytes` with SHA-256 (it does not include `env.id`). Consumers must bind drafts to `{ workspace, machine, path }` and re-verify the machine and canonical path on save.
- `checkAndWrite` keys in-flight writes by `${env.id}\0${canonicalPath}` within that guard instance, returns `{ ok: false, reason: "busy" | "missing" | "stale" }` without creating missing files or parent folders, and releases the slot in `finally`.

## Limitations

`ExecutionEnv.writeFile` has no kernel-level compare-and-swap or `O_NOFOLLOW` flag. `checkAndWrite` serialises saves inside one facet guard instance and re-reads the opened regular file immediately before `write`, but separate facet instances or external processes can still modify or replace the path between that check and `writeFile`. This helper is not an authorisation boundary.

Run [`file-revision.test.ts`](file-revision.test.ts) with `bun run test:repo`, and test each consuming plugin's server boundary independently.
