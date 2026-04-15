# notify-on-agent-end

A tiny Pi extension that automatically notifies you when Pi finishes a prompt.

## What

It listens for Pi's `agent_end` event.
It also listens for focus updates from `focus-status.ts`.
Whenever the agent finishes its work, it:
- does nothing if the Pi editor is focused
- plays the system `Glass` sound if Pi is unfocused
- sends a native macOS notification via `osascript` if Pi is unfocused

## Why

So you notice immediately when Pi is done, even if you're looking at another window.

## Behavior

- Runs automatically on every `agent_end`
- Uses focus state from `focus-status.ts`
- If Pi is focused, no notification is sent
- If Pi is unfocused, a notification is sent
- Uses notification title: `Pi`
- Uses notification body: `Model finished its work`
- When a notification is sent, it always plays a sound

## Notes

This extension is separate from `notify-macos.ts`.
Use `notify-macos.ts` for manual notifications, and `notify-on-agent-end.ts` for automatic completion alerts.

This extension expects `focus-status.ts` to be loaded as well, since it relies on the focus events that extension emits.
