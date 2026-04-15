# Focus Status

A tiny Pi extension that tracks whether the Pi editor is currently focused.

## What

It watches:
- terminal focus
- Pi editor focus

When both are focused, the extension reports Pi as active.

## Why

So you, models, and other extensions can tell whether Pi is the thing the user is actively interacting with.

## Slash commands

- `/focus on` — show focus status in the UI status area
- `/focus off` — hide focus status
- `/focus-status` — print whether Pi is currently focused (`true` / `false`)

## Tool

### `get_focus_status`

Returns whether the Pi editor is currently focused.

It exposes:
- `content[0].text`: `"true"` or `"false"`
- `details.active`: combined focus state
- `details.terminalFocused`: terminal focus state
- `details.editorFocused`: Pi editor focus state
