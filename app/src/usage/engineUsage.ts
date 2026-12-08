import { tokenWords, weekEnd, weekStart } from "@kinas/factory";
import type { EngineFactory, EngineFactoryTask, EngineHeaderView } from "../api.ts";
import { inWeek } from "../crew/engineWeek.ts";

// Usage's engine block (PRD rule 16, AC-13; build spec §24 D6, test 32). EVERY figure the block can show is made by `figure()`, which takes a
// basis it cannot be called without: `reported` (the provider said it) or `estimated` (the lab or Kinas counted it). The page draws only what `figure()`
// made, and a test walks every figure. A total that mixes reported and estimated is two figures, never added together. Tokens whose source is not
// known have no number to mark, so they are not a figure at all: `hasUnknownTokens` and `unknownTokens` say they exist, and the page draws the bare
// word unknown beside them, with no basis and no number.

export type Basis = "reported" | "estimated";
const BASES: readonly Basis[] = ["reported", "estimated"];

declare const made: unique symbol;
/** A figure with its label, value and basis. It cannot be written as an object literal: only `figure()` makes one. */
export interface UsageFigure {
  readonly [made]: true;
  readonly key: string;
  readonly label: string;
  readonly value: string;
  readonly basis: Basis;
  /** Where a model ran (`local` or `cloud`), drawn as a small tag beside the label; absent for a row that is not a model's. */
  readonly tag?: string;
}

const MADE = new WeakSet<object>();

/** The one place a usage figure is made. A basis that is not one of the three is refused, so an unmarked figure cannot exist. */
export function figure(key: string, label: string, value: string, basis: Basis, tag?: string): UsageFigure {
  if (!BASES.includes(basis)) throw new Error(`a usage figure needs a basis (reported or estimated), not ${String(basis)}`);
  const f = Object.freeze({ key, label, value, basis, tag }) as unknown as UsageFigure;
  MADE.add(f);
  return f;
}

/** Whether `figure()` made this value: the page draws nothing else. */
export const isMadeFigure = (v: unknown): v is UsageFigure => typeof v === "object" && v !== null && MADE.has(v);

const UNKNOWN = "unknown";
const words = (n: number) => tokenWords(n);

/** Whether a task's tokens are counted: its source is known and both counts are there. */
const counted = (t: EngineFactoryTask): t is EngineFactoryTask & { tokens_in: number; tokens_out: number; tokens_source: Basis } =>
  (t.tokens_source === "reported" || t.tokens_source === "estimated") && t.tokens_in !== null && t.tokens_out !== null;

/**
 * The tokens of some tasks, as figures by source: one for the reported ones and one for the estimated ones, never added together (PRD rule 16).
 * A task whose source or counts the lab did not give is in neither: `hasUnknownTokens` says there is one. Nothing for no tasks.
 */
export function tokenFigures(label: string, tasks: readonly EngineFactoryTask[], keyBase: string, tag?: string): UsageFigure[] {
  const sums = { reported: { in: 0, out: 0, n: 0 }, estimated: { in: 0, out: 0, n: 0 } };
  for (const t of tasks) {
    if (!counted(t)) continue;
    const s = sums[t.tokens_source];
    s.in += t.tokens_in;
    s.out += t.tokens_out;
    s.n += 1;
  }
  const out: UsageFigure[] = [];
  for (const basis of ["reported", "estimated"] as const) {
    const s = sums[basis];
    if (s.n > 0) out.push(figure(`${keyBase}:${basis}`, label, `${words(s.in)} in · ${words(s.out)} out`, basis, tag));
  }
  return out;
}

/** Whether any of the tasks has tokens the lab gave no source or no counts for. */
export const hasUnknownTokens = (tasks: readonly EngineFactoryTask[]): boolean => tasks.some((t) => !counted(t));

const pct = (v: number | null) => (v === null ? UNKNOWN : `${Math.round(v)} %`);
const loginWords = (d: number | null) => (d === null ? UNKNOWN : d <= 0 ? "expired" : `${d} ${d === 1 ? "day" : "days"} left`);

const byLabel = <T extends { label: string }>(a: T, b: T) => a.label.localeCompare(b.label);

interface Group {
  key: string;
  label: string;
  tag?: string;
  tasks: EngineFactoryTask[];
}

/** The week's tasks grouped for the block: per model (with where it ran) and per provider (the local engine, the cloud models), each sorted by label. */
function weekGroups(factory: EngineFactory, now: number): Group[] {
  const start = weekStart(now);
  const week = factory.tasks.filter((t) => inWeek(t, start, weekEnd(start)));
  const perModel = new Map<string, Group>();
  const perProvider = new Map<string, Group>();
  for (const t of week) {
    const mk = `tokens-model:${t.model ?? ""}:${t.model_kind}`;
    const m = perModel.get(mk) ?? { key: mk, label: t.model ?? "unknown model", tag: t.model_kind, tasks: [] };
    m.tasks.push(t);
    perModel.set(mk, m);
    const pk = `tokens-provider:${t.model_kind}`;
    const p = perProvider.get(pk) ?? { key: pk, label: t.model_kind === "cloud" ? "Cloud models" : "Local engine", tasks: [] };
    p.tasks.push(t);
    perProvider.set(pk, p);
  }
  return [...[...perModel.values()].sort(byLabel), ...[...perProvider.values()].sort(byLabel)];
}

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
  for (const g of weekGroups(factory, now)) out.push(...tokenFigures(g.label, g.tasks, g.key, g.tag));
  return out;
}

/** The groups whose tokens have a task with no known source: drawn as the bare word unknown beside the figures, with no basis and no number. */
export function unknownTokens(factory: EngineFactory | null, now: number): { key: string; label: string; tag: string | undefined }[] {
  if (factory === null) return [];
  return weekGroups(factory, now)
    .filter((g) => hasUnknownTokens(g.tasks))
    .map((g) => ({ key: `${g.key}:unknown`, label: `${g.label} (no source recorded)`, tag: g.tag }));
}
