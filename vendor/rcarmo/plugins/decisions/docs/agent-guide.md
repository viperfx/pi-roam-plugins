# Ask a person for a decision

Raise a native request in the conversation that needs a person’s decision. A receipt means the request exists. Only a later reply tells you what the person chose.

## With Decision requests enabled

Discover `rcarmo__decisions__ask_person` in Code Mode before calling it. It takes `about`, 1–6 `questions`, an optional `summary`, and up to three `look` references (`{ name, at }`). A choice question needs 2–6 distinct choices and `suggested` with exact choices or `[]`. Set `several: true` when more than one choice is allowed. Omit these three fields for a question in words. Review references are inert text, not attachments, links, or access grants. Give enough context to answer without reading the session first.

There is no destination argument. The request belongs to the calling conversation, including a subagent’s. The immediate result is `{ request, status }`. Keep the request ID. The person’s replies arrive as later inputs. A reply’s `selected` list contains the exact choices; `words` contains the person’s explanation. A partial reply lists questions in `stillOpen`; wait for a later reply on those questions. If nothing useful can continue, end the turn instead of polling. To retire an obsolete request, use the built-in `pi__things__workspace__withdraw` with its exact `request` ID in the owning conversation.

Only people use the form in chat or Inbox. Choosing a suggestion edits the draft; it is not a reply. **Skip remaining**, expiry, withdrawal and a native decline are not approval. A native decline outside **Skip remaining** closes the request without this plugin sending a message. The person’s saved draft is private; sent text is visible to readers of the exact conversation. Do not request passwords, tokens or private records.

## Portable skill

Copy the `ask-person/SKILL.md` file from `plugins/decisions/skills/` to `~/.config/pi/skills/ask-person/SKILL.md` on the agent’s machine or `.pi/skills/ask-person/SKILL.md` in one project. This is a manual step; enabling the plugin does not copy or enable skills. The skill also works without this plugin: it discovers Pi’s built-in Question tool, then falls back to chat if neither tool is present.
