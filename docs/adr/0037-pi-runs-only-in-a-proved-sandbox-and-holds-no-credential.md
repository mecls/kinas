# 0037 · Pi runs only inside a proved sandbox, holds no credential, and the per-task token stays

Date: 2026-12-06
Status: accepted

## Context

ADRs 0027 and 0028 confine Firstmate's Claude Code workers with Claude Code's own sandbox, proven from `/proc` before every answer, and ADRs 0029 to 0032 give each worker a per-task GitHub token and limit it to repositories the App is installed on and to input the captain wrote. Pi has no sandbox and no permission system of its own: it runs commands with the rights of its process, and extensions run with the same rights. The research note of 2026-12-06 says isolation must come from the operating system.

## Decision

A Pi worker runs only inside an operating-system sandbox started by the runner, as a dedicated non-root user: read-write only in its task's worktree and a private temporary folder, read-only system, no home folder, network only to the listed hosts, an environment with no credential, and extensions, skills and context files only from the runner. The companion proves this from `/proc`, in the style of ADR 0027's check; **one failed check and the runner starts no task and touches no repository.**

Pi never holds a credential. A runner half outside the sandbox asks the companion, locally, for a token for one repository, uses it to push the tested commit, and revokes it. ADRs 0029 to 0032 stand for the new workers: the token is per task and per repository, the App is installed only on chosen repositories, and no task's input is text written by someone else. ADRs 0027 and 0028's mechanism applies to Claude Code workers only.

## Consequences

The sandbox protects against the model, not against a bug in Kinas's own runner. A repository is touched only after the proof first passes. Enforced, once Slice 5 lands, by the check's failing cases (no sandbox, wrong user, a key in the environment, different flags) and the token-revoked-after-push test (build spec §11.5, tests 21, 39, 42).
