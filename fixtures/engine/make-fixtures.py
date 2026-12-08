#!/usr/bin/env python3
"""Writes the engine contract's synthetic fixtures (run from the repository root: python3 fixtures/engine/make-fixtures.py).

Every id, project, address and name here is made up. The TypeScript and the Rust parsers read the same files; manifest.json
lists each with whether it must parse, and both sides assert the folder equals that list."""
import json
import os

D = os.path.join("fixtures", "engine")
UNKNOWN = "unknown"


def task(**kw):
    t = {
        "id": "t_0a1b2c3d", "project": "scratch-repo", "title": "Add a licence check", "word": "working",
        "lane": "pi-local", "kind": "local", "queue_position": None, "wait_estimate_s": None,
        "started_at": 1796590000000, "ended_at": None, "last_activity_at": 1796590500000, "pr": None,
        "tests": {"state": "not-run", "passed": UNKNOWN, "failed": UNKNOWN},
        "security": {"state": "not-run", "findings": UNKNOWN}, "advisory": "none", "advisory_note": None, "corrections": 0,
        "escalation": None, "tokens": {"in": UNKNOWN, "out": UNKNOWN, "source": UNKNOWN},
    }
    t.update(kw)
    return t


def pr(n, repo="scratch-repo", failed=0, total=3):
    return {"url": f"https://github.com/example-owner/{repo}/pull/{n}", "number": n, "checks_total": total, "checks_failed": failed}


PASSED = {"state": "passed", "passed": 12, "failed": 0}


def reading(tasks, **kw):
    r = {
        "v": 1, "kind": "kinas-crew", "at": 1796590600000,
        "companion": {"version": "0.1.0", "since": 1796580000000, "heartbeat_at": 1796590590000},
        "engine": {"name": "hermes", "version": "0.23.6", "pinned": True, "status": "up", "login_days_left": 22,
                   "checks": [{"id": "gateway", "ok": True, "why": None, "version": "0.23.6"}, {"id": "colibri", "ok": True, "why": None, "version": "2.3.0"},
                              {"id": "sandbox", "ok": False, "why": "not proven yet", "version": None}],
                   "limits": {"local_sessions": 1, "corrections": 2, "stuck_minutes": 10, "longest_task_minutes": 360}},
        "tasks": tasks, "workers": [], "decisions": [],
        "events": {"epoch": "e1", "offset": 0, "items": []},
        "models": [{"id": "local-default", "kind": "local", "default": True, "available": True},
                   {"id": "cloud-strong", "kind": "cloud", "default": False, "available": True}],
        "health": {"ram_used_pct": 41, "cpu_pct": 12, "gpu": "Example GPU", "model_busy": False},
        "allowlist": ["kinas", "scratch-repo"],
    }
    r.update(kw)
    return r


def w(name, obj):
    with open(os.path.join(D, name), "w") as f:
        f.write(json.dumps(obj, indent=2) + "\n")


os.makedirs(D, exist_ok=True)

shapes = [
    ("queued", {"queue_position": 1, "wait_estimate_s": 900, "started_at": None, "last_activity_at": UNKNOWN}),
    ("planning", {"lane": "cto", "kind": "cloud"}),
    ("working", {}),
    ("waiting-model", {"last_activity_at": 1796590100000}),
    ("testing", {}),
    ("reviewing", {"tests": PASSED, "security": {"state": "passed", "findings": 0}, "advisory": "pending", "pr": pr(8)}),
    ("needs-you", {}),
    ("ready", {"tests": PASSED, "security": {"state": "flagged", "findings": 1}, "advisory": "consistent", "advisory_note": "The report matches the request.", "corrections": 1,
               "pr": pr(9), "ended_at": 1796590550000, "tokens": {"in": 18000, "out": 2100, "source": "reported"}}),
    ("merged", {"ended_at": 1796590550000, "tests": PASSED}),
    ("closed", {"ended_at": 1796590550000}),
    ("failed", {"tests": {"state": "failed", "passed": 10, "failed": 2}, "corrections": 2}),
    ("interrupted", {}),
    ("stuck", {"last_activity_at": 1796585000000}),
    ("unknown", {"last_activity_at": UNKNOWN, "started_at": None}),
]
tasks = [task(id=f"t_{i:08x}", word=wd, title=f"Task number {i}: {wd}", **over) for i, (wd, over) in enumerate(shapes)]
tasks.append(task(
    id="t_000000f0", word="ready", lane="pi-cloud", kind="cloud", title="A hard task, sent to the cloud",
    tests={"state": "passed", "passed": 4, "failed": 0}, security={"state": "passed", "findings": 0}, advisory="concerns", advisory_note="The report says the tests passed but names no test for the new check.",
    escalation={"reason": "corrections-limit", "at": 1796589000000}, corrections=2, pr=pr(12, "kinas", total=5),
    tokens={"in": 40000, "out": 5200, "source": "estimated"}))
tasks.append(task(
    id="t_000000f1", word="worker-says-done", title="Worker says done, no tests run", pr=pr(10, total=0),
    escalation={"reason": UNKNOWN, "at": 1796589500000}))

workers = [
    {"run_id": 3, "task": "t_00000002", "model": "local-default", "kind": "local", "harness": "pi 0.85.1", "sandbox": "bwrap",
     "status": "working", "worktree": "wt-0a1b", "activity": "editing a test file", "started_at": 1796590000000, "ended_at": None},
    # A task waiting for review has no open run; its finished run is told too, from the runner's report, so its sandbox is known.
    {"run_id": 9, "task": "t_000000f0", "model": "cloud-strong", "kind": "cloud", "harness": "pi 0.85.1", "sandbox": "bwrap",
     "status": "finished", "worktree": "wt-0a1b", "activity": UNKNOWN, "started_at": 1796588500000, "ended_at": 1796589000000},
    {"run_id": 4, "task": "t_00000003", "model": UNKNOWN, "kind": "local", "harness": UNKNOWN, "sandbox": UNKNOWN,
     "status": "claimed", "worktree": UNKNOWN, "activity": UNKNOWN, "started_at": 1796590100000, "ended_at": None},
]
decisions = [
    {"task": "t_00000006", "key": "57", "kind": "question", "summary": "Should the licence check also cover the docs folder?", "opened_at": 1796590300000},
    {"task": "t_000000f0", "key": "ready-" + "a" * 40, "kind": "ready-to-merge", "summary": "A pull request is ready to merge", "opened_at": 1796590400000},
]
events = {"epoch": "e1", "offset": 3, "items": [
    {"task": "t_00000002", "project": "scratch-repo", "word": "submitted", "at": 1796589900000, "value": None},
    {"task": "t_00000002", "project": "scratch-repo", "word": "tests-passed", "at": 1796590200000, "value": 12},
    {"task": "t_000000f0", "project": "kinas", "word": "escalated", "at": 1796589000000, "value": None},
]}
w("reading.full.synthetic.json", reading(tasks, workers=workers, decisions=decisions, events=events))
w("reading.minimal.synthetic.json", reading([task(id="t_00000001", word="queued", queue_position=1, started_at=None, last_activity_at=UNKNOWN)]))
w("reading.unknowns.synthetic.json", reading(
    [task(id="t_00000001", word="working")],
    engine={"name": "hermes", "version": UNKNOWN, "pinned": False, "status": "degraded", "login_days_left": UNKNOWN, "checks": [],
            "limits": {"local_sessions": UNKNOWN, "corrections": UNKNOWN, "stuck_minutes": UNKNOWN, "longest_task_minutes": UNKNOWN}},
    health={"ram_used_pct": UNKNOWN, "cpu_pct": UNKNOWN, "gpu": UNKNOWN, "model_busy": UNKNOWN}))

# Refused: each breaks one rule.
w("refused.blank-field.synthetic.json", reading([task(id="t_00000001", tests={"state": "passed", "passed": None, "failed": 0})]))
extra = reading([task(id="t_00000001")])
extra["tasks"][0]["branch"] = "wt/secret"
w("refused.extra-field.synthetic.json", extra)
other = reading([task(id="t_00000001")])
other["v"] = 2
w("refused.other-version.synthetic.json", other)
w("refused.unknown-word.synthetic.json", reading([task(id="t_00000001", word="thinking-hard")]))
w("refused.bad-id.synthetic.json", reading([task(id="not-a-card")]))
w("refused.ready-without-tests.synthetic.json", reading([task(id="t_00000001", word="ready", pr=pr(10, total=0))]))

# The runner's report and its feed.
sha = "a" * 40
meta = {
    "v": 1, "branch": "wt/task-0a1b", "head_sha": sha, "pr": {"url": "https://github.com/example-owner/scratch-repo/pull/8", "number": 8},
    "tests": {"state": "passed", "passed": 12, "failed": 0, "command_id": "bun-test"},
    "security": {"state": "passed", "checks": ["plants", "secrets", "protected-paths"], "findings": 0},
    "tested_sha": sha, "trigger": "initial", "diff": {"files": 3, "added": 41, "removed": 7},
    "model": "local-default", "kind": "local", "thinking": "off", "harness": {"name": "pi", "version": "0.85.1"},
    "sandbox": {"kind": "bwrap", "proven_at": 1796589000000}, "tokens": {"in": 18000, "out": 2100, "source": "reported"},
    "worktree": "wt-0a1b", "started_at": 1796590000000, "ended_at": 1796590500000,
}
w("runner-metadata.ok.synthetic.json", meta)
no_counts = json.loads(json.dumps(meta))
no_counts["tests"] = {"state": "passed", "passed": None, "failed": None, "command_id": "bun-test"}
w("runner-metadata.refused.passed-no-counts.synthetic.json", no_counts)
zero = json.loads(json.dumps(meta))
zero["tests"] = {"state": "passed", "passed": 0, "failed": 0, "command_id": "bun-test"}
w("runner-metadata.refused.passed-zero.synthetic.json", zero)
differs = json.loads(json.dumps(meta))
differs["tested_sha"] = "b" * 40
w("runner-metadata.ok.head-differs.synthetic.json", differs)
nosandbox = json.loads(json.dumps(meta))
nosandbox["sandbox"] = {"kind": "none", "proven_at": None}
w("runner-metadata.ok.no-sandbox.synthetic.json", nosandbox)
w("activity.ok.synthetic.json", [
    {"at": 1796590001000, "kind": "prompt", "text": "brief sent"},
    {"at": 1796590100000, "kind": "tool", "text": "read a file"},
    {"at": 1796590300000, "kind": "test", "text": "12 passed, 0 failed"},
])

manifest = []
for f in sorted(os.listdir(D)):
    if not f.endswith(".synthetic.json"):  # manifest.json, this script, the recorded kanban/ folder and the old-path lock are not contract fixtures
        continue
    kind = "runner-metadata" if f.startswith("runner-metadata") else "activity" if f.startswith("activity") else "reading"
    manifest.append({"file": f, "kind": kind, "ok": ".refused." not in f and not f.startswith("refused.")})
w("manifest.json", manifest)
print(len(manifest), "fixtures")

# The card the e2e's Approve is pressed on: the recorded review card, as the ready task t_000000f0 (the reading's ready decision), with the runner's report in
# its newest run. The fake Hermes prints it for `kanban show t_000000f0 --json`. The report's sandbox was proven before the run began.
review = json.load(open(os.path.join(D, "kanban", "show.review.synthetic.json")))
review["task"]["id"] = "t_000000f0"
review["task"]["status"] = "review"
review["task"]["tenant"] = "kinas"
report = json.loads(json.dumps(meta))
report["head_sha"] = "a" * 40
report["tested_sha"] = "a" * 40
report["pr"] = {"url": "https://github.com/example-owner/kinas/pull/12", "number": 12}
report["sandbox"] = {"kind": "bwrap", "proven_at": 1796587000000}
review["runs"][1]["metadata"] = report
review["runs"][1]["started_at"] = 1796588500
review["runs"][1]["ended_at"] = 1796589000
with open(os.path.join(D, "kanban", "show.merge.synthetic.json"), "w") as f:
    f.write(json.dumps(review, indent=2) + "\n")

# The card the e2e's Answer is given to (Slice 8): the question the reading's t_00000006 asks, as the blocked card Hermes shows. A `needs_input` block in run 3 at
# second 1796590300, so its key is b3-1796590300. The fake Hermes prints this while the card is blocked and the same card as ready after an `unblock`.
q = json.load(open(os.path.join(D, "kanban", "show.blocked.synthetic.json")))
q["task"]["id"] = "t_00000006"
q["task"]["status"] = "blocked"
q["task"]["tenant"] = "scratch-repo"
q["task"]["title"] = "Task number 6: needs-you"
for e in q["events"]:
    if e["kind"] == "blocked":
        e["run_id"] = 3
        e["created_at"] = 1796590300
        e["payload"]["reason"] = "Should the licence check also cover the docs folder?"
        e["payload"]["kind"] = "needs_input"
with open(os.path.join(D, "kanban", "show.question.synthetic.json"), "w") as f:
    f.write(json.dumps(q, indent=2) + "\n")
