# pi-roam-projects

The Projects plugin for Pi Roam (`benv.projects`). [docs/reference.md](docs/reference.md) says what it does, and under
"Develop" how to check, try and release it.

- This repository is public. Commits, tests, docs and demo data name no private repositories, machines or customers.
- The plugin's name, `benv.projects`, and its kinds' names are what Pi stores projects under. Never change one. A change to
  what is stored needs a new version with a migration: read `pi:data` in Pi's docs first.
- `server.ts`, `web.tsx`, `worker.ts`, `plugin.ts`, `messages.ts` and the contracts stay in the top folder, where Pi looks for
  them; everything else is in `src/`.
- Someone's Pi may run the plugin straight from a checkout, where **Apply** takes every edit, finished or not. Work in a
  git worktree.
- Node must be 26.15.1 or newer. With an older one the page tests hang.
- Before you commit: `npm run format`, `npm run check` and `npm test`.
- What people notice goes into `CHANGELOG.md` under Unreleased, and into the reference. The README stays short.
- Pictures are plain Markdown images with alt text that reads as a sentence: Pi's own plugin page shows only that text.
