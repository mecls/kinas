import type { ReactNode } from "react";
import { Dot, type DotKind } from "./Dot.tsx";
import "./StatusBadge.css";

// DESIGN.md §4's table, exactly: the word, the dot's kind and its colour per state. Solid is what the system is
// doing, a ring is waiting on a person, a cross is dead.

export type BadgeState = "queued" | "working" | "blocked" | "red" | "done" | "stale" | "dead" | "decision" | "pr" | "review" | "ready" | "failed" | "paused" | "unknown" | "gone" | "planning" | "testing" | "reviewing" | "interrupted" | "stuck" | "worker-says-done" | "running" | "not-running" | "degraded";

export const BADGE: Record<BadgeState, { word: string; color: string; kind: DotKind }> = {
  queued: { word: "queued", color: "--stale", kind: "solid" },
  working: { word: "working", color: "--meter", kind: "solid" },
  blocked: { word: "blocked", color: "--danger", kind: "solid" },
  red: { word: "CI red", color: "--danger", kind: "solid" },
  done: { word: "done", color: "--ok", kind: "solid" },
  stale: { word: "stale", color: "--stale", kind: "solid" },
  dead: { word: "dead", color: "--ink-3", kind: "cross" },
  decision: { word: "needs decision", color: "--warn", kind: "ring" },
  pr: { word: "PR open", color: "--meter", kind: "ring" },
  // 1.12, Firstmate, current: a task Firstmate parked on review waits on a reviewer, a person.
  review: { word: "in review", color: "--meter", kind: "ring" },
  ready: { word: "ready", color: "--ok", kind: "ring" },
  // 1.4, the first mate: the crew's words Firstmate reports beyond the ten.
  failed: { word: "failed", color: "--danger", kind: "solid" },
  paused: { word: "paused", color: "--stale", kind: "solid" },
  unknown: { word: "unknown", color: "--stale", kind: "solid" },
  gone: { word: "gone", color: "--ink-3", kind: "cross" },
  // 1.15, the Hermes engine: the lab's words beyond Firstmate's. Solid is doing, a ring waits on a person, as above.
  planning: { word: "planning", color: "--meter", kind: "solid" },
  testing: { word: "testing", color: "--meter", kind: "solid" },
  reviewing: { word: "reviewing", color: "--meter", kind: "solid" },
  interrupted: { word: "interrupted", color: "--warn", kind: "solid" },
  stuck: { word: "stuck", color: "--danger", kind: "solid" },
  "worker-says-done": { word: "worker says done", color: "--warn", kind: "ring" },
  // Hermes's own card.
  running: { word: "running", color: "--ok", kind: "solid" },
  "not-running": { word: "not running", color: "--danger", kind: "solid" },
  degraded: { word: "degraded", color: "--warn", kind: "solid" },
};

export function StatusBadge({ state, count }: { state: BadgeState; count?: number }) {
  const b = BADGE[state];
  return (
    <span className="ui-badge" data-state={state}>
      <Dot color={b.color} kind={b.kind} />
      {count !== undefined && (
        <>
          <span className="ui-badge-n">{count}</span>{" "}
        </>
      )}
      {b.word}
    </span>
  );
}

/** The crew's tool health (DESIGN.md 1.4): the same pill with its own words. */
export type HealthState = "installed" | "below_floor" | "missing" | "signed_in" | "signed_out";

const HEALTH: Record<HealthState, { word: string; color: string }> = {
  installed: { word: "installed", color: "--ok" },
  below_floor: { word: "below floor", color: "--warn" },
  missing: { word: "missing", color: "--danger" },
  signed_in: { word: "signed in", color: "--ok" },
  signed_out: { word: "not signed in", color: "--danger" },
};

/** A tool's health in Settings → Crew and on the Crew page; an optional tool that is missing is missing in --stale. */
export function HealthBadge({ state, optional = false }: { state: HealthState; optional?: boolean }) {
  const h = HEALTH[state];
  return (
    <span className="ui-badge" data-health={state}>
      <Dot color={optional && state === "missing" ? "--stale" : h.color} />
      {h.word}
    </span>
  );
}

/** The Work page's pane while it is not attached to the VPS (DESIGN.md 1.14, 4 Terminal chrome): the same pill with its
 * own words — `connecting` until the pane first draws, `reconnecting`, `unreachable since 14:02`. */
export type DetachedState = "connecting" | "reconnecting" | "unreachable";

const DETACHED: Record<DetachedState, { word: string; color: string }> = {
  connecting: { word: "connecting", color: "--stale" },
  reconnecting: { word: "reconnecting", color: "--warn" },
  unreachable: { word: "unreachable", color: "--danger" },
};

export function DetachedBadge({ state, since }: { state: DetachedState; since?: string | null }) {
  const d = DETACHED[state];
  return (
    <span className="ui-badge" data-detached={state}>
      <Dot color={d.color} kind="solid" />
      {state === "unreachable" && since ? `${d.word} since ${since}` : d.word}
    </span>
  );
}

/** A row of badges, right-aligned, as the progress row and the phone's folder rows use them. */
export function Badges({ children }: { children: ReactNode }) {
  return <span className="ui-badges">{children}</span>;
}
