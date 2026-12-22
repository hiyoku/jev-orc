---
name: plan
description: Turns a request into docs/dev/NNN_<ShortDescription>/ with a prompt.md (full prompt, activity map, dependencies, parallel waves) and one numbered file per activity, each a verifiable delivery with acceptance criteria and the ADRs that apply. Writes only; /jev-orchestrator:run executes it. Use when the user calls /jev-orchestrator:plan or asks to "plan this into activities" or "into tasks".
argument-hint: <request>
---

# Plan

Request: $ARGUMENTS

You only write files. Nothing is executed here, and no activity names a model or an effort: JEV
picks those when /jev-orchestrator:run spawns each agent. Your job is the cut and the criteria.
An activity says **what** must be true and **why**; the exact code is decided later, by the Planner
that run spawns, against the code as it is by then.

Write the files in the user's language, but keep the templates' headings and fields in English:
run reads them.

## 1. Understand

Read the code the request touches before cutting. A trivial request (one line, one question)
needs no plan: say so and stop.

Look for ADRs in `docs/adr`, `docs/adrs`, `docs/decisions`, `doc/adr`, or where CLAUDE.md or the
README says they are. Read the ones the request may touch.

Ask the user now about a decision only they can make: left open, it blocks the run.

## 2. Folder

`docs/dev/NNN_<ShortDescriptionInPascalCase>/`, where NNN is the highest numeric prefix in
`docs/dev/` plus 1, zero-padded to 3 digits (001 when there is none). Entries without a
numeric prefix (`cost-analysis.md`, `known-limits.md`) are ignored.
The plan is local and never committed. When git does not ignore `docs/dev/`, tell the user at the end.

## 3. prompt.md

The prompt you build from the request, complete enough that someone with no access to this
conversation can run it:

```markdown
# <Title>

## Goal
## Context        <!-- stack, files involved, current behavior -->
## Constraints    <!-- what must not change, project rules, the full test suite command (or "none"), known environment breakage + the command that works (e.g. `tsc -p .` fails: use `tsc --noEmit`), whether run commits -->
## Done when      <!-- verifiable criteria, how to check -->

## Activities
| # | Activity | Nature | Files or areas | File | Depends on |
|---|----------|--------|----------------|------|------------|
| 01 | ... | edits files / changes git / report only | src/export | 01_<name>.md | - |

## Execution
- Wave 1: 01, 03   <!-- run in parallel -->
- Wave 2: 02       <!-- after 01 -->
```

## 4. The cut

One activity = one delivery that can be verified on its own, with its implementation, callers,
tests and docs together. Never make types, logic, tests or callers separate activities.

Each activity costs at least three agents, so prefer few. Split only when:
- the parts deliver value, and can be approved or rejected, independently;
- one part must be approved before the other can be planned;
- the file would pass 1600 characters.

Git steps (branch, push, PR) and pure research are activities of their own, of nature
`changes git` and `report only`: run executes them without the review cycle.

## 5. Activity content

One file per activity, `NN_<name>.md`, at most 1600 characters: it shares a 4000-character prompt
with the role text. Its agents see only this file, a short context cut from prompt.md and what its
dependencies delivered.

```markdown
depends_on: [..]
# NN <title>
**Nature:** edits files
## Goal                 <!-- what changes, and why -->
## Requirements
## Files or areas       <!-- likely ones; the Planner closes the list -->
## Acceptance criteria  <!-- numbered; each one checkable by a command or by reading the code -->
## ADRs                 <!-- path: its rule in one line; only those that apply, or "none" -->
## Tests                <!-- commands that check this activity alone, or "none" -->
## Out of scope
## Commit               <!-- message, or "no commit" -->
```

`changes git` and `report only` replace Requirements, Acceptance criteria and Tests with
`## Steps` (exact commands) and `## Verification` (command + expected output).

- **Criteria decide the approval.** "Works well" is not one; "`export --json` prints valid JSON" is.
- **Skills, web and MCP are out of reach for the agents.** Put a step that needs one in a
  `report only` activity (run does it itself), or write the data it would return into the activity.
- **Agents cannot write report files.** A `report only` activity returns its result in the final
  text, and run passes it to the activities that depend on it.

## 6. Waves

An activity goes in the first wave after all its dependencies. Two that may touch the same file
never share a wave: add a dependency between them.

## 7. Check the plan, then close

Before closing, confirm each point and fix the plan when one fails:
- [ ] every activity is one delivery with its tests (section 4) and fits 1600 characters;
- [ ] every one that edits files has numbered, checkable criteria, test commands (or "none"), ADRs
      (or "none") and a Commit line;
- [ ] none contradicts an ADR, or leaves open a decision that is the user's;
- [ ] none needs a skill, web or MCP without a prior `report only` activity;
- [ ] dependencies have no cycle, and no two activities of one wave may touch the same file;
- [ ] prompt.md Constraints has the full test suite command (or "none") and the known environment breakage.

Tell the user the folder, the activity table and the waves, and that
`/jev-orchestrator:run NNN` executes it.
