# notify-on-session-stop

A tiny OMP extension that automatically notifies you when the main OMP session is about to settle.

## What

It listens for OMP's main-session-only `session_stop` event.
It also listens for focus updates from `focus-status.ts` and tmux updates from `tmux-status.ts`.
Whenever the main session is about to settle, it:
- does nothing if the OMP editor is focused
- plays the system `Glass` sound if OMP is unfocused
- sends a native macOS notification via `osascript` if OMP is unfocused
- if running inside tmux, uses the tmux window + pane in the title and the tmux session name in the body

## Why

So you notice when the main OMP session is done, even if you're looking at another window.

## Behavior

- Runs automatically on the main session's `session_stop`
- Uses focus state from `focus-status.ts`
- Uses tmux metadata from `tmux-status.ts`
- If OMP is focused, no notification is sent
- If OMP is unfocused, a notification is sent
- If tmux metadata is available, uses notification title: `OMP · <window name> · pane <pane index>`
- If tmux metadata is available, uses notification body: `<session name>`
- Falls back to title `OMP` and body `Model finished its work` when tmux metadata is unavailable
- When a notification is sent, it always plays a sound

## Notes

This extension is separate from `notify-macos.ts`.
Use `notify-macos.ts` for manual notifications, and `notify-on-session-stop.ts` for automatic completion alerts.

This extension expects `focus-status.ts` and `tmux-status.ts` to be loaded as well, since it relies on the events those extensions emit.

`session_stop` does not fire for task/subagent sessions.
