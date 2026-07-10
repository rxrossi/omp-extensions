# tmux-status

A tiny OMP extension that detects the current tmux session, window, and pane for the running OMP process.

## What

It detects tmux context using:
- `TMUX` / `TMUX_PANE` when available
- a TTY-based fallback that matches OMP's current terminal TTY against `tmux list-panes`
- a pane-PID fallback that matches Pi's process ancestry against `tmux list-panes`

It emits tmux updates for other extensions and tools to consume.

## Why

So you, models, and other extensions can reliably tell which tmux session, window, and pane OMP is running inside.

## Slash commands

- `/tmux on` — show tmux status in the UI status area
- `/tmux off` — hide tmux status
- `/tmux-status` — print the detected tmux session, window, and pane
- `/tmux-debug` — print tmux detection diagnostics, including env vars, process chain, and pane samples

## Tool

### `get_tmux_status`

Returns the current tmux context for this OMP process.

It exposes:
- `content[0].text`: a human-readable tmux summary
- `details.inTmux`: whether tmux context was detected
- `details.source`: detection source (`env`, `tty`, `pane-pid`, or `none`)
- `details.sessionName`: tmux session name when available
- `details.windowName`: tmux window name when available
- `details.windowIndex`: tmux window index when available
- `details.paneIndex`: tmux pane index when available
- `details.paneId`: tmux pane id when available
- `details.panePid`: tmux pane pid when available
- `details.paneTty`: tmux pane tty when available

## Events

This extension emits `tmux-status:changed` with the current tmux status payload whenever the detected tmux context changes.
