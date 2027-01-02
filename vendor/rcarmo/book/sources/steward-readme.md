# Steward

Let sessions in one workspace use only the models you approve from a provider, instead of the provider’s full list. An optional Auto model picks among a separate set, including models hidden from direct selection.

**Experimental.** Marked experimental on 2026-12-29. It changes which models a place can reach and how their cost is recorded. Try it in one workspace before rolling it out, and keep an eye on usage.

![Steward Settings showing the upstream provider, the direct whitelist, a separate routed model picker, the classifier, the fallback and the model order](https://rcarmo.github.io/pi-roam-plugins/assets/screenshots/steward-settings.png)

## How it works

Make a Steward in the folder you want to limit. In **Settings**, choose an existing provider and move up to 512 chat models from **Available** to **Whitelisted**. You need Configure on the Steward, Manage on the provider, and Share in the provider’s home. Choosing a provider authorises the Steward to use it in this scope. Steward rechecks that approval and the recorded homes before dispatch.

Open the upstream provider from the restricted folder and choose **Disable here**. This hides its direct entry from sessions in that folder and below. Those sessions can still select whitelisted models through Steward. Other providers and other folders keep their existing access. An empty whitelist exposes no models for direct selection. A direct request for a model outside the whitelist is refused even by ID.

Steward uses the upstream provider’s installed Pi Roam request adapter. This applies to built-in providers, compatible endpoints and third-party chat providers. Steward cannot wrap another Steward. A private, temporary worker on the Pi runs each upstream request through the native provider code. The allowlist controls which models you can select. You can mention any model in a message or tool argument. Authentication, provider configuration, raw diagnostics and the upstream endpoint stay out of that response. Tools run in the calling session.

The provider must live in a place that can contain a private session. The temporary worker connects through a local Unix socket before Steward sends the request. A remote runner cannot act as the broker. Requests have a 32 MiB transcript limit and bounded concurrency and event buffers. A server restart ends active requests. The broker does not persist the request transcript in its conversation.

Steward creates the private workspace without an agent role, records it, then grants the role. Its worker can start only once and only after Steward verifies that no provider is usable there. Steward then authenticates that worker locally and exposes the approved provider. A device policy that makes a provider usable before the worker starts causes Steward to refuse the request.

On restart, Steward removes recorded workspaces at their original location. If it cannot verify a workspace, it blocks access and reports it in the server log. A crash before the ownership record is saved can leave an empty private workspace with no upstream access. If Steward is removed before it can recover a recorded workspace, ordinary session access remains blocked, but the host no longer has Steward’s one-start check. Enable Steward again to let it reap recorded workspaces before removing the plugin.

## Auto routing

In **Settings → Auto routing**, use **Routed models** to choose up to 512 models from the current upstream provider. They do not have to be on the direct whitelist. Leave a model off the whitelist to make it available through Auto only. The routed list follows the direct whitelist until you first edit it. From then on the two lists are independent.

Turn on **Expose Auto model** to list Auto when at least one routed model is available. If you clear the routed list, Auto becomes unavailable; it does not revert to the direct whitelist. Unavailable models stay saved but cannot receive requests. Changing or clearing the upstream resets both lists.

Order the routed models from least to most powerful. Heuristics decide clear cases. The optional **Classifier model** handles uncertain tasks and can be outside both lists. Auto prefers the previous choice for suitable work. A supported tool round stays on the same routed model.

Auto shows the chosen model in parentheses below the reply and in the composer. The selector stays on Auto. The label stays out of the conversation sent to the model. Usage counts each response once under the chosen model. This also applies to models that are not directly selectable.

Auto advertises the input types, context size and thinking levels supported by every model it may select. For a new turn, if routing fails (for example, the classifier times out), Auto uses the least powerful model by default. Reorder the models or choose another fallback in Settings. Settings shows the last routing decision. Steward reports classifier usage under `steward/auto-classifier` without publishing the classifier’s upstream provider or model ID.

## Masking hook

Other plugins can read what each Steward masks from direct selection through the shared `rcarmo.steward.masking` contract: steward, place, upstream, exposed, masked and unavailable model ids, config revision and state, live as configuration changes. Admission is server-facet code only — never worker/session code, people or agents — so consumers must read it from their server facet and subagents cannot enumerate masked models. Subscriptions also checks the current delegation through the server-only `rcarmo.steward.account-access` contract before showing a hidden account. The masking list alone grants no access.

```mermaid
---
config:
  flowchart:
    curve: step
---
flowchart LR
  Upstream["Upstream provider"] --> Whitelist["Direct whitelist"]
  Upstream --> Pool["Routed models"]
  Whitelist --> Direct["Direct model selection"]
  Whitelist --> Hook["Masking hook"]
  Pool --> Auto["Auto"]
```

## Limits

Steward restricts model selection through its own provider. It does not remove model names from replies, tool arguments or the site-wide Usage ledger. Keep **Disable here** in effect where direct access is unwanted. If the recorded approval is lost, use **Renew approval** in Steward Settings.

Steward omits provider diagnostics and filters the configured authorization returned for each request before a reply reaches the calling worker. Provider adapters are trusted code: Steward cannot inspect credentials they obtain or generate internally, including credentials from Amazon Bedrock's ambient AWS chain. Choose an upstream adapter only if you trust it not to put those credentials in its output. The temporary broker applies prompt-cache retention to the request but does not run background cache warming. The host does not attest the calling conversation or the account generation used by a provider adapter, so Steward does not retain or restore native continuation handles or signatures. Portable tool rounds use local IDs and stay on their approved route. Steward passes the tool call and result to the adapter even when the response includes signed reasoning. If an adapter requires signed reasoning or other native state, the route changes or the temporary pin expires, start a new turn. Auto does not pick another model for that tool result.

## Installation

```sh
pi-roam plugin install git:github.com/rcarmo/pi-roam-plugins --yes
pi-roam plugin on rcarmo.steward
```
