# Decision requests

Agents ask for a decision in the session transcript and in Pi Roam’s Inbox. Pick one or more options, answer in your own words, or leave questions open for later.

![Workshop decision sheet with a suggested time, a private room note and a Send 1 of 2 button.](https://rcarmo.github.io/pi-roam-plugins/assets/screenshots/decisions-sheet.png)

## Reply to a decision

- Use the form in chat or open **Waiting for me** in Inbox. **Open full form** adds any review references and a general note field when more than one question remains. References are plain text.
- **Use suggestions** fills unanswered choices. It does not send anything. **Send** shares only answers to open questions and any visible general note. A note on its own answers the remaining questions. A partial reply keeps the request in Inbox.
- **Skip remaining** closes the unanswered questions and tells the agent you skipped them. It sends none of the draft and is not approval. Inbox’s own **Decline** closes the request without sending that message. Close the form without sending to keep the request open.
- Drafts are private to the signed-in person. Wait for a draft save before closing the page. If a second tab saves first, review the conflict before reloading the saved draft or keeping your edits. Replies are visible to readers of the conversation that asked.

Replying requires native answer permission and Read and Send in the originating session. A partial reply removes those questions for everyone. The first final reply or Skip closes the request. If the subagent that asked is archived, its form is read-only. Restoring it lets you continue with the remaining questions and your saved draft if the request is still open.

An agent can withdraw its request by ID from the conversation that asked it. Requests expire after seven days. The plugin does not add a separate pane or change Plan or Goals.

See the [agent guide](docs/agent-guide.md) for the tool and portable skill.

## Installation

```sh
pi-roam plugin install git:github.com/rcarmo/pi-roam-plugins --yes
pi-roam plugin on rcarmo.decisions
```
