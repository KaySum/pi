# nvim-harpoon

Puts the files Pi works on in your [harpoon](https://github.com/ThePrimeagen/harpoon/tree/harpoon2)
list, in the Neovim Pi runs inside, below your own items. Built on
[nvim-remote](../nvim-remote/README.md) and [nvim-remote-kit](../nvim-remote-kit/README.md); needs
harpoon2 in that Neovim (loaded for it if lazy) and no install. It changes nothing in your config.

## The list

Three groups, top to bottom:

1. **Yours**: what you add, in your order, holes and all. Pi never moves or removes them.
2. **Pinned**: files Pi pins with its tool, newest first, up to the pinned limit (10 by default).
3. **Tracked**: files Pi touched on its own, newest first, up to the tracked limit (10 by default).

With `"separatorsBetweenGroups": true` in the [config](#config), harpoon's menu separates groups that
have files with a dimmed line naming the group below (`── pinned ──`, `── tracked ──`), never
above the first. It is only drawn, not in the list: numbers (`<leader>3`, the menu's own) count
files alone, and nothing of it is saved. Elsewhere the list shows no separators.

A file is in one group only: yours first, then pinned. Files are compared by path as spelled, so on
a disk that ignores case, as macOS's does by default, a file reached by different capitalizations
(`Readme.md`, `README.md`) can show twice: a known gap. Whatever you do to the list (`add`, the
menu, removing), Pi's items go back to their groups below yours; moving one in the menu does not
make it yours. Adding one of Pi's files (`<leader>H` in its buffer) does: it leaves Pi's groups and
goes where harpoon puts any file you add (the first hole a removal left in yours, or the bottom).
Setting a slot (harpoon's `replace_at(n)`) counts yours only: the file goes to your slot `n`, holes
before it as harpoon leaves them, and one of Pi's items shown there is not overwritten but goes
below. Keys run back to back (a macro, or typed while Neovim is busy) act on the list as shown.

Removing one of Pi's files takes it out of the list until Pi touches it again (reads or writes it, or
pins it anew). Pi is told, once before it next thinks, when you remove or take a file it pinned, but
not one it tracked. A pinned file you add while Pi is away (Neovim restarted, say) is yours once Pi
attaches again, and Pi is told so, if it is in the list shown then. Harpoon keeps a list per
directory (or branch, as you set it up): a pinned file of yours in another list shows as yours
there, untold, and stays Pi's pin in the others, until you remove it (or clear the list): a file you
remove is one you are done with, so Pi's pin of it goes too, in every list, and Pi is told.

nvim-harpoon writes nothing to disk. Pi's items are never saved to harpoon's data file, and go when
Pi detaches (with harpoon's menu open, once it closes: what you did in it stays yours). Pi keeps
them in memory only, not in its session: they start empty whenever Pi does, on a new, resumed or
forked session and on `/reload` too, and stay as they are when you go to another point of a session
(`/tree`). With several Pis attached to one Neovim, each has its own files, in the same groups:
every Pi's pins together, then every Pi's tracked files. After updating nvim-harpoon, reload every
Pi (`/reload`), or reconnect it (`/nvim-remote reconnect`): with several Pis on one Neovim, it runs
the code of the Pi that attached last, even once that Pi has gone.

Neovim does nothing for Pi while no Pi is attached: harpoon is as it was, and nothing is kept for a
Pi to come. So a file you remove while a Pi is away (even with another attached) is not seen as
removed by it: if that Pi pinned it, it shows again as its pin once it attaches again; remove it
once more for it to unpin it and be told.

Files deleted or moved go from the list: a moved file is not followed to its new name. A file with
a newline in its name is never tracked or pinned: harpoon's menu cannot show it.

## Modes

| Mode | Tracks |
| --- | --- |
| `writes` | Files Pi writes or edits. |
| `reads` | Files Pi reads with its `read` tool. |
| `all` (default) | Both. |
| `off` | Nothing: nothing recorded, no tracked files shown. Pins stay. |

Both are recorded in every mode but `off`, so switching shows them at once. A file read and written
counts once, at its latest touch.

## Config

`~/.pi/agent/nvim-harpoon.json`, read as Pi starts (a new, resumed or forked session, `/reload`),
never written; all optional:

```json
{
  "mode": "all",
  "trackedLimit": 10,
  "pinnedLimit": 10,
  "separatorsBetweenGroups": false
}
```

`trackedLimit` and `pinnedLimit` are how many tracked and pinned files to show, 0-100, or `false`
for all Pi keeps. It keeps the 100 most recent of each (files read, written, pinned); older ones
go. Those kept over a limit are hidden, not gone: a lower limit hides the oldest, a higher one
brings them back. `separatorsBetweenGroups` is whether the menu shows a line naming each group.
A setting that is wrong or unknown is said as the session starts, and the default used for it.
`/nvim-harpoon-config`, `/nvim-harpoon-mode` and `/nvim-harpoon-limit` change a setting at once, in
memory only: Pi starting again reads the file anew.

## Commands

While Pi is attached, the status bar shows the mode: `harpoon:all`, `harpoon:writes`,
`harpoon:reads` or `harpoon:off` (status key `nvim-harpoon`).

| In Pi | In Neovim | Does |
| --- | --- | --- |
| `/nvim-harpoon` | `:PiHarpoon` | Debug: settings, config, the list by group and whose, every file with its time. |
| `/nvim-harpoon-config [setting] [value\|reset]` | `:PiHarpoonConfig [...]` | Sets a setting, applied at once (`off` for a limit's `false`); `reset` gives back the config file's. With no value, says it; with nothing, says them all. |
| `/nvim-harpoon-mode [mode]` | `:PiHarpoonMode [mode]` | Sets the mode, or says it. |
| `/nvim-harpoon-limit [tracked\|pinned] [n\|off]` | `:PiHarpoonLimit [...]` | Sets a limit (`off` for none), or says both. |
| `/nvim-harpoon-clear [tracked\|pinned\|all]` | `:PiHarpoonClear [...]` | Clears Pi's files (all, by default); Pi is told of pins cleared. |

The Neovim commands are added as Pi attaches and go with the last Pi; with several Pis, they reach
the last one to attach, and when it goes, the last of the others: one it had not yet taken (run as
it crashes, say, even with Neovim busy) goes to that one too.

## The tool

`nvim_harpoon({ action, files? })`, offered to the model only while Pi is attached to Neovim.

| Action | Does |
| --- | --- |
| `pin` | Pins `files`, the first on top: each a path, or `{ file, line }`. One already yours is left to you, and said. |
| `unpin` | Unpins `files`; tracked ones stay tracked. |
| `list` | Says what is pinned. |

Pi pins a file when you ask where something is, at its line if it is in one place. Your first jump
to a pin with a line (`<leader>1`, the menu) puts your cursor on it, open file or not; later jumps
are harpoon's own, to where you left it. Until that first jump, harpoon's menu shows the line,
dimmed, after the file (`src/app.ts :42`); it is only drawn, not in the list.

## Development

```sh
node --test --test-timeout=30000 *.test.ts
../nvim-service/node_modules/.bin/tsc -p tsconfig.json
```

The tests run their own headless Neovim, with harpoon and plenary from lazy.nvim's directory
(skipped if not there) and their own data directory, never yours.

Known limit: reloading Pi with an edit to `harpoon.lua` that loads but fails as it runs (a typo in
`patch()` or `unhook()`, say) can leave harpoon hooked more than once, or not at all with Pi's items
in its list, so that harpoon saves them as yours; a take made meanwhile is not told. Fixing the
edit and reloading does not undo it: restart Neovim, and check your saved harpoon list.
