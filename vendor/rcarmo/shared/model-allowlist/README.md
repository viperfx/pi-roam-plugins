# Model allowlist

Use the pure helpers in [model-allowlist.ts](model-allowlist.ts) to keep a bounded list of `(provider, model)` pairs and apply it to the `ProviderRows[]` a plugin is offered. The module normalises stored configuration, filters and partitions offered rows for a dual-list editor, merges rows from several sources, and groups and ranks models with the same fuzzy/prefix search as Pi Roam's standard `ModelPicker`. It imports only host types, so any facet can use it; it reads no preferences, checks no permissions and stores nothing.

## Adopt it

Import from `../../shared/model-allowlist/model-allowlist.ts` (adjust the relative path to the importing file). Normalise whatever you loaded before trusting it, then filter or partition the offered rows:

```ts
import {
	filterProviderRowsForAllowlist,
	normalizeModelAllowlistConfig,
	partitionAllowlistProviderRows,
} from "../../shared/model-allowlist/model-allowlist.ts";

const config = normalizeModelAllowlistConfig(storedValue);
const visible = filterProviderRowsForAllowlist(offeredRows, config);
const { availableRows, allowedRows } = partitionAllowlistProviderRows(offeredRows ?? [], config.models);
```

`normalizeModelAllowlistConfig` trims and deduplicates entries, drops malformed ones, caps the list at `MAX_MODEL_ALLOWLIST_ITEMS` and labels at `MAX_MODEL_LABEL_LENGTH`, and defaults a missing `enabled` to `true`. `partitionAllowlistProviderRows` keeps allowlisted models that are not currently offered, using their stored `modelName`/`providerLabel`, so an editor can show and remove them. `listedProviders`, `groupedModels` and `rankedModels` provide the grouped, searchable listing; `addModelsToAllowlist` and `removeModelsFromAllowlist` turn editor selections back into a normalised config.

## Consumers and the decisions they own

PowerToys and the Steward share this module, and they deliberately differ where the module stops:

- **Storage scope.** PowerToys stores the config as a personal preference (`rcarmo.powertoys.model-allowlist`); the Steward stores its own provider configuration. Neither reads the other's copy.
- **Empty-list semantics.** PowerToys treats an enabled empty list as "allow everything", which is what `filterProviderRowsForAllowlist` does: an undefined config, `enabled: false`, or an empty `models` list returns the offered rows unchanged. The Steward is fail-closed — an empty whitelist allows nothing — so it must guard the empty case itself instead of relying on that passthrough.
- **Enforcement.** PowerToys filters its model picker and subagent model selection; the Steward applies its whitelist where it offers models. The module only computes rows; where a consumer enforces the result, and whether an already-active model is preserved (`preserveChoice`), is the consumer's call.

Permissions are likewise consumer-owned: loading, saving and acting on a config must go through the consuming plugin's own preference or configuration access checks. Sharing this source grants no access to another plugin's stored list.

## Test

`model-allowlist.test.ts` beside the module covers normalisation, filtering (including the empty-list passthrough), partitioning with an offline entry, and ranked search; it runs as part of `bun run test:repo`. Each consumer also tests its own storage, empty-list semantics and enforcement — PowerToys in `plugins/powertoys/test/model-allowlist.test.ts`. Stage `shared/` alongside `plugins/` when testing a single plugin.
