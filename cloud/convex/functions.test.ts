import { afterEach, beforeEach, expect, test, setSystemTime } from "bun:test";
import * as companion from "./companion.ts";
import * as crons from "./crons.ts";
import * as phone from "./phone.ts";
import schema from "./schema.ts";
import { sha256Hex } from "./lib/auth.ts";
import { SUBMISSION_TTL_MS } from "./lib/submissions.ts";
import type { Summary } from "./lib/summary.ts";

// The store's functions run for real against an in-memory stand-in for the database (no deployment, no network, no
// dependency): the handlers are the ones Convex would run, the tables are the schema's own (a document with a field the
// schema doesn't hold, or without one it requires, is refused; an index is used only with its fields in order).

type Doc = Record<string, unknown> & { _id: string; _creationTime: number };
type Cond = { op: "eq" | "gt" | "gte" | "lt" | "lte"; field: string; value: unknown };

class FakeDb {
  tables: Record<string, Doc[]> = {};
  private n = 0;
  deletes: string[] = [];
  private def(table: string) {
    const t = (schema as unknown as { tables: Record<string, { indexes: { indexDescriptor: string; fields: string[] }[]; validator: { json: { value: Record<string, { optional: boolean }> } } }> }).tables[table];
    if (!t) throw new Error(`no table ${table}`);
    return t;
  }
  async insert(table: string, doc: Record<string, unknown>) {
    const fields = this.def(table).validator.json.value;
    for (const k of Object.keys(doc)) if (!(k in fields)) throw new Error(`${table} holds no field ${k}`);
    for (const [k, f] of Object.entries(fields)) if (!f.optional && !(k in doc && doc[k] !== undefined)) throw new Error(`${table}.${k} is missing`);
    const row = { ...doc, _id: `${table}:${++this.n}`, _creationTime: this.n } as Doc;
    (this.tables[table] ??= []).push(row);
    return row._id;
  }
  private find(id: string) {
    for (const rows of Object.values(this.tables)) {
      const r = rows.find((x) => x._id === id);
      if (r) return r;
    }
    return null;
  }
  async get(id: string) {
    const r = this.find(id);
    return r ? { ...r } : null;
  }
  async patch(id: string, fields: Record<string, unknown>) {
    const r = this.find(id);
    if (!r) throw new Error("no such row");
    const table = id.split(":")[0]!;
    const known = this.def(table).validator.json.value;
    for (const [k, v] of Object.entries(fields)) {
      if (!(k in known)) throw new Error(`${table} holds no field ${k}`);
      if (v === undefined) delete r[k];
      else r[k] = v;
    }
  }
  async replace(id: string, doc: Record<string, unknown>) {
    const r = this.find(id)!;
    for (const k of Object.keys(r)) if (!k.startsWith("_")) delete r[k];
    Object.assign(r, doc);
  }
  async delete(id: string) {
    this.deletes.push(id);
    for (const rows of Object.values(this.tables)) {
      const i = rows.findIndex((x) => x._id === id);
      if (i !== -1) rows.splice(i, 1);
    }
  }
  query(table: string) {
    const def = this.def(table);
    let rows = [...(this.tables[table] ?? [])];
    let desc = false;
    let indexFields: string[] = [];
    const api = {
      withIndex: (name: string, build?: (q: unknown) => unknown) => {
        const idx = def.indexes.find((i) => i.indexDescriptor === name);
        if (!idx) throw new Error(`${table} has no index ${name}`);
        indexFields = idx.fields;
        const conds: Cond[] = [];
        const q: Record<string, (f: string, v: unknown) => unknown> = {};
        for (const op of ["eq", "gt", "gte", "lt", "lte"] as const) {
          q[op] = (field, value) => {
            const at = conds.length;
            if (idx.fields[at] !== field) throw new Error(`index ${name} is on ${idx.fields.join(", ")}: ${field} is not at position ${at}`);
            if (conds.length > 0 && conds[conds.length - 1]!.op !== "eq") throw new Error("a range ends the index expression");
            conds.push({ op, field, value });
            return q;
          };
        }
        build?.(q);
        rows = rows.filter((r) => conds.every((c) => (c.op === "eq" ? r[c.field] === c.value : c.op === "gt" ? (r[c.field] as number) > (c.value as number) : c.op === "gte" ? (r[c.field] as number) >= (c.value as number) : c.op === "lt" ? (r[c.field] as number) < (c.value as number) : (r[c.field] as number) <= (c.value as number))));
        rows.sort((a, b) => {
          for (const f of indexFields) {
            const x = a[f] as never, y = b[f] as never;
            if (x < y) return -1;
            if (x > y) return 1;
          }
          return a._creationTime - b._creationTime;
        });
        return api;
      },
      order: (o: "asc" | "desc") => {
        desc = o === "desc";
        return api;
      },
      collect: async () => (desc ? [...rows].reverse() : rows).map((r) => ({ ...r })),
      take: async (n: number) => (desc ? [...rows].reverse() : rows).slice(0, n).map((r) => ({ ...r })),
      first: async () => ((desc ? [...rows].reverse() : rows)[0] ? { ...(desc ? [...rows].reverse() : rows)[0]! } : null),
      unique: async () => {
        if (rows.length > 1) throw new Error("unique() found more than one row");
        return rows[0] ? { ...rows[0] } : null;
      },
    };
    return api;
  }
}

interface Fake { db: FakeDb; scheduler: { runAfter: (...a: unknown[]) => Promise<void> }; scheduled: unknown[][] }
const fresh = (): Fake => {
  const f: Fake = { db: new FakeDb(), scheduled: [], scheduler: { runAfter: async (...a) => void f.scheduled.push(a) } };
  return f;
};
const run = (fn: unknown, ctx: Fake, args: Record<string, unknown>) => (fn as { _handler: (c: Fake, a: unknown) => Promise<unknown> })._handler(ctx, args);
/** What a function threw: a ConvexError's data, or the error's message. */
const thrown = async (p: Promise<unknown>): Promise<string | null> => {
  try {
    await p;
    return null;
  } catch (e) {
    return String((e as { data?: unknown }).data ?? (e as Error).message);
  }
};

const NOW = 1_780_000_000_000;
const SECRET = "the-companion-secret-in-this-test";
let ctx: Fake;
let deviceA: string;
let deviceB: string;
let savedHash: string | undefined;

const summaryWith = (extra: Partial<Summary> = {}): Summary => ({
  v: 1,
  asOf: NOW,
  label: "homelab",
  board: [],
  waiting: [],
  counts: { tasks: 0, working: 0, waiting: 0, blocked: 0, inReview: 0 },
  usage: { planWeekPct: null, planSessionPct: null },
  host: { cpu: 1, memPct: 1, diskPct: 1 },
  heartbeatAt: NOW,
  lanes: null,
  ...extra,
});

const reading = (extra: Partial<Summary> = {}) => run(companion.replaceReading, ctx, { secret: SECRET, summary: summaryWith(extra) });
const submitTask = (token: string, over: Record<string, unknown> = {}) => run(phone.submitTask, ctx, { token, project: "shop", words: "Fix the login page", requestId: "phone-0000000000000001", ...over }) as Promise<Record<string, unknown>>;
const mine = (token = "token-A") => run(phone.submissions, ctx, { token }) as Promise<Record<string, unknown>[]>;
const settle = (over: Record<string, unknown>) => run(companion.settleSubmission, ctx, { secret: SECRET, requestId: "phone-0000000000000001", outcome: "created", at: NOW + 5_000, task: "t_0a1b2c3d", ...over }) as Promise<{ settled: boolean }>;
const rows = (table: string) => ctx.db.tables[table] ?? [];

beforeEach(async () => {
  setSystemTime(new Date(NOW));
  savedHash = process.env.COMPANION_SECRET_SHA256;
  process.env.COMPANION_SECRET_SHA256 = await sha256Hex(SECRET);
  ctx = fresh();
  deviceA = await ctx.db.insert("devices", { name: "iPhone", tokenHash: await sha256Hex("token-A"), pairedAt: NOW, lastSeenAt: NOW });
  deviceB = await ctx.db.insert("devices", { name: "iPad", tokenHash: await sha256Hex("token-B"), pairedAt: NOW, lastSeenAt: NOW });
  await run(companion.heartbeat, ctx, { secret: SECRET, at: NOW, version: "1", label: "homelab" });
  await reading({ allowlist: ["shop", "harbor"] });
});
afterEach(() => {
  setSystemTime();
  if (savedHash === undefined) delete process.env.COMPANION_SECRET_SHA256;
  else process.env.COMPANION_SECRET_SHA256 = savedHash;
});

// ---- the phone submits a task ----

test("an unpaired token submits nothing and reads nothing", async () => {
  expect(await thrown(submitTask("nope"))).toBe("unpaired");
  expect(await thrown(mine("nope"))).toBe("unpaired");
  expect(rows("submissions")).toHaveLength(0);
});

test("a task for a project on the allow-list is stored waiting, with its words, for this phone", async () => {
  expect(await submitTask("token-A")).toEqual({ status: "pending", requestId: "phone-0000000000000001" });
  expect(rows("submissions")).toEqual([
    expect.objectContaining({ requestId: "phone-0000000000000001", deviceId: deviceA, project: "shop", words: "Fix the login page", submittedAt: NOW, status: "pending" }),
  ]);
});

test("a project off the list, or no list at all, is refused as not on the allow-list and nothing is stored", async () => {
  expect(await submitTask("token-A", { project: "elsewhere" })).toEqual({ refused: "not-on-allowlist", why: expect.any(String) });
  await reading({});
  expect(await submitTask("token-A")).toMatchObject({ refused: "not-on-allowlist" });
  await reading({ allowlist: [] });
  expect(await submitTask("token-A")).toMatchObject({ refused: "not-on-allowlist" });
  ctx.db.tables.reading = [];
  expect(await submitTask("token-A")).toMatchObject({ refused: "not-on-allowlist" });
  expect(rows("submissions")).toHaveLength(0);
});

test("a malformed project, words or request id is refused with its own reason, and nothing is stored", async () => {
  expect(await submitTask("token-A", { project: "../shop" })).toMatchObject({ refused: "bad-project" });
  expect(await submitTask("token-A", { words: "" })).toMatchObject({ refused: "bad-words" });
  expect(await submitTask("token-A", { words: "a\u0000b" })).toMatchObject({ refused: "bad-words" });
  expect(await submitTask("token-A", { words: "a".repeat(8193) })).toMatchObject({ refused: "bad-words" });
  expect(await submitTask("token-A", { requestId: "not an id" })).toMatchObject({ refused: "bad-request-id" });
  expect(rows("submissions")).toHaveLength(0);
});

test("the same request id again is one submission: the stored words stay, whatever the second call says", async () => {
  await submitTask("token-A");
  expect(await submitTask("token-A", { words: "Something else entirely" })).toEqual({ status: "pending", requestId: "phone-0000000000000001" });
  expect(rows("submissions")).toHaveLength(1);
  expect(rows("submissions")[0]!.words).toBe("Fix the login page");
  await settle({});
  expect(await submitTask("token-A")).toEqual({ status: "created", requestId: "phone-0000000000000001", task: "t_0a1b2c3d" });
  expect(rows("submissions")).toHaveLength(1);
});

test("a request id another phone used is refused, and says nothing of that row", async () => {
  await submitTask("token-B");
  const r = await submitTask("token-A");
  expect(r).toEqual({ refused: "bad-request-id", why: expect.any(String) });
  expect(JSON.stringify(r)).not.toMatch(/Fix the login|pending|created/);
  expect(rows("submissions")).toHaveLength(1);
});

test("a phone may have 20 waiting, the 21st is refused, and a settled one makes room; another phone's count is its own", async () => {
  for (let i = 0; i < 20; i++) expect(await submitTask("token-A", { requestId: `r-${i}` })).toMatchObject({ status: "pending" });
  expect(await submitTask("token-A", { requestId: "r-20" })).toMatchObject({ refused: "too-many-pending" });
  expect(await submitTask("token-B", { requestId: "b-0" })).toMatchObject({ status: "pending" });
  expect(await settle({ requestId: "r-0", outcome: "refused", task: undefined, reason: "not-allowed" })).toEqual({ settled: true });
  expect(await submitTask("token-A", { requestId: "r-20" })).toMatchObject({ status: "pending" });
  // A resend of one of the 20 is a replay, not a 21st.
  expect(await submitTask("token-A", { requestId: "r-1" })).toEqual({ status: "pending", requestId: "r-1" });
});

// ---- the phone's own list ----

test("the phone sees its own last 20, newest first, and never the words, waiting or settled", async () => {
  for (let i = 0; i < 22; i++) {
    setSystemTime(new Date(NOW + i * 1000));
    await submitTask("token-A", { requestId: `r-${i}`, words: `PRIVATE WORDS ${i}` });
    if (i % 2 === 0) await settle({ requestId: `r-${i}`, task: `t_${String(i).padStart(8, "0")}` });
  }
  await submitTask("token-B", { requestId: "b-0", words: "PRIVATE B" });
  const list = await mine();
  expect(list).toHaveLength(20);
  expect(list[0]).toMatchObject({ requestId: "r-21", status: "pending", task: null });
  expect(list[1]).toMatchObject({ requestId: "r-20", status: "created", task: "t_00000020" });
  expect(list.some((r) => r.requestId === "b-0")).toBe(false);
  expect(JSON.stringify(list)).not.toContain("PRIVATE");
  expect(list.every((r) => !("words" in r))).toBe(true);
});

// ---- the companion takes and settles ----

test("the companion's functions refuse a wrong secret, and nothing without the deployment's hash set", async () => {
  await submitTask("token-A");
  expect(await thrown(run(companion.takeSubmissions, ctx, { secret: "wrong" }))).toBe("refused");
  expect(await thrown(run(companion.settleSubmission, ctx, { secret: "wrong", requestId: "phone-0000000000000001", outcome: "created", at: NOW }))).toBe("refused");
  delete process.env.COMPANION_SECRET_SHA256;
  expect(await thrown(run(companion.takeSubmissions, ctx, { secret: SECRET }))).toBe("refused");
  expect(rows("submissions")[0]).toMatchObject({ status: "pending", words: "Fix the login page" });
});

test("the companion takes the waiting ones, oldest first, at most 20, with their words", async () => {
  for (let i = 0; i < 22; i++) {
    setSystemTime(new Date(NOW + i * 1000));
    await submitTask(i % 2 === 0 ? "token-A" : "token-B", { requestId: `r-${i}`, words: `Task ${i}` });
  }
  await settle({ requestId: "r-0" });
  const taken = (await run(companion.takeSubmissions, ctx, { secret: SECRET })) as { requestId: string; words: string }[];
  expect(taken).toHaveLength(20);
  expect(taken[0]).toEqual({ requestId: "r-1", project: "shop", words: "Task 1", submittedAt: NOW + 1000 });
  expect(taken.map((t) => t.requestId)).toEqual(Array.from({ length: 20 }, (_, i) => `r-${i + 1}`));
});

test("settling a waiting one records the outcome and erases the words in the same write", async () => {
  await submitTask("token-A");
  expect(await settle({ why: "Hermes took it." })).toEqual({ settled: true });
  expect(rows("submissions")[0]).toMatchObject({ status: "created", words: "", task: "t_0a1b2c3d", settledAt: NOW + 5_000, why: "Hermes took it.", project: "shop" });
  expect(JSON.stringify(ctx.db.tables)).not.toContain("Fix the login page");
  expect(await run(companion.takeSubmissions, ctx, { secret: SECRET })).toEqual([]);
});

test("every outcome settles, and each erases the words", async () => {
  for (const outcome of ["created", "already", "refused", "expired"]) {
    const id = `o-${outcome}`;
    await submitTask("token-A", { requestId: id, words: `WORDS-${outcome}` });
    expect(await settle({ requestId: id, outcome, task: undefined })).toEqual({ settled: true });
  }
  expect(rows("submissions").map((r) => [r.status, r.words])).toEqual([["created", ""], ["already", ""], ["refused", ""], ["expired", ""]]);
});

test("a second settle, or one for an id nobody submitted, changes nothing and says it settled nothing", async () => {
  await submitTask("token-A");
  await settle({});
  expect(await settle({ outcome: "refused", task: undefined, reason: "late", at: NOW + 9_000 })).toEqual({ settled: false });
  expect(rows("submissions")[0]).toMatchObject({ status: "created", task: "t_0a1b2c3d", settledAt: NOW + 5_000 });
  expect(rows("submissions")[0]).not.toHaveProperty("reason");
  expect(await settle({ requestId: "nobody" })).toEqual({ settled: false });
});

test("a settlement with a bad card id, reason or why is refused before anything is written, and the words stay for another try", async () => {
  await submitTask("token-A");
  expect(await thrown(settle({ task: "not-a-card" }))).toMatch(/^refused: /);
  expect(await thrown(settle({ outcome: "refused", task: undefined, reason: "Not Kebab" }))).toMatch(/^refused: /);
  expect(await thrown(settle({ outcome: "refused", task: undefined, why: "x".repeat(241) }))).toMatch(/^refused: /);
  expect(rows("submissions")[0]).toMatchObject({ status: "pending", words: "Fix the login page" });
  expect(rows("submissions")[0]).not.toHaveProperty("settledAt");
});

test("the whole way round: submit, take, settle, and the phone reads what became of it, with no words left in the store", async () => {
  await submitTask("token-A", { words: "Add dark mode to the shop's settings" });
  const [t] = (await run(companion.takeSubmissions, ctx, { secret: SECRET })) as { requestId: string; words: string }[];
  expect(t!.words).toBe("Add dark mode to the shop's settings");
  await settle({ requestId: t!.requestId, why: "Created a card" });
  expect(await mine()).toEqual([{ requestId: t!.requestId, project: "shop", status: "created", task: "t_0a1b2c3d", reason: null, why: "Created a card", submittedAt: NOW }]);
  expect(JSON.stringify(ctx.db.tables)).not.toContain("dark mode");
});

test("no function of this slice deletes a row", async () => {
  await submitTask("token-A");
  await settle({});
  await submitTask("token-A", { requestId: "r-2" });
  expect(ctx.db.deletes).toEqual([]);
});

// ---- a Hermes worker's question reaches the captain and the answer goes back ----

test("a Hermes worker's question, keyed <task>@b<run>-<seconds>@<opened_at>, is accepted, answered from the phone and handed to the companion", async () => {
  const key = "t_0a1b2c3d@b12-1779999000@1779999000000";
  const item = { key, task: "t_0a1b2c3d", project: "shop", title: "Fix the login page", question: "Which license should the new file carry?", recommendation: null, since: 1_779_999_000_000 };
  const out = (await reading({ allowlist: ["shop"], waiting: [item], counts: { tasks: 1, working: 0, waiting: 1, blocked: 0, inReview: 0 } })) as { opened: string[] };
  expect(out.opened).toEqual([key]);
  expect(await run(phone.inbox, ctx, { token: "token-A" })).toEqual([expect.objectContaining({ key, answer: null })]);

  const sent = await run(phone.submitAnswer, ctx, { token: "token-A", key, kind: "answer", text: "MIT", requestId: "phone-00000000000000a1" });
  expect(sent).toEqual({ status: "pending", requestId: "phone-00000000000000a1" });

  const taken = (await run(companion.takeAnswers, ctx, { secret: SECRET })) as Record<string, unknown>[];
  expect(taken).toEqual([{ requestId: "phone-00000000000000a1", key, task: "t_0a1b2c3d", decision: "b12-1779999000", kind: "answer", text: "MIT", submittedAt: NOW }]);

  expect(await run(companion.settleAnswer, ctx, { secret: SECRET, requestId: "phone-00000000000000a1", outcome: "delivered", at: NOW + 2_000 })).toEqual({ settled: true });
  expect(await run(phone.inbox, ctx, { token: "token-A" })).toEqual([expect.objectContaining({ key, answer: expect.objectContaining({ status: "delivered", kind: "answer" }) })]);
  // And a second answer to the same question is refused: it was answered.
  expect(await run(phone.submitAnswer, ctx, { token: "token-A", key, kind: "answer", text: "Apache", requestId: "phone-00000000000000a2" })).toMatchObject({ refused: "already" });
});

// ---- the store's own expiry: the captain's words never wait for ever ----

test("a task nobody took in a day is expired by the store and its words are erased; nothing is deleted, and a settled one is left alone", async () => {
  await submitTask("token-A", { requestId: "old", words: "OLD WORDS" });
  await submitTask("token-A", { requestId: "done", words: "DONE WORDS" });
  await settle({ requestId: "done" });
  setSystemTime(new Date(NOW + 1_000));
  await submitTask("token-A", { requestId: "young", words: "YOUNG WORDS" });

  // On the day's last millisecond for "old": still waiting.
  setSystemTime(new Date(NOW + SUBMISSION_TTL_MS));
  expect(await run(crons.expirePendingSubmissions, ctx, {})).toEqual({ expired: 0 });
  expect(((await run(companion.takeSubmissions, ctx, { secret: SECRET })) as { requestId: string }[]).map((t) => t.requestId)).toEqual(["old", "young"]);

  setSystemTime(new Date(NOW + SUBMISSION_TTL_MS + 1));
  expect(((await run(companion.takeSubmissions, ctx, { secret: SECRET })) as { requestId: string }[]).map((t) => t.requestId)).toEqual(["young"]);
  expect(await run(crons.expirePendingSubmissions, ctx, {})).toEqual({ expired: 1 });
  expect(rows("submissions").map((r) => [r.requestId, r.status, r.words])).toEqual([["old", "expired", ""], ["done", "created", ""], ["young", "pending", "YOUNG WORDS"]]);
  expect(rows("submissions")[0]).toMatchObject({ settledAt: NOW + SUBMISSION_TTL_MS + 1 });
  expect(JSON.stringify(ctx.db.tables)).not.toContain("OLD WORDS");
  expect(ctx.db.deletes).toEqual([]);
  // The phone says it is too old, and a late settle from the companion changes nothing.
  expect((await mine()).find((r) => r.requestId === "old")).toMatchObject({ status: "expired" });
  expect(await settle({ requestId: "old" })).toEqual({ settled: false });
  expect(await run(crons.expirePendingSubmissions, ctx, {})).toEqual({ expired: 0 });
});
