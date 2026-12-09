import { browser, expect } from "@wdio/globals";
import { existsSync, mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { ENGINE_LABEL, ENGINE_TARGET, makeReadyTaskLocal, mergeReadyTask, restartCompanion } from "../fake-engine/make.ts";

// The cut-over, two stages (tasks/hermes-pi-redirect, build spec §26; PRD rules 2, 11, 14; AC-12): the app starts as the Firstmate engine with no engine
// address. Settings → Cut-over saves the address, takes and verifies a backup (into this run's own folder), starts the trial (the Mac then shows only the
// new engine), records the first real task and the restart check, makes the cut-over final, and switches back. Every refusal is the Mac's own sentence.

const dataDir = process.env.KINAS_DATA_DIR!;
const shots = process.env.KINAS_E2E_SHOTS ?? join(dataDir, "shots");
const engineRoot = join(dataDir, "fake-engine", "companion");

let failures = 0;
async function waitInPage<T>(read: () => T, ok: (v: T) => boolean, timeoutMsg: string, timeout = 30000): Promise<T> {
  let last: T | undefined;
  let failure = "";
  try {
    await browser.waitUntil(
      async () => {
        try {
          last = (await browser.execute(read)) as T;
        } catch (e) {
          failure = String(e);
          return false;
        }
        return ok(last);
      },
      { timeout, interval: 300 },
    );
  } catch {
    // What the page showed when the wait gave up: a picture and its words, kept beside the run's other pictures.
    const text = await browser.execute(() => document.body.innerText.slice(0, 1500)).catch((e) => `no page text: ${String(e)}`);
    await browser.saveScreenshot(join(shots, `cutover-failed-${++failures}.png`)).catch(() => undefined);
    throw new Error(`${timeoutMsg}; last read: ${JSON.stringify(last)}${failure ? `; the read threw: ${failure}` : ""}; the page said: ${JSON.stringify(text)}`);
  }
  return last!;
}

const go = (label: "Crew" | "Settings" | "Home") =>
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

/** The Mac's own reading of a task's word, as the Crew page's snapshot has it; a re-read of the fake engine takes a moment after `refresh`. */
async function untilTaskWord(id: string, word: string): Promise<void> {
  let last = "";
  await browser.waitUntil(
    async () => {
      last = (await browser.execute((t: string) => {
        const inv = (window as unknown as { __TAURI_INTERNALS__: { invoke: (c: string) => Promise<{ tasks: { id: string; engine?: { lab_word: string } }[] }> } }).__TAURI_INTERNALS__.invoke;
        return inv("crew_snapshot").then((r) => r.tasks.find((x) => x.id === t)?.engine?.lab_word ?? "absent");
      }, id)) as string;
      return last === word;
    },
    { timeout: 40000, interval: 500, timeoutMsg: `the Mac never read ${id} as ${word} (last: ${last})` },
  );
}

const click = (testid: string) =>
  browser.execute((id: string) => {
    const el = document.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`);
    if (!el) throw new Error(`no ${id}`);
    el.scrollIntoView({ block: "center" });
    el.click();
  }, testid);

/** A value typed into a controlled input: the native setter and an input event, as a keystroke would leave it. */
const type = (testid: string, value: string) =>
  browser.execute(
    (id: string, v: string) => {
      const el = document.querySelector<HTMLInputElement>(`[data-testid="${id}"]`)!;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(el, v);
      el.dispatchEvent(new Event("input", { bubbles: true }));
    },
    testid,
    value,
  );

const card = () => {
  const c = document.querySelector<HTMLElement>('[data-testid="cutover-card"]');
  const text = (id: string) => c?.querySelector(`[data-testid="${id}"]`)?.textContent ?? null;
  const done = (id: string) => c?.querySelector(`[data-testid="${id}"]`)?.getAttribute("data-done") ?? null;
  const disabled = (id: string) => c?.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`)?.disabled ?? null;
  return {
    stage: c?.getAttribute("data-stage") ?? null,
    stageText: text("cutover-stage"),
    address: c?.querySelector('[data-testid="cutover-address"]')?.getAttribute("data-saved") ?? null,
    addressProblem: text("cutover-address-problem"),
    backup: done("cutover-step-backup"),
    firstTask: done("cutover-step-first-task"),
    reboot: done("cutover-step-reboot"),
    trialDisabled: disabled("cutover-trial"),
    trialReason: text("cutover-switch-reason"),
    finishDisabled: disabled("cutover-finish"),
    finishReason: text("cutover-finish-reason"),
    archive: text("cutover-archive-line"),
    resumes: text("cutover-resumes"),
    choices: [...(c?.querySelectorAll('[data-testid="cutover-first-task-choice"]') ?? [])].map((b) => b.getAttribute("data-id")),
    noChoice: text("cutover-first-task-none"),
    refusal: text("cutover-refusal"),
    switchBack: disabled("cutover-switch-back"),
    preflight: [...(c?.querySelectorAll('[data-testid="cutover-preflight"] [data-table]') ?? [])].map((r) => `${r.getAttribute("data-table")}|${r.getAttribute("data-equal")}`),
  };
};

const confirmDialog = () => ({
  open: document.querySelector('[data-testid="cutover-confirm"]') !== null,
  sentence: document.querySelector('[data-testid="cutover-confirm-sentence"]')?.textContent ?? null,
  refusal: document.querySelector('[data-testid="cutover-confirm"] [data-testid="cutover-refusal"]')?.textContent ?? null,
});

const stage = (want: string) => waitInPage(card, (c) => c.stage === want, `the card never reached the ${want} stage`);

describe("the cut-over, from the first mate to the new engine and back", () => {
  before(() => {
    mkdirSync(shots, { recursive: true });
    // The fixture's ready pull request was sent to the cloud. The Mac keeps every event it reads and never forgets an escalation, so the task a first
    // real task is made of must be the local model's work from the engine's first reading: it is made so before the trial's first read.
    makeReadyTaskLocal(engineRoot);
  });

  it("starts as the first mate with no address: the trial is off, and says why", async () => {
    await go("Settings");
    const c = await waitInPage(card, (c) => c.stage !== null, "the cut-over card never drew");
    expect(c.stage).toBe("firstmate");
    expect(c.stageText).toBe("Not started");
    expect(c.address).toBe("false");
    expect(c.trialDisabled).toBe(true);
    expect(c.trialReason ?? "").not.toBe("");
    await browser.saveScreenshot(join(shots, "cutover-1-not-started.png"));
  });

  it("an address the validator refuses is refused in its own words and nothing is saved", async () => {
    await type("cutover-address-target", "-oProxyCommand=x");
    await type("cutover-address-label", ENGINE_LABEL);
    await click("cutover-address-save");
    const c = await waitInPage(card, (c) => c.addressProblem !== null, "no refusal for a bad address");
    expect(c.addressProblem).toContain("user@host");
    expect(c.address).toBe("false");
  });

  it("the engine's address is saved from the card, and the backup is what the trial then needs", async () => {
    await type("cutover-address-target", ENGINE_TARGET);
    await type("cutover-address-label", ENGINE_LABEL);
    await click("cutover-address-save");
    const c = await waitInPage(card, (c) => c.address === "true", "the address was never saved");
    expect(c.trialDisabled).toBe(true);
    expect(c.trialReason ?? "").not.toBe("");
  });

  it("Take and verify the backup writes a new, checked copy into this run's own backups folder", async () => {
    await click("cutover-backup-button");
    const c = await waitInPage(card, (c) => c.backup === "true", "the backup step never finished");
    expect(c.refusal).toBeNull();
    const root = join(dataDir, "backups");
    const dirs = existsSync(root) ? readdirSync(root).filter((d) => d.endsWith("-engine-cutover")) : [];
    expect(dirs.length).toBe(1);
    const files = readdirSync(join(root, dirs[0]!)).sort();
    expect(files).toContain("kinas.sqlite");
    expect(files).toContain("backup.counts");
    expect(files).toContain("RESTORE.txt");
    expect(files).not.toContain("FAILED");
    expect(c.trialDisabled).toBe(false);
    await browser.saveScreenshot(join(shots, "cutover-2-ready-for-trial.png"));
  });

  it("the first task and the restart check are off before the trial: they need the engine's own tables", async () => {
    const c = await browser.execute(card);
    expect(c.firstTask).toBe("false");
    expect(c.reboot).toBe("false");
    // Before the trial the cut-over's own button is not drawn at all.
    expect(c.finishDisabled).not.toBe(false);
  });

  it("Start the trial asks first and names the consequence; Esc starts nothing", async () => {
    await click("cutover-trial");
    const d = await waitInPage(confirmDialog, (d) => d.open, "the trial's confirmation never opened");
    expect(d.sentence).toContain("show only the new engine");
    expect(d.sentence).toContain("switch back at any time");
    await browser.saveScreenshot(join(shots, "cutover-3-trial-confirm.png"));
    await browser.keys("Escape");
    await waitInPage(confirmDialog, (d) => !d.open, "Esc did not close the confirmation");
    expect((await browser.execute(card)).stage).toBe("firstmate");
  });

  it("confirming starts the trial: the Mac shows only the new engine, and the old crew's page is not drawn", async () => {
    await click("cutover-trial");
    await waitInPage(confirmDialog, (d) => d.open, "the trial's confirmation never opened");
    await click("cutover-confirm-yes");
    const c = await stage("trial");
    expect(c.stageText).toBe("On trial");
    expect(c.archive ?? "").toContain("Hidden while on trial");
    expect(c.switchBack).toBe(false);
    await refresh();
    await go("Crew");
    const crew = await waitInPage(
      () => ({ hermes: document.querySelector('[data-testid="crew-hermes"]') !== null, cards: document.querySelectorAll(".crew-card[data-task]").length }),
      (v) => v.hermes && v.cards > 0,
      "the Crew page never drew the new engine",
    );
    expect(crew.hermes).toBe(true);
    await browser.saveScreenshot(join(shots, "cutover-4-on-trial-crew.png"));
  });

  it("no finished task qualifies yet: the chooser says so, and a ready pull request that has not merged is not a candidate", async () => {
    await go("Settings");
    await waitInPage(card, (c) => c.stage === "trial", "the card did not come back");
    await click("cutover-first-task-button");
    const c = await waitInPage(card, (c) => c.noChoice !== null, "the chooser never drew");
    expect(c.choices).toEqual([]);
    await click("cutover-first-task-button");
  });

  it("a task the local model finished and the captain's approval merged becomes the first real task", async () => {
    // The Mac must hold the ready-to-merge decision first (it is the record of what the captain approved), then see it closed by the merge.
    // The Mac already holds the ready-to-merge decision (the record of what the captain approved), from the trial's first reading; the merge closes it.
    await untilTaskWord("t_000000f0", "ready");
    mergeReadyTask(engineRoot);
    await refresh();
    await untilTaskWord("t_000000f0", "merged");
    // The Mac's own list of what may be recorded, asked of the Mac (the chooser draws it when it opens), until the merge's closing of the decision is in.
    await browser.waitUntil(
      async () =>
        ((await browser.execute(() => {
          const inv = (window as unknown as { __TAURI_INTERNALS__: { invoke: (c: string) => Promise<{ candidates: { task_id: string }[] }> } }).__TAURI_INTERNALS__.invoke;
          return inv("crew_cutover_status").then((v) => v.candidates.map((x) => x.task_id));
        })) as string[]).includes("t_000000f0"),
      { timeout: 40000, interval: 500, timeoutMsg: "the Mac never listed the merged task as one that may be recorded" },
    );
    await click("cutover-first-task-button");
    const c = await waitInPage(card, (c) => c.choices.includes("t_000000f0"), "the merged task never became a candidate");
    expect(c.choices).toEqual(["t_000000f0"]);
    await browser.saveScreenshot(join(shots, "cutover-5-first-task-chooser.png"));
    await click("cutover-first-task-choice");
    const done = await waitInPage(card, (c) => c.firstTask === "true", "the first task was never recorded");
    expect(done.refusal).toBeNull();
  });

  it("the restart check is refused while the engine's companion has not restarted, in the Mac's words; after a restart it is recorded", async () => {
    await click("cutover-reboot-button");
    await waitInPage(confirmDialog, (d) => d.open, "the restart check's confirmation never opened");
    await click("cutover-confirm-yes");
    const refused = await waitInPage(confirmDialog, (d) => d.refusal !== null, "no refusal before a restart");
    expect(refused.refusal ?? "").not.toBe("");
    await click("cutover-confirm-cancel");
    expect((await browser.execute(card)).reboot).toBe("false");

    restartCompanion(engineRoot);
    await refresh();
    // The Mac sees the new epoch on its next read of the engine, a moment after the refresh; until then the press is refused in the same words, so it is
    // pressed again, as the captain would, until it is taken.
    for (let tries = 0; tries < 20 && (await browser.execute(card)).reboot !== "true"; tries++) {
      await click("cutover-reboot-button");
      await waitInPage(confirmDialog, (d) => d.open, "the restart check's confirmation never opened");
      await click("cutover-confirm-yes");
      const after = await waitInPage(
        () => ({
          open: document.querySelector('[data-testid="cutover-confirm"]') !== null,
          refusal: document.querySelector('[data-testid="cutover-confirm"] [data-testid="cutover-refusal"]')?.textContent ?? null,
        }),
        (d) => !d.open || d.refusal !== null,
        "the restart check's press had no answer",
      );
      if (after.open) {
        await click("cutover-confirm-cancel");
        await browser.pause(2000);
      }
    }
    const c = await waitInPage(card, (c) => c.reboot === "true", "the restart check was never recorded");
    expect(c.finishDisabled).toBe(false);
    await browser.saveScreenshot(join(shots, "cutover-6-ready-to-finish.png"));
  });

  it("Make the cut-over final: the archive line counts the old era and the counts before and after are equal", async () => {
    await click("cutover-finish");
    await waitInPage(confirmDialog, (d) => d.open, "the cut-over's confirmation never opened");
    await click("cutover-confirm-yes");
    const c = await stage("cut-over");
    expect(c.stageText).toBe("Cut over");
    expect(c.archive ?? "").toContain("Archived:");
    expect(c.archive ?? "").toContain("nothing is deleted");
    await browser.execute(() => {
      const d = document.querySelector<HTMLDetailsElement>('[data-testid="cutover-preflight-disclosure"]');
      if (d) d.open = true;
    });
    const rows = (await browser.execute(card)).preflight;
    expect(rows.length).toBeGreaterThan(5);
    expect(rows.every((r) => r.endsWith("|true"))).toBe(true);
    await browser.saveScreenshot(join(shots, "cutover-7-cut-over.png"));
  });

  it("switching back always works: the first mate's page is drawn again and the card remembers the cut-over", async () => {
    await click("cutover-switch-back");
    await waitInPage(confirmDialog, (d) => d.open, "the switch-back confirmation never opened");
    await click("cutover-confirm-yes");
    const c = await stage("firstmate");
    expect(c.resumes ?? "").toContain("resumes");
    await go("Crew");
    const crew = await waitInPage(
      () => ({ hermes: document.querySelector('[data-testid="crew-hermes"]') !== null }),
      (v) => !v.hermes,
      "the Crew page still drew the new engine's card after switching back",
    );
    expect(crew.hermes).toBe(false);
    await browser.saveScreenshot(join(shots, "cutover-8-switched-back.png"));
  });

  it("starting the trial again resumes the cut-over with no first task or restart check to repeat", async () => {
    await go("Settings");
    await waitInPage(card, (c) => c.stage === "firstmate", "the card did not come back");
    await click("cutover-trial");
    await waitInPage(confirmDialog, (d) => d.open, "the confirmation never opened");
    await click("cutover-confirm-yes");
    const c = await stage("cut-over");
    expect(c.stageText).toBe("Cut over");
  });
});
