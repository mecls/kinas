import type { HTMLAttributes, ReactNode } from "react";
import { Bar, type Tone } from "./Bar.tsx";
import "./Gauge.css";

// DESIGN.md §4 Gauge. The bar is the status — there is no dot in the corner. `used` is the percentage; `unit` the
// words after the number ("% used", "% of 100 GB"); `detail` the one line below ("resets in 3 h 43 m, 13:30" /
// "09:31, stale" / "last seen yesterday 22:10"). `dead` shows "No reading" and no number; a `used` of null shows the
// `placeholder` (a window past its reset: "—", because the stored number belongs to a window that ended).
// The *figure* variant (DESIGN.md 1.14, the Factory page): `figure` is the number as written ("2 h 40 min", "—"), with the
// same title, unit and detail and no Bar — a figure is a count, not a share of an allowance.

export function Gauge({
  title,
  used,
  unit,
  tone = "meter",
  detail,
  dead = false,
  muted = false,
  placeholder = "No reading",
  figure,
  ...rest
}: {
  title: ReactNode;
  used: number | null;
  unit: string;
  tone?: Tone;
  detail: ReactNode;
  dead?: boolean;
  muted?: boolean;
  placeholder?: ReactNode;
  /** The figure variant: the number as written, shown in place of `used`, with no Bar. */
  figure?: string;
} & HTMLAttributes<HTMLElement>) {
  if (figure !== undefined) {
    return (
      <article className="ui-gauge" data-figure="true" {...rest}>
        <div className="ui-gauge-title">{title}</div>
        <div className="ui-gauge-value">
          <span className="ui-num">{figure}</span>
          {unit !== "" && <span className="ui-unit">{unit}</span>}
        </div>
        <p className="ui-gauge-detail">{detail}</p>
      </article>
    );
  }
  const shown = dead ? null : used;
  return (
    <article className="ui-gauge" {...rest}>
      <div className="ui-gauge-title">{title}</div>
      <div className="ui-gauge-value" data-muted={muted || dead ? "true" : undefined}>
        {shown === null ? (
          <span className="ui-gauge-none">{dead ? "No reading" : placeholder}</span>
        ) : (
          <>
            <span className="ui-num">{formatUsed(shown)}</span>
            <span className="ui-unit">{unit}</span>
          </>
        )}
      </div>
      <Bar pct={shown} tone={dead ? "meter" : tone} />
      <p className="ui-gauge-detail">{detail}</p>
    </article>
  );
}

/** The number as the providers' own pages show it: whole when whole, one decimal below ten, never a trailing .0. */
export function formatUsed(pct: number): string {
  if (Number.isInteger(pct)) return String(pct);
  return pct < 10 ? pct.toFixed(1).replace(/\.0$/, "") : String(Math.round(pct));
}

export function Gauges({ children }: { children: ReactNode }) {
  return <div className="ui-gauges">{children}</div>;
}
