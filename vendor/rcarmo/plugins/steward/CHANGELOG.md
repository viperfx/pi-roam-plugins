# Changelog

## [0.2.2] - 2026-12-30

- Let Subscriptions check the current delegation at both provider homes before showing an account behind a Steward. Existing masking clients can keep using the same contract.

## [0.2.1] - 2026-12-29

- Mark the plugin experimental and say so at the top of its README. No behaviour change.

## [0.2.0] - 2026-12-29

- Migrate saved settings on reload without dropping an existing upstream approval.
- Choose Auto’s routed models separately from the directly selectable models. A model can answer through Auto without appearing in the model picker. Its name still appears on the reply and in Usage.
- Keep existing Auto routing until you edit **Routed models**. An explicitly empty list makes Auto unavailable, even when direct models remain.

## [0.1.1] - 2026-12-29

- Show the model Auto chose in parentheses under the reply and in the composer. Count usage against that model while keeping Auto selected.
- Apply the allowlist to model selection, not mentions of model names in replies or tool arguments. Keep upstream diagnostics and credentials private.
- Continue portable tool rounds when a provider returns signed reasoning or a native call ID that Steward replaces.

## [0.1.0] - 2026-12-29

- Steward Thing that wraps an upstream model provider in a place and exposes only a whitelist of its models, with the PowerToys dual-list editor, provider-level enforcement, and an empty whitelist exposing nothing.
- Folder-scope hiding through the host's Disable here on the upstream provider.
- Shared masking hook for Subscriptions and other server facets. Classifier usage is reported without the classifier’s upstream identity.
- Requests use the native provider adapter in a private worker on the Pi. The calling session receives filtered chat responses and never receives upstream authentication. Setting up delegation requires Manage on the provider and Share in its home workspace.
- Optional Auto routing among whitelisted models only, with a selectable low-cost router model, least-to-most-powerful ordering, and least-powerful fallback when routing fails.
