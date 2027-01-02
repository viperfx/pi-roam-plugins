# Steward

A Steward makes selected chat models from an existing provider available in one place. Auto can choose from a separate model list when enabled.

Select a Steward model the same way you select any other model. Steward supplies no agent tools. Non-whitelisted models have no definition through Steward and direct requests for them are refused. Only server facets can read `rcarmo.steward.masking` and check a delegation with `rcarmo.steward.account-access`. Agents cannot inspect masked models or grant access.

A person chooses an upstream in Steward Settings. They need Configure on the Steward, Manage on the provider, and Share in the provider’s home. The person also uses **Disable here** on the upstream provider in each folder where direct access is unwanted. Agents cannot perform either step through Steward. In Settings, a person uses **Whitelisted models** for direct selection and **Routed models** for Auto. The routed list follows the direct whitelist until first edited, after which the lists are independent. An empty direct whitelist can still leave Auto available. Auto is unavailable when its routed list is empty or no routed model is offered by the upstream.

Auto shows the model name in parentheses below the reply and in that conversation’s composer. The label identifies the answering model, not the classifier, including when the answering model is not directly selectable. It adds no text to the next model request. You can mention any model in a reply or tool argument without selecting it.

When the classifier fails, Auto uses the least powerful available routed model unless a person chooses another fallback. If Steward reports that it cannot safely resume a tool round, tell the person to start a new turn. Do not retry the same tool result through a different model.

Steward filters the configured authorization for each upstream dispatch before a caller sees a reply. Adapters are trusted code: credentials they obtain or generate internally, including Amazon Bedrock's ambient AWS credentials, are not observable to Steward. Tell the person to use an adapter they trust not to emit those credentials. The temporary broker uses the selected prompt-cache retention but does not warm caches in the background.
