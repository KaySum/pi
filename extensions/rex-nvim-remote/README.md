# rex-nvim-remote

[nvim-remote](../nvim-remote/README.md) for a Pi that sidekick runs in a Rex split beside
Neovim, rather than in one of Neovim's terminals. It attaches to that Neovim the same way, so
every extension built on nvim-remote works there unchanged. Outside Rex, or inside a Neovim
terminal (where nvim-remote attaches itself), it does nothing.

Needs nvim-remote, and the `agent_nvim` action in `~/.config/rex/sidekick.lua`, which answers
with the Neovim the agent split was opened from or last attached to (`agent_open` and
`agent_attach` in sidekick's Rex backend record it).

Before every prompt it asks Rex again, so a Pi you move to another Neovim (`<leader>as`
there) follows it. `/nvim-remote` and `/nvim-remote reconnect` work as in nvim-remote. Since
Pi is not in a terminal of the editor, `remote.terminal` is `nil`.

A Pi started from this one (its bash tool, say) inherits `REX_BLOCK` and stays out, as
nvim-remote's nested Pis do.

## Development

```sh
node --test --test-timeout=20000 *.test.ts
../nvim-service/node_modules/.bin/tsc -p tsconfig.json
```

The tests put a fake `rex` on `PATH` and run their own headless Neovims.
