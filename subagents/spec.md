# Subagents Extension Spec

Status: draft v1
Location: `~/.pi/agent/extensions/subagents/`
Scope: global pi extension
Implementation note: `subagent(profile, task)`, `subagents_parallel({ jobs, maxConcurrent? })`, `/subagents:show`, child env filtering / no nesting, and `/subagents:init` are implemented. Slash-command wrappers `/s:l`, `/s:s`, `/s:d` are still temporarily unavailable while chunk 3 is being fixed.

## 1. Goal

Build a global pi extension that lets the user and the main agent delegate work to an isolated subagent process.

This is **not** a specialized-agent system like `scout` / `planner` / `reviewer`.
Instead, it is a **profile-based delegation system** where profiles represent **effort / thoroughness**:

- `light`
- `standard`
- `deep`

Each profile maps to a repo-configurable:
- exact pi model string
- pi thinking level

## 2. Non-goals for v1

Out of scope for v1:

- specialized personas/agents
- chained workflows
- profile-specific tool allowlists
- child session persistence/resume
- built-in timeouts
- extra config beyond `profiles` and `disabledExtensions`
- nested subagent invocation

## 3. User-facing UX

### 3.1 Slash commands

Execution commands:

- `/s:l <prompt>`
- `/s:s <prompt>`
- `/s:d <prompt>`

Mapping:

- `/s:l` -> `light`
- `/s:s` -> `standard`
- `/s:d` -> `deep`

Behavior:
- slash commands are thin wrappers over the same core execution path as the `subagent(profile, task)` tool
- slash-command runs should surface in the parent session as Pi's normal persisted **tool execution row/block**, not as a separate custom-message row
- that same tool row should live-update while the subagent is running
- the collapsed tool row should show a compact preview, and the expanded tool row should show fuller status/details using Pi's normal tool expand behavior
- uses Pi's normal working/streaming indicator near the editor while active
- integrates with Pi's normal abort handling for the active run
- integrates with Pi's normal queued-message behavior
- after completion, persists the final result in that same tool row
- slash-command invocations should not produce extra parent-agent commentary after the subagent completes

### 3.2 Admin/debug commands

- `/subagents:init`
- `/subagents:show`

### 3.3 LLM-callable tools

#### `subagent`

Parameters:

```ts
{
  profile: "light" | "standard" | "deep";
  task: string;
}
```

Behavior:
- callable by the main agent
- may be used autonomously without confirmation
- runs a single child subagent process
- is the **core single-child execution path** for v1; `/s:l`, `/s:s`, `/s:d` should route into this same path rather than maintaining a separate slash-command-only implementation
- uses Pi's native tool execution lifecycle for persistence, progress updates, expansion, working indication, and abort/queue integration
- returns structured result back to the parent turn
- parent agent continues normally after tool completion

#### `subagents_parallel`

Parameters:

```ts
{
  jobs: Array<{
    profile: "light" | "standard" | "deep";
    task: string;
    label?: string;
  }>;
  maxConcurrent?: number;
}
```

Behavior:
- callable by the main agent
- may be used autonomously without confirmation
- runs multiple child subagent processes with bounded concurrency in the same `cwd`
- is intended only for **independent delegated jobs**
- does **not** implement write-conflict detection, prevention, merging, or serialization
- uses Pi's native tool execution lifecycle for persistence, progress updates, expansion, working indication, and abort integration
- returns aggregated structured results back to the parent turn
- preserves successful child results even if one or more sibling jobs fail
- should only set the overall tool call to an error when all child jobs fail, or when orchestration itself fails

### 3.4 Queueing model

v1 should use Pi's normal queued-message behavior instead of inventing a separate subagent-only queue.

Implications:
- a slash-command subagent run occupies the active work slot like other Pi work
- while a subagent is running, later user messages may queue normally behind it
- abort should cancel the currently active subagent run
- queued items should remain queued unless the user clears them through normal Pi behavior
- no custom subagent queue management UI is required in v1

## 4. Profile semantics

Profiles represent **effort/thoroughness**, not speed or cost directly.

Default heuristic to teach the parent agent:

- `light`: quick lookup, focused question, or small/localized change
- `standard`: default for most implementation tasks
- `deep`: complex debugging, ambiguous problems, riskier multi-file work, or tasks needing extra thoroughness

The parent agent should treat subagent use as a **sparingly used escalation strategy**, not the default first move.

## 5. Configuration

### 5.1 Config files

Global:
- `~/.pi/agent/subagents.json`

Project:
- nearest `.pi/subagents.json`, discovered by walking upward from `cwd`

### 5.2 Precedence

Resolution order:
1. nearest project `.pi/subagents.json`
2. global `~/.pi/agent/subagents.json`
3. otherwise: error

Project config **fully overrides** global config.
There is no merge behavior.

### 5.3 Requiredness

- If no config file exists, subagent execution fails with a clear error.
- If a config file exists, it must define **all three** profiles:
  - `light`
  - `standard`
  - `deep`
- Partial configs are invalid.

### 5.4 v1 config shape

Only these top-level keys exist in v1:
- `profiles`
- `disabledExtensions`

Example:

```json
{
  "profiles": {
    "light": {
      "model": "openai/gpt-5.4-mini",
      "thinking": "low"
    },
    "standard": {
      "model": "openai/gpt-5.4-mini",
      "thinking": "medium"
    },
    "deep": {
      "model": "openai/gpt-5.4",
      "thinking": "high"
    }
  },
  "disabledExtensions": [
    "subagents",
    "notify-on-agent-end.ts"
  ]
}
```

### 5.5 Field semantics

#### `profiles.<name>.model`
- required
- must be an **exact pi model string**
- example: `openai/gpt-5.4`

#### `profiles.<name>.thinking`
- required
- must use exact pi thinking values:
  - `off`
  - `minimal`
  - `low`
  - `medium`
  - `high`
  - `xhigh`

#### `disabledExtensions`
- optional, but expected in practice
- global denylist applied to all profiles
- matches extensions by:
  - directory name for `.../name/index.ts`
  - file basename for single-file extensions

Examples:
- `subagents`
- `notify-on-agent-end.ts`
- `focus-status.ts`

## 6. Child subagent execution model

### 6.1 Process model

Each subagent run uses a **separate `pi` subprocess**.

Properties:
- isolated context window
- stateless/fresh run every time
- no child session persistence
- no nesting allowed in v1

`subagents_parallel(...)` orchestrates multiple such child subprocesses concurrently, subject to `maxConcurrent`.

### 6.2 Working directory

The child process runs in the parent session's **exact current `cwd`**.

The child receives:
- delegated task
- current repo / filesystem context implicitly via `cwd`

The child does **not** receive parent conversation transcript by default.

For `subagents_parallel(...)`, all child jobs share that same `cwd`. v1 does not include any write-conflict strategy across sibling jobs.

### 6.3 Tools and repo access

In v1, child subagents have:
- normal built-in tools available
- direct write access to the repo

No read-only restriction in v1.
No profile-specific tool restriction in v1.

### 6.4 Environment inheritance

Child runs should inherit the normal pi environment by default, including normal extension loading behavior, **except** for extensions blocked by `disabledExtensions`.

Implementation requirement:
- child must not load disabled extensions
- child must not be allowed to invoke nested subagents

### 6.5 Abort behavior

If the parent run is aborted, the extension must propagate abort to the child process and kill it.

### 6.6 Timeouts

No explicit built-in timeout in v1.
Runs continue until completion, failure, or manual abort.

## 7. Model availability behavior

Before spawning the child, the extension should validate the selected profile's configured model.

If the configured model is unknown, unavailable, or unusable in the current pi setup, the run must:
- fail immediately
- surface a **clear error**
- not silently fall back to another model or profile

## 8. Child system prompt contract

Every child run gets an appended system prompt explaining that it is acting as a subagent.

This prompt should instruct the child to:
- operate autonomously on the delegated task
- use tools as needed
- produce a structured final result
- include files changed when applicable

### 8.1 Success format

Preferred success output:

```md
## Summary
Implemented X and fixed Y.

## Files Changed
- path/to/file.ts - what changed
- path/to/other.ts - what changed

## Notes
Optional extra context.
```

`## Notes` is optional.

### 8.2 Failure format

Preferred failure output:

```md
## Error
Short description of the failure.

## Last Actions
- what the subagent last did
- what failed

## Notes
Optional extra context.
```

`## Notes` is optional.

### 8.3 Fallback parsing

If the child does not follow the format exactly, parent handling should be best-effort:
- treat the final output as summary/error text
- leave `filesChanged` empty if it cannot be extracted reliably

For v1, `filesChanged` should be inferred from the child's structured final output only, not reconstructed from tool traces.

## 9. Parent-session behavior

### 9.1 Manual slash-command runs

For `/s:l`, `/s:s`, `/s:d`:
- execute through the same core subagent tool path as `subagent(profile, task)`
- surface as a visible persisted **normal Pi tool execution row** in the parent session history, not as an additional custom-message row
- live-update that same tool row while the child subagent runs
- use Pi's normal working indicator while active
- support normal abort of the active run
- allow later messages to queue behind the run through Pi's normal queueing semantics
- stop after completion
- do not trigger a follow-up parent-agent turn that adds extra parent commentary

### 9.2 Tool-driven runs

For `subagent(profile, task)`:
- execute as a tool call during the parent agent turn
- return structured tool result
- allow the parent agent to continue normally
- use the same rendering/progress path that slash-command runs should use

For `subagents_parallel({ jobs, maxConcurrent? })`:
- execute as a tool call during the parent agent turn
- return aggregated structured tool result
- preserve successful child results when sibling jobs fail
- include clear per-child errors for failed jobs
- only mark the overall call as an error when all child jobs fail, or orchestration itself fails
- use one native tool row with grouped progress and grouped final rendering

## 10. Rendering and session storage

### 10.1 Session persistence

Subagent runs should be persisted through Pi's **normal tool execution/session storage path**.

v1 should prefer a native tool row/block over inventing a separate custom-message type for subagent runs.

Persistence behavior:
- each subagent run should correspond to one persisted tool execution row
- that same row should update while the subagent is running
- the completed or failed result should remain in that same row
- slash-command wrappers should not create a second duplicate parent-session row for the same run

### 10.2 Live progress UX

Default collapsed tool row should show:
- status
- a compact preview of the current/final result
- while running, the last several actions or latest output tail

Examples of status:
- running
- completed
- failed
- aborted

Expanded tool view may show:
- full delegated task
- fuller action trace
- final markdown output
- config/model metadata

The goal is that the user can watch a subagent run from Pi's normal persisted tool row, using the normal tool expansion UX, instead of relying only on transient UI status text.

### 10.3 Data stored in tool details / renderer state

Store structured metadata in tool result `details` and/or equivalent renderer state, including at least:
- `profile`
- `model`
- `thinking`
- `cwd`
- `status`
- `filesChanged`
- current/final action trace data needed for rerendering
- task text

### 10.4 Success payload shown to parent context

Default useful result shape for `subagent(...)`:
- summary
- files changed

Default useful result shape for `subagents_parallel(...)`:
- overall summary
- per-child results
- files changed aggregated from successful children
- per-child errors when applicable

### 10.5 Failure payload shown to parent context

Default useful failure shape for `subagent(...)`:
- error summary
- last several actions

Default useful mixed-failure shape for `subagents_parallel(...)`:
- overall summary
- successful child results preserved normally
- explicit failed-child entries with clear errors

## 11. `/subagents:init`

Purpose:
- create a valid config file without placeholders

Behavior:
- asks interactively whether to create:
  - project config
  - global config
- creates only **one** file per invocation
- only writes the file once it knows all values to use
- does not create placeholder or guess-based configs

### 11.1 Model selection flow

For each profile (`light`, `standard`, `deep`), prompt the user to choose:
- model
- thinking level

Model picker must show **only models currently usable in this pi setup**.

### 11.2 Disabled extensions picker

Use an interactive picker for `disabledExtensions`.

Preselect recommended disabled entries when present:
- the current subagents extension
- `notify-on-agent-end.ts`

### 11.3 Completion behavior

After writing the file:
- notify success
- include the created file path
- do not auto-open the file
- do not auto-run a test subagent

## 12. `/subagents:show`

Display the **resolved config summary** currently in effect.

Show at least:
- source path of the resolved config file
- `light` model + thinking
- `standard` model + thinking
- `deep` model + thinking
- `disabledExtensions`

Do not default to raw JSON output.

## 13. Errors

Errors should be explicit and actionable.

Important clear-error cases:
- no config file found
- config file invalid
- one or more required profiles missing
- configured model unavailable/unusable
- nested subagent invocation attempted
- child process failure
- child process aborted

## 14. Recommended initial defaults for generated configs

When `/subagents:init` creates a config, it should recommend disabling:
- `subagents`
- `notify-on-agent-end.ts` when available

Reason:
- prevent recursive self-loading / nested delegation behavior
- avoid duplicate end-of-run notifications from child processes

## 15. Implementation notes / constraints

### 15.1 Selective extension disabling

pi documents:
- `--no-extensions`
- explicit `-e/--extension` loading

v1 requires child execution that broadly inherits pi behavior while still honoring `disabledExtensions`.

Implementation will likely need to:
- enumerate extensions that would normally load
- filter them by denylist name
- spawn the child with a controlled extension set

This is an implementation constraint, not a reason to change the UX.

### 15.2 Nested subagent prevention

Even if the subagents extension is not disabled correctly by config, the implementation should still include a runtime guard against nested invocation.

### 15.3 Prefer native tool UX over custom message rows

When Pi's native tool execution UI is sufficient, v1 should use that as the rendering/persistence path for subagent runs.

Implications:
- prefer `registerTool(...)` + normal tool rendering/update semantics over a parallel custom-message implementation
- slash commands should route into the same tool-centric path instead of maintaining a second bespoke rendering stack
- do not create duplicate rows by combining a native tool row with an additional custom subagent message row for the same run unless a later proven limitation makes that unavoidable

## 16. v1 summary

v1 is a profile-based subagent extension with:
- `/s:l`, `/s:s`, `/s:d`
- `subagent(profile, task)` tool
- `subagents_parallel({ jobs, maxConcurrent? })` tool
- one shared core single-child execution path for slash commands and tool calls
- required config in `.pi/subagents.json` or `~/.pi/agent/subagents.json`
- profiles meaning effort/thoroughness
- per-profile exact model + thinking
- stateless child `pi` subprocesses
- inherited environment with extension denylist
- direct repo write access
- a persisted live-updating native tool row for single or parallel subagent runs
- Pi's normal working indicator / abort / queue semantics during active runs
- partial-success aggregation for parallel runs
- `/subagents:init`
- `/subagents:show`
