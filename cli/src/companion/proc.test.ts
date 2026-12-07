import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fakeProc } from "./fake-proc.ts";
import { readProcs, startTicksOf } from "./proc.ts";

describe("a process's start time in clock ticks (field 22 of /proc/<pid>/stat)", () => {
  const stat = (name: string, ticks: number) => `4242 (${name}) S 1 4242 4242 0 -1 4194560 100 0 0 0 1 2 0 0 20 0 1 0 ${ticks} 12345678 900 18446744073709551615 1 1 0 0 0 0 0 0 0 0 0 0 17 0 0 0 0 0 0\n`;

  test("is read after the last closing parenthesis, so a name with spaces and parentheses cannot move it", () => {
    expect(startTicksOf(stat("node", 155320824))).toBe(155320824);
    expect(startTicksOf(stat("a b) S 7 (c", 99))).toBe(99);
    expect(startTicksOf(stat(")))", 5))).toBe(5);
  });

  test("is null for text that is not a stat line", () => {
    // Field 3 first, then fillers, so the token under test sits exactly at field 22.
    const at22 = (token: string) => `1 (x) S ${Array.from({ length: 18 }, (_, i) => i + 4).join(" ")} ${token} 1 1`;
    expect(startTicksOf(at22("31"))).toBe(31);
    for (const bad of ["", "garbage", "1 (x) S 1", `1 (x) S ${"1 ".repeat(18)}`, at22("-4"), at22("1.5"), at22("abc")]) {
      expect(startTicksOf(bad)).toBeNull();
    }
  });

  test("readProcs carries it, and null where a process has no readable stat", () => {
    const dir = mkdtempSync(join(tmpdir(), "kinas-proc-"));
    try {
      const proc = join(dir, "proc");
      fakeProc(proc, [
        { pid: 10, ppid: 1, exe: "/usr/bin/node", cmdline: ["node"], startTicks: 777 },
        { pid: 11, ppid: 1, exe: "/usr/bin/node", cmdline: ["node"] },
      ]);
      const procs = readProcs(proc, 1001);
      expect(procs.find((p) => p.pid === 10)?.startTicks).toBe(777);
      expect(procs.find((p) => p.pid === 11)?.startTicks).toBeNull();
      mkdirSync(join(proc, "12"));
      writeFileSync(join(proc, "12", "status"), "Name:\tx\nPPid:\t1\nUid:\t1001\t1001\t1001\t1001\n");
      expect(readProcs(proc, 1001).find((p) => p.pid === 12)?.startTicks).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
