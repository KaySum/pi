# Pi configuration

## Initial setup

Install Pi, then clone this repository as its personal configuration directory:

```sh
mkdir -p ~/.pi
git clone https://github.com/KaySum/pi.git ~/.pi/agent
```

Install the extensions declared in `settings.json` using the sync command:

```sh
node ~/.pi/agent/scripts/sync-packages.mjs
```

Install the one dependency of the local [`nvim-service`](extensions/nvim-service/README.md)
extension, which gives each Pi instance its own Neovim:

```sh
npm ci --omit=dev --prefix ~/.pi/agent/extensions/nvim-service
```

[`nvim-diagnostics`](extensions/nvim-diagnostics/README.md),
[`nvim-navigation`](extensions/nvim-navigation/README.md),
[`nvim-format`](extensions/nvim-format/README.md) and
[`nvim-refactor`](extensions/nvim-refactor/README.md) build on it and need no install.
[`nvim-remote`](extensions/nvim-remote/README.md) reuses its RPC client to let Pi control the
Neovim it runs inside, when started from a Neovim terminal.
[`rex-nvim-remote`](extensions/rex-nvim-remote/README.md) does the same for a Pi in a Rex split
beside Neovim, whether sidekick opened it or you did.
[`nvim-remote-kit`](extensions/nvim-remote-kit/README.md) is not an extension but what the
extensions below share, so that each works in your Neovim the same way.
[`nvim-virtual-text`](extensions/nvim-virtual-text/README.md) lets other extensions annotate the
code there with virtual text.
[`nvim-view`](extensions/nvim-view/README.md) gives them what you see there: the splits and
windows on screen, the lines in them, the buffers they show, and focus.
[`nvim-point`](extensions/nvim-point/README.md) lets them show you a place there: your window,
your cursor on it, scrolled to it.
[`nvim-annotate`](extensions/nvim-annotate/README.md) lets Pi explain code there with numbered
notes on it, and walk you through them.
[`nvim-harpoon`](extensions/nvim-harpoon/README.md) puts the files Pi works on in your
harpoon list there, below your own.

Then start Pi and sign in to your model provider. Credentials are stored locally
and are not included in this repository.

## Update and sync extensions

Update the versions of configured extensions with:

```sh
pi update --extensions
```

To reconcile installed packages with the list in `settings.json`, run the sync
command. It uses `pi install` for missing packages and `pi uninstall` for
packages absent from the configured list:

```sh
node ~/.pi/agent/scripts/sync-packages.mjs
```

Preview actions without changing packages or files:

```sh
node ~/.pi/agent/scripts/sync-packages.mjs --dry-run
```

The script checks Pi's actual user install inventory: direct npm packages in
`~/.pi/agent/npm/package.json` that have installed package files, plus
Pi-managed git package checkouts. It uses Pi's `install`/`uninstall` commands to
reconcile that inventory with `settings.json`; it does not run `npm install` or
rewrite the npm lockfile.
