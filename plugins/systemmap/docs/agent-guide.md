# Trace and update a System Map

When someone wants to follow a path or explain a bottleneck, read the shared map and its current revision. Use temporary guidance for a walkthrough and saved edits for lasting changes.

## Find or create the map

Inspect `api("rcarmo__systemmap__map")` in Code Mode. Find the Thing ID with `pi__things__workspace__things({ kind: "rcarmo__systemmap__map" })`. To create a map with Editor access, use `rcarmo__systemmap__map__make({ name, spec })`. Omitting the spec and example loads sample data.

Open with `pi__things__workspace__open({ thing: map })`. Call `rcarmo__systemmap__map__read({ map })` for IDs, revision and live views. `rcarmo__systemmap__map__view({ map, focus: { loop } })` renders SVG without moving anyone’s view.

## Guide or edit

With Edit access, use `rcarmo__systemmap__map__highlight({ map, revision, nodes })` to guide viewers. Guidance expires after five minutes or a revision change. A person chooses **Show guide** to frame marked cards and **Back to previous view** to return. This does not save the map.

Use `rcarmo__systemmap__map__change({ map, revision, changes })` for card edits and `rcarmo__systemmap__map__sample({ map, revision, samples })` for chart readings. On conflict, reread and reconcile. Confirm before deleting cards or replacing the whole spec.

In the map’s own session, `rcarmo__systemmap__map__script({ map, revision, name, code, seconds })` proposes a disabled chart script. `rcarmo__systemmap__map__sources({ map, revision })` lists redacted settings. To adjust a disabled script’s inputs, pass `set` with its `name` and `version`; check `api("rcarmo__systemmap__map")` for the available fields. Neither tool reads source data. Use a public HTTPS URL for web data or a workspace file for local data. Keep secrets out of both. Only a Pi owner with edit access can test, enable or remove scripts. All viewers can see the results.

`rcarmo__systemmap__map__close({ map })` requests closure of a session-owned tab. Scheduled scripts keep running.
