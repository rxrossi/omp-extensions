# notify-on-agent-end

A tiny Pi extension that automatically notifies you when Pi finishes a prompt.

## What

It listens for Pi's `agent_end` event.
Whenever the agent finishes its work, it:
- plays the system `Glass` sound
- sends a native macOS notification via `osascript`

## Why

So you notice immediately when Pi is done, even if you're looking at another window.

## Behavior

- Runs automatically on every `agent_end`
- Uses notification title: `Pi`
- Uses notification body: `Model finished its work`
- Always plays a sound

## Notes

This extension is separate from `notify-macos.ts`.
Use `notify-macos.ts` for manual notifications, and `notify-on-agent-end.ts` for automatic completion alerts.
