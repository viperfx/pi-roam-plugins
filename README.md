# Projects for Pi Roam

**Talk to one agent. It runs the others.**

![A project: on the left the chat with its agent, on the right the panel with its threads. One waits for a decision, one is ready for review with a pull request, three are working.](docs/images/hero.png)

Tell it what has to happen. It splits the work into threads that run at the same time, and the ones that touch code get a git worktree of their own. The panel shows where each of them stands. Open one and talk to it directly, or leave it alone until it has a question.

## Install

In Pi Roam, open **Coding**, press the gear at the bottom of the sidebar and choose **Plugins** under **This Pi**. Press **Add plugin** and enter:

```text
git:github.com/benvinegar/pi-roam-projects
```

Or, for released versions only:

```text
npm:@benvinegar/pi-roam-projects
```

The npm line doesn't work in the Mac app yet, nor in a Pi from the pi.dev install script: "npm isn't available to this Pi". Use the first line there.

Then press **+** next to Projects in the sidebar.

You need Pi Roam 1.12 or newer, and `git` and `npm` on the machine it runs on. Pi's installer doesn't bring npm. Without it, all you see is "installing its dependencies failed". For pull requests you also need [`gh`](https://cli.github.com).

## Keep typing

![The line for four threads and the card it opens: one is waiting on you, three are working, each with a sentence on where it stands.](docs/images/card.png)

The agent you talk to never sits waiting for a thread. When it tries, the plugin refuses the call. So if you think of something else halfway through, just say it. That usually becomes a thread too.

Threads started together take up one line in the chat. Point at it to see how each is doing.

## It asks when it's your call

![In the list of threads, one asks whether to ship a search index that makes the app 18 MB larger, with two answers to choose from.](docs/images/question.png)

A question puts an amber dot on the project and moves the thread to the top of the list, where you answer it. Failed checks and merge conflicts don't come to you first. They go back to the thread that opened the pull request, and it carries on from there. So does a maintainer's review, in repositories you can write to.

## Use the other computer too

![Threads marked with the machine they run on, and the list of machines threads may use.](docs/images/machines.png)

Tick the machines threads may run on. Any machine you've added to Pi will do. If one has [Boxery](https://github.com/modem-dev/boxery), tick the box below it and threads do their builds and tests in a VM. The agents themselves stay in your Pi, so leave it running.

## Ask for a dashboard

![A release dashboard in a tab of its own: nine days left, the steps done for each piece of work, and a battery chart.](docs/images/dashboard.png)

Or a checklist, or a map. Pi makes it in the project and gives it a tab beside the threads.

## The rest

Shared memory, pinned files, limits and the tools agents get are in the [reference](docs/reference.md). What changed is in the [changelog](CHANGELOG.md).

The screenshots show the real plugin with a made-up app and scripted agents. [`demo/`](demo/README.md) takes them again.

[MIT](LICENSE)
