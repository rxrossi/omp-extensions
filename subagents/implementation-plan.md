# Subagents Extension Implementation Plan

Status: in progress
Related spec: `~/.pi/agent/extensions/subagents/spec.md`

## Goals of this plan

- Implement v1 in small, user-verifiable chunks
- Keep each chunk manually testable before building on top of it
- Make it easy for the user to provide precise feedback after every milestone

## Development strategy

Build order:

1. Config resolution and validation
2. Manual slash-command execution
3. Live progress + custom rendering + structured result parsing
4. Child environment control (`disabledExtensions`, no nesting)
5. LLM-callable tool
6. Interactive config initialization

Rationale:
- Validate the config contract before subprocess work
- Validate subprocess execution before UI polish
- Validate environment/safety before autonomous model-triggered delegation
- Generate config only after runtime behavior is stable

## Proposed file layout

```text
~/.pi/agent/extensions/subagents/
├── index.ts                  # extension entrypoint
├── types.ts                  # shared types
├── config.ts                 # config discovery, parsing, validation
├── runner.ts                 # child pi subprocess execution
├── parse.ts                  # structured output parsing
├── render.ts                 # custom renderer
├── commands.ts               # slash/admin commands
├── tool.ts                   # LLM-callable tool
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

## Chunk 2 — Basic slash-command execution

### Scope
Implement `/s:l`, `/s:s`, `/s:d` with a child `pi` subprocess and final-result persistence.

### Deliverables
- Register slash commands:
  - `/s:l <prompt>` -> `light`
  - `/s:s <prompt>` -> `standard`
  - `/s:d <prompt>` -> `deep`
- Child `pi` subprocess execution with:
  - exact current `cwd`
  - selected profile's configured model
  - selected profile's configured thinking level
  - stateless/fresh run
  - appended child system prompt
- Persist final result in parent session
- Slash-command behavior:
  - run immediately
  - stop after completion
  - no follow-up parent turn
- Abort propagation from parent to child

### Acceptance criteria
- Slash command runs in the correct `cwd`
- Child respects profile model/thinking
- Result is persisted in parent session
- Abort kills the child process

### Manual QA

#### QA 1: simple informational task
Run:

```text
/s:l tell me your cwd and briefly summarize what directory you are in
```

Expect:
- result appears in parent session
- child reports the correct cwd
- no follow-up parent turn happens

#### QA 2: direct write access
In a throwaway repo, run:

```text
/s:s create SUBAGENT_SMOKE_TEST.md with one short line proving you ran
```

Expect:
- file is created in the repo
- result mentions the changed file

#### QA 3: deeper profile
Run:

```text
/s:d inspect this repo briefly and tell me what the main files are
```

Expect:
- `deep` profile is used
- result is persisted in the session

#### QA 4: abort
Run a longer task, then abort it.

Expect:
- child process stops
- result clearly indicates failure/abort
- no orphan subagent keeps running

### Feedback requested
- Does slash-command behavior feel right?
- Is stop-after-command correct?
- Is abort behavior reliable?
- Are results useful enough even before custom rendering?

### Status
- Implemented
- QA passed, except live parent-side running indication deferred to Chunk 3

---

## Chunk 3 — Live progress + custom renderer + structured parsing

### Scope
Upgrade from raw execution to a good interactive UX with structured details.

### Deliverables
- Custom message type for subagent results
- Custom renderer for persisted subagent messages
- Live progress updates while child is running
- Collapsed view shows:
  - status
  - last several actions
- Expanded view shows:
  - delegated task
  - fuller action trace
  - final markdown output
- Structured parsing of child final output:
  - success: `Summary`, `Files Changed`, optional `Notes`
  - failure: `Error`, `Last Actions`, optional `Notes`
- Best-effort fallback when child output is unstructured
- Store structured metadata in message `details`:
  - `profile`
  - `model`
  - `thinking`
  - `cwd`
  - `status`
  - `filesChanged`

### Acceptance criteria
- Running subagents visibly update in place
- Collapsed view is readable
- Expanded view is meaningfully richer
- `filesChanged` extraction works for normal child outputs

### Manual QA

#### QA 1: live progress
Run:

```text
/s:l inspect 3-5 files in this repo and summarize what you found
```

Expect:
- visible running status in the parent UI while the subagent is active
- several recent actions update while child runs

#### QA 2: expanded view
Expand the completed tool/message row.

Expect:
- full task is visible
- action trace is more complete
- final markdown is readable

#### QA 3: structured files changed
Run:

```text
/s:s create or edit two small files and report exactly what changed
```

Expect:
- `filesChanged` is visible and sensible
- summary is clean

#### QA 4: failure rendering
Break one model config temporarily and run `/s:l ...`.

Expect:
- clear failure rendering
- error is understandable
- UI is not a raw unreadable dump

### Feedback requested
- Is collapsed view too noisy or too sparse?
- How many recent actions feel right?
- Is expanded view worth the complexity?
- Is `filesChanged` extraction accurate enough?

### Status
- Pending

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
- Pending

---

## Chunk 5 — LLM-callable `subagent` tool

### Scope
Expose the same subagent runner as a tool the main agent can call.

### Deliverables
- Register tool:

```ts
subagent({
  profile: "light" | "standard" | "deep",
  task: string
})
```

- Add tool guidance for the parent agent:
  - use sparingly
  - `light/standard/deep` effort heuristic
- Tool returns structured result to the parent turn
- Parent agent continues normally after tool completion
- Same child execution rules as slash commands

### Acceptance criteria
- Parent can call the tool successfully
- Parent continues after tool result
- Delegation heuristic feels sensible, not over-eager

### Manual QA

#### QA 1: explicit delegation request
Ask the parent agent:

```text
Use a light subagent to inspect this repo and then tell me what it found.
```

Expect:
- tool is called
- child runs
- parent continues and summarizes the result

#### QA 2: explicit deep request
Ask:

```text
Use a deep subagent to investigate this bug and then tell me the conclusion.
```

Expect:
- `deep` profile used
- parent continues normally afterward

#### QA 3: write access through tool
Ask:

```text
Use a standard subagent to create TOOL_SUBAGENT_TEST.md and then tell me what changed.
```

Expect:
- child creates the file
- parent response includes changed-file info

#### QA 4: overuse check
Ask a simple question:

```text
What files are here?
```

Expect:
- parent should generally not over-delegate trivial work

### Feedback requested
- Is the parent overusing subagents?
- Is the heuristic working?
- Is the parent's continuation helpful?
- Should tool results be shorter or richer?

### Status
- Pending

---

## Chunk 6 — `/subagents:init` + polish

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
- Pending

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
- Treat Chunk 4 as mandatory before trusting Chunk 5 heavily

## Exit criteria for v1

v1 is complete when all of the following are true:
- valid config is discovered and shown correctly
- `/s:l`, `/s:s`, `/s:d` run correctly in the current `cwd`
- child subprocesses use configured model + thinking
- live progress and final rendering are readable
- `disabledExtensions` works
- nested subagents are blocked
- `subagent(profile, task)` works and parent continues afterward
- `/subagents:init` creates valid usable configs
- all major error cases fail clearly
```
