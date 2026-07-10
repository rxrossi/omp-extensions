# notify-macos

A tiny OMP extension that sends native macOS notifications on demand.

## What

It uses `osascript` to send a Notification Center notification on macOS.
It can also optionally play the system `Glass` sound.

## Why

So you can trigger native desktop notifications from OMP without installing extra tools.
This extension is for manual notifications only.

## Slash commands

- `/notify-test` — send a test macOS notification
- `/notify-test --sound` — send a test macOS notification and play a sound
- `/notify "title" "body"` — send a macOS notification with a custom title and body
- `/notify --sound "title" "body"` — send a macOS notification and play a sound

## Tool

### `send_macos_notification`

Sends a native macOS notification.

Parameters:
- `title` — notification title
- `body` — notification body
- `sound` — optional boolean; when true, also plays a sound

## Notes

If you want automatic notifications when OMP's main session settles, use `notify-on-session-stop.ts`.
That extension is separate so manual notifications and automatic completion notifications can be configured independently.
