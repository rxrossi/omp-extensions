# Focus Status

A tiny OMP extension that tracks whether the OMP editor is currently focused.

## What

It watches:
- terminal focus
- OMP editor focus

When both are focused, the extension reports OMP as active.

## Why

So you, models, and other extensions can tell whether OMP is the thing the user is actively interacting with.

## Slash commands

- `/focus on` — show focus status in the UI status area
- `/focus off` — hide focus status
- `/focus-status` — print whether Pi is currently focused (`true` / `false`)

## Tool

### `get_focus_status`

Returns whether the OMP editor is currently focused.

It exposes:
- `content[0].text`: `"true"` or `"false"`
- `details.active`: combined focus state
- `details.terminalFocused`: terminal focus state
- `details.editorFocused`: OMP editor focus state
