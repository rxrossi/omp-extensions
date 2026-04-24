# Subagents Extension Implementation Plan

Status: updated in progress
Current implementation status: Chunks 1, 2, 4, and 5 are implemented. Parallel orchestration via `subagents_parallel(...)` is also implemented. Chunk 3 is still pending / partially disabled.
Related spec: `~/.pi/agent/extensions/subagents/spec.md`

## Goals of this plan

- Implement v1 in small, user-verifiable chunks
- Keep each chunk manually testable before building on top of it
- Keep `/s:l`, `/s:s`, `/s:d` and `subagent(profile, task)` on one shared core path
- Prefer Pi's native tool execution UX over a custom persisted-message stack when native behavior is sufficient

## Plan update

The earlier plan assumed a custom persisted message type for live subagent rows.

That is now superseded by a simpler direction:
- make `subagent(profile, task)` the core execution path
- use Pi's native tool execution row/block as the persisted live-updating UI when possible
- make `/s:l`, `/s:s`, `/s:d` thin wrappers over that same tool-centric path
- avoid building a parallel custom-message rendering/persistence system unless Pi's native tool UX proves insufficient

This should better match Pi's existing UX:
- persisted tool rows in history
- compact collapsed view
- normal expand behavior
- normal working indicator
- normal abort behavior
- normal queue semantics

## Development strategy

Build order:

1. Config resolution and validation
2. Core child execution + native `subagent` tool
3. Slash-command wrappers on the same tool path
4. Child environment control (`disabledExtensions`, no nesting)
5. Interactive config initialization
6. Parallel orchestration via `subagents_parallel(...)`

Rationale:
- Validate the config contract before subprocess work
- Make the real core path the tool, not a slash-command-only path
- Reuse Pi's native tool-row UX instead of inventing a separate rendering stack
- Add slash wrappers only after the tool path is stable
- Validate environment/safety before trusting delegation heavily
- Generate config only after runtime behavior is stable
- Add grouped parallel orchestration only after the single-child path is proven stable

## Proposed file layout

```text
~/.pi/agent/extensions/subagents/
├── index.ts                  # extension entrypoint
├── types.ts                  # shared types
├── config.ts                 # config discovery, parsing, validation
├── runner.ts                 # child pi subprocess execution
├── parse.ts                  # structured output parsing
├── render.ts                 # native tool row rendering helpers
├── commands.ts               # slash/admin commands
├── tool.ts                   # core subagent tool
├── init.ts                   # /subagents:init flow
├── prompt.ts                 # child appended system prompt + parent guidance
├── spec.md
└── implementation-plan.md
```

## Chunk 1 — Config foundation + `/subagents:show`

### Scope
Implement only config discovery, validation, and read-only inspection.

### Deliverables
- Discover nearest project config by walking upward from `cwd`:
  - `.pi/subagents.json`
- Fallback to global config:
  - `~/.pi/agent/subagents.json`
- Project config fully overrides global config
- Validate config shape:
  - top-level keys allowed: `profiles`, `disabledExtensions`
  - require `profiles.light`, `profiles.standard`, `profiles.deep`
  - require exact `model` string for each profile
  - require exact pi thinking string for each profile
- Clear error messages for:
  - no config file found
  - invalid JSON
  - invalid shape
  - missing required profile(s)
  - invalid thinking values
- Add `/subagents:show`
  - show resolved source path
  - show profile -> model + thinking
  - show `disabledExtensions`

### Acceptance criteria
- `/subagents:show` reliably shows the effective config or a clear error
- Upward discovery works from nested directories
- Invalid configs fail loudly and specifically

### Manual QA

#### QA 1: no config present
1. Start pi in a repo with no `.pi/subagents.json`
2. Run `/subagents:show`
3. Expect:
   - clear error
   - message indicates no config was found

#### QA 2: valid project config
Create `.pi/subagents.json` with real usable models, then run `/subagents:show`.

Expect:
- source path points to project config
- `light`, `standard`, `deep` all show correctly
- `disabledExtensions` are listed

#### QA 3: upward discovery
1. Start pi in a subdirectory of that repo
2. Run `/subagents:show`
3. Expect:
   - same project config is resolved

#### QA 4: invalid config
1. Remove one required profile from the config
2. Run `/subagents:show`
3. Expect:
   - clear validation error naming the missing profile

### Feedback requested
- Are config errors clear enough?
- Is the summary format readable?
- Is config precedence behaving as expected?

### Status
- Implemented
- QA passed

---

## Chunk 2 — Core child execution + native `subagent` tool

### Scope
Implement `subagent(profile, task)` as the core execution path, backed by a child `pi` subprocess and Pi's native tool execution row.

### Deliverables
- Register tool:

```ts
subagent({
  profile: "light" | "standard" | "deep",
  task: string
})
```

- Child `pi` subprocess execution with:
  - exact current `cwd`
  - selected profile's configured model
  - selected profile's configured thinking level
  - stateless/fresh run
  - appended child system prompt
- Tool guidance for the parent agent:
  - use sparingly
  - `light/standard/deep` effort heuristic
- Native tool-row behavior:
  - Pi's normal persisted tool execution block is the visible row in history
  - live progress updates come through normal tool update semantics
  - use `renderCall` / `renderResult` for compact and expanded views
  - no parallel custom-message row for the same run
- Structured parsing of child final output:
  - success: `Summary`, `Files Changed`, optional `Notes`
  - failure: `Error`, `Last Actions`, optional `Notes`
  - best-effort fallback when child output is unstructured
- Tool result shape should carry structured data useful to:
  - the parent agent continuation
  - the tool row renderer

### Acceptance criteria
- Parent agent can call `subagent(profile, task)` successfully
- Tool runs in the correct `cwd`
- Child respects profile model/thinking
- A normal Pi tool row appears and live-updates while the child runs
- Collapsed and expanded views are readable
- Parent continues normally after tool completion
- Abort kills the child process

### Manual QA

#### QA 1: explicit delegation request
Ask the parent agent:

```text
Use a light subagent to inspect this repo and then tell me what it found.
```

Expect:
- tool is called
- child runs
- native tool row appears in history
- parent continues and summarizes the result

#### QA 2: direct write access
Ask:

```text
Use a standard subagent to create TOOL_SUBAGENT_SMOKE_TEST.md and then tell me what changed.
```

Expect:
- child creates the file in the repo
- tool row settles with sensible result
- parent response includes changed-file info

#### QA 3: expanded view
Expand the subagent tool row after completion.

Expect:
- task is visible
- action trace is meaningful
- final markdown output is readable
- `filesChanged` is sensible when the child reports it

#### QA 4: abort + failure rendering
1. Ask for a longer-running delegated task
2. Abort while the tool is active
3. Temporarily break one model config and try again

Expect:
- abort stops the child process
- the tool row settles clearly as aborted
- broken-model case fails clearly
- error rendering is understandable

### Feedback requested
- Does the native tool row feel like the right UX?
- Is collapsed view too noisy or too sparse?
- Is expanded view useful enough?
- Is the parent using the tool too eagerly or about right?

### Status
- Implemented
- QA passed
- Supersedes the earlier slash-command-first / custom-message-row approach
- Chunk 2 is stable

---

## Chunk 3 — Slash-command wrappers on the same tool path

### Scope
The slash-command transport is currently broken and has been disabled.

### Deliverables
- `/s:l`, `/s:s`, `/s:d` must not inject hidden/custom messages
- `/s:l`, `/s:s`, `/s:d` must not trigger agent turns
- `/s:l`, `/s:s`, `/s:d` should immediately tell the user the commands are temporarily unavailable and to use the subagent tool directly
- remove the broken transport-only hook/code paths
- keep the chunk 2 `subagent(profile, task)` tool intact

### Acceptance criteria
- Slash commands are safe no-ops from a transport perspective
- No hidden transport messages are created
- No blank/leaky turns are produced
- Tool usage remains available via `subagent(profile, task)`

### Manual QA

#### QA 1: simple informational task
Run:

```text
/s:l tell me your cwd and briefly summarize what directory you are in
```

Expect:
- a native subagent tool row appears
- child reports the correct cwd
- no extra parent commentary happens afterward

#### QA 2: direct write access
Run:

```text
/s:s create SUBAGENT_SLASH_SMOKE_TEST.md with one short line proving you ran
```

Expect:
- file is created in the repo
- tool row/result mentions the changed file
- no duplicate extra row is created

#### QA 3: deeper profile
Run:

```text
/s:d inspect this repo briefly and tell me what the main files are
```

Expect:
- `deep` profile is used
- result is shown through the same tool-style path as the direct `subagent` tool

#### QA 4: abort + queue semantics
1. Run a longer `/s:l ...` task
2. While it is active, send another message
3. Abort the subagent run

Expect:
- the later message queues normally
- abort stops the active child process
- the queued message remains queued unless normal Pi behavior clears it

### Feedback requested
- Does slash-command behavior now feel like a natural extension of normal Pi tool UX?
- Is the lack of extra commentary the right behavior?
- Does the command feel immediate enough?

### Status
- In progress
- Under investigation
- Broken transport disabled for now

---

## Chunk 4 — Child environment control: `disabledExtensions` + no nesting

### Scope
Implement inherited child environment with selective extension disabling and runtime nesting protection.

### Deliverables
- Child broadly inherits normal pi environment
- Child excludes extensions matched by `disabledExtensions`
- Matching behavior:
  - directory name for `.../name/index.ts`
  - file basename for single-file extensions
- Runtime nesting guard:
  - nested subagent invocation blocked even if config is wrong
- Clear error for nested invocation attempts
- Behavior applies consistently regardless of whether the run began from:
  - a direct `subagent(...)` tool call
  - `/s:l`, `/s:s`, `/s:d`

### Acceptance criteria
- Disabled extensions are actually excluded in child runs
- Matching behavior is predictable
- Nested subagents are always blocked in v1

### Manual QA

#### QA 1: verify disabled extension behavior
With config like:

```json
{
  "profiles": {
    "light": { "model": "...", "thinking": "low" },
    "standard": { "model": "...", "thinking": "medium" },
    "deep": { "model": "...", "thinking": "high" }
  },
  "disabledExtensions": ["subagents", "notify-on-agent-end.ts"]
}
```

Run:

```text
/s:l say hello and finish quickly
```

Expect:
- no child notify-on-agent-end behavior
- no sign of recursive subagents behavior

#### QA 2: remove one disabled extension
Remove `notify-on-agent-end.ts` from the denylist and rerun.

Expect:
- child behavior changes consistently with that extension now being allowed

#### QA 3: nested subagent prevention
Run:

```text
/s:l use the subagent tool to answer this task
```

Expect:
- nested invocation is blocked clearly
- result explains nested subagents are not allowed

### Feedback requested
- Is `disabledExtensions` matching intuitive?
- Is the nested-subagent error clear?
- Do you want more debug visibility into which extensions were filtered?

### Status
- Implemented
- QA passed
- Child environment filtering and the runtime nesting guard are wired into the shared core path

---

## Chunk 5 — `/subagents:init` + polish

### Scope
Add interactive config generation once config/runtime behavior is stable.

### Deliverables
- Add `/subagents:init`
- Ask whether to create:
  - project config
  - global config
- Create only one file per invocation
- For each profile (`light`, `standard`, `deep`), choose:
  - model
  - thinking level
- Model picker shows only currently usable models
- Interactive picker for `disabledExtensions`
- Preselect, when present:
  - `subagents`
  - `notify-on-agent-end.ts`
- Write no placeholders
- Notify success and include created file path
- Do not auto-open the file
- Do not auto-run a test subagent

### Acceptance criteria
- Generated file is valid immediately
- Config can be used without manual repair
- Init flow is understandable and not overly long

### Manual QA

#### QA 1: create project config
In a repo without config, run `/subagents:init` and choose project config.

Expect:
- `.pi/subagents.json` is created
- success message includes path

#### QA 2: inspect generated config
Run `/subagents:show`.

Expect:
- generated config is resolved correctly

#### QA 3: use generated config
Run:

```text
/s:l tell me this is working
```

Expect:
- subagent runs successfully

#### QA 4: create global config
Run `/subagents:init` elsewhere and choose global config.

Expect:
- `~/.pi/agent/subagents.json` is created

### Feedback requested
- Is the init flow too long?
- Are model choices understandable?
- Are disabled extension preselects correct?
- Is the success message sufficient?

### Status
- Implemented
- QA passed
- `/subagents:init` now creates valid project or global configs interactively

---

## QA feedback template

Use this after each chunk:

```md
## Chunk N feedback

### What I tested
- cwd:
- config path in use:
- commands/prompts used:

### What happened
- ...

### What I expected
- ...

### Problems / awkwardness
- ...

### Proceed?
- yes / no
```

If UI matters for the chunk, also include:
- screenshot if useful
- exact visible output text
- exact error text

## Recommendation on execution discipline

- Do not combine Chunk 2 and Chunk 3
- Stop after each chunk for real user QA
- Fix issues before moving to the next chunk
- Treat Chunk 4 as mandatory before trusting delegated subagent execution heavily

## Chunk 6 — Parallel orchestration via `subagents_parallel(...)`

### Scope
Add a grouped parallel tool that runs multiple independent child subagents with bounded concurrency and returns partial results when some children fail.

### Deliverables
- Register tool:

```ts
subagents_parallel({
  jobs: [
    { profile: "light" | "standard" | "deep", task: string, label?: string }
  ],
  maxConcurrent?: number
})
```

- Run multiple child `pi` subprocesses in the same `cwd`
- Reuse the same config, profile resolution, model validation, disabled-extension filtering, and no-nesting guard as the single-child path
- Use one native tool row with grouped progress and grouped final rendering
- Return partial success when one or more children succeed and one or more fail
- Preserve successful child results and files-changed data even when sibling jobs fail
- Return `isError: true` only when all child jobs fail, or orchestration itself fails
- Do not implement write-conflict detection, prevention, merge logic, or write serialization across sibling jobs

### Acceptance criteria
- `subagents_parallel(...)` can run multiple independent child jobs
- `maxConcurrent` bounds active child count
- mixed success/failure returns successful child outputs plus explicit failed-child errors
- overall tool row remains readable in collapsed and expanded states
- parent abort stops active child jobs and preserves already-finished child results

### Manual QA

#### QA 1: all succeed
Ask the parent agent:

```text
Use subagents_parallel to run two independent repo inspection tasks and summarize both results.
```

Expect:
- one grouped tool row appears
- both children complete
- final output includes both successful results

#### QA 2: partial failure
Ask the parent agent to run one normal child and one intentionally broken child.

Expect:
- successful child result is preserved normally
- failed child is reported clearly
- overall call is not marked as a total failure if at least one child succeeds

#### QA 3: direct writes in parallel
Ask for two independent file creations.

Expect:
- both children may write directly in the repo
- no conflict handling is attempted
- changed files are aggregated from successful children

#### QA 4: abort
1. Start several longer-running child jobs
2. Abort while some are still active

Expect:
- active children stop
- already-completed children remain represented in the final result
- aborted children are shown clearly

### Feedback requested
- Is grouped rendering readable enough?
- Is partial-failure behavior intuitive?
- Is the lack of write-conflict handling acceptable for the intended tasks?

### Status
- Implemented

---

## Exit criteria for v1

v1 is complete when all of the following are true:
- valid config is discovered and shown correctly
- `subagent(profile, task)` works as the shared core execution path
- `subagents_parallel({ jobs, maxConcurrent? })` works for independent grouped runs
- parent-agent tool calls use a readable live-updating native tool row
- `/s:l`, `/s:s`, `/s:d` run correctly in the current `cwd`
- slash-command runs use the same core path and native tool-row UX
- child subprocesses use configured model + thinking
- live progress and final rendering are readable
- Pi's normal working indicator / abort / queue behavior work sensibly during active subagent runs
- `disabledExtensions` works
- nested subagents are blocked
- slash-command runs do not add extra parent commentary after completion
- `/subagents:init` creates valid usable configs
- all major error cases fail clearly
