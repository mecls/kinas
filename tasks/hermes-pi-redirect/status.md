# Status: The crew becomes Hermes and Pi

- Gate 1 · Product: APPROVED 2026-12-06 — the captain approved the PRD text, the six mockups and rule 17's 30-day Portal sign-in clause
  - Mockups (approved): `new-task`, `crew`, `worker-detail`, `home`, `settings-engine`, `factory` (`kinas open tasks/hermes-pi-redirect/mockups/<screen>.html`)
- Gate 2 · Architecture: APPROVED 2026-12-06 — `architecture.md` (private). Includes PRD revision R-1 (rule 10 and flow 3.3: in the first release worker questions go straight to the Inbox; Hermes triage comes once proven), applied to `prd.md`. Numbers set: stuck threshold 10 min (no Pi event and the local model idle) or 2 min without a runner heartbeat; correction limit 2; claim TTL 30 min with a 60 s timer heartbeat; local task cap 4 h, cloud 1 h; one `pi-local` and one `pi-cloud` runner
- Gate 3 · Program design: APPROVED 2026-12-06 — `build-spec.md` §11 (private). Taken as approved with the defaults I proposed: a flagged protected path warns at Approve and does not block; with no proven wake of a blocked card, escalation is the captain's Escalate button (allow-listed projects only); the evaluation tables are a later feature
- Gate 4 · Slice plan: APPROVED 2026-12-06 — `build-spec.md` §12 (private), 13 slices (0–12), built one at a time

## Slices
Approved plan in `build-spec.md` §12; none started. Slice 0 starts on the captain's word (PR #54 merge, the `ai-system` repo, the lab user are theirs to authorise).
- [x] Slice 0 · Prerequisites — DONE 2026-12-06: PR #54 merged (the scrub is on `main`); build worktree `feat/hermes-pi-engine` (local commits only, none pushed); private repo `ai-system` with its `.gitignore`; ADRs 0034–0041; the lab user, folder and checks; the engine user's ssh identity; pinned Hermes v0.23.6, Pi 0.85.1, Colibri (Vulkan build) and the model (hashes verified) installed and verified, nothing started; `DESIGN.md` 1.15 and `keymap.md` (⌘N) written. Details in private `lab-setup.md`
- [x] Slice 1 · Tracer bullet — BUILT 2026-12-06 on `feat/hermes-pi-engine` (local commits, none pushed), awaiting the captain's "continue to Slice 2, or re-steer". Proof and gaps in `build-spec.md` §13. cargo 641, bun 1717, e2e 9/9, typecheck and clippy clean
- [x] Slice 2 · Prove Hermes's mechanics with a mock model (architecture §11 items 1–4, 6) — PROVEN 2026-12-07 on the lab, zero Colibri: items 1, 2, 3, 6 pass (6 by the CLI's own helper, since `hermes auth status nous` is not machine-readable); item 4 FAILS as written (the CLI `heartbeat` records liveness but does not extend a claim, and `max_runtime` is not enforced on a pull lane; the proven fallback is a claim TTL as long as the run limit plus a runner-side cap). Findings and the documents they touch are in `build-spec.md` §14 (private); architecture §6.2, §8, §11-4 and Slice 3's `heartbeat.ts` are NOT yet revised, because the A/B/C choice is pending.
- [x] Slice 3 · The runner on real Hermes with a fake Pi (Option A, R-3) — BUILT 2026-12-07: the runner in the private `ai-system` repo (local commits, none pushed; 306 tests, ~145 mutations, zero runtime dependencies); the companion's `worker-log` verb, the Mac's `crew_worker_log` and the worker panel's feed in `feat/hermes-pi-engine` (cargo 648, bun 1738, e2e 9/9, typecheck and clippy clean); proven on real Hermes 0.23.6 on the lab with a fake Pi (happy path, no tests, question, hard cap, restart, allow-list, failed-claim). Record, gaps and the next slice in `build-spec.md` §15. Awaiting the captain's "continue to Slice 4, or re-steer".
- [x] Slice 4 · Pi on the local model (items 5, 8) — BUILT 2026-12-07, stop point NOT hit: the real Pi 0.85.1, driven by the runner, finished a one-line fix on real Colibri (16,384 window) three times, 175–183 s a task (about 86 s the first prompt being read; reading ~22 tok/s, writing ~3 tok/s). Thinking off on the wire (16 real requests); the truncated-tool-call guard proven on the real Pi (and the Slice 2 finding reproduced with the guard off); the no-event timeout derived from the measurements and proven on the lab; model busy/idle from Colibri's `/metrics`; the question path on the real Pi. Runner: 425 tests (private `ai-system`, 23 commits, none pushed). Kinas side: the companion reads the runner's `model.json` and `speed.json` (commit `a7133c9`, bun 1752, typecheck clean, no contract change). Not proven: the sandbox (Slice 5 must precede any real repository), compaction, more than one task shape. Record and gaps in `build-spec.md` §16 and `2026-12-07-slice4-pi-on-colibri-timings.md` (private). Awaiting the captain's "continue to Slice 5, or re-steer".
- [x] Slice 5 · The sandbox proved, and the runner's security checks — BUILT 2026-12-07, no stop point hit: Pi and the project's tests run in bubblewrap as the dedicated user with a model-only network and no root; the runner refuses to claim without a passing proof of 32 controls (each shown to fail when its protection is removed); the runner's three security checks run on the diff outside the box; the git escape is closed (the box writes no git state, the runner's git names its own folder and runs no hooks or filters). Thirteen hostile attempts: ten prevented in the box, three caught by the outside checks, one neutralised by design. Real Pi finished the trivial task inside the box on real Colibri (200 s). Runner: 724 tests (private repo, 21 commits, none pushed). Kinas side: `runnerCheck` proves the live box from /proc by Kinas's own rules, not the record's (commit `84f3a0a`, bun 1800, typecheck clean, no contract, Rust or UI change), and it passes and fails correctly on a real lab snapshot. Not covered, stated plainly: kernel exploits, resource limits, package registries for tests, the cloud lane. Not shown: one live screen going green to red. Six decisions for the captain are in `build-spec.md` §17 (the first is a product call: how projects whose tests need a network install are handled). Awaiting the captain's "continue to Slice 6, or re-steer".
- [x] Slice 6 · Publish, the merge gate and the first PR on the scratch repository — BUILT 2026-12-07 against fakes; **the one real GitHub run is NOT done** (it needs the captain's second App key placed on the lab, a scratch repository, and an explicit word to push). Runner: `publish.ts` pushes only the tested commit to `pi/<card>` with a per-task token that is never in an argument or a URL and is revoked on every path, opens the pull request from the report's metadata only, and never merges (831 tests, 64 mutations, private repo, none pushed). Kinas: `companion token mint|revoke`, `mergeReady` (Kinas's own gate: tests, security, a sandbox proven before the run, the tested commit equal to the pull request's head and to the commit the captain saw, GitHub's own `mergeable_state` clean; Hermes's review is not an input), `decide` through the door (once per request id, one at a time per task), the companion's first Kanban write (`complete`), `crew_decide` in Rust, and Approve on the Mac with its reason when off; a bug where Approve could never be on was found by reading and fixed; the old-path guard caught an edit to a Firstmate-era file and it was restored. bun 1893, cargo 659, clippy and typecheck clean, e2e `engine-crew` 10 of 10 (the press goes through the real door and the engine's own refusal comes back). Unproven against GitHub itself: the push header form, real answers, `mergeable_state` in practice, the merge `sha` guard. Record, the carried gaps and three decisions (corrections and restarts cannot publish a second time as built; flag hook-named files; the Slice 5 list) in `build-spec.md` §18. Awaiting the captain's "continue to Slice 7, or re-steer".
- [x] Slice 7 · Submit from the Mac, and the allow-list — BUILT 2026-12-07 against fakes and the real Hermes in a throwaway home; **no real card has been made by Kinas through a real GitHub check yet** (the App is not placed). The captain types a task (⌘N, the palette's New task, or the Crew page's button), picks a project from the cloud allow-list and sends it; the engine's companion makes one card for the planner, or refuses in its own words and the Mac keeps the words; a send is refused at once, with the reason, when the engine's machine is unreachable (rule 18). Settings has a Cloud allow-list card (a project is added with a second press, removed with one). Rule 6's three checks all exist: `submit-task`, the companion holding a not-yet-started card whose project is off the list, and the runner. A file the companion cannot read is never overwritten; the project's code is never read; the words appear in no log, record or refusal. bun 2051, cargo 680, clippy and typecheck clean, e2e `engine-crew` 16 of 16 (the sheet, both refusals, the lab-down refusal, the palette and the card through the real door); the full e2e suite 38 of 45 specs (the settings count moved by this slice is fixed; three tree-changes flakes pass alone; `factory`, `shell` and `vps` were already failing on `main`); screenshots read. One intermittent e2e failure under heavy load is unexplained (engine-down steps). Record, carried gaps and the next slice in `build-spec.md` §19. Awaiting the captain's "continue to Slice 8, or re-steer".
- [ ] Slice 8 · Questions, answers, the phone
- [ ] Slice 9 · Corrections, escalation, the advisory review
- [ ] Slice 10 · Home, Settings → The engine, Usage, Factory numbers, the 30-day login countdown
- [ ] Slice 11 · The cut-over mechanics (rehearsed on a copy)
- [ ] Slice 12 · The first real task, the reboot, the decision to cut over

## Notes for a fresh session
Private working documents in this folder (git-ignored): `audit.md` (Phase 1 audit, the captain's decisions D1–D6 in §12, the
speed test in §13), `evaluations-review.md` (every evaluation the captain may do, keep or drop; **evaluation is its own later
feature**, answer 3 in `prd.md` §7), `2026-12-06-hermes-agent-and-pi-integration.md` (primary-source research on Hermes and Pi,
written by a background agent; read it before Gate 2).

**Decided 2026-12-06 (captain): Gate 2 builds on Hermes's Kanban, not on our own task contract.** Kanban (Hermes v0.23.6) does
what Firstmate does: queue, worktree per card, supervision, block/answer/unblock, review lane. Its own workers are Hermes
agents, not Pi, so Pi arrives as a runner we write that pulls cards (verified by running the CLI; private note
`2026-12-06-hermes-kanban-instead-of-firstmate.md`). Gate 2 (approved) covers what Kanban lacks: merge approval (rule 5), per-task
credentials and isolation (the old ADR 0027-0032 layers), the Pi runner, the translation into the crew format, the one-local-
slot cap, and "done" proven by test results (rule 4). Gate 2 should also re-check PRD rules against Kanban's real behavior and
record any change as a revision, with re-approval.

Decided, in the captain's words or answers:
- **Evaluations:** the captain took every recommendation in `evaluations-review.md` (the DECIDED block at its top is the record:
  first slice is model-vs-model on about 10 tasks with program-checked measures only; AI reviewer, Pass@3, the 30–50 task set,
  leaderboards and scheduled runs come later or are dropped). It is the next feature, after this one.
- **One cut-over, not two engines side by side.** The old factory stays untouched until the new engine has finished a real
  task; Firstmate code is removed only after that and after a verified backup.
- **Herdr stays**; headless Pi workers get a worker view instead of a pane.
- **Backend code lives in a new private repo `ai-system`**; Kinas stays public and holds the contract and the UI.
- **A dedicated new user owns the new backend's folder on the lab; the captain wants the old account removed.** That removal
  is destructive and is NOT part of this feature's first release: it needs its own checklist (what moves, a verified full
  backup, the exact command, the captain's yes). Details are in the private `audit.md` §12.
- **Cloud models: Kinas and the scratch repository only, to start.** Because Hermes itself thinks at a cloud provider, the same
  list decides which repositories the new engine may work on at all (`prd.md` rule 6).
- Speed test done: local Qwen3.8-27B IQ2 on the GPU writes ~4.4 tok/s and reads ~24 tok/s; thinking off makes a small task ~4×
  faster. Local work is background and overnight work. Colibri must be started with `--gpu auto`.
- Speed-test files left on the lab are listed in the private `audit.md` §13, with a delete-from date.

**Gate 2 handoff (for Gate 3 and the first slice).** Read `architecture.md` first. Eight `[open]` items (its §11) must be proven
by the tracer slice, each with a fallback: gateway dispatching `cto` with no chat platform; `cto` creating child cards; the
review loop; heartbeat extending a claim; Pi on Colibri with thinking off; `hermes auth status nous` output; `hermes proxy`
for escalation; Colibri's idle signal. Gate 3 must first re-read the companion and Rust files it names at `origin/main`
(Gate 2 was designed against the `feat/cloud-store` worktree, `96e1333`). ADRs 0034–0040 (architecture.md §12) are offered, not
yet written; write them when the captain says.

**Gate 3 decisions (captain, 2026-12-06):** (1) status words derived on the lab; Firstmate's logic untouched. (2) Separate `engine_*`
tables, no change to `crew_*`; task (definition) and run (one attempt: model, tokens, tests, corrections) are separate; evaluation
tables (benchmark task, evaluation run, metrics, artifacts) belong to the evaluation feature and are not built here. (3) Hermes's
review is advisory, report only, not a gate; the runner runs tests and security checks; the PR must be the tested commit; required
checks green; the captain approves (PRD R-2 applied). (4) Build base: authorised to push `feat/cloud-store` and open a PR against
`main`, after verifying the four commits, the diff and the scrub; no force-push, no rewrite, no unrelated changes; merge only
after review and green required checks; then build from the updated `main`.

**All four gates approved 2026-12-06. Next action: Slice 0.** Open decisions that block it, all the captain's: (1) merge PR #54
(https://github.com/mecls/kinas/pull/54, the scrub; Vercel check red is the known Git-connected project, not code); (2) create the
private repository `ai-system`; (3) the dedicated lab user and folder, root commands to be given exactly by the assistant; (4) whether
to write ADRs 0034-0040 now. Nothing has been pushed, committed or installed for this feature; `KINAS-OVERVIEW.md` and this
folder's tracked files (`prd.md`, `status.md`, `mockups/`) are uncommitted.

**Next: Slice 1 (the tracer bullet, `build-spec.md` §12), no lab needed.** Before it: the captain's resend of the cut-off part of the 2026-12-06 decision (rest of the GitHub App section and the cloud-isolation choice, A or B in `lab-setup.md`); neither blocks Slice 1.

**Decided 2026-12-06 (captain):** cloud store **option A** (the engine's companion stays off the production cloud until the cut-over is approved; phone features proved against a fake or a separate development deployment); the engine user's GitHub App key is its own, generated at Slice 6; the old account's speed-test files are removed only at its retirement (checklist in private `lab-setup.md`). Slice 1 scope is unchanged.

**Decided 2026-12-07 (captain): Option A.** Hermes Kanban plus the dedicated Kinas-side Pi runner (B and C are not selected). Architecture revision **R-3** records Slice 2's six findings (runner-enforced hard runtime cap; long-TTL claim and liveness-only heartbeat; `cto`'s exact offered tool list as a contract test; the loopback listener documented and checked; gateway config rewriting resolved before read-only hardening; the login deadline read by the fixed-argv `get_auth_status("nous")` helper) in `architecture.md` §6.2, §7, §8, §9, §11 and `build-spec.md`. Unproven items are validation requirements (`architecture.md` §11 items 9–14). Slice 3 is in progress. The comparison note is `2026-12-06-hermes-native-subagents-vs-pi.md` (private).

