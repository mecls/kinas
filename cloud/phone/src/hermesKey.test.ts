import { expect, test } from "bun:test";
import { itemFromHash } from "./App.tsx";
import { isHeld } from "./views/Inbox.tsx";
import { firstLine } from "./views/Home.tsx";
import { inboxCount, mintRequestId, requestFor } from "./model.ts";
import type { InboxItem } from "./model.ts";

// A Hermes worker's question is keyed `<card>@b<run>-<seconds>@<opened_at>` (build spec §20 D4). Nothing on the phone may
// refuse, hide or mangle that key: it is how the item opens from the Inbox or from a notification, and what an answer names.

const KEY = "t_0a1b2c3d@b12-1779999000@1779999000000";
const item: InboxItem = { key: KEY, task: "t_0a1b2c3d", project: "shop", title: "Fix the login page", question: "Which license?\nMIT or Apache?", recommendation: null, since: 1_779_999_000_000, answer: null };

test("a Hermes question is a decision, not a held task, so the Inbox lists it under Decisions", () => {
  expect(isHeld(KEY)).toBe(false);
  expect(isHeld("t_0a1b2c3d@t_0a1b2c3d@1779999000000")).toBe(true);
});

test("its address round-trips: a notification's `#item=` opens the same item", () => {
  expect(itemFromHash(`#item=${encodeURIComponent(KEY)}`)).toBe(KEY);
  expect(itemFromHash(`#item=${encodeURIComponent(KEY)}`)).toBe(item.key);
});

test("it counts in the Inbox, shows its question's first line, and takes an answer under a request id of its own", () => {
  expect(inboxCount([item])).toBe(1);
  expect(firstLine(item.question)).toBe("Which license?");
  const memo = requestFor(null, item.key, "answer", "MIT", mintRequestId);
  expect(memo.key).toBe(KEY);
  expect(memo.id).toMatch(/^phone-[0-9a-f]{16}$/);
});
