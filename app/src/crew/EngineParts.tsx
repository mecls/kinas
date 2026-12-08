import type { CrewTask, EngineHeaderView, EngineTaskView, FeedLine } from "../api.ts";
import { StatusBadge, Tag } from "../ui/index.ts";
import { advisoryView, approveOff, correctionsText, escalationText, feedLabel, feedTime, hermesLine, kindTag, securityTag, testsTag, tokensText, waitText, type Tone } from "./engine.ts";

// The Hermes engine's parts on the Crew page (DESIGN.md 1.15): the details a worker's card shows, Hermes's own card above
// the lanes, and the worker panel's body. Composition only: the words are engine.ts's and the lab's. Read-only in this slice:
// no button here sends anything to the engine.

const unknown = (v: string | null) => v ?? "unknown";

function ToneLine({ tag, testid }: { tag: { text: string; tone: Tone } | null; testid: string }) {
  if (tag === null) return null;
  return (
    <div className="crew-engine-line" data-tone={tag.tone} data-testid={testid}>
      {tag.text}
    </div>
  );
}

/** What a Hermes worker's card adds under its badge line: the model and where it runs, the wait, the tests, the security flag, the escalation. */
export function EngineCardLines({ task }: { task: CrewTask }) {
  const e = task.engine;
  if (!e) return null;
  const wait = waitText(e);
  const escalated = escalationText(e);
  const fix = correctionsText(e.corrections);
  return (
    <>
      <div className="crew-row">
        <Tag>{kindTag(e)}</Tag>
        <span className="crew-meta" data-testid="crew-model">
          {unknown(e.model)}
        </span>
      </div>
      {wait && (
        <div className="crew-engine-line" data-testid="crew-wait">
          {wait}
        </div>
      )}
      <ToneLine tag={testsTag(e)} testid="crew-tests" />
      <ToneLine tag={securityTag(e)} testid="crew-security" />
      {escalated && (
        <div className="crew-engine-line" data-testid="crew-escalation">
          {escalated}
        </div>
      )}
      {fix && <div className="crew-meta">{fix}</div>}
    </>
  );
}

/** Hermes's card, above the lanes: its status, what it is doing, and a quiet line when its sign-in has few days left. */
export function HermesCard({ engine, tasks }: { engine: EngineHeaderView; tasks: readonly CrewTask[] }) {
  const line = hermesLine(engine, tasks);
  return (
    <section className="crew-hermes" data-testid="crew-hermes" data-status={engine.status}>
      <div className="crew-row">
        <span className="crew-hermes-name">Hermes</span>
        <StatusBadge state={line.badge} />
        <span className="crew-meta" data-testid="crew-hermes-counts">
          {line.counts}
        </span>
      </div>
      {line.problem && (
        <div className="crew-engine-line" data-tone="warn" data-testid="crew-hermes-problem">
          {line.problem}
        </div>
      )}
      {line.signIn && (
        <div className="crew-engine-line" data-tone={line.signIn.tone} data-testid="crew-hermes-signin">
          {line.signIn.text}
        </div>
      )}
    </section>
  );
}

/**
 * The worker's activity feed (DESIGN.md 1.15: request, activity feed, tests …): the runner's lines, oldest first, as text. The lines
 * come from the lab already scrubbed; React draws them as text, never markup. A read that failed keeps the lines held and says why.
 */
export function WorkerFeed({ lines, error }: { lines: readonly FeedLine[]; error: string | null }) {
  return (
    <div data-testid="engine-feed">
      {lines.length === 0 ? (
        <p className="ui-ink2" data-testid="engine-feed-empty">
          No activity yet
        </p>
      ) : (
        <ul className="crew-feed">
          {lines.map((l, i) => (
            <li key={`${l.at}-${i}`} className="crew-feed-line" data-kind={l.kind}>
              <span className="ui-mono crew-meta">{feedTime(l.at)}</span> <span className="crew-meta">{feedLabel(l.kind)}</span> {l.text}
            </li>
          ))}
        </ul>
      )}
      {error && (
        <p className="crew-engine-line" data-tone="warn" data-testid="engine-feed-error">
          {error}
        </p>
      )}
    </div>
  );
}

/** The worker panel's body (PRD §4 Worker detail): the facts in the order the mockup draws them. */
export function EnginePanelBody({ engine, feed }: { engine: EngineTaskView; feed?: { lines: readonly FeedLine[]; error: string | null } }) {
  const off = approveOff(engine);
  const tests = testsTag(engine);
  const sec = securityTag(engine);
  const esc = escalationText(engine);
  const advisory = advisoryView(engine);
  return (
    <div data-testid="engine-panel">
      <h4>Worker</h4>
      <p className="ui-ink2" data-testid="engine-worker">
        {unknown(engine.model)} · {kindTag(engine)} · {unknown(engine.harness)} · {engine.sandbox === null ? "sandbox unknown" : `sandbox ${engine.sandbox}`}
      </p>
      <p className="ui-ink2">{unknown(engine.activity)}</p>
      {waitText(engine) && <p className="crew-engine-line">{waitText(engine)}</p>}
      {feed && (
        <>
          <h4>Activity</h4>
          <WorkerFeed lines={feed.lines} error={feed.error} />
        </>
      )}
      {/* Advisory only (PRD rule 4, AC-4): it sits above the tests and the checks, away from Approve, with no tone and no button, and nothing reads it for a decision. */}
      {advisory && (
        <>
          <h4>Hermes&apos;s advisory review</h4>
          <p className="ui-ink2" data-testid="engine-advisory">
            {advisory.line}
          </p>
          {advisory.note && (
            <p className="ui-ink2" data-testid="engine-advisory-note">
              {advisory.note}
            </p>
          )}
          <p className="ui-ink2">Advisory only: it never changes whether you can approve.</p>
        </>
      )}
      <h4>Tests</h4>
      <p className="crew-engine-line" data-tone={tests?.tone ?? "warn"} data-testid="engine-tests">
        {tests?.text ?? "tests: unknown"}
      </p>
      <h4>Security checks</h4>
      <p className="crew-engine-line" data-tone={sec?.tone ?? "ok"} data-testid="engine-security">
        {sec?.text ?? (engine.security.state === "passed" ? "security: passed" : "security: unknown")}
      </p>
      <h4>Run</h4>
      <p className="ui-ink2" data-testid="engine-corrections">
        {correctionsText(engine.corrections) ?? "no corrections"}
      </p>
      {esc && (
        <p className="ui-ink2" data-testid="engine-escalation">
          {esc}
        </p>
      )}
      <p className="ui-ink2" data-testid="engine-tokens">
        {tokensText(engine)}
      </p>
      {off && (
        <p className="crew-engine-line" data-tone="warn" data-testid="engine-approve-off">
          Approve is off: {off}
        </p>
      )}
    </div>
  );
}
