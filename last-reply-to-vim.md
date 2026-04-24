# last-reply-to-vim

Loads the latest assistant reply from the current session branch into pi's editor.

## Usage

1. Run `/reload`
2. Use `/last-reply` to load the last assistant reply into pi's editor
3. Or press `Alt+G` to load it and immediately open it in your external editor (`$VISUAL` or `$EDITOR`)

The extension opens the external editor using a temporary `*.md` file, so vim/neovim should detect Markdown automatically.

## Suggested shell config

```bash
export EDITOR="nvim"
# or
export VISUAL="nvim"
```
