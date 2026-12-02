import { useState } from "react";
import { Button } from "../../../../app/src/ui/Button.tsx";
import { hhmm, weeksView, type WeeksPayload } from "../model.ts";

/**
 * Factory: the week's figures the Linux machine counted (DESIGN.md 1.14, slice 12.2), in the Mac's own words — three figures
 * for the chosen week and the last eight weeks. Numbers only: nothing here names a task, a project or a path.
 */
export function Factory({ weeks, label }: { weeks: WeeksPayload | null | undefined; label: string }) {
  const [offset, setOffset] = useState(0);
  const v = weeksView(weeks, offset);
  if (v.state === "loading") {
    return (
      <>
        <h1 className="p-large">Factory</h1>
        <p className="p-cap">reading…</p>
      </>
    );
  }
  if (v.state === "empty") {
    return (
      <>
        <h1 className="p-large">Factory</h1>
        <p className="p-cap" data-testid="factory-empty">{v.line}</p>
        <p className="p-cap">Turn on the fleet ledger by asking the first mate.</p>
      </>
    );
  }
  return (
    <>
      <h1 className="p-large">Factory</h1>
      <p className="p-cap">{label} · as of {hhmm(v.asOf)}</p>
      <div className="p-week">
        <Button kind="text" aria-label="The week before" disabled={!v.canOlder} onClick={() => setOffset((o) => o + 1)}>‹</Button>
        <span className="p-week-label" data-testid="factory-week">{v.label}</span>
        <Button kind="text" aria-label="The week after" disabled={!v.canNewer} onClick={() => setOffset((o) => Math.max(0, o - 1))}>›</Button>
      </div>
      <h2 className="p-title">{v.title}</h2>
      <div className="p-figures">
        {v.figures.map((f) => (
          <article className="p-figure" key={f.key} data-figure-key={f.key}>
            <span className="p-meta">{f.title}</span>
            <span className="p-figure-value">
              <span className="p-num">{f.value}</span>
              {f.unit !== "" && <span className="p-meta">{f.unit}</span>}
            </span>
            <span className="p-meta">{f.detail}</span>
          </article>
        ))}
      </div>
      <h2 className="p-title">Last eight weeks</h2>
      <div className="p-group">
        {v.weeks.map((w) => (
          <div className="p-row" key={w.start} data-week={w.start} data-selected={w.selected ? "true" : undefined}>
            <div className="p-row-top">
              <span>{w.label}</span>
              <span className="p-num">{w.merged} merged</span>
            </div>
            <span className="p-meta">
              cycle {w.cycle} · waiting {w.waiting} · red {w.red} · away {w.away} · tokens {w.tokens}
            </span>
          </div>
        ))}
      </div>
    </>
  );
}
