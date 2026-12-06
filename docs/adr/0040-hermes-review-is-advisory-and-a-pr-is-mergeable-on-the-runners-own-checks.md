# 0040 · Hermes's review is advisory, and a pull request is mergeable only on the runner's own checks

Date: 2026-12-06
Status: accepted

## Context

Firstmate's first mate merged a green pull request only on projects the captain marked, and a worker's "done" was a word from the worker. Pi's own account of its work is no more reliable. In the new engine Hermes can review only a structured report, not the code, because Hermes never touches a repository and the captain's rule on what leaves the lab keeps diffs from being sent to a cloud provider. The captain decided on 2026-12-06 that such a review cannot be a gate.

## Decision

Hermes's review is advisory: it reads the structured report and says whether it matches the request, it is shown to the captain, and it is never an input to whether a pull request can be merged, never moves a card and never sends a worker back. The review's input has a level, `report` now; a future review of the diff is a new level and a new decision.

A pull request is mergeable only when the runner itself, not Pi and not Hermes, has recorded that the tests passed (at least one passed, none failed) and the security checks passed (planted files, secrets in added lines; protected paths are flagged to the captain, not blocking), that the pull request's head is the commit it tested, and that the required checks are green; and only the captain's Approve merges it, unless the captain marked the project to merge green pull requests itself, off by default and never a red one. A worker that reports done with no test run shows "tests: not run" and cannot reach ready on its word.

## Consequences

The captain is the only reviewer of the code. After the first real tasks the value of the report-only review is assessed. Enforced, once Slice 6 and Slice 9 land, by the merge-refusal tests (tests-not-run, security failed, head moved, checks red), the test that an advisory `concerns` and no advisory at all both leave a good pull request mergeable, and the test that the advisory card holds the report only (build spec §11.5, tests 15, 15a–15c).
