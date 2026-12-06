# rex-nvim-remote

[nvim-remote](../nvim-remote/README.md) for a Pi in a Rex split beside Neovim, rather than in
one of Neovim's terminals: one sidekick opened, or one you split and started Pi in yourself. It
attaches to that Neovim the same way, so every extension built on nvim-remote works there
unchanged. Outside Rex, or inside a Neovim terminal (where nvim-remote attaches itself), it
does nothing.

Needs nvim-remote, and the `pi_nvim` action in `~/.config/rex/pi/nvim_remote.lua`. For a sidekick
agent it answers with the pid of the Neovim the agent belongs to. For a split you opened yourself,
it uses a Neovim in the same tab; if the tab has more than one, it could be any of them.
Pi finds the socket that Neovim, or since 0.10 its `--embed` server, listens on with `lsof`.
Nothing in Neovim's config is needed. lsof escapes some characters in names, so a socket named
with a backslash, newline or other control character is found by listing its directory: in one
that can't be listed, only passed through, it is not found.

Before every prompt it asks Rex again, so Pi follows a move to another Neovim (`<leader>as`
there). `/nvim-remote` and `/nvim-remote reconnect` work as in nvim-remote. Since
Pi is not in a terminal of the editor, `remote.terminal` is `nil`.

A Pi started from this one (its bash tool, say) inherits `REX_BLOCK` and stays out, as
nvim-remote's nested Pis do.

## Development

```sh
node --test --test-timeout=20000 *.test.ts
../nvim-service/node_modules/.bin/tsc -p tsconfig.json
```

The tests put a fake `rex` on `PATH` and run their own headless Neovims; `pgrep` and `lsof` are real.
