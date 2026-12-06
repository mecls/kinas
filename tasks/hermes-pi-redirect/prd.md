# The crew becomes Hermes and Pi — PRD

*Written 2026-12-06 with the captain, from the Phase 1 audit (private, beside this file) and the captain's ten answers
(§7). Gate 1 only: no architecture here. The mockups follow once this text is agreed.*

## 1. Objective

Kinas keeps its identity and changes its crew. Today the crew is a first mate (Firstmate on Claude Code) that launches
disposable Claude Code workers on an always-on Linux machine, and Kinas on the Mac reads that crew and shows it. This
feature replaces the crew, not Kinas: **Hermes** becomes the engineering manager that takes a request, plans it, delegates
the coding to **Pi** workers running a **local model** (Qwen3.8-27B IQ2 through Colibri), reviews what comes back, and
escalates the hard cases to a stronger cloud model. The Mac app stays the control tower: it submits tasks, shows every stage,
carries the captain's approvals (Mac and phone), and presents the numbers. Kinas still runs no agent, calls no model and types
into no worker.

It is built now because the local-model route changes the economics of the factory (ordinary work costs no subscription
tokens) and because the captain wants one coherent engineering system, not a Claude-only one. It replaces, in one cut-over,
everything in the Crew, Inbox, Home, Work, Factory, Usage and Settings pages that is specific to Firstmate and Claude Code.

## Announcement

Kinas now runs on Hermes. Press ⌘N on the Mac, or tap New task on your phone, say what you want and which project, and
Hermes takes it from there: it plans the work, hands the coding to a Pi worker on the home lab's local model, runs the tests,
reviews the result, and opens a pull request. The Crew page shows Hermes and each worker with the model it is using, what it
is doing, and its test results; click a worker to see its activity, its tests and its diff. When something is yours to decide,
it is in the Inbox and on your phone, and your answer reaches the right worker. Hard tasks may go to a cloud model, and the
Factory shows exactly how many did. Local work is slow, so Kinas says so honestly: queued, working, waiting on the model,
waiting on you, never silently stuck.

## 2. Business rules (invariants — never violate)

1. **Kinas is the control tower, not an agent.** It never runs a coding task, never calls a model, never types into a worker's
   session, never holds a provider key. It reads what the engine reports and sends the captain's words and decisions back
   (ADRs 0003 and 0008, carried). A test that greps the Mac app and the CLI for any model endpoint and any agent launch fails if
   one appears outside the companion's single door.
2. **One cut-over, no half state.** There is one engine at a time. The old crew is left running and untouched until the new
   engine has finished a real task end to end (rule 14's check) **and** a verified backup of the old state exists; the switch
   is one captain action, and until the old crew's code is removed (a later, separate step) switching back is possible. Nothing
   in the old store is deleted (rule 11).
3. **A worker is a record, not a hunch.** Every worker shows: worker id, task id, project, assigned model, harness version,
   environment, status, start time, end time (when finished), worktree (as a name, never a path off the lab), current
   activity, token use where measurable, test results, final diff, and review status. A field the engine cannot supply reads
   "unknown"; it is never guessed and never blank.
4. **"Done" is proven, not announced.** A task is shown as done only with a diff and a recorded test result (passed and failed
   counts). A worker that says it finished with no tests run shows "tests: not run" in the warning colour, and the task cannot
   reach "ready to merge" on that word alone (the audit's Pi-completion rule).
    The runner, not the worker and not Hermes, also runs the security checks (planted files, secrets in added lines, protected
    paths touched). A pull request is mergeable only when the tests and security checks passed on the commit the pull request
    holds and the required checks are green; Hermes's review is advisory and never decides. *Added 2026-12-06 (captain).*
5. **The captain approves what lands.** A pull request is merged by the captain's Approve, unless the captain has marked a
   project to merge green pull requests by itself (today's `+yolo` meaning, off by default, never a red one). Hermes and workers
   never merge on their own authority.
6. **What may leave the lab is a list, and it covers Hermes too.** Hermes thinks at a cloud provider, so its planning and review
   of a project send that project's task text and code excerpts to that provider. Therefore **the new engine works only on
   projects on the cloud allow-list**; at first that is Kinas itself and the scratch repository. A project not on the list is
   refused with the reason, and no code from it leaves the lab by any route. Hermes escalating a hard task to a stronger cloud
   model stays inside the same list (the captain's answer 2).
7. **Every escalation is visible.** Each time a task goes to a cloud model, Kinas records the task, the provider and the
   reason, and the Factory counts local against cloud. Nothing escalates silently.
8. **Local first, one big model at a time.** Ordinary implementation goes to the local model. The home lab runs **one** local
   model session at a time: a second local task is "queued: waiting for the model" with its place in the line, never started in
   parallel. A queued task shows an honest wait estimate from recent local speeds, labelled as an estimate.
9. **Slow is not stuck.** The local model needs minutes before its first word on a fresh session. A worker is shown as
   **working** while the engine reports the model busy, and **stuck** only when the engine reports no activity *and* the model
   is idle for longer than the stuck threshold (the number is set in Gate 2). The card always shows the time of the last
   activity.
10. **A decision reaches the right agent and task, once.** An answer is delivered to the task and question it was given for, only
    while that question is still open, with the same guarantees as today (ADR 0033: delivered while open, one delivery per
    request, an answer older than the expiry is never delivered later, "unreachable since …" refuses at once). A worker's
    question reaches the captain in the Inbox, marked as from the worker. *Revised 2026-12-06 at Gate 2 (captain approved):* in
    the first release Hermes does not triage worker questions first; "Hermes answers by itself what is not the captain's to
    decide" is added once it is proven that a blocked task wakes Hermes.
11. **Nothing old is deleted.** The Firstmate-era tasks, decisions and Factory weeks are **archived out of sight** (the captain's
    answer 4): hidden from Crew, Home and the Factory's weeks, kept whole in the store and in the backup, and counted in one
    line in Settings ("archived: N tasks, backup at …"). The weekly numbers start from the cut-over; continuity with earlier
    weeks is deliberately given up. Migrations are additive.
12. **The privacy line moves with the data, not around it.** The cloud summary store still holds summaries and figures only:
    never code, a diff, a path, a branch, a log or a key (ADR 0023). The new fields — model name, local or cloud, token counts,
    test counts, correction counts — are words and numbers; every free-text field (a task title, a question, a reply) passes
    through the same scrub as today before it leaves the lab.
13. **Models are a registry, not code.** The default local model, the cloud providers and the routing limits are settings the
    captain edits in Settings. Changing the default asks the captain to confirm and says which tasks it will affect. No
    surface hard-codes a model name; the name shown is the one the worker actually used.
14. **The first real task is the gate.** The cut-over is allowed only after one task submitted from the Mac has run through
    Hermes, a Pi worker on the local model, the tests, Hermes's review and a pull request, and the captain approved it from
    the Inbox. The same check is repeated after the lab restarts.
15. **Tasks come from the captain only.** A task is submitted by the captain from the Mac or the phone, on a project that is
    eligible (rule 6 and the GitHub App rule of ADR 0032: the repository must have the App installed). Text written by someone
    else (an issue, a PR comment, a web page) is never a task's input. An ineligible project says why.
16. **Honest usage.** Every usage figure says whether it was **reported by the provider** or **estimated** by Kinas (for local
    models: counted from the engine). The two are never added together without saying so.
17. **Secrets stay out.** Settings shows only whether a key is set (yes or no); no key is stored in Kinas's store, the cloud
    store or git. A missing key shows as a red line with what is needed.
    *Added 2026-12-06 after the research note, for the captain's approval:* Hermes's cloud sign-in is a login that a person
    approves and that **expires 30 days later whatever happens** (research note, finding 1). So Settings shows how many days
    are left, Home and the phone warn from 7 days before, and Kinas never signs in for the captain. When it expires, Hermes
    cannot reach the cloud (planning and escalation stop, local work already planned continues) and the engine says so.
18. **The Mac keeps working when the lab does not.** If the engine or the lab is unreachable, every page shows its last
    readings marked stale, with the status bar saying so, as today (ADR 0004). Submitting a task is refused at once with the
    reason, not queued on the Mac.

## 3. Flows

**3.1 Submit a task.** The captain presses ⌘N (or taps New task on the phone), picks a project from the eligible ones, writes
what they want, and sends. The Mac (or phone) sends the words to the engine through the companion. If the project is
ineligible or the lab is unreachable, the box says why and keeps the text. Otherwise a card appears on Crew as *queued* within
20 seconds. The phone sends words only; it can never show code.

**3.2 The life of a task.** *queued* → *planning* (Hermes reads the project and breaks the request into steps) → *working* (a Pi
worker on the local model, in its own worktree; or Hermes itself for a hard task) → *testing* (the required tests run) →
*reviewing* (the runner's own security checks run, and Hermes writes an **advisory** review of the structured report; it is not a gate) → *ready* (a pull request exists, with the test
counts) → *merged* or *closed*. If the tests or the security checks fail, or the captain denies with a note, the worker is sent back with the correction (counted); Hermes's advisory concerns are shown to the captain and never send anything back. *Revised 2026-12-06 at Gate 3 (captain decision).* After
Hermes's limit of corrections, or on a failure the local model cannot resolve, Hermes escalates to a cloud model (rules 6–7)
or, if the project may not, holds the task for the captain as *failed: needs you*.

**3.3 A question for the captain.** A worker asks; the task is held and the
question appears in the Inbox and as one push on the phone. The captain taps Approve, Deny or types an answer; it is delivered
to that task while its question is open (rule 10). the worker continues, and the item leaves the Inbox once
the engine confirms it read the answer.

**3.4 A task finishes.** The pull request, its checks and the worker's test counts appear on the card; an "ready" item appears
in the Inbox. Approve merges it (rule 5); Deny closes it with a note back to Hermes. The worker's session and worktree are then
cleaned up by the engine; Kinas shows "cleaned up".

**3.5 The model is busy or the lab restarts.** A second local task waits in line (rule 8). If the lab restarts, the engine comes
back by itself, in-flight workers are shown as *interrupted* and Hermes decides whether to resume or restart each one; Kinas
never resumes anything itself.

**3.6 The cut-over day.** (1) Backup of the old store and the old crew's state, verified. (2) The new engine runs its first
real task (rule 14) while the old crew is idle. (3) The captain flips the switch in Settings. (4) The old crew's open items
are listed for the captain to finish or close first; Kinas does not close them. (5) Archive (rule 11) and the weekly numbers
restart. (6) Switching back stays possible until the old code is removed.

**3.7 Failure.** The engine, Hermes or Colibri down: the page shows the last readings stale, the Home alert says which part, and
a machine-unreachable push goes to the phone after ten minutes, as today. A failed worker keeps its logs and diff for the
captain to read.

## 4. Surfaces

All surfaces keep today's layout, tokens and components (DESIGN.md); where one is missing it is added to DESIGN.md before the
code.

- **New task** (Mac ⌘N sheet; phone tab): project picker (eligible projects only), one text box, Send. Used components: the
  existing sheet, input and button.
- **Crew**: Hermes card at the top (status, the provider it uses, last activity); below, the workers as cards in lanes by
  project, each with model, status word, elapsed, last activity, test result chip, and PR chip. The *queued: waiting for the model*
  state shows its place in line.
- **Worker detail** (the right panel, as the task detail is today): the request, an event feed (what the worker did, in order),
  the test results, the diff summary and a link to open the diff in the reader, Hermes's advisory review (the report only), the security checks, corrections
  count, local or cloud, tokens, and "tests: not run" in the warning colour when it applies.
- **Work**: the terminal stays and attaches to Hermes's session first; a headless worker is opened as its event feed, not a
  terminal. Nothing is typed into a worker (rule 1).
- **Inbox**: unchanged in look; items now come from Hermes (a question, a decision, a ready pull request, a failed task).
- **Home**: system health line (Hermes, workers, local model up or down), tasks in progress, tasks needing a decision, recent
  completed work, alerts.
- **Factory**: today's weekly numbers, from the new engine's events, plus **local vs cloud** and **model**, first-run success
  (a task whose first worker result passed its tests with no correction), corrections, and cost per task where a provider
  reports one.
- **Usage**: adds the cloud providers Hermes uses, the local engine, and the lab's CPU, RAM and GPU; each figure marked
  *reported* or *estimated* (rule 16).
- **Settings → The engine** (replaces today's crew card): connection checks (Hermes, the worker harness, the local model server,
  the GPU, a cloud provider key yes/no), the default local model, the cloud providers and the allow-list of projects, the
  execution limits, install and repair buttons (one yes each), and the cut-over switch with the archive line.
- **Phone**: New task, the Factory tab with the new numbers, the existing approvals and answers.

**Screens** — one mockup per screen (to be drawn; the reader renders them with `kinas open`):
- `mockups/new-task.html` — the ⌘N sheet and the phone's New task tab
- `mockups/crew.html` — Hermes, workers in lanes, a queued task, a cloud-escalated task
- `mockups/worker-detail.html` — the right panel for one worker: feed, tests, diff, review
- `mockups/home.html` — the engine's health and the night's work
- `mockups/settings-engine.html` — the engine card, the allow-list, the cut-over switch
- `mockups/factory.html` — the weeks with local vs cloud, models and first-run success

## 5. Validation

Numbers are targets for Gate 2 to confirm; a figure that cannot be met is raised before approval, not after.

1. **AC-1 (rule 14, the gate).** One real task from the Mac reaches a pull request through Hermes and a local Pi worker, with
   recorded test counts, and the captain's Approve merges it. Pass = the PR exists, `tests passed` is a number greater than 0,
   `tests failed` is 0.
2. **AC-2.** A submitted task is a card on Crew within **20 s** of Send, on the Mac and on the phone.
3. **AC-3.** A worker's card shows all rule 3's fields, or "unknown" for those it cannot give; a unit test on the reading fails
   if a field is blank.
4. **AC-4.** A worker that reports completion with no test run shows "tests: not run" and cannot be merged from the Inbox.
5. **AC-5.** A decision from the phone reaches the worker's task in **under 10 s** and the item leaves the Inbox once the engine
   confirms it; answering after the question closed is refused ("already answered / no longer open").
6. **AC-6.** A project not on the allow-list is refused on submit with its reason, and a search of everything sent to any
   provider in a test run finds none of its code (the check uses a canary string planted in that project).
7. **AC-7.** A second local task while one runs shows "queued: waiting for the model, position 1"; at no time are two local
   model sessions running (the engine's process list is asserted).
8. **AC-8.** A silent but busy local worker is "working", never "stuck", and a worker with no activity and an idle model
   becomes "stuck" only after the threshold (a test with a fake engine).
9. **AC-9.** The cloud summary store holds no path, branch, diff or key after a full task run (the same private-pattern search
   as the privacy check, over every table, returns nothing); the new figure fields are numbers or short words.
10. **AC-10.** Rebooting the lab brings Hermes, the model server and the companion back without a human, and an in-flight task is
    shown *interrupted* (checked once on the real machine, 2026-xx-xx).
11. **AC-11.** Changing the default local model in Settings asks for confirmation, is recorded, and the next worker shows the new
    model's name; no source file contains the model's name outside a test fixture.
12. **AC-12.** After the cut-over, the old tasks are absent from Crew, Home and the Factory weeks, present in the store (row
    counts equal before and after), and Settings shows the archive line.
13. **AC-13.** Usage marks every figure *reported* or *estimated*; a test fails on an unmarked one.
14. **AC-14.** Everything the app did before this feature and that this feature does not change (the reader, the terminal, the
    palette, the keymap, the phone's pairing and push, the status bar) passes the existing end-to-end specs unchanged.

## 6. Out of scope

- **Model evaluation** (benchmarks, graders, leaderboards, the evaluation screens). It is the next feature, with its own PRD
  and gates, starting from `evaluations-review.md`. The Factory here only gains local-vs-cloud and model columns. *Why: it needs
  a working engine to measure, and it is as large as this feature.*
- **Jev** and any routing beyond deterministic rules. *Why: optional by the captain's brief.*
- **More than one local model session at a time**, and swapping models mid-task. *Why: the lab has 15 GB of RAM.*
- **Repositories beyond the allow-list** (the captain's other repositories and clients' repositories). *Why: rule 6 and the
  GitHub App rule; widening is the captain's separate decision.*
- **Removing the lab's old account and moving the lab's accounts.** *Why: destructive; it needs its own checklist, a verified
  backup and the captain's yes to the exact command, after this feature has run for real.*
- **Kinas as an editor, an interactive session manager, or a model runtime.** *Why: the control-tower principle.*
- **A terminal on the phone**, and showing code on the phone. *Why: the privacy model.*
- **Removing the old crew's code and its tests.** *Why: rule 2; that is a later cleanup, after the new engine has run for
  real and a restore has been tried.*

## 7. Open questions

**Undecided, and who decides**
1. **How Hermes takes a task and returns events**: whether it offers an interface Kinas's companion can drive, or the companion
   must wrap it. *Settled by the research note (2026-12-06-hermes-agent-and-pi-integration.md) at Gate 2, not by the captain.*
2. **Whether Pi runs safely enough** to be given a repository. If it cannot be isolated, workers run in a container or a
   dedicated user. *Gate 2, with the sandbox proof before any task touches a repository.*
3. **The stuck threshold and the correction limit** (rules 9 and 3.2). *The captain, at Gate 2, from the measured local speed.*
4. **Whether a cloud model for Hermes's own thinking may be local later** (so that more repositories could use the engine). *The
   captain, when the lab's GPU or the models change; not in this feature.*
5. **Whether workers may merge green PRs** for the new engine's projects (rule 5): off by default; the captain turns it on per
   project later.

**Asked before writing, and answered 2026-12-06**

| # | Question | Answer |
|---|---|---|
| D1 | The new engine beside the old, or one cut-over? | **One cut-over** (rules 2, 14; §3.6) |
| D2 | Keep Herdr as the terminal host, with a worker view for headless Pi? | **Yes** (§4 Work) |
| D3 | Who owns the new backend's folder on the lab? | **A dedicated new user; the captain wants the old account removed later** (out of scope, §6) |
| D4 | Where does the backend's code live? | **A new private repository**; Kinas stays public with the contract and the UI |
| D5 | Which repositories may go to a cloud model? | **Kinas and the scratch repository** (rule 6) |
| D6 | May the speed test run on the lab? | **Yes**; done (the audit §13) |
| Q1 | How is a task submitted? | **Mac app and phone** (§3.1) |
| Q2 | Who decides a cloud escalation? | **Hermes, within the allow-list** (rules 6–7) |
| Q3 | Where does evaluation live? | **Its own feature after the engine** (§6) |
| Q4 | What becomes of the Firstmate-era history? | **Archived out of sight** (rule 11) |
