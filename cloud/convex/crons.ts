// What the deployment does on its own (build spec §11.2): expire answers the companion didn't take in a minute (and tasks it didn't take in a day), and drop
// what closed a month ago, and watch the companion's heartbeat: ten minutes of silence is one push, and its return another.

import { cronJobs } from "convex/server";
import { internal } from "./_generated/api";
import { internalMutation } from "./_generated/server";
import { ANSWER_TTL_MS, isExpired } from "./lib/answers.ts";
import { SUBMISSION_TTL_MS } from "./lib/submissions.ts";
import { retentionCutoff } from "./lib/waiting.ts";

/** A pending answer older than 60 s is never delivered (§6.5): it is marked expired, and the phone says so. */
export const expirePendingAnswers = internalMutation({
  args: {},
  handler: async (ctx) => {
    const now = Date.now();
    const pending = await ctx.db.query("answers").withIndex("by_status", (q) => q.eq("status", "pending").lt("submittedAt", now - ANSWER_TTL_MS)).collect();
    let expired = 0;
    for (const a of pending) {
      if (!isExpired(a, now)) continue;
      await ctx.db.patch(a._id, { status: "expired", settledAt: now });
      expired++;
    }
    return { expired };
  },
});

/**
 * A task typed on a phone that the companion never took within a day: expired, and its words erased, so the captain's text
 * can't wait in the store for ever when the home lab is off. It is patched, never deleted: the row keeps what became of it.
 */
export const expirePendingSubmissions = internalMutation({
  args: {},
  handler: async (ctx) => {
    const now = Date.now();
    const old = await ctx.db.query("submissions").withIndex("by_status", (q) => q.eq("status", "pending").lt("submittedAt", now - SUBMISSION_TTL_MS)).collect();
    for (const s of old) await ctx.db.patch(s._id, { status: "expired", settledAt: now, words: "" });
    return { expired: old.length };
  },
});

/** Items closed over thirty days ago, and the answers kept with them. Summaries aren't records; events are, and stay. */
export const dropClosed = internalMutation({
  args: {},
  handler: async (ctx) => {
    const cutoff = retentionCutoff(Date.now());
    let dropped = 0;
    for (const w of await ctx.db.query("waiting").collect()) {
      if (w.closedAt === undefined || w.closedAt > cutoff) continue;
      for (const a of await ctx.db.query("answers").withIndex("by_key", (q) => q.eq("key", w.key)).collect()) await ctx.db.delete(a._id);
      await ctx.db.delete(w._id);
      dropped++;
    }
    return { dropped };
  },
});

/** Once a minute: whether the companion has been silent for ten minutes, or is back; the action says and records it once. */
export const heartbeatWatch = internalMutation({
  args: {},
  handler: async (ctx) => {
    await ctx.scheduler.runAfter(0, internal.push.notifyAlert, {});
  },
});

const crons = cronJobs();
crons.interval("expire pending answers", { minutes: 1 }, internal.crons.expirePendingAnswers, {});
crons.interval("expire pending submissions", { minutes: 10 }, internal.crons.expirePendingSubmissions, {});
crons.interval("watch the heartbeat", { minutes: 1 }, internal.crons.heartbeatWatch, {});
crons.interval("drop closed items", { hours: 24 }, internal.crons.dropClosed, {});
export default crons;
