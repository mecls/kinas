# 0039 · Code leaves the lab only for projects on the cloud allow-list, and Hermes is covered by it

Date: 2026-12-06
Status: accepted

## Context

ADR 0023 keeps code, diffs, paths, logs and keys out of Kinas's cloud store. It does not say which repositories may be sent to a model provider, and with the new engine there are two such routes: Hermes thinks at a cloud provider, so its planning of a project sends that project's task text and excerpts there, and a hard task may be escalated to a stronger cloud model. The captain's answer on 2026-12-06 was Kinas itself and the scratch repository, to start.

## Decision

The new engine works only on projects on a cloud allow-list that the captain edits in Settings; at first it holds Kinas and the scratch repository. A project not on the list is refused with the reason, and no code from it leaves the lab by any route. The list is checked three times: when a task is submitted, when the planner creates cards (a card for a project off the list is blocked with the reason), and when a runner would claim one. Task text from anyone but the captain is never a card's input, and a repository must also have the GitHub App installed (ADR 0032).

## Consequences

Widening the list is the captain's separate decision, per project. ADR 0023's store contract is unchanged; the new fields in it are numbers and short closed words. Enforced, once Slice 7 lands, by the refusal tests at each of the three checks and the canary-string search of everything sent to a provider (build spec §11.5, test 16; PRD AC-6).
