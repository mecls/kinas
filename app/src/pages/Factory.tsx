import { useCallback, useEffect, useMemo, useState } from "react";
import { crewErrorOf, getFactory } from "../api.ts";
import { clock } from "../crew/detail.ts";
import { latestOnly } from "../shell/latest.ts";
import { hashedCategory } from "../ui/category.ts";
import { Button, Chip, Gauge, Gauges, Section, SectionHeader, Table, TitleRow } from "../ui/index.ts";
import { factoryView, readUntil, type FactoryData } from "./factory.ts";

// The Factory page (DESIGN.md 1.14, slice 12; PRD rules 18–21): the week in numbers the crew recorded — what shipped, how
// fast, how long it waited on the captain. Nothing is counted here: the core hands over the events and the Mac's focus
// spans, and pages/factory.ts (with packages/factory) says what they come to.

const REFRESH_MS = 60_000;

const PROJECT_COLUMNS = [
  { key: "project", label: "Project" },
  { key: "merged", label: "Merged", align: "right" as const },
  { key: "cycle", label: "Cycle time", align: "right" as const },
  { key: "waiting", label: "Waiting on you", align: "right" as const },
  { key: "needed", label: "Needed you", align: "right" as const },
  { key: "red", label: "Went red", align: "right" as const },
  { key: "away", label: "While you were away", align: "right" as const },
  { key: "tokens", label: "Tokens per task", align: "right" as const },
];

const WEEK_COLUMNS = [
  { key: "week", label: "Week" },
  { key: "merged", label: "Merged", align: "right" as const },
  { key: "cycle", label: "Cycle time", align: "right" as const },
  { key: "waiting", label: "Waiting on you", align: "right" as const },
  { key: "red", label: "Went red", align: "right" as const },
  { key: "away", label: "While you were away", align: "right" as const },
  { key: "tokens", label: "Tokens per task", align: "right" as const },
];

const num = (text: string) => <span className="ui-num">{text}</span>;

export function FactoryPage({ active }: { active: boolean }) {
  const [data, setData] = useState<FactoryData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [offset, setOffset] = useState(0);
  const [now, setNow] = useState(() => Date.now());

  const reload = useMemo(
    () =>
      latestOnly(
        () => {
          const t = Date.now();
          setNow(t);
          return getFactory(readUntil(t));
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

  const view = useMemo(() => (data === null ? null : factoryView(data, now, offset, clock)), [data, now, offset]);
  const older = useCallback(() => setOffset((o) => o + 1), []);
  const newer = useCallback(() => setOffset((o) => Math.max(0, o - 1)), []);

  if (view === null) {
    return (
      <div className="factory">
        <TitleRow title="Factory" />
        <p className="factory-note">{error ?? "Reading…"}</p>
      </div>
    );
  }

  if (view.empty) {
    return (
      <div className="factory">
        <TitleRow title="Factory" />
        <p className="factory-empty" data-testid="factory-empty">
          <span>{view.emptyLine}</span>
          <span>{view.emptyAction}</span>
        </p>
      </div>
    );
  }

  return (
    <div className="factory">
      <TitleRow title="Factory">
        <div className="factory-week">
          <Button kind="text" aria-label="The week before" disabled={!view.canOlder} onClick={older} data-testid="factory-older">
            ‹
          </Button>
          <span className="factory-week-label" data-testid="factory-week">
            {view.label}
          </span>
          <Button kind="text" aria-label="The week after" disabled={!view.canNewer} onClick={newer} data-testid="factory-newer">
            ›
          </Button>
        </div>
      </TitleRow>
      {error && (
        <p className="factory-note" data-testid="factory-read-error">
          {error}
        </p>
      )}
      <div className="factory-stack">
        <Section>
          <SectionHeader title={view.title} caption={view.caption} source="the fleet ledger, Kinas's readings of each task, and the answers Kinas delivered" />
          <Gauges>
            {view.figures.map((f) => (
              <Gauge key={f.key} title={f.title} used={null} unit={f.unit} figure={f.value} detail={f.detail} data-figure-key={f.key} />
            ))}
          </Gauges>
        </Section>
        <Section>
          <Table
            className="factory-projects"
            caption="By project"
            columns={PROJECT_COLUMNS}
            rowKey={(r) => String(r.id)}
            rowProps={(r) => ({ "data-project": String(r.id) })}
            rows={view.projects.map((p) => ({
              id: p.project,
              project: (
                <>
                  <Chip cat={hashedCategory(p.project)} /> {p.project}
                </>
              ),
              merged: num(p.merged),
              cycle: num(p.cycle),
              waiting: num(p.waiting),
              needed: num(p.needed),
              red: num(p.red),
              away: num(p.away),
              tokens: num(p.tokens),
            }))}
          />
        </Section>
        <Section>
          <Table
            className="factory-weeks"
            caption="Last eight weeks"
            columns={WEEK_COLUMNS}
            rowKey={(r) => String(r.id)}
            rowProps={(r) => ({ "data-week": String(r.id), "data-selected": String(r.selected) })}
            rows={view.weeks.map((w) => ({
              id: String(w.start),
              selected: w.selected ? "true" : "false",
              week: w.label,
              merged: num(w.merged),
              cycle: num(w.cycle),
              waiting: num(w.waiting),
              red: num(w.red),
              away: num(w.away),
              tokens: num(w.tokens),
            }))}
          />
        </Section>
      </div>
    </div>
  );
}
