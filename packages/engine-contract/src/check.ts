// A small strict-shape checker. A parser built from it refuses any field it does not name, any value of the wrong type or
// outside its list, and says where (`tasks[2].tests.passed: …`). No dependency; the Rust parser is held equal to it by the fixtures.

export class Refused extends Error {}

export type V<T> = (x: unknown, at: string) => T;

const fail = (at: string, want: string, got: unknown): never => {
  const g = got === null ? "null" : Array.isArray(got) ? "a list" : typeof got === "object" ? "an object" : typeof got === "string" ? `"${got.length > 24 ? `${got.slice(0, 24)}…` : got}"` : String(got);
  throw new Refused(`${at}: ${want}, not ${g}`);
};

export const str = (max: number): V<string> => (x, at) => (typeof x === "string" && x.length <= max && !/[\u0000-\u001f\u007f]/.test(x) ? x : fail(at, `a string of at most ${max} characters with no control character`, x));
export const nonEmpty = (max: number): V<string> => (x, at) => (str(max)(x, at).length > 0 ? (x as string) : fail(at, "a non-empty string", x));
export const int: V<number> = (x, at) => (typeof x === "number" && Number.isSafeInteger(x) && x >= 0 ? x : fail(at, "a whole number, zero or more", x));
export const bool: V<boolean> = (x, at) => (typeof x === "boolean" ? x : fail(at, "true or false", x));
export const lit = <T extends string | number>(value: T): V<T> => (x, at) => (x === value ? value : fail(at, `exactly ${JSON.stringify(value)}`, x));
export const word = <T extends string>(list: readonly T[]): V<T> => (x, at) => (typeof x === "string" && (list as readonly string[]).includes(x) ? (x as T) : fail(at, `one of ${list.join(", ")}`, x));
export const valid = <T extends string>(ok: (v: unknown) => v is T, what: string): V<T> => (x, at) => (ok(x) ? x : fail(at, what, x));
export const nullable = <T>(v: V<T>): V<T | null> => (x, at) => (x === null ? null : v(x, at));
export const known = <T>(v: V<T>): V<T | "unknown"> => (x, at) => (x === "unknown" ? "unknown" : v(x, at));
export const list = <T>(v: V<T>, max: number): V<T[]> => (x, at) => {
  if (!Array.isArray(x) || x.length > max) return fail(at, `a list of at most ${max}`, x);
  return x.map((item, i) => v(item, `${at}[${i}]`));
};
export const shape = <T>(spec: { [K in keyof T]-?: V<T[K]> }): V<T> => (x, at) => {
  if (typeof x !== "object" || x === null || Array.isArray(x)) return fail(at, "an object", x);
  const given = x as Record<string, unknown>;
  for (const k of Object.keys(given)) if (!(k in spec)) throw new Refused(`${at === "" ? "" : `${at}.`}${k}: a field this version does not have`);
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(spec) as [string, V<unknown>][]) {
    if (!(k in given)) throw new Refused(`${at}.${k}: missing`);
    out[k] = v(given[k], at === "" ? k : `${at}.${k}`);
  }
  return out as T;
};

/** Run a checker; a refusal is a value, never a throw. A thrown error that is not a refusal is a bug and goes on. */
export function run<T>(v: V<T>, x: unknown): T | { refused: string } {
  try {
    return v(x, "");
  } catch (e) {
    if (e instanceof Refused) return { refused: e.message };
    throw e;
  }
}
