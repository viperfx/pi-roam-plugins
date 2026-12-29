# Send or check an operator alert

When someone asks for a notification, check the configured destinations and quiet hours before sending. To investigate a missing alert, inspect delivery status without sending a test.

## Check the audience

Inspect `api("rcarmo__notify")` in Code Mode. Call `rcarmo__notify__status({})` and check the configured channel flags, triggers, quiet hours and summariser. Recent deliveries cover this session only. A Pi owner manages channels and the full log in the UI.

Confirm the message can go to all configured channels. Keep secrets and private excerpts out of it. The optional summariser sends the original title and message to its provider. The local log retains even skipped messages.

## Send once

Use `rcarmo__notify__push__send({ title, message, priority: "normal" })`. Direct alerts work independently of automatic triggers. Use `priority: "high"` or `force: true` only with explicit permission to bypass quiet hours.

Check `delivery.status`, `channels` and `error`. A `sent` result means at least one channel accepted the alert. Report partial failures without repeating successful deliveries. Suppressed alerts do not go out later.

`rcarmo__notify__pane__open({})` lets an owner review deliveries. Closing the pane leaves alerts enabled.
