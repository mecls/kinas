import { useCallback, useEffect, useMemo, useState } from "react";
import { crewErrorOf, getEngineFactory, type EngineFactory } from "../api.ts";
import { clock } from "../crew/detail.ts";
import { latestOnly } from "../shell/latest.ts";
import { isMadeFigure, type UsageFigure } from "../usage/engineUsage.ts";
import { Button, Gauge, Gauges, Section, SectionHeader, Table, Tag, TitleRow } from "../ui/index.ts";
import { engineFactoryView, type EngineFactoryView } from "./engineFactory.ts";
import { readUntil } from "./factory.ts";

// The Factory page on the Hermes engine (DESIGN.md 1.15, slice 10; PRD rules 7, 16; mockup factory.html): the week in numbers from the engine's own
// tasks. Shown instead of the first mate's Factory while the Hermes engine is on (App.tsx); the first mate's page is not touched. Nothing is counted
// here: pages/engineFactory.ts says what the week comes to, and every token figure carries its basis (usage/engineUsage.ts).

const REFRESH_MS = 60_000;

const MODEL_COLUMNS = [
  { key: "model", label: "Model" },
  { key: "where", label: "Where" },
  { key: "tasks", label: "Tasks", align: "right" as const },
  { key: "firstRun", label: "First-run", align: "right" as const },
  { key: "tokens", label: "Tokens" },
];
const ESCALATION_COLUMNS = [
  { key: "task", label: "Task" },
  { key: "reason", label: "Reason" },
];

const num = (text: string) => <span className="ui-num">{text}</span>;

/** A model's tokens, one line for each source with the source beside it: reported and estimated are never one sum. A source nobody gave is the bare word unknown. */
function TokenLines({ figures, unknown }: { figures: readonly UsageFigure[]; unknown: boolean }) {
  const made = figures.filter(isMadeFigure);
  return (
    <span className="factory-engine-tokens" data-testid="factory-engine-tokens">
      {made.map((f) => (
        <span key={f.key} className="factory-engine-token" data-basis={f.basis}>
          {f.value}
          <span className="ui-unit"> {f.basis}</span>
        </span>
      ))}
      {unknown && (
        <span className="factory-engine-token" data-tokens="unknown">
          unknown
        </span>
      )}
    </span>
  );
}

/** The week's blocks as pages/engineFactory.ts made them. An empty week is one line. */
export function EngineFactoryBody({ view }: { view: EngineFactoryView }) {
  if (view.empty) {
    return (
      <p className="factory-empty" data-testid="factory-engine-empty">
        <span>{view.emptyLine}</span>
      </p>
    );
  }
  return (
    <div className="factory-stack">
      <Section data-testid="factory-engine-numbers">
        <SectionHeader title={view.title} caption={view.caption} source="the Hermes engine's tasks and the answers Kinas delivered" />
        <Gauges>
          {view.figures.map((f) => (
            <Gauge key={f.key} title={f.title} used={null} unit={f.unit} figure={f.value} detail={f.detail} data-figure-key={f.key} data-testid={`factory-engine-${f.key}`} />
          ))}
        </Gauges>
        <p className="factory-note" data-testid="factory-engine-cost">
          {view.costLine}
        </p>
        <p className="factory-note" data-testid="factory-engine-regressions">
          {view.regressionsLine}
        </p>
      </Section>
      <Section data-testid="factory-engine-where">
        <SectionHeader title="Where the work ran" />
        <p className="factory-note">{view.where}</p>
      </Section>
      <Section data-testid="factory-engine-models">
        <Table
          className="factory-engine-models"
          caption="Models used"
          columns={MODEL_COLUMNS}
          rowKey={(r) => String(r.id)}
          rowProps={(r) => ({ "data-model": String(r.id) })}
          rows={view.models.map((m) => ({
            id: `${m.model}/${m.where}`,
            model: <span className="ui-mono">{m.model}</span>,
            where: <Tag>{m.where}</Tag>,
            tasks: num(m.tasks),
            firstRun: num(m.firstRun),
            tokens: <TokenLines figures={m.tokens} unknown={m.tokensUnknown} />,
          }))}
        />
      </Section>
      <Section data-testid="factory-engine-escalations">
        {view.escalations.length === 0 ? (
          <>
            <SectionHeader title="Escalations" />
            <p className="factory-note">No task went to a cloud model this week.</p>
          </>
        ) : (
          <Table
            className="factory-engine-escalations"
            caption="Escalations this week"
            columns={ESCALATION_COLUMNS}
            rowKey={(r) => String(r.id)}
            rowProps={(r) => ({ "data-task": String(r.id) })}
            rows={view.escalations.map((e) => ({
              id: e.id,
              task: (
                <>
                  <span className="ui-mono">{e.id}</span> · {e.project}
                </>
              ),
              reason: e.reason,
            }))}
          />
        )}
      </Section>
    </div>
  );
}

export function EngineFactoryPage({ active }: { active: boolean }) {
  const [data, setData] = useState<EngineFactory | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [offset, setOffset] = useState(0);
  const [now, setNow] = useState(() => Date.now());

  const reload = useMemo(
    () =>
      latestOnly(
        () => {
          const t = Date.now();
          setNow(t);
          return getEngineFactory(readUntil(t));
        },
        (d) => {
          setData(d);
          setError(null);
        },
        (e: unknown) => setError(crewErrorOf(e)),
      ),
    [],
  );
  // Read when the page comes forward, and again each minute while it is showing (a week turns over at midnight on Monday).
  useEffect(() => {
    if (!active) return;
    reload();
    const timer = window.setInterval(reload, REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [active, reload]);

  const view = useMemo(() => (data === null ? null : engineFactoryView(data, now, offset, clock)), [data, now, offset]);
  const older = useCallback(() => setOffset((o) => o + 1), []);
  const newer = useCallback(() => setOffset((o) => Math.max(0, o - 1)), []);

  if (view === null) {
    return (
      <div className="factory" data-testid="factory-engine">
        <TitleRow title="Factory" />
        <p className="factory-note" data-testid="factory-engine-read">
          {error ?? "Reading…"}
        </p>
      </div>
    );
  }
  return (
    <div className="factory" data-testid="factory-engine">
      <TitleRow title="Factory">
        <div className="factory-week">
          <Button kind="text" aria-label="The week before" disabled={!view.canOlder} onClick={older} data-testid="factory-engine-older">
            ‹
          </Button>
          <span className="factory-week-label" data-testid="factory-engine-week">
            {view.label}
          </span>
          <Button kind="text" aria-label="The week after" disabled={!view.canNewer} onClick={newer} data-testid="factory-engine-newer">
            ›
          </Button>
        </div>
      </TitleRow>
      {error && (
        <p className="factory-note" data-testid="factory-engine-read-error">
          {error} · showing the last reading
        </p>
      )}
      <EngineFactoryBody view={view} />
    </div>
  );
}
