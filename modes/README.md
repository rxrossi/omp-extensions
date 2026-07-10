# Modes Extension

Quickly switch between three named model/thinking combinations:

- `light`
- `standard`
- `deep`

This is intentionally separate from the subagents config.

## Config

Resolution order:

1. nearest `.omp/modes.json` walking upward from `cwd`
2. `~/.omp/agent/modes.json`

Project config fully overrides global config.

Example:

```json
{
  "profiles": {
    "light": {
      "model": "anthropic/claude-sonnet-4-5",
      "thinking": "low"
    },
    "standard": {
      "model": "anthropic/claude-sonnet-4-5",
      "thinking": "medium"
    },
    "deep": {
      "model": "openai/gpt-5",
      "thinking": "high"
    }
  }
}
```

## Commands

- `/mode` — open selector
- `/mode light|standard|deep`
- `/m:l`
- `/m:s`
- `/m:d`
- `/modes:init` — interactively create config
- `/modes:show` — show resolved config

## Shortcuts

- `Ctrl+1` — light
- `Ctrl+2` — standard
- `Ctrl+3` — deep
- `Alt+M` — selector

## Notes

- Modes can be switched while OMP is busy; changes apply to subsequent model work according to OMP's runtime behavior.
- The active mode is shown in the footer status line.
- After editing `modes.json`, run `/reload`.
