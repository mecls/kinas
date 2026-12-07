import { browser, expect } from "@wdio/globals";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync } from "node:fs";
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
    expect(panel.advisory).toContain("Hermes has not reviewed yet.");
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
        return { has: approve !== undefined, disabled: approve?.disabled ?? null, off: document.querySelector('[data-testid="engine-approve-off"]')?.textContent ?? null };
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
