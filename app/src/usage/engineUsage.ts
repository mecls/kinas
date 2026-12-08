import { tokenWords, weekEnd, weekStart } from "@kinas/factory";
import type { EngineFactory, EngineFactoryTask, EngineHeaderView } from "../api.ts";
import { inWeek } from "../crew/engineWeek.ts";

// Usage's engine block (PRD rule 16, AC-13; build spec §24 D6, test 32). EVERY figure the block can show is made by `figure()`, which takes a
// basis it cannot be called without: `reported` (the provider said it), `estimated` (the lab or Kinas counted it), or `unknown` (the source is not
// known, so the value is the word unknown and there is no number). The page draws only what `figure()` made, and a test walks every figure.
// A total that mixes reported and estimated is two figures, never added together.

export type Basis = "reported" | "estimated" | "unknown";
const BASES: readonly Basis[] = ["reported", "estimated", "unknown"];

declare const made: unique symbol;
/** A figure with its label, value and basis. It cannot be written as an object literal: only `figure()` makes one. */
export interface UsageFigure {
  readonly [made]: true;
  readonly key: string;
  readonly label: string;
  readonly value: string;
  readonly basis: Basis;
}

const MADE = new WeakSet<object>();

/** The one place a usage figure is made. A basis that is not one of the three is refused, so an unmarked figure cannot exist. */
export function figure(key: string, label: string, value: string, basis: Basis): UsageFigure {
  if (!BASES.includes(basis)) throw new Error(`a usage figure needs a basis (reported, estimated or unknown), not ${String(basis)}`);
  const f = Object.freeze({ key, label, value, basis }) as unknown as UsageFigure;
  MADE.add(f);
  return f;
}

/** Whether `figure()` made this value: the page draws nothing else. */
export const isMadeFigure = (v: unknown): v is UsageFigure => typeof v === "object" && v !== null && MADE.has(v);

const UNKNOWN = "unknown";
const words = (n: number) => tokenWords(n);

/**
 * The tokens of some tasks, as figures by source: one for the reported ones, one for the estimated ones, and one `unknown` for every task whose
 * source or whose counts the lab did not give. Sources are never added together (PRD rule 16). Nothing for no tasks.
 */
export function tokenFigures(label: string, tasks: readonly EngineFactoryTask[], keyBase: string): UsageFigure[] {
  const sums = { reported: { in: 0, out: 0, n: 0 }, estimated: { in: 0, out: 0, n: 0 } };
  let unknown = 0;
  for (const t of tasks) {
    if ((t.tokens_source === "reported" || t.tokens_source === "estimated") && t.tokens_in !== null && t.tokens_out !== null) {
      const s = sums[t.tokens_source];
      s.in += t.tokens_in;
      s.out += t.tokens_out;
      s.n += 1;
    } else unknown += 1;
  }
  const out: UsageFigure[] = [];
  for (const basis of ["reported", "estimated"] as const) {
    const s = sums[basis];
    if (s.n > 0) out.push(figure(`${keyBase}:${basis}`, label, `${words(s.in)} in · ${words(s.out)} out`, basis));
  }
  if (unknown > 0) out.push(figure(`${keyBase}:unknown`, label, UNKNOWN, "unknown"));
  return out;
}

const pct = (v: number | null) => (v === null ? UNKNOWN : `${Math.round(v)} %`);
const loginWords = (d: number | null) => (d === null ? UNKNOWN : d <= 0 ? "expired" : `${d} ${d === 1 ? "day" : "days"} left`);

const byLabel = <T extends { label: string }>(a: T, b: T) => a.label.localeCompare(b.label);

/**
 * Every figure the block can show, in the order it draws them: the lab's CPU, RAM and GPU (the lab's own estimates), the cloud sign-in's days (read
 * from the provider's grant), then the week's tokens per model and per provider (the engine's local and cloud models) from the engine's tasks.
 * Without the tasks (not read yet) there are only the first four.
 */
export function usageFigures(engine: EngineHeaderView, factory: EngineFactory | null, now: number): UsageFigure[] {
  const out: UsageFigure[] = [
    figure("lab-cpu", "Lab CPU", pct(engine.health.cpu_pct), "estimated"),
    figure("lab-ram", "Lab RAM", pct(engine.health.ram_used_pct), "estimated"),
    figure("lab-gpu", "Lab GPU", engine.health.gpu ?? UNKNOWN, "estimated"),
    figure("cloud-login", "Cloud sign-in", loginWords(engine.login_days_left), "reported"),
  ];
  if (factory === null) return out;
  const start = weekStart(now);
  const week = factory.tasks.filter((t) => inWeek(t, start, weekEnd(start)));
  const perModel = new Map<string, { label: string; tasks: EngineFactoryTask[] }>();
  const perProvider = new Map<string, { label: string; tasks: EngineFactoryTask[] }>();
  for (const t of week) {
    const mk = `${t.model ?? ""}\u0000${t.model_kind}`;
    const m = perModel.get(mk) ?? { label: `${t.model ?? "unknown model"} · ${t.model_kind} · tokens`, tasks: [] };
    m.tasks.push(t);
    perModel.set(mk, m);
    const p = perProvider.get(t.model_kind) ?? { label: t.model_kind === "cloud" ? "Cloud models · tokens" : "Local engine · tokens", tasks: [] };
    p.tasks.push(t);
    perProvider.set(t.model_kind, p);
  }
  for (const [k, g] of [...perModel].map(([k, g]) => [k, g] as const).sort((a, b) => byLabel(a[1], b[1]))) out.push(...tokenFigures(g.label, g.tasks, `tokens-model:${k.replace("\u0000", ":")}`));
  for (const [k, g] of [...perProvider].map(([k, g]) => [k, g] as const).sort((a, b) => byLabel(a[1], b[1]))) out.push(...tokenFigures(g.label, g.tasks, `tokens-provider:${k}`));
  return out;
}
