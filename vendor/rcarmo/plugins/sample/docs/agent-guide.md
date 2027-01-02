# Show a shared sample counter

When someone wants to demonstrate live workspace state, open an existing counter for the session. Read or increment the saved value with the matching Thing permission.

## Find and show the counter

Inspect `api("pi__things__workspace")` in Code Mode. Call `pi__things__workspace__things({ kind: "rcarmo__sample__counter" })` and match the name and home. Pass the row’s ID to `pi__things__workspace__open({ thing })`. This shows the counter to session viewers.

Call `rcarmo__sample__counter__read({ thing })` with Read on the Thing. With Write, call `rcarmo__sample__counter__increment({ thing })` to add one to the same saved value as the **+1** button. `{ incremented: true }` acknowledges one increment. Read the value instead of repeating an uncertain increment.

For a counter owned by this Coding session, a person with Send permission can review its name and count with **Send to Agent**. The reading can go stale.

## Close only the tab

Check `api("rcarmo__sample__counter")`. For a counter that lives here, `rcarmo__sample__counter__close({ thing })` requests closure of its mounted session tab. `requested: true` confirms dispatch only. The count survives.
