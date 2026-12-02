import { $, browser, expect } from "@wdio/globals";
import { copyFileSync } from "node:fs";
import { join } from "node:path";
import { LABEL, TARGET } from "../fake-vps/make.ts";

// The Factory page (tasks/cloud-factory, build spec §12 slice 12, AC-7; DESIGN.md 1.14). With the Linux machine set and no
// event recorded there, the page says the ledger is off. Once the companion there holds the synthetic week
// (fixtures/factory-events.synthetic.jsonl, hand-counted in packages/factory's scenario), the Mac mirrors it through the
// bundle and the page's figures are that count: merged 6, cycle time median 8 h, waiting on you median 1 h; the week is found
// by the picker, whatever today is. ⌘6 opens the page from anywhere.

const dataDir = process.env.KINAS_DATA_DIR!;
const fixtures = join(import.meta.dir, "..", "..", "fixtures");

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

const page = () => {
  const section = document.querySelector('section[data-page="factory"]');
  return {
    visible: section !== null && !(section as HTMLElement).hidden,
    empty: section?.querySelector('[data-testid="factory-empty"]')?.textContent ?? null,
    week: section?.querySelector('[data-testid="factory-week"]')?.textContent ?? null,
    figures: Object.fromEntries([...(section?.querySelectorAll("[data-figure-key]") ?? [])].map((f) => [f.getAttribute("data-figure-key"), f.querySelector(".ui-num")?.textContent ?? null])),
    projects: [...(section?.querySelectorAll("table.factory-projects tbody tr") ?? [])].map((r) => [r.getAttribute("data-project"), r.querySelector("td:nth-child(2)")?.textContent ?? null]),
    weeks: section?.querySelectorAll("table.factory-weeks tbody tr").length ?? 0,
    selected: section?.querySelectorAll('table.factory-weeks tbody tr[data-selected="true"]').length ?? 0,
  };
};

describe("the Factory page", () => {
  it("says the ledger is off while the Linux machine has recorded nothing", async () => {
    await go("Settings");
    await waitInPage(() => document.querySelector('[data-section="place"] input[aria-label="SSH target"]') !== null, (v) => v, "Where agents run never drew");
    await $('[data-section="place"] input[aria-label="SSH target"]').addValue(TARGET);
    await $('[data-section="place"] input[aria-label="Machine label"]').addValue(LABEL);
    await $('[data-section="place"] button[aria-label="Save the Linux machine"]').click();
    await waitInPage(() => document.querySelector('section[data-page="settings"] [data-setting="place.reachable"]')?.textContent ?? "", (t) => t.includes("connected"), "the Linux machine never answered");

    await go("Factory");
    const empty = await waitInPage(page, (p) => p.visible && p.empty !== null, "the Factory page never drew its empty line");
    expect(empty.empty).toContain("The factory counts from Firstmate's fleet ledger, and it is off.");
    expect(empty.empty).toContain("Turn on the fleet ledger by asking the first mate.");
  });

  it("counts the synthetic week from the events the machine recorded, found with the picker", async () => {
    // The companion there now holds the week's events and focus spans; the Mac takes them with its next bundle.
    copyFileSync(join(fixtures, "factory-events.synthetic.jsonl"), join(dataDir, "fake-vps", "companion", "state", "events.jsonl"));
    expect(await refresh()).toBe("ok");
    await waitInPage(page, (p) => p.empty === null && p.week !== null, "the page never drew the week");

    // Back to the synthetic week (Mon 16 Nov 2026), whatever today is: the picker's ‹ is disabled before the first event's week.
    for (let i = 0; i < 200; i++) {
      if ((await browser.execute(page)).week === "16–22 Nov") break;
      const older = await $('[data-testid="factory-older"]');
      if (!(await older.isEnabled())) break;
      await older.click();
    }
    const p = await waitInPage(page, (v) => v.week === "16–22 Nov", "the picker never reached 16–22 Nov");

    // AC-7: every figure is week.test.ts's hand count.
    expect(p.figures).toEqual({ merged: "6", cycle: "8 h", waiting: "1 h" });
    expect(p.projects).toEqual([["alpha", "4"], ["beta", "2"], ["gamma", "0"]]);
    expect(p.weeks).toBe(8);
    expect(p.selected).toBe(1);
  });

  it("opens from anywhere with ⌘6", async () => {
    await go("Home");
    await waitInPage(() => document.querySelector('section[data-page="home"]') !== null && !(document.querySelector('section[data-page="home"]') as HTMLElement).hidden, (v) => v, "Home never showed");
    await browser.keys(["Meta", "6"]);
    await waitInPage(page, (p) => p.visible, "⌘6 never opened the Factory page");
  });
});
