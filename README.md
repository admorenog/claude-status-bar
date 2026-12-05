# claude-status-bar

A Claude Code mod that shows your usage in one small row above the prompt:

```
ctx ▰▱▱▱ 9% │ 5h ▰▰▰▰ 92% 2h13m │ wk ▰▰▱▱ 54% 2d20h40m │ 🗃️ +14 ±4 -2 📑 +1231 ±10 -32
```

- `ctx` is how full the context window of the session is.
- `5h` is the use of the 5-hour rate-limit window, with the time left until it resets.
- `wk` is the use of the weekly rate-limit window, with the time left until it resets.
- `🗃️` counts the changed files in the git repository of the session: added (green), modified (blue) and deleted (red).
- `📑` counts the changed lines in the same way.

Each cell of a bar is filled (▰) or empty (▱). Each bar is green below 60%, yellow from 60% to 84%, and red from 85%. The time left until a reset shows in days, hours and minutes, for example `2d20h40m`, `4h12m` or `12m`. It updates each minute. The row updates after each turn. It also updates each time a rate-limit window moves by one point.

The row adapts to the width that it has. In the terminal, it shows 8 cells per bar when there is room. If the row does not fit, it uses 4 cells, then drops the bars, then shows only the number of changed files, and at last drops the time left until each reset. The Claude desktop app draws the bar characters wider than letters. There, each bar has at most 4 cells, the diff shows only the number of changed files, for example `🗃️ 3`, and the bars go before the time left.

You can press two parts of the row:

- Press `ctx` (or `c` in the terminal while the row has the focus) to open the Context pane. It lists the tokens of the context window by category, as `/context` does, estimated locally.
- Press the `🗃️` counts (or `d`) to open the Changes pane. It lists each changed file with its state (`new`, `mod`, `del` or `ren`) and its added, modified and deleted lines. An untracked file counts all its lines as added.
- A long path in the Changes pane is cut at its start, and the full path shows while the pointer is over the row. Press a file name in the Changes pane to see the changes of that file. Added lines show in green, removed lines in red, and hunk headers in blue. Press Back (`b` in the terminal) to return to the list. An untracked file shows all its lines as added.

Each pane has a Refresh button (`r` in the terminal). The terminal also shows a Close button. The desktop app closes a pane with its own close control. The Changes pane is a pane of this mod. It does not open the diff view of the desktop app.

A new session gets the rate limits only after its first reply. Until then, the `5h` and `wk` bars show the values that the last session saved. If a saved window already reset, its bar starts at 0% with no reset time.

The file and line counts compare the files on disk with the checked-out commit (`HEAD`). Untracked files count as added. Only lines inside a hunk count, not the file header of the patch. In a block of removed lines that is followed by added lines, the pairs count as modified lines. The rest count as added or removed. The counts show only when the session folder is in a git repository with changes.

The `5h` and `wk` bars show only on a Claude subscription, and only after the first response of a session.

## Requirements

You need a Claude Code version that supports mods (hooks modules). Version 2.1.334 works. Older versions, such as 2.1.140, refuse the `hooks/hooks.json` format. Mods are in early access, so the API can change between releases.

## Install

At the prompt of a Claude Code terminal session:

```
/plugin install usage-status --marketplace admorenog/claude-status-bar
```

Answer `y` to add the marketplace, then pick a scope. The user scope loads the mod in every session, the Claude desktop app Code tab included.

From a shell:

```bash
claude plugin install usage-status --marketplace admorenog/claude-status-bar
```

In the Claude desktop app, where `/plugin` does not run: click + next to the prompt box, then Plugins, Add marketplace with `admorenog/claude-status-bar`, then Add plugin.

## Hide the row

Collapse the band above the prompt with its `[-]` control, or with ctrl+x ctrl+a in the terminal.

## License

MIT
