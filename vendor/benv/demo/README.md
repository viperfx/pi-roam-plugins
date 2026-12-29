# The README's pictures

`demo/shoot.sh` takes them again after a change to the interface. It starts a Pi Roam of its own with the plugin in it,
plays a made-up project (Waymark, a hiking map app) with scripted agents, and writes each picture to `docs/images`. They
are dark on every page: Pi's plugin page shows only plain Markdown, which can't choose a picture by theme. No model runs, and nothing of your own Pi is read.

```sh
npm install --ignore-scripts
demo/shoot.sh
```

The person in the pictures has the name of the system user who runs this. Run it as a user made for it, on a machine or
VM that is not yours: it starts agents' commands there.

It needs

- Chrome or Chromium (`CHROMIUM_BIN` names another one),
- `ssh 127.0.0.1` without a password, as the second machine is this one over SSH,
- the Inter font.

Two are optional: libfaketime lets an hour pass in the story, and `pngquant` makes the files a third as large.

- `scene.ts` is the story: what the person writes and what each agent does and says.
- `scene/` holds the artifacts and pictures the agents make.
- `shoot.test.ts` plays it and takes the pictures.
