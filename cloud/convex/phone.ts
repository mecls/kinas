// What a paired phone may do (build spec §8, §11.2): pair itself, read the summary, answer, and keep its own push
// subscription. Every function but `pair` starts with the device's token, whose hash names its row. A phone can't pair
// another phone, change a setting or reach the Linux machine.

import { ConvexError, v } from "convex/values";
import { internal } from "./_generated/api";
import { mutation, query, type MutationCtx, type QueryCtx } from "./_generated/server";
import { PAIR_WORDS, newToken, normalizeCode, pairVerdict, sha256Hex } from "./lib/auth.ts";
import { judgeSubmit, type AnswerRow } from "./lib/answers.ts";
import { CAPS } from "./lib/summary.ts";
import { RECENT_MAX, judgeTask, recentOf, type SubmissionFacts } from "./lib/submissions.ts";
import { inboxOf } from "./lib/waiting.ts";

/** The device a token belongs to, or a refusal the phone answers with its Pair screen. */
async function deviceOf(ctx: QueryCtx, token: string) {
  const hash = await sha256Hex(token);
  const found = await ctx.db.query("devices").withIndex("by_tokenHash", (q) => q.eq("tokenHash", hash)).unique();
  if (!found) throw new ConvexError("unpaired");
  return found;
}

const clock = () => Date.now();

/**
 * Finish a pairing with the code the Mac showed. A refusal is a value, not a throw: a throw would roll back the count
 * of wrong tries, and the count is what keeps a code from being guessed.
 */
export const pair = mutation({
  args: { code: v.string(), name: v.string() },
  handler: async (ctx: MutationCtx, { code, name }) => {
    const now = clock();
    const rows = await ctx.db.query("pairings").withIndex("by_expiresAt").order("desc").take(1);
    const row = rows[0] ?? null;
    const given = await sha256Hex(normalizeCode(code));
    const verdict = pairVerdict(row, given, now);
    if (verdict === "wrong" && row) {
      await ctx.db.patch(row._id, { tries: row.tries + 1 });
      return { error: PAIR_WORDS.wrong };
    }
    if (verdict !== "ok" || !row) return { error: PAIR_WORDS[verdict === "ok" ? "none" : verdict] };
    const token = newToken();
    const label = name.trim() === "" ? "Phone" : [...name.trim()].slice(0, CAPS.deviceName).join("");
    await ctx.db.patch(row._id, { usedAt: now });
    await ctx.db.insert("devices", { name: label, tokenHash: await sha256Hex(token), pairedAt: now, lastSeenAt: now });
    return { token };
  },
});

/** The latest summary and when the companion last beat, for the phone's stale caption. Null before a first reading. */
export const reading = query({
  args: { token: v.string() },
  handler: async (ctx, { token }) => {
    await deviceOf(ctx, token);
    const row = await ctx.db.query("reading").first();
    const companion = await ctx.db.query("companion").first();
    return { summary: row?.summary ?? null, heartbeatAt: companion?.heartbeatAt ?? null };
  },
});

/** The items waiting, each with its latest answer. */
export const inbox = query({
  args: { token: v.string() },
  handler: async (ctx, { token }) => {
    await deviceOf(ctx, token);
    const rows = await ctx.db.query("waiting").collect();
    const answers = await ctx.db.query("answers").collect();
    return inboxOf(rows, answers);
  },
});

/**
 * Submit an answer to an item. A refusal is a value the phone shows: the answer isn't stored, and it didn't reach the
 * first mate. The same request id again returns the answer it already is, so a resend after a lost reply is one answer.
 */
export const submitAnswer = mutation({
  args: { token: v.string(), key: v.string(), kind: v.union(v.literal("approve"), v.literal("deny"), v.literal("answer")), text: v.string(), requestId: v.string() },
  handler: async (ctx, { token, key, kind, text, requestId }) => {
    const device = await deviceOf(ctx, token);
    if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,95}$/.test(requestId)) throw new ConvexError("refused: not a request id");
    const now = clock();
    const waiting = await ctx.db.query("waiting").withIndex("by_key", (q) => q.eq("key", key)).unique();
    const forKey = await ctx.db.query("answers").withIndex("by_key", (q) => q.eq("key", key)).collect();
    const recent = (await ctx.db.query("answers").withIndex("by_device", (q) => q.eq("deviceId", device._id).gt("submittedAt", now - 60_000)).collect()).length;
    const companion = await ctx.db.query("companion").first();
    const facts: AnswerRow[] = forKey.map((a) => ({ key: a.key, requestId: a.requestId, status: a.status, submittedAt: a.submittedAt }));
    const verdict = judgeSubmit({ now, companionBeatAt: companion?.heartbeatAt ?? null, kind, text, requestId, forKey: facts, recent });
    if ("replay" in verdict) return { status: verdict.replay.status, requestId };
    if ("refused" in verdict) return { refused: verdict.refused, why: verdict.why };
    if (!waiting || waiting.closedAt !== undefined) return { refused: "not_open" as const, why: "No longer waiting" };
    await ctx.db.insert("answers", { key, kind, text: kind === "answer" ? text : "", requestId, deviceId: device._id, submittedAt: now, status: "pending" });
    return { status: "pending" as const, requestId };
  },
});

/**
 * Submit a task: the captain's own words for a project on the allow-list. A refusal is a value the phone shows; nothing is
 * stored then. The same request id again returns the state the first one has, so a resend after a lost reply is one task.
 */
export const submitTask = mutation({
  args: { token: v.string(), project: v.string(), words: v.string(), requestId: v.string() },
  handler: async (ctx, { token, project, words, requestId }) => {
    const device = await deviceOf(ctx, token);
    const known = await ctx.db.query("submissions").withIndex("by_requestId", (q) => q.eq("requestId", requestId)).unique();
    const existing: SubmissionFacts | null = known
      ? { requestId, project: known.project, status: known.status, task: known.task ?? null, reason: known.reason ?? null, why: known.why ?? null, mine: known.deviceId === device._id }
      : null;
    // Counted from the waiting ones alone, which are at most 20 a phone and none older than a day, so a phone's history is never read.
    const pending = (await ctx.db.query("submissions").withIndex("by_status", (q) => q.eq("status", "pending")).collect()).filter((s) => s.deviceId === device._id).length;
    const allowlist = (await ctx.db.query("reading").first())?.summary.allowlist ?? null;
    const verdict = judgeTask({ project, words, requestId, allowlist, pending, existing });
    if ("refused" in verdict) return { refused: verdict.refused, why: verdict.why };
    if ("replay" in verdict) {
      const r = verdict.replay;
      return { status: r.status, requestId, ...(r.task !== null ? { task: r.task } : {}), ...(r.reason !== null ? { reason: r.reason } : {}), ...(r.why !== null ? { why: r.why } : {}) };
    }
    await ctx.db.insert("submissions", { requestId, deviceId: device._id, project, words, submittedAt: clock(), status: "pending" });
    return { status: "pending" as const, requestId };
  },
});

/** This phone's own last submissions, newest first: where each stands. Never the words. */
export const submissions = query({
  args: { token: v.string() },
  handler: async (ctx, { token }) => {
    const device = await deviceOf(ctx, token);
    const mine = await ctx.db.query("submissions").withIndex("by_device", (q) => q.eq("deviceId", device._id)).order("desc").take(RECENT_MAX);
    return recentOf(mine);
  },
});

/** This phone's push subscription, replacing its last. */
export const subscribe = mutation({
  args: { token: v.string(), subscription: v.object({ endpoint: v.string(), p256dh: v.string(), auth: v.string() }) },
  handler: async (ctx, { token, subscription }) => {
    const device = await deviceOf(ctx, token);
    const { endpoint, p256dh, auth } = subscription;
    if (!endpoint.startsWith("https://") || endpoint.length > 1_000 || p256dh.length > 200 || auth.length > 100) throw new ConvexError("refused: not a push subscription");
    await ctx.db.patch(device._id, { subscription, lastSeenAt: clock() });
    // A phone that has just allowed notifications catches up on what still waits (items that arrived before it could be pushed).
    await ctx.scheduler.runAfter(0, internal.push.notifyPending, {});
  },
});

/** The factory's weeks for the Factory tab: figures the companion counted, or null before a first send. */
export const weeks = query({
  args: { token: v.string() },
  handler: async (ctx, { token }) => {
    await deviceOf(ctx, token);
    const row = await ctx.db.query("weeks").first();
    return row?.payload ?? null;
  },
});
