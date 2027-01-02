# Target picker

`TargetPicker` is a controlled, compact Elanor dropdown for choosing an inline view target or option. Portainer uses it for endpoints and Docker environments, Proxmox for clusters and the SSH Machine linked to a guest, Viewer for image backdrops, and Draw.io for read-only diagram pages. Dream and Notify use it to choose a note excerpt or delivery record to send. Daisy uses it to choose a scan machine. Flint, Mindmap, Restic and System Map also use it for inline options.

Import `TargetPicker` from `../../shared/target-picker/target-picker.tsx` in a catalog plugin's web facet. Pass a translated `label` for the trigger, readonly `items` with unique `{ value, label }` pairs, the current `value`, and an `onChange` callback. The component accepts branded string IDs as well as plain strings and ignores null selections. Convert numeric IDs to and from strings in the caller.

Supply a current value from the available items, or `null` with a translated `placeholder` to require an explicit choice. The caller filters targets by access, decides whether to render a picker for zero or one target, and picks a fallback when a target disappears. Use `disabled` while a pending action must keep its target. Keep fetching, navigation, and preferences in the plugin.

When staging a plugin in isolation, retain the catalog's `plugins/` and `shared/` layout so Pi Roam can bundle the component and its CSS module. No dependency on another plugin is required.
