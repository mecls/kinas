# 0036 · The captain's decisions reach the engine through one typed `decide` verb, delivered while the question is open

Date: 2026-12-06
Status: accepted

## Context

ADR 0033 delivers an answer as a note in Firstmate's inbox, only while the question is still open, read from a fresh reading. Kanban has no inbox. A worker's question is a blocked card, and answering it is a comment followed by an unblock. Nothing run so far shows a blocked card waking Hermes, so the first version cannot count on Hermes answering a worker's question before the captain does.

## Decision

For the new engine a decision is one typed `decide` request: an answer, an approve, a deny or an escalate, with the task, the question's key, a request id and where it came from. A worker's question goes straight to the captain's Inbox, marked as from the worker; Hermes's triage is added only once the wake is proven. ADR 0033's rules are carried: a question is **open** while its card is still blocked and the latest blocked event is the one the question came from; one delivery per request id; an answer older than the expiry is never delivered; a lab that is unreachable refuses at once. Delivery is a comment, then an unblock, written by the companion alone, so a Mac answer and a phone answer cannot both land.

## Consequences

A stale answer cannot reach a newer question. The Firstmate answer path (ADR 0033, `answer.ts`) is untouched while Firstmate is the engine. Enforced, once Slice 8 lands, by the tests that deliver once, answer twice, answer after the unblock, and answer after expiry (build spec §11.5, tests 13–14).
