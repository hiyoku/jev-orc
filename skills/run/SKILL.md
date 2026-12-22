---
name: run
description: Executes a plan written by /jev-orchestrator:plan - reads docs/dev/NNN_*/prompt.md (falling back to docs/NNN_*/prompt.md for older plans) and takes each activity, wave by wave, through a planner, implementers and a reviewer that tests it, in at most 3 rounds, every agent routed by JEV. Use when the user calls /jev-orchestrator:run or asks to "run plan NNN".
argument-hint: <NNN>
---

# Run

Plan: $ARGUMENTS (the NNN prefix; the latest numbered folder in `docs/dev/` when empty (then `docs/`)).

You orchestrate: spawn the agents, carry results between them, commit. The planning, the
implementation and the review of an activity belong to its agents.

## 1. Read the plan

Read `docs/dev/NNN_*/prompt.md`, or `docs/NNN_*/prompt.md` (older plans). Its Execution section is
the order. Read the role texts beside this file: `planner.md`, `implementer.md`, `reviewer.md`.

What each numbered file goes through:
- **Edits files, with `## Acceptance criteria`:** the whole cycle (section 3).
- **Edits files, without it** (older plans): the file is already the briefing. Start the cycle at
  the Implementer; its "Done when" holds the criteria. Its commit is yours, not the agent's.
- **Only git, or only a report:** no cycle. Spawn one agent with the file, or do it yourself when
  it needs a skill, web search or an MCP tool. Check the result.

## 2. Every `Agent` call

- `subagent_type: general-purpose`, **no `model` and no `effort`**: JEV picks them.
- `description`: `[jev] NN <role>: <activity>`, role being planner, implementer or reviewer (the
  prefix routes it in explicit mode too).
- `prompt`, in this order: the role text, whole; the input section 3 names; "Context": the
  repository's absolute path, the Goal in one line, and only the Constraints that apply.
- Keep it under 4000 characters: JEV does not see the middle of a longer one. Trim Context first,
  never the role, the activity or the briefing.
- At most 8 agents alive at once, over all activities: the routing falls back past that.

## 3. The cycle

Before each wave, note the base (`git rev-parse HEAD`) and what is already changed
(`git status --porcelain`). The activities of a wave run in parallel, each at its own pace.

1. **Planner.** Input: the activity file, whole, and what its dependencies delivered.
2. **Implementers.** One per briefing, copied word for word; dependent briefings in sequence, the
   others in parallel. Hold a briefing whose file another running activity is changing.
3. **Reviewer**, once every implementer is done. Input: the activity file, the base, the files of
   the briefings, "Other changes" (what was already changed, and the other activities' files) and,
   from the second round on, "Previous findings". Never pass the implementers' reports.
4. **Verdict.**
   - `APPROVED`: the activity is done.
   - `CHANGES_REQUESTED`: spawn a new Implementer with the original briefing and the findings
     (one per briefing that has findings), then a new Reviewer on the whole diff.
   - `BLOCKED`, from the Reviewer or the Planner: stop the activity and ask the user. It costs no
     round; the answer goes into the input of a new Planner.

**At most 3 rounds** of implementation and review: the first and up to 2 fixes. Rejected in the
third, the activity fails: no commit, the diff stays in the tree, the user sees the open findings.

Skip what depends on a failed or blocked activity; the rest goes on. An agent that ends without a
usable reply is spawned again once; the second time, the activity fails.

## 4. End of the wave

1. Run the full test suite once. A failure that was not there at the base is a finding for the
   activity that caused it, which goes back to step 4 with the rounds it has left.
2. Commit each approved activity, only when the plan or the user asks, with explicit paths:
   `git add <paths> && git commit -m "<message>" -- <paths>`, never `git add -A` or `.`.

## 5. Report

Per activity: approved / failed / blocked / skipped, the rounds used, the tests run with their
results, and the open findings. Say what was not tested.
