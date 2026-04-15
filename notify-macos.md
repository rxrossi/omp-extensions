# notify-macos

A tiny Pi extension that sends native macOS notifications.

## What

It uses `osascript` to send a Notification Center notification on macOS.

## Why

So you can trigger native desktop notifications from Pi without installing extra tools.

## Slash commands

- `/notify-test` — send a test macOS notification
- `/notify "title" "body"` — send a macOS notification with a custom title and body

## Tool

### `send_macos_notification`

Sends a native macOS notification.

Parameters:
- `title` — notification title
- `body` — notification body
