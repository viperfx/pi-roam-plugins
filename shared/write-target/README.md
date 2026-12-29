# Worker write target

Use `resolveWriteTarget` before a worker creates a file or replaces one at a caller-supplied path. Draw.io uses it for validated diagram XML; Office uses it for generated workbooks and documents; Images and CRM use it after enforcing their workspace-relative path policies. Each worker decides which formats and callers to accept and performs its own write.

## Adopt it

Import `resolveWriteTarget` from [the worker entry point](worker.ts). Resolve the caller's path with `env.absolutePath`, and validate the format and the content before calling the helper: it may create missing parent folders.

```ts
const target = await resolveWriteTarget(env, fullPath, overwrite, ctx);
const written = await env.writeFile(target, content, ctx);
```

For paths within the working folder, the nearest existing ancestor must resolve within that folder before the helper creates directories. The check also applies when the output folder prefix at working-folder depth resolves to the same canonical path. This depends on the machine returning the same spelling for equivalent paths; the SDK does not expose directory identity. A path outside that scope is allowed if the worker has write access. A final symlink is refused, and a regular file can be replaced only with `overwrite: true`.

For a reviewed write, call with `{ preview: true }` as the fifth argument to resolve and validate a target without creating folders. Pass that result back as `{ expectedTarget }` on the confirmed call. A changed canonical target is refused before missing folders are created. The caller still owns approval, content validation and the overwrite choice.

These are best-effort pathname checks. `ExecutionEnv.writeFile` has no no-follow or exclusive-create option. Another process can replace the target or any directory on the path between operations. The helper is not an authorization boundary, an atomic overwrite check or a compare-and-swap.

Run the Draw.io and Office worker tests separately with `SELECTED_PLUGINS=<slug> bun run test:plugins`. Each stages the plugin with `shared/` and checks nested creation, overwrite and the path policy. The [Images worker test](../../plugins/images/test/worker.test.ts) checks that Images refuses to replace a file without `overwrite: true`, rejects symlinked paths and skips the write if the session moves.
