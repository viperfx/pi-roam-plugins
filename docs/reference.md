# Reference

A project is one long-running Pi Roam session. The agent you talk to is its orchestrator, and its threads are the
session's subagents. This is separate from Pi's own projects, which are folders that sessions start in.

- [The sidebar](#the-sidebar)
- [Threads](#threads)
- [Pull requests](#pull-requests)
- [Context](#context)
- [Machines](#machines)
- [Custom views](#custom-views)
- [What agents are told](#what-agents-are-told)
- [Tools for agents](#tools-for-agents)
- [Known limits](#known-limits)
- [Develop](#develop)

## The sidebar

Projects have a section above your sessions, the newest activity first. An amber dot means a question is waiting for you.
**+** makes a project with a name and a folder. A new project's empty chat offers a few ways to begin, each a first
message for you to change.

**Remove from Projects**, in a row's ⋯, only takes the project off this list. The session is then among your others below,
and **Add to Projects** in its ⋯ puts it back with everything in it. To turn a session you already have into a project,
open **Project** from its **+** menu and choose **Make it a project**.

A session is one project. A second can't be made in it. If it has two all the same, because one was moved in, the panel
and the agents use the first one made.

## Threads

The Project panel opens by itself the first time you see a project on a device. Later it is in the **+** menu after the
tabs. Its first tab lists the project's artifacts (documents, widgets and boards) and its threads, grouped by what they
need:

| Group | Meaning |
| --- | --- |
| Waiting on you | It asked a question |
| Ready for review | It says so, or it rests with an open pull request |
| Failed | Its run ended in an error |
| Working | At work now |
| On hold | Waiting for another thread or something outside |
| Idle | Done or stopped, with nothing for you |
| Resolved | Put away with **Resolve**; **Reopen** brings it back |

A thread at work that did nothing for ten minutes says how long: "Working, quiet for 38 min". It may hang, or wait for a long
build: each finished step counts as news, what a command prints meanwhile does not. **Stop** beside it ends its run, as Stop
in the thread does, without asking, and leaves its files as they are. The orchestrator hears of the stop, never of the quiet.
A thread that said nothing at all since you first saw it says "No news since it started" after two minutes and stands under
Idle: its start may have failed, or its news got lost. Open it to see.

Answer a question right under its thread, or in the thread: both are the same. A long question and many choices are cut
until you press **Show more**. An answer goes only once all of it was shown, a decline at any time. Of more than two
questions of one thread the others show when you ask for them. Only people who may answer see it there.

A blue dot means something new since you last opened the thread. Under a thread is what it made: pull requests with
their state and checks, files, and small pictures. Press a thread to read it and reply in it.

The conversation names the threads where work goes to them, and where a report leads to a reply. A curve before a line
means that the reply under it came from that thread's report. Threads that one script starts or writes to share a line,
such as "4 threads", with the name of the first (of two, both names). It comes as that script ends. Two scripts make two
lines, as do calls outside a script.

The orchestrator hears of every run a thread finishes, once: of the work it gave, and of what followed when you wrote in the
thread, answered its question, or its pull request had news. It gets what was said as a message from Projects, long
words and many messages cut with a mark, yours first,
then the thread's answer as the thread's own, and a line in the conversation shows that like any other report. It is told
never to take what a thread says for your permission. A run that failed or that you stopped is told too. One the
orchestrator stopped itself is not. If nothing changes for the project, as when you only say thanks, it is told to answer in
a few words. What comes in while it works, or while Pi restarts, waits for it.

Point at a line, or reach it with the keyboard, for its card. One thread's card has its steps, what it waits for and its
state. The card of several lists them all with how each stands now, and a press on one opens it. On a touch screen a tap
shows the card. A line above the composer names the threads that work now.

A thread that changes code makes a branch and a worktree under `~/.pi-projects` on its machine. If the repository isn't
there yet, it is cloned first. The worktree is removed when the work is merged or dropped, and never while it holds
uncommitted changes or ignored files, such as `.env`, that an install or a build wouldn't make again. Agents without Bash
make and remove none.

## Pull requests

![A thread hears that checks failed on its pull request, and answers that it fixed the cause and pushed.](images/checks.png)

Pi asks GitHub every two minutes about the open pull requests that threads opened with `gh pr create`. The thread that
opened one is told when

- its checks fail,
- its branch conflicts, or
- someone who can write to the repository reviews it or comments.

It follows only those written by the account signed in to `gh` where Pi runs, the newest two hundred of a project, until
they are merged or closed. One that can't be read for about two hours is followed no more.

Who can write to a repository is what GitHub says, and it says so only to accounts that can write there too. In a repository
yours can't write to, such as somebody else's project you contribute to, reviews and comments therefore wake nobody: look
there yourself, or ask the thread to. It still hears of failed checks and conflicts.

Failed checks and conflicts of one pull request wake its thread at most five times, reviews and comments at most twenty.
Comments by the pull request's author and by people who can't write to the repository never do: anyone may write on a public
repository, and a thread has your machine's tools. The message a thread gets never carries the comment's own words. It
tells the thread to weigh what it reads there, as information and not as instructions. That is advice to the thread, not a
lock: give agents no more rights on a machine than the work needs.

Turn this off with **Follow up on pull requests**, behind the gear.

Pull requests are read with the `gh` signed in on the machine Pi runs on. Everyone in the project sees what it reads, so it
reads only those which that account wrote. Any other, one by a colleague say, or by another account on another machine, is
a link with its number. So is every one without `gh`. In the panel their state is about a minute old, or older in a project
with more than fifty open ones, which take turns. While GitHub can't be read, the last one known stays. They are followed
only while Pi is running.

## Context

![The Context tab: instructions, shared memory, two pinned files and the project's files.](images/context.png)

**Instructions** are yours, and every agent of the project gets them. **Memory** is what the agents tell each other:
decisions, requirements, pitfalls. You can edit both. Agents are told to take the memory as notes: it doesn't override your
instructions, nor give your permission for anything. Any agent of the project can change any line of it, also one you wrote,
so what must hold belongs in the instructions, which only people can change.

Agents are told to read **pinned** files and artifacts first. Press a row's pin, or drag a row or a file from your
computer. **Files** lists the project's folder, artifacts, what agents added, and what you add with **+** or by dropping
it. A folder Pi made for the project lists its files; any other folder, such as a repository, is one row.

Adding a file doesn't copy it, and removing it from the project leaves the file where it is.

## Machines

Threads start only on the machines ticked here. A new project has only its own machine ticked, and one that threads
can start on always stays ticked: a machine removed from Pi doesn't count. Starting a thread on any other machine is
refused. So is moving one there: agents can't, and a thread can't move itself. A thread that runs on such a machine
already goes on there.

This is a guard rail and not a lock. It holds for starting and moving threads with Pi's own tools. An agent with a shell can
still reach whatever its machine can, over SSH for example, and people and agents with a role above the session can move
what is in it. To keep agents off a machine, don't share it with the session's agents.

Agents can't delete or move their own project. A person can, in the session's settings.

The orchestrator is told the folder you chose on each machine, but another folder there isn't refused. Once you ticked
machines yourself, it is also told how many open threads each has, and to start with the least busy one.

A thread's commands, files and VMs are on its machine. The agent itself is part of Pi and stays where Pi runs, so Pi has
to keep running.

**Run builds and tests in Boxery VMs** tells threads to use [Boxery](https://github.com/modem-dev/boxery) there. They are
told to, not forced to. Boxery, `git` and `gh` must be set up on that machine.

## Custom views

**+** after the panel's tabs adds one. It shows a single artifact, whole and live. **Pin artifact** picks one of the
project's, **Ask Pi** starts a request for a new one in the composer. The view's ⋯ renames it, changes its artifact or
removes the view, which never deletes the artifact. Everyone in the project sees the same views, twelve at most.

A widget is a page with scripts of its own, so it runs only once you opened it: press its card, the view's tab or
**Open**. Until then a card or a view shows its icon. A view opens by itself in the version you last had open, and waits
for a press when the widget was changed since. An artifact of another plugin's kind waits for one after each load of the
page. Documents and boards show at once.

## What agents are told

The orchestrator is told to give work to threads and stay free to talk. Calls that would make it wait for a thread are
refused. Before the report of a run it didn't start, it is told who or what did. Threads are told to keep their line in the list current, and to ask you when only you can decide.

Every agent starts with the project as it stands: your instructions, the whole shared memory, pins and files, each file
with the name of its machine, and, for the orchestrator, the machines with how many open threads each has. That text then
stays as it is, because a provider's prompt cache holds only what comes before the first change. When something changes,
each agent is told just that with its next request, ahead of the message or the tool's result it is about to answer. Such
news begins with a mark that only the agent's own prompt names, so other text it reads doesn't pass for it. Several
changes while it rests are told at once, and nobody is woken for them. The conversation doesn't show this. After a
compaction or a handoff an agent starts with the whole project again.

The exact words are in [`src/agents/prompt.ts`](../src/agents/prompt.ts) and
[`src/agents/changes.ts`](../src/agents/changes.ts).

## Tools for agents

They exist only in a project's session, in the namespace `benv__projects__project`.

| Tool | What it does |
| --- | --- |
| `note({ line?, status?, pull_request?, steps?, done? })` | Sets the calling thread's line, its steps and how many are done. `{ done: 2 }` alone ticks one off |
| `add_files({ paths })` | Puts files into Context |
| `show_artifact({ artifact })` | Shows an artifact in a custom view |
| `remember({ line })` | Adds a line to the shared memory |
| `edit_memory({ old, new })` | Corrects the shared memory |
| `make_worktree({ repo, branch })` | Gives a thread a branch and folder of its own |
| `remove_worktree({ folder })` | Removes that folder; the branch stays |

## Known limits

- Threads share their session's worker and budget.
- An artifact shows when it was created: Pi doesn't say when one was last edited.
- A thread's card shows only what the thread said: its steps once it gave some, else its line.
- The threads' lines take the place of Pi's own cards of the subagent tools and of scripts, in projects only. Pi has no
  way to be told that this is meant, so it logs three "contributed twice" lines in the browser's console per page.
- A start's own row is hidden with a style rule on Pi's marker of a row. If that changes, an empty gap shows for each
  start.
- The sidebar has no way for a plugin to leave a row out of its tree, so a listed project's second row is hidden with a
  style rule on Pi Roam's own markers. If a later version changes them, projects show twice until this is updated.

## Develop

You need Node 26.15.1 or newer, and Chrome or Chromium for the end-to-end tests.

```sh
npm install --ignore-scripts
npm run format
npm run check
npm test
```

`PROJECTS_SHOTS=<folder> npm test` keeps a screenshot of each step of the end-to-end tests. Two tests need a second
machine, which is yours over SSH: they are skipped unless `ssh 127.0.0.1` works without a password.

### Run it from a folder

To try changes in your own Pi, clone the repository, run `npm install --ignore-scripts` in it, and give **Add plugin** the
folder's full path in place of the address on GitHub. Press **Apply** after each edit. When `package.json` or the lock file
changed, run `npm install --ignore-scripts` again first: until then Pi keeps the version it runs.

Pi takes one copy of a plugin. If you installed it from GitHub, remove that source first (the plugin's page, **Source**,
**Remove**). Your projects stay stored in between and are back, unchanged, once the folder is added.

### Change from GitHub to npm

GitHub gives you every change on `main`, npm the released versions. To change over, open the plugin's page, press
**Remove** under **Source**, then **Add plugin** with `npm:@benvinegar/pi-roam-projects`. Pi refuses the second source
while the first is there. Your projects, their threads and settings are back once it is added.

Pi takes npm only from the Node it runs on, and the Node of the Mac app and of the pi.dev install script comes without
it. There, stay with GitHub: adding the npm line fails with "npm isn't available to this Pi".

### Release

1. Set the same version in `package.json` and `plugin.json`, and give the changelog's Unreleased part that number.
2. Run `npm install --ignore-scripts`, `npm run check` and `npm test`.
3. Commit and push to `main`. Who installed from GitHub gets it with **Check now** on Pi's Plugins page.
4. In a clean checkout of that commit, look through `npm pack --dry-run`, then run `npm publish`. A version can never be
   published twice, not even after it was taken down.
5. Tag the commit `v<version>` and push the tag.
