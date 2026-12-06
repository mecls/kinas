# 0035 · The companion publishes a neutral crew reading and reads another tool only through its pinned command's JSON

Date: 2026-12-06
Status: accepted

## Context

ADR 0024 makes the companion's reply the same bytes the Firstmate scripts printed, parsed on the Mac. That put an upstream tool's file shapes inside the Mac app (about thirty Rust files name Firstmate). Hermes ships a release about every four days, and its documentation and its code disagreed on how a worker starts. A Hermes change that reached the Mac parser would need a Kinas release.

## Decision

For the new engine, the companion reads Hermes only through the pinned `hermes kanban … --json` commands with fixed arguments and validated ids, never its database file and never its HTTP API (which stays off). It turns what it reads, and what the runner reports, into one versioned **`kinas-crew.v1` reading** that it validates itself before serving; the Mac has one parser for that reading and reads no tool's own output. A field the engine cannot supply is the word `unknown`, never blank. A reading of another version is refused with one line and the last good one stays (ADR 0004).

The new engine's data lives in its own tables, separate from the Firstmate-era tables, which are not altered, rebuilt or written. A task and a run are separate records: the definition, and one attempt with its model, tokens, tests and corrections. The door itself (ADR 0024: one fixed `ssh … kinas companion rpc`) is unchanged; ADR 0012's rule of pinned dependencies covers the Hermes pin.

## Consequences

A Hermes upgrade is a lab update and a re-recorded fixture; one TypeScript file breaks, not the Mac. The Firstmate bundle path and its parsers stay byte for byte unchanged until the cleanup, so switching back stays possible. Two read paths exist until then. Enforced, once Slice 1 lands, by `packages/engine-contract` fixtures read by both the TypeScript and the Rust parser, a test that the migration changes no existing table, and a test that the old parsers are unchanged (build spec §11.5, tests 5, 23–25).
