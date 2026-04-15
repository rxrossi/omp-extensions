# notify-macos

A tiny Pi extension that sends native macOS notifications on demand.

## What

It uses `osascript` to send a Notification Center notification on macOS.
Optionally, it can also play the system `Glass` sound.

## Why

So you can trigger native desktop notifications from Pi without installing extra tools.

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
