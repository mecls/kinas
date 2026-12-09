# Hermes and Pi: parked, and how to pick it up again

Parked 2026-12-09 by the captain's decision: Kinas is simplified for now (the first mate stays, the new engine waits).
Nothing here was deleted. This file says what exists, what was proven, and what is needed to continue.

## Where it lives

- Branch `feat/hermes-pi-engine`, tag `archive/hermes-pi` (the commit that added this file). It is 346 commits over the
  `main` of 2026-12-09, because it also carries the first-mate crew, the companion, the cloud store and the phone page
  that were never merged to `main`.
- The Gate 1 to 4 documents that are tracked: `tasks/hermes-pi-redirect/prd.md`, `status.md`, `mockups/`.
- The documents that are **not** in git (private, they name the lab's layout): `architecture.md`, `build-spec.md`
  (sections 11 to 28 are the program design, the slices and the Slice 12 runbook), `audit.md`, `lab-setup.md`, the six
  research notes and `KINAS-OVERVIEW.md`. They are in the captain's private backup folder on the Mac, dated 2026-12-09
  (with a SHA-256 manifest). Without them the build spec and the lab runbook are gone, so keep that backup.
- Decisions: ADRs 0034 to 0041 in `docs/adr/`.

## What was built (Slices 0 to 11)

Hermes Agent plans on a Kanban board (profile `cto`); a runner in a separate private repository runs Pi, in a
bubblewrap sandbox, on a local model (Qwen3.8-27B IQ2 through Colibri); cloud escalation goes through Hermes's own
Nous Portal login. Kinas stays the control tower: it runs no agent, calls no model and holds no key. On the Mac: the
engine's Home line, Crew and Factory views, New task, the allow-list, the Inbox decisions, and a two-stage cut-over
(trial, then final) with a backup, a count proof and a one-press switch back.

Proven: unit and contract tests, the engine against a throwaway Hermes home on the lab, a rehearsal of the cut-over on a
copy of the real store (equal counts everywhere).

## What was never proven

- Any real GitHub run (push, pull request, merge gate, `mergeable_state`); the per-task token against real GitHub.
- The real cloud path and the Portal sign-in; a real reboot of the lab; the restart check against a real restart.
- Whether the IQ2 model codes well enough. Nothing measured local quality against Claude workers. That test
  (the same tasks through the first mate on Claude workers and on Pi) was written up as a prompt and not run.

## To continue (Slice 12, `build-spec.md` section 28)

The captain provides: a scratch repository with the worker GitHub App installed; the second private key of that App
(placed by the captain, never read by an agent); the Portal sign-in; and explicit words for starting the units, the real
push and the reboot. Then, in order: runner settings (Hermes's review switched on for the first task), a read-only clone,
the user units, the checks (sandbox proof, tool lockdown, listener check), one real task, the reboot, the restart-check
record, and the decision to make the cut-over final.

## Before first opening the live store with this build

The branch's migrations 0012 to 0015 run the first time the Mac app opens the live store. Take a verified backup of the
live store first (`VACUUM INTO` a dated folder under the backups folder, counts compared) and rehearse on a copy.

## Not on this branch's account

The runner lives in its own private repository, not here. The Firstmate crew keeps running on the lab untouched.
