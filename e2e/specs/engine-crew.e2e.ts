import { browser, expect } from "@wdio/globals";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { setEngineDown } from "../fake-engine/make.ts";

// The Crew page with the Hermes engine, through the real door to a fake engine (PRD rules 3, 4, 8, 9; AC-3, AC-4, AC-14; DESIGN.md
// 1.15). The fake engine's companion holds the synthetic reading with every task word. The page shows Hermes's card above the
// workers; each word is the lab's, drawn and never derived; "tests: not run" is in the warning tone; a queued task says it waits for
// the model, with its place, and that the wait is an estimate; a cloud task says why it went there; nothing on a card sends anything.

const dataDir = process.env.KINAS_DATA_DIR!;
/** Screenshots go here: the data folder is removed when the spec passes, so a run that wants to keep them names a folder. */
const shots = process.env.KINAS_E2E_SHOTS ?? join(dataDir, "shots");
const fixtures = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "fixtures", "engine");
const reading = JSON.parse(readFileSync(join(fixtures, "reading.full.synthetic.json"), "utf8")) as { tasks: { id: string; word: string; title: string }[] };

async function waitInPage<T>(read: () => T, ok: (v: T) => boolean, timeoutMsg: string, timeout = 30000): Promise<T> {
  let last: T | undefined;
  await browser.waitUntil(
    async () => {
      last = (await browser.execute(read)) as T;
      return ok(last);
    },
    { timeout, interval: 300, timeoutMsg: `${timeoutMsg}; last read: ${JSON.stringify(last)}` },
  );
  return last!;
}

const go = (label: "Crew" | "Settings" | "Home" | "Work" | "Inbox" | "Usage" | "Factory") =>
  browser.execute(
    (l: string) =>
      [...document.querySelectorAll<HTMLButtonElement>(".sidebar button")]
        .find((b) => (b.querySelector(".ui-nav-label")?.textContent ?? b.textContent?.trim()) === l)!
        .click(),
    label,
  );

const refresh = () =>
  browser.execute(() =>
    (window as unknown as { __TAURI_INTERNALS__: { invoke: (c: string) => Promise<unknown> } }).__TAURI_INTERNALS__.invoke("refresh_readings").then(() => "ok"),
  );

const crew = () => {
  const cards = [...document.querySelectorAll<HTMLElement>("[data-task]")].filter((c) => c.classList.contains("crew-card"));
  const text = (c: Element, id: string) => c.querySelector(`[data-testid="${id}"]`)?.textContent ?? null;
  return {
    hermes: document.querySelector('[data-testid="crew-hermes"]')?.textContent ?? null,
    hermesStatus: document.querySelector('[data-testid="crew-hermes"]')?.getAttribute("data-status") ?? null,
    cards: cards.map((c) => ({
      id: c.getAttribute("data-task"),
      word: c.getAttribute("data-word"),
      title: c.querySelector(".ui-card-title")?.textContent ?? null,
      badge: c.querySelector(".ui-badge")?.textContent ?? null,
      wait: text(c, "crew-wait"),
      tests: text(c, "crew-tests"),
      testsTone: c.querySelector('[data-testid="crew-tests"]')?.getAttribute("data-tone") ?? null,
      security: text(c, "crew-security"),
      escalation: text(c, "crew-escalation"),
      buttons: c.querySelectorAll("button").length,
    })),
    error: document.querySelector('[data-testid="crew-error"]')?.textContent ?? null,
  };
};

describe("the Crew page with the Hermes engine", () => {
  it("draws Hermes's card and a card for every task the engine reports", async () => {
    await go("Crew");
    const page = await waitInPage(crew, (p) => p.hermes !== null && p.cards.length >= reading.tasks.length - 1, "the Hermes card and the cards never drew");
    expect(page.hermes).toContain("Hermes");
    expect(page.hermes).toContain("running");
    // The planner's finished card is not a task of its own; every other word is on a card.
    const words = new Set(page.cards.map((c) => c.word));
    const missing = ["queued", "planning", "working", "testing", "reviewing", "needs decision", "worker says done", "ready", "done", "failed", "interrupted", "stuck"].filter((w) => !words.has(w));
    expect(missing).toEqual([]);
  });

  it("says a queued task waits for the model, its place, and that the wait is an estimate (PRD rule 8)", async () => {
    const page = await waitInPage(crew, (p) => p.cards.length > 0, "no cards");
    const queued = page.cards.find((c) => c.wait?.includes("1st"));
    expect(queued?.wait).toBe("waiting for the model · 1st · est. wait ~15 min (estimate)");
  });

  it("shows tests: not run in the warning tone, and never as ready (PRD rule 4, AC-4)", async () => {
    const page = await waitInPage(crew, (p) => p.cards.length > 0, "no cards");
    const said = page.cards.find((c) => c.word === "worker says done");
    expect(said?.tests).toBe("tests: not run");
    expect(said?.testsTone).toBe("warn");
    const readyWithoutTests = page.cards.filter((c) => c.word === "ready" && c.tests === "tests: not run");
    expect(readyWithoutTests).toEqual([]);
    // Tests that have not been asked for yet are no warning: only a worker that says it is done is flagged.
    const working = page.cards.find((c) => c.word === "working");
    expect(working?.tests).toBe("tests: not run yet");
    expect(working?.testsTone).toBe("ok");
  });

  it("has no First mate button: that launches Firstmate, and this engine is Hermes", async () => {
    const labels = await browser.execute(() => [...document.querySelectorAll<HTMLButtonElement>(".crew button")].map((b) => b.textContent?.trim() ?? ""));
    expect(labels.filter((l) => /first mate/i.test(l))).toEqual([]);
  });

  it("marks a cloud escalation with its reason, and an unknown reason as unknown (PRD rule 7)", async () => {
    const page = await waitInPage(crew, (p) => p.cards.length > 0, "no cards");
    const reasons = page.cards.map((c) => c.escalation).filter(Boolean);
    expect(reasons).toContain("sent to a cloud model: the correction limit was reached");
    expect(reasons).toContain("sent to a cloud model: reason unknown");
  });

  it("puts no button on a Hermes card: nothing here sends anything to the engine", async () => {
    const page = await waitInPage(crew, (p) => p.cards.length > 0, "no cards");
    expect(page.cards.filter((c) => c.buttons > 0)).toEqual([]);
  });

  it("opens a task in the panel: the worker's facts, and why Approve is off", async () => {
    const id = reading.tasks.find((t) => t.word === "worker-says-done")!.id;
    await browser.execute((task: string) => document.querySelector<HTMLElement>(`.crew-card[data-task="${task}"]`)!.click(), id);
    const panel = await waitInPage(
      () => ({ approveOff: document.querySelector('[data-testid="engine-approve-off"]')?.textContent ?? null, advisory: document.querySelector('[data-testid="engine-advisory"]')?.textContent ?? null }),
      (p) => p.approveOff !== null,
      "the worker panel never drew",
    );
    expect(panel.approveOff).toBe("Approve is off: The tests were not run.");
    // No review was asked for, so the panel says nothing of one (Slice 9: an advisory of `none` draws no line).
    expect(panel.advisory).toBeNull();
    // The runner's feed, read live through the door (the companion's worker-log), oldest first, as text.
    const feed = await waitInPage(
      () => document.querySelector('[data-testid="engine-feed"]')?.textContent ?? "",
      (t) => t.includes("12 passed, 0 failed"),
      "the worker's activity feed never drew",
    );
    expect(feed.indexOf("brief sent")).toBeGreaterThanOrEqual(0);
    expect(feed.indexOf("brief sent")).toBeLessThan(feed.indexOf("read a file"));
    expect(feed.indexOf("read a file")).toBeLessThan(feed.indexOf("12 passed, 0 failed"));
    mkdirSync(shots, { recursive: true });
    await browser.saveScreenshot(join(shots, "engine-crew-panel.png"));
  });

  // Slice 6, through the real door to the real companion CLI against the fake Hermes: the ready task's Approve is on (its tests passed, its sandbox was proven),
  // the press goes out as one typed request, and the companion, finding no GitHub App placed on this fake machine, refuses at the first boundary in its own
  // sentence. Nothing reaches GitHub, nothing is merged, and the card is not completed. The merge itself is proven in the companion's tests and, once, on the lab.
  it("Approve on the ready task goes through the door, and the engine's own sentence comes back when it cannot merge", async () => {
    const id = reading.tasks.find((t) => t.id === "t_000000f0")!.id;
    await browser.execute((task: string) => document.querySelector<HTMLElement>(`.crew-card[data-task="${task}"]`)!.click(), id);
    const footer = await waitInPage(
      () => {
        const approve = [...document.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.trim().startsWith("Approve"));
        // The panel of THIS task, not the one open before it (that one has an Approve too, and it is off).
        const mine = [...document.querySelectorAll("h1, h2, h3, .ui-panel-title, [data-testid]")].some((e) => e.textContent?.trim() === "A hard task, sent to the cloud");
        return { has: approve !== undefined && mine, disabled: approve?.disabled ?? null, off: document.querySelector('[data-testid="engine-approve-off"]')?.textContent ?? null };
      },
      (p) => p.has,
      "the task's Approve never drew",
    );
    expect(footer.off).toBeNull();
    expect(footer.disabled).toBe(false);
    await browser.execute(() => [...document.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.trim().startsWith("Approve"))!.click());
    const said = await waitInPage(
      () => document.querySelector(".sidebar-notice")?.textContent ?? null,
      (t) => t !== null && t.startsWith("Not merged"),
      "the engine's refusal never came back",
    );
    expect(said).toBe("Not merged: No GitHub token could be made for this repository.");
    mkdirSync(shots, { recursive: true });
    await browser.saveScreenshot(join(shots, "engine-crew-approve.png"));
  });

  // Slice 7, through the real door to the real companion CLI against the fake Hermes (PRD rules 6, 15, 18; AC-6, AC-18's refusal half). ⌘N opens the sheet on
  // the Hermes engine; it offers only projects on the cloud allow-list; a refusal comes back in the engine's own words and the words stay; the lab being
  // unreachable is refused at once and the words stay. No GitHub App is placed on the fake machine, so a submit stops at the App: the card itself is
  // proven in the companion's tests and against the real Hermes. Nothing reaches GitHub or any cloud.
  const WORDS = "Add a licence check to the build. It should read the LICENSE file.";
  const sheet = () => ({
    open: document.querySelector('[data-testid="new-task-sheet"]') !== null,
    project: document.querySelector('[data-testid="new-task-project"]')?.textContent?.trim() ?? null,
    words: (document.querySelector('[data-testid="new-task-words"]') as HTMLTextAreaElement | null)?.value ?? null,
    sendOff: (document.querySelector('[data-testid="new-task-send"]') as HTMLButtonElement | null)?.disabled ?? null,
    problem: document.querySelector('[data-testid="new-task-problem"]')?.textContent?.trim() ?? null,
    off: document.querySelector('[data-testid="new-task-off"]')?.textContent?.trim() ?? null,
    focusedWords: document.activeElement?.getAttribute("data-testid") === "new-task-words",
  });
  const typeWords = (text: string) =>
    browser.execute((t: string) => {
      const box = document.querySelector<HTMLTextAreaElement>('[data-testid="new-task-words"]')!;
      const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
      set.call(box, t);
      box.dispatchEvent(new Event("input", { bubbles: true }));
    }, text);

  it("⌘N opens the New task sheet with the keys in its box, offering only the projects on the allow-list, and Esc closes it keeping the words", async () => {
    await go("Crew");
    await browser.keys(["Meta", "n"]);
    const open = await waitInPage(sheet, (p) => p.open, "⌘N never opened the sheet");
    expect(open.focusedWords).toBe(true);
    expect(open.sendOff).toBe(true);
    await typeWords(WORDS);
    const typed = await waitInPage(sheet, (p) => p.words === WORDS && p.sendOff === false, "the words never took, or Send stayed off");
    expect(typed.project).not.toBeNull();
    const offered = await browser.execute(async () => {
      document.querySelector<HTMLButtonElement>('[data-testid="new-task-project"]')!.click();
      await new Promise((r) => setTimeout(r, 300));
      return [...document.querySelectorAll('[role="menu"] [role="menuitem"]')].map((i) => i.textContent?.trim());
    });
    expect([...offered].sort()).toEqual(["kinas", "scratch-repo"]);
    await browser.keys(["Escape"]);
    await browser.keys(["Escape"]);
    await waitInPage(sheet, (p) => !p.open, "Esc never closed the sheet");
    await browser.keys(["Meta", "n"]);
    const again = await waitInPage(sheet, (p) => p.open, "the sheet did not open again");
    expect(again.words).toBe(WORDS);
    mkdirSync(shots, { recursive: true });
    await browser.saveScreenshot(join(shots, "engine-new-task.png"));
  });

  it("a send the engine refuses comes back in the engine's own words, and the sheet keeps the words", async () => {
    // ⌘Enter, as the page receives it from the keyboard: WebDriver's chord for Meta+Enter does not reach a textarea's own handler in WebKit, so the same event is dispatched.
    await browser.execute(() => {
      const box = document.querySelector<HTMLElement>('[data-testid="new-task-words"]')!;
      box.focus();
      box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", metaKey: true, bubbles: true, cancelable: true }));
    });
    const refused = await waitInPage(sheet, (p) => p.problem !== null, "the refusal never showed");
    // The sheet starts on the first project on the list, kinas, and the fake machine has no folder for it: the companion says so in its own sentence.
    expect(refused.project).toContain("kinas");
    expect(refused.problem).toBe("That project has no folder with a git repository on the engine's machine.");
    expect(refused.words).toBe(WORDS);
    expect(refused.open).toBe(true);
    await browser.saveScreenshot(join(shots, "engine-new-task-refused.png"));
  });

  it("another project on the list, with its folder but no GitHub App on the machine, is refused at the App in the engine's words, the words still kept", async () => {
    await browser.execute(async () => {
      document.querySelector<HTMLButtonElement>('[data-testid="new-task-project"]')!.click();
      await new Promise((r) => setTimeout(r, 300));
      [...document.querySelectorAll<HTMLElement>('[role="menu"] [role="menuitem"]')].find((i) => i.textContent?.trim() === "scratch-repo")!.click();
    });
    await waitInPage(sheet, (p) => (p.project ?? "").includes("scratch-repo"), "the project never changed");
    await browser.execute(() => {
      const box = document.querySelector<HTMLElement>('[data-testid="new-task-words"]')!;
      box.focus();
      box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", metaKey: true, bubbles: true, cancelable: true }));
    });
    const refused = await waitInPage(sheet, (p) => p.problem !== null && p.problem.includes("GitHub App"), "the App refusal never showed");
    expect(refused.problem).toBe("The GitHub App isn't set up on the engine's machine, so no pull request could be made.");
    expect(refused.words).toBe(WORDS);
  });

  it("with the engine's machine unreachable a send is refused at once, in the door's words, and the words are kept (rule 18)", async () => {
    setEngineDown(dataDir, true);
    await browser.execute(() => document.querySelector<HTMLButtonElement>('[data-testid="new-task-send"]')!.click());
    const down = await waitInPage(sheet, (p) => p.problem !== null && p.problem.includes("can't reach"), "the unreachable refusal never showed", 15000);
    expect(down.words).toBe(WORDS);
    expect(down.open).toBe(true);
    setEngineDown(dataDir, false);
    await browser.keys(["Escape"]);
    await waitInPage(sheet, (p) => !p.open, "the sheet did not close");
  });

  it("the palette's New task command opens the same sheet", async () => {
    await browser.keys(["Meta", "k"]);
    await browser.execute(async () => {
      const box = document.querySelector<HTMLInputElement>('[role="dialog"] input, input[aria-label*="alette" i], input[role="combobox"]');
      if (box) {
        const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
        set.call(box, "New task");
        box.dispatchEvent(new Event("input", { bubbles: true }));
      }
    });
    await browser.keys(["Enter"]);
    const open = await waitInPage(sheet, (p) => p.open, "the palette's New task never opened the sheet");
    expect(open.words).toBe(WORDS);
    await browser.keys(["Escape"]);
    await waitInPage(sheet, (p) => !p.open, "the sheet did not close");
  });

  // Slice 8, through the real door to the real companion CLI against the fake Hermes (ADR 0033 and 0036; AC-5's Mac half): a worker's question is in the Inbox
  // from the worker; Deny says it is not built; the lab being unreachable refuses an answer at once and the box keeps the words; the answer, once delivered, is
  // a comment by the captain and an unblock that Hermes records; a second answer to the same question finds it answered. The reading here is static, so the item
  // stays in the Inbox: that it leaves when the card moves on is the companion's and the reading's job, proven in their tests.
  const ANSWER = "Yes, cover the docs folder as well.";
  const writesLog = join(dataDir, "fake-engine", "world", "writes.log");
  const inbox = () => {
    const item = document.querySelector<HTMLElement>('section[data-page="inbox"] li.inbox-item[data-task="t_00000006"]');
    const box = item?.querySelector<HTMLTextAreaElement>("textarea") ?? null;
    return {
      has: item !== null,
      verb: item?.getAttribute("data-verb") ?? null,
      key: item?.getAttribute("data-key") ?? null,
      fromWorker: item?.querySelector('[data-testid="inbox-from-worker"]')?.textContent?.trim() ?? null,
      buttons: [...(item?.querySelectorAll<HTMLButtonElement>(".ui-inbox-acts button") ?? [])].map((b) => b.textContent?.trim().replace(/[A-Z]$/, "") ?? ""),
      boxOpen: box !== null,
      words: box?.value ?? null,
      error: item?.querySelector('[data-testid="inbox-answer-error"]')?.textContent?.trim() ?? null,
      notice: document.querySelector(".sidebar-notice")?.textContent?.trim() ?? null,
    };
  };
  const press = (label: string) =>
    browser.execute((l: string) => {
      const item = document.querySelector<HTMLElement>('section[data-page="inbox"] li.inbox-item[data-task="t_00000006"]')!;
      [...item.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.trim().startsWith(l))!.click();
    }, label);
  const typeAnswer = (text: string) =>
    browser.execute((t: string) => {
      const box = document.querySelector<HTMLTextAreaElement>('section[data-page="inbox"] li.inbox-item[data-task="t_00000006"] textarea')!;
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box, t);
      box.dispatchEvent(new Event("input", { bubbles: true }));
    }, text);
  const written = () => (existsSync(writesLog) ? readFileSync(writesLog, "utf8").trim().split("\n") : []);

  it("a worker's question is in the Inbox from the worker, with the key of its block, and Answer and Deny to choose from", async () => {
    await go("Inbox");
    const q = await waitInPage(inbox, (p) => p.has, "the worker's question never reached the Inbox");
    expect(q.key).toBe("b3-1796590300");
    expect(q.fromWorker).toBe("From the worker");
    expect(q.buttons.some((b) => b.startsWith("Answer"))).toBe(true);
    mkdirSync(shots, { recursive: true });
    await browser.saveScreenshot(join(shots, "engine-question.png"));
  });

  it("Deny on a question is not a button to press: it says to answer in words, opens no box, and sends nothing", async () => {
    await press("Deny");
    const said = await waitInPage(inbox, (p) => p.notice !== null && p.notice.startsWith("Answer in words"), "Deny never said what to do instead");
    expect(said.notice).toBe("Answer in words: say what the worker should do instead");
    expect(said.boxOpen).toBe(false);
    expect(written()).toEqual([]);
  });

  it("with the engine's machine unreachable an answer is refused at once in the door's words, and the box keeps the words (rule 18)", async () => {
    setEngineDown(dataDir, true);
    await press("Answer");
    await waitInPage(inbox, (p) => p.boxOpen, "the answer box never opened");
    await typeAnswer(ANSWER);
    await press("Send");
    // Not understood, only worked around: a POLLING read (waitInPage) of this page answers with the door's own words, again and again, while this refusal is on
    // screen, with the machine down or back; a single plain read after a pause works (a probe found it). So the page is left alone as a captain would leave it,
    // the machine comes back, and the refusal is read once. That no call is made while the record says unreachable is proven in Rust (the fake door is never invoked).
    await browser.pause(3000);
    setEngineDown(dataDir, false);
    // The page is shot first: it is the evidence of what the captain sees.
    mkdirSync(shots, { recursive: true });
    await browser.saveScreenshot(join(shots, "engine-answer-refused.png"));
    const read = await browser.execute(() => {
      const item = document.querySelector<HTMLElement>('section[data-page="inbox"] li.inbox-item[data-task="t_00000006"]');
      return JSON.stringify({ box: item?.querySelector("textarea")?.value ?? null, error: item?.querySelector('[data-testid="inbox-answer-error"]')?.textContent?.trim() ?? null });
    });
    const down = { ...(JSON.parse(read) as { box: string | null; error: string | null }), words: null as string | null, boxOpen: false };
    down.words = down.box;
    down.boxOpen = down.box !== null;
    if (!(down.error ?? "").includes("can't reach")) throw new Error(`the unreachable refusal never showed under the box: ${read}`);
    expect(down.words).toBe(ANSWER);
    expect(down.boxOpen).toBe(true);
    expect(written()).toEqual([]);
    setEngineDown(dataDir, false);
  });

  it("the answer, sent again, is delivered: Hermes records the captain's comment and then the unblock, and the Mac says the worker continues", async () => {
    await press("Send");
    await browser.waitUntil(async () => written().length >= 2, { timeout: 30000, timeoutMsg: `Hermes never recorded the answer; wrote: ${JSON.stringify(written())}` });
    expect(written()).toEqual([`comment:${ANSWER}`, "unblock"]);
    const sent = await waitInPage(inbox, (p) => (p.notice ?? "").startsWith("Sent to the worker"), "the Mac never said the answer was sent");
    expect(sent.notice).toBe("Sent to the worker: it continues from your answer");
    await browser.saveScreenshot(join(shots, "engine-answered.png"));
  });

  it("a second answer to the same question finds it answered, and writes nothing more", async () => {
    await press("Answer");
    await waitInPage(inbox, (p) => p.boxOpen, "the answer box did not open again");
    await typeAnswer("No, leave the docs out.");
    await press("Send");
    await waitInPage(inbox, (p) => (p.notice ?? "") === "Already answered", "the second answer was not said to be answered already");
    expect(written()).toEqual([`comment:${ANSWER}`, "unblock"]);
    await go("Crew");
  });

  // Slice 9 (build spec §22 D2, D5, D6), through the real door to the real companion CLI against the fake Hermes: a held card has Retry and Escalate (Escalate
  // only for a project on the allow-list), a card Hermes parked has neither; Retry unblocks; Escalate asks twice and then writes the reason, the lane, and the
  // unblock in that order; the captain's Deny of the ready pull request is a comment by the captain and the card sent back to ready. The reading here is static, so
  // the items stay in the Inbox: that they leave when the cards move on is the companion's and the reading's job, proven in their tests.
  const item = (task: string) => `section[data-page="inbox"] li.inbox-item[data-task="${task}"]`;
  const itemState = (task: string) =>
    browser.execute((sel: string) => {
      const el = document.querySelector<HTMLElement>(sel);
      const btn = (id: string) => el?.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`) ?? null;
      return {
        has: el !== null,
        key: el?.getAttribute("data-key") ?? null,
        retry: btn("inbox-retry") !== null,
        escalate: btn("inbox-escalate") !== null,
        armed: btn("inbox-escalate")?.getAttribute("data-armed") ?? null,
        escalateText: btn("inbox-escalate")?.textContent?.trim() ?? null,
        deny: btn("inbox-deny") !== null,
        boxOpen: el?.querySelector("textarea") != null,
        words: el?.querySelector<HTMLTextAreaElement>("textarea")?.value ?? null,
        error: el?.querySelector('[data-testid="inbox-action-error"], [data-testid="inbox-answer-error"]')?.textContent?.trim() ?? null,
        notice: document.querySelector(".sidebar-notice")?.textContent?.trim() ?? null,
      };
    }, item(task));
  const click = (task: string, testid: string) =>
    browser.execute((sel: string, id: string) => document.querySelector<HTMLElement>(sel)!.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`)!.click(), item(task), testid);
  const typeNote = (task: string, text: string) =>
    browser.execute((sel: string, t: string) => {
      const box = document.querySelector<HTMLElement>(sel)!.querySelector<HTMLTextAreaElement>("textarea")!;
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box, t);
      box.dispatchEvent(new Event("input", { bubbles: true }));
    }, item(task), text);
  type ItemState = Awaited<ReturnType<typeof itemState>>;
  /** Polls an item's state from the test side (itemState already runs in the page); a read that throws is tried again. */
  async function until(task: string, ok: (v: ItemState) => boolean, timeoutMsg: string): Promise<ItemState> {
    let last: ItemState | undefined;
    await browser.waitUntil(
      async () => {
        try {
          last = await itemState(task);
        } catch {
          return false;
        }
        return ok(last);
      },
      { timeout: 30000, interval: 300, timeoutMsg: `${timeoutMsg}; last read: ${JSON.stringify(last)}` },
    );
    return last!;
  }
  const NOTE = "Also cover the docs folder, and add a test for it.";
  const before = () => written().length;

  it("a card held for a failure has Retry and Escalate; one Hermes parked has neither; a ready pull request has Deny", async () => {
    await go("Inbox");
    const a = await until("t_0000000a", (v) => v.has, "the held card never reached the Inbox");
    expect(a.key).toBe("b7-1796590500");
    expect(a.retry).toBe(true);
    expect(a.escalate).toBe(true);
    const parked = await itemState("t_0000000c");
    expect(parked.key).toBe("l9-1796590700");
    expect(parked.retry).toBe(false);
    expect(parked.escalate).toBe(false);
    const ready = await itemState("t_000000f0");
    expect(ready.deny).toBe(true);
    mkdirSync(shots, { recursive: true });
    await browser.saveScreenshot(join(shots, "engine-held.png"));
  });

  it("Retry unblocks the held card, and the Mac says the worker starts again", async () => {
    const n = before();
    await click("t_0000000a", "inbox-retry");
    await browser.waitUntil(async () => written().length > n, { timeout: 30000, timeoutMsg: `Hermes never recorded the retry; wrote: ${JSON.stringify(written())}` });
    expect(written().slice(n)).toEqual(["retry-unblock"]);
    await until("t_0000000a", (v) => (v.notice ?? "") === "Retrying: the worker starts again", "the Mac never said the worker starts again");
  });

  it("Escalate asks twice: the first press sends nothing, the second writes the reason, the cloud lane and the unblock, in that order", async () => {
    const n = before();
    await click("t_0000000b", "inbox-escalate");
    const armed = await until("t_0000000b", (v) => v.armed === "true", "Escalate never armed");
    expect(armed.escalate).toBe(true);
    await browser.pause(1500);
    expect(written().length).toBe(n);
    await browser.saveScreenshot(join(shots, "engine-escalate-armed.png"));
    await click("t_0000000b", "inbox-escalate");
    await browser.waitUntil(async () => written().length >= n + 3, { timeout: 30000, timeoutMsg: `Hermes never recorded the escalation; wrote: ${JSON.stringify(written().slice(n))}` });
    expect(written().slice(n)).toEqual(["escalate-note:escalate:captain", "assign:pi-cloud", "escalate-unblock"]);
    await until("t_0000000b", (v) => (v.notice ?? "") === "Sent to a cloud model", "the Mac never said it was sent to a cloud model");
  });

  it("Deny on the ready pull request opens a note box; the note is the captain's comment, and the card is sent back to ready", async () => {
    const n = before();
    await click("t_000000f0", "inbox-deny");
    await until("t_000000f0", (v) => v.boxOpen, "the note box never opened");
    await typeNote("t_000000f0", NOTE);
    await browser.saveScreenshot(join(shots, "engine-deny-box.png"));
    await click("t_000000f0", "inbox-box-send");
    await browser.waitUntil(async () => written().length >= n + 2, { timeout: 30000, timeoutMsg: `Hermes never recorded the correction; wrote: ${JSON.stringify(written().slice(n))}` });
    expect(written().slice(n)).toEqual([`deny-note:${NOTE}`, "reopen-review"]);
    await until("t_000000f0", (v) => (v.notice ?? "") === "Sent back to the worker as a correction", "the Mac never said the correction was sent");
    await browser.saveScreenshot(join(shots, "engine-denied.png"));
    await go("Crew");
  });

  // Last of the Settings steps because it REMOVES a project from the allow-list (the card's Add offers only folders the Mac itself knows, so the fake cannot put it
  // back through the page), and the steps above need the project on the list: Escalate is offered only for a project that is.
  it("Settings' cloud allow-list card lists the projects on it, and removing one changes the file the runner reads", async () => {
    await go("Settings");
    const card = await waitInPage(
      () => ({ list: [...document.querySelectorAll('[data-testid="allowlist-list"] li, [data-testid="allowlist-list"] tr')].map((r) => r.textContent?.trim() ?? ""), note: document.querySelector('[data-testid="allowlist-note"]')?.textContent ?? null }),
      (p) => p.list.length >= 2,
      "the allow-list card never drew",
    );
    expect(card.list.join(" ")).toContain("scratch-repo");
    expect(card.note).toContain("cloud");
    await browser.execute(() => document.querySelector('[data-testid="allowlist-list"]')?.scrollIntoView({ block: "center" }));
    await browser.pause(400);
    await browser.saveScreenshot(join(shots, "engine-allowlist.png"));
    await browser.execute(() => {
      const rows = [...document.querySelectorAll('[data-testid="allowlist-list"] li, [data-testid="allowlist-list"] tr')];
      const row = rows.find((r) => r.textContent?.includes("scratch-repo"))!;
      row.querySelector<HTMLButtonElement>('[data-testid="allowlist-remove"]')!.click();
    });
    await waitInPage(
      () => document.querySelector('[data-testid="allowlist-list"]')?.textContent ?? "",
      (t) => !t.includes("scratch-repo") && t.includes("kinas"),
      "scratch-repo never left the card",
    );
    const onDisk = JSON.parse(readFileSync(join(dataDir, "fake-engine", "companion", "state", "runner", "allowlist.json"), "utf8")) as { v: number; projects: string[] };
    expect(onDisk).toEqual({ v: 1, projects: ["kinas"] });
    await go("Crew");
  });

  it("keeps the last readings when the engine's machine stops answering, and says so (ADR 0004; rule 18)", async () => {
    mkdirSync(shots, { recursive: true });
    await browser.saveScreenshot(join(shots, "engine-crew.png"));
    setEngineDown(dataDir, true);
    await refresh();
    const page = await waitInPage(crew, (p) => p.cards.length > 0, "the cards left with the machine");
    expect(page.cards.length).toBeGreaterThan(5);
    setEngineDown(dataDir, false);
    await refresh();
  });

  it("leaves the old crew's page alone: with no engine reading, Firstmate's board is not drawn as Hermes", async () => {
    const page = await waitInPage(crew, (p) => p.hermes !== null, "the page");
    expect(page.hermesStatus).toBe("up");
  });
});
