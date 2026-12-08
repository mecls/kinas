import { useEffect, useMemo, useState } from "react";
import { crewErrorOf, getEngineFactory, type EngineFactory, type EngineHeaderView } from "../api.ts";
import { latestOnly } from "../shell/latest.ts";
import { failedRead } from "../pages/readFailure.ts";
import { MetricRow, Rows, Section, SectionHeader, Tag } from "../ui/index.ts";
import { asOf } from "./format.ts";
import { isMadeFigure, unknownTokens, usageFigures, type Basis, type UsageFigure } from "./engineUsage.ts";

// Usage's engine block (DESIGN.md 1.15, slice 10; PRD rule 16, AC-13): the lab's CPU, RAM and GPU, the cloud sign-in's days and the week's tokens
// per model and per provider, every figure with its basis drawn beside it. The figures are usage/engineUsage.ts's: this draws only what its one
// function made, and nothing else on the block carries a number. Only while the Hermes engine is the engine.

const REFRESH_MS = 60_000;
const UNIT: Record<Basis, string> = { reported: "reported", estimated: "estimated" };

/** A row's label, with where the model ran as a small tag after it. */
function Labelled({ label, tag }: { label: string; tag?: string }) {
  return (
    <>
      {label}
      {tag !== undefined && (
        <>
          {" "}
          <Tag>{tag}</Tag>
        </>
      )}
    </>
  );
}

/** One figure as a row, with its basis as the unit and as `data-basis`. A value that `figure()` did not make draws nothing. */
export function FigureRow({ figure }: { figure: UsageFigure }) {
  if (!isMadeFigure(figure)) return null;
  return <MetricRow label={<Labelled label={figure.label} tag={figure.tag} />} used={null} value={figure.value} unit={UNIT[figure.basis]} data-metric={figure.key} data-basis={figure.basis} />;
}

/** Tokens whose source the lab did not give: the bare word unknown with no number and no basis, marked `data-tokens="unknown"`. */
function UnknownRow({ id, label, tag }: { id: string; label: string; tag?: string }) {
  return <MetricRow label={<Labelled label={label} tag={tag} />} used={null} value="unknown" unit="no source" data-metric={id} data-tokens="unknown" />;
}

const GROUPS: { title: string; has: (key: string) => boolean }[] = [
  { title: "The lab", has: (k) => k.startsWith("lab-") },
  { title: "Cloud sign-in", has: (k) => k === "cloud-login" },
  { title: "Tokens per model, this week", has: (k) => k.startsWith("tokens-model:") },
  { title: "Tokens per provider, this week", has: (k) => k.startsWith("tokens-provider:") },
];

export function EngineUsageView({ engine, factory, now, error }: { engine: EngineHeaderView; factory: EngineFactory | null; now: number; error: string | null }) {
  const figures = useMemo(() => usageFigures(engine, factory, now), [engine, factory, now]);
  const unknown = useMemo(() => unknownTokens(factory, now), [factory, now]);
  const caption = factory === null || factory.as_of === null ? undefined : `${asOf(factory.as_of, now)}${factory.fresh ? "" : " · stale"}`;
  const unread = failedRead("crew", error, factory !== null);
  return (
    <Section className="usage-provider" data-section="engine" data-testid="usage-engine">
      <SectionHeader title="Hermes engine" caption={caption} source="the lab's own readings and the engine's tasks" />
      {unread && (
        <p className="usage-note" data-testid="usage-engine-error">
          {unread}
        </p>
      )}
      {GROUPS.map((g) => {
        const own = figures.filter((f) => g.has(f.key));
        const none = unknown.filter((u) => g.has(u.key));
        return own.length === 0 && none.length === 0 ? null : (
          <Rows key={g.title} title={g.title}>
            {own.map((f) => (
              <FigureRow key={f.key} figure={f} />
            ))}
            {none.map((u) => (
              <UnknownRow key={u.key} id={u.key} label={u.label} tag={u.tag} />
            ))}
          </Rows>
        );
      })}
      {factory === null && (
        <p className="usage-note" data-testid="usage-engine-tokens-off">
          Tokens unavailable: the engine&apos;s tasks are not read yet.
        </p>
      )}
    </Section>
  );
}

/** The block with its own reading of the engine's tasks, asked when Usage is on screen and every minute while it is. */
export function EngineUsage({ engine, active }: { engine: EngineHeaderView; active: boolean }) {
  const [factory, setFactory] = useState<EngineFactory | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const reload = useMemo(
    () =>
      latestOnly(
        () => {
          const t = Date.now();
          setNow(t);
          return getEngineFactory(t);
        },
        (f) => {
          setFactory(f);
          setError(null);
        },
        (e: unknown) => setError(crewErrorOf(e)),
      ),
    [],
  );
  useEffect(() => {
    if (!active) return;
    reload();
    const timer = window.setInterval(reload, REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [active, reload]);
  return <EngineUsageView engine={engine} factory={factory} now={now} error={error} />;
}
