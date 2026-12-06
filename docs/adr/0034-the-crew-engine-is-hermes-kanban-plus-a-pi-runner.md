# 0034 · The crew engine is Hermes's Kanban board plus a Pi runner; Firstmate stays until the cleanup

Date: 2026-12-06
Status: accepted

## Context

ADR 0014 adopted Firstmate on Claude Code as the first mate, and ADRs 0016–0033 built Kinas's reading, answering and sandboxing around it. On 2026-12-06 the captain redirected the factory to Hermes (the manager), Pi (the coding harness) and a local model served by Colibri, and decided on one cut-over, not two engines side by side. Hermes v0.23.6 ships its own durable task board, Kanban: queue, parent and child cards, worktrees, heartbeats, crash reclaim and a review state, driven by a command line that prints JSON. Run in a scratch environment it did what Firstmate does for Kinas, but its own workers are Hermes agents, and a card assigned to anything else is left waiting for a worker that pulls it.

## Decision

The new crew engine is Hermes's Kanban board, pinned to one release, with two lanes served by a runner Kinas's lab side owns: a Hermes profile that plans (it has Kanban tools only, no terminal, file or code tools) and Pi workers that pull their cards, each lane running one card at a time. Hermes never touches a repository; Pi never decides what lands. Kinas builds no board and no task contract of its own.

Firstmate is not removed, edited or superseded by this record. It stays in place, untouched, as the rollback until the new engine has finished a real task and the captain has cut over (PRD rule 2). The record that supersedes ADRs 0014, 0016, 0018, 0019 and 0020 is written at the cleanup, after the cut-over, not before.

Model evaluation is not part of this engine. It is a separate later feature with its own service and its own tables.

## Consequences

What Firstmate did that Kanban does not (merge, per-task credentials, isolation) is built outside Hermes: ADRs 0036, 0037 and 0040. The runner, the Hermes profile and the model registry live in a separate private repository; Kinas, which is public, holds only the contract and the screens. A Hermes release is adopted by a pin change and a contract test, never by following upstream. Enforced, once Slice 1 lands, by the guard test that fails if `hermes` is started anywhere but `cli/src/companion/kanban.ts` (build spec §11.5, test 8).
