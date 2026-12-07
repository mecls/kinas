import { useEffect, useState } from "react";
import { crewErrorOf, getWorkerLog, type FeedLine } from "../api.ts";
import { mergeFeed } from "./engine.ts";

/** How often an open Hermes worker panel asks the lab for the runner's newest lines. */
export const FEED_POLL_MS = 5000;

interface Held {
  /** The task these lines belong to: another card's lines are never drawn under this one. */
  id: string;
  lines: FeedLine[];
  next: number;
  error: string | null;
}

/**
 * The runner's activity feed for one task (DESIGN.md 1.15), read while its panel is open: the first read takes the tail, each later
 * one only what is new (`next` is the count already held). Off for a task that is not the Hermes engine's, or while the panel is
 * hidden. A failed read keeps the lines held and sets `error`; the next poll tries again.
 */
export function useWorkerFeed(id: string | null, on: boolean): { lines: FeedLine[]; error: string | null } {
  const [held, setHeld] = useState<Held | null>(null);

  useEffect(() => {
    if (!id || !on) return;
    let live = true;
    let after: number | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = () => {
      getWorkerLog(id, after).then(
        (reply) => {
          if (!live) return;
          setHeld((h) => {
            const prev = h !== null && h.id === id ? h : { id, lines: [], next: 0, error: null };
            const merged = mergeFeed(prev, reply);
            after = merged.next;
            return { id, ...merged, error: null };
          });
          timer = setTimeout(tick, FEED_POLL_MS);
        },
        (e: unknown) => {
          if (!live) return;
          setHeld((h) => ({ id, lines: h !== null && h.id === id ? h.lines : [], next: h !== null && h.id === id ? h.next : 0, error: crewErrorOf(e) }));
          timer = setTimeout(tick, FEED_POLL_MS);
        },
      );
    };
    tick();
    return () => {
      live = false;
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [id, on]);

  return held !== null && held.id === id ? { lines: held.lines, error: held.error } : { lines: [], error: null };
}
