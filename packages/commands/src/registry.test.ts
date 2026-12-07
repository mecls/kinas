import { describe, expect, test } from "bun:test";
import { availableOn, cliCommand, commands, commandsFor, paletteMatches } from "./registry.ts";

describe("the registry (R36, CLI v0)", () => {
  test("holds exactly these commands and doors", () => {
    expect(commands.map((c) => [c.id, [...c.doors]])).toEqual([
      ["status", ["cli", "palette"]],
      ["context", ["cli"]],
      ["open", ["cli"]],
      ["crew", ["cli"]],
      ["companion", ["cli"]],
      ["refresh", ["palette"]],
      ["files.refresh", ["palette"]],
      ["go.home", ["palette"]],
      ["go.usage", ["palette"]],
      ["go.factory", ["palette"]],
      ["new.task", ["palette"]],
      ["go.work", ["palette"]],
      ["go.crew", ["palette"]],
      ["go.inbox", ["palette"]],
      ["go.firstmate", ["palette"]],
      ["sidebar", ["palette"]],
      ["settings", ["palette"]],
    ]);
  });

  test("the CLI door is status, context, open, crew and companion", () => {
    // crew joined on 2026-09-24 (the first mate); companion on 2026-11-17 (the factory in the cloud).
    expect(commandsFor("cli").map((c) => c.cliName)).toEqual(["status", "context", "open", "crew", "companion"]);
    expect(cliCommand("refresh")).toBeUndefined();
  });

  test("palette filtering by title", () => {
    expect(paletteMatches("").map((c) => c.id)).toEqual(["status", "refresh", "files.refresh", "go.home", "go.usage", "go.factory", "new.task", "go.work", "go.crew", "go.inbox", "go.firstmate", "sidebar", "settings"]);
    expect(paletteMatches("go to").map((c) => c.id)).toEqual(["go.home", "go.usage", "go.factory", "go.work", "go.crew", "go.inbox", "go.firstmate"]);
    expect(paletteMatches("REFR").map((c) => c.id)).toEqual(["refresh", "files.refresh"]);
    expect(paletteMatches("files").map((c) => c.id)).toEqual(["files.refresh"]);
    expect(paletteMatches("sidebar").map((c) => c.id)).toEqual(["sidebar"]);
    expect(paletteMatches("nothing like this")).toEqual([]);
  });

  test("New task (2026-12-06, keymap.md) follows Go to Factory, opens the sheet through its door's hook, and is the Hermes engine's only", async () => {
    const command = commands.find((c) => c.id === "new.task")!;
    expect(command.title).toBe("New task");
    expect(commandsFor("palette").map((c) => c.id).slice(8, 11)).toEqual(["go.factory", "new.task", "go.work"]);
    expect(paletteMatches("new task").map((c) => c.id)).toEqual(["new.task"]);
    let opened = 0;
    expect(await command.run({ now: 0, newTask: () => opened++ })).toEqual({});
    expect(opened).toBe(1);
    await expect(command.run({ now: 0 })).rejects.toThrow("the New task sheet is not available here");
    // Hidden while the engine is Firstmate: every other command is on both engines.
    expect(availableOn(command, "firstmate")).toBe(false);
    expect(availableOn(command, "hermes")).toBe(true);
    expect(commands.filter((c) => !availableOn(c, "firstmate")).map((c) => c.id)).toEqual(["new.task"]);
    expect(commands.every((c) => availableOn(c, "hermes"))).toBe(true);
  });

  test("a command whose context is missing says so", async () => {
    await expect(commands.find((c) => c.id === "refresh")!.run({ now: 0 })).rejects.toThrow("refresh is not available here");
    await expect(cliCommand("context")!.run({ now: 0 })).rejects.toThrow("context is not available here");
    await expect(cliCommand("open")!.run({ now: 0 })).rejects.toThrow("open is not available here");
  });

  test("files.refresh is palette-only and says so with no folder", async () => {
    const command = commands.find((c) => c.id === "files.refresh")!;
    expect([...command.doors]).toEqual(["palette"]);
    expect(await command.run({ now: 0, refreshFiles: async () => null })).toEqual({ lines: ["No folder in Files to refresh"] });
    expect(await command.run({ now: 0, refreshFiles: async () => 0 })).toEqual({});
    // Tree changes clear on push (rule 15): what ↻ left waiting for a push.
    expect(await command.run({ now: 0, refreshFiles: async () => 1 })).toEqual({ lines: ["1 change not pushed yet"] });
    expect(await command.run({ now: 0, refreshFiles: async () => 2 })).toEqual({ lines: ["2 changes not pushed yet"] });
    await expect(command.run({ now: 0 })).rejects.toThrow("refreshing files is not available here");
  });

  test("context and open return what their door supplies", async () => {
    expect(await cliCommand("context")!.run({ now: 0, getContext: async () => "# Kinas context\n" })).toEqual({ text: "# Kinas context\n" });
    expect(await cliCommand("open")!.run({ now: 0, openFile: async () => ["/a/b.md"] })).toEqual({ lines: ["/a/b.md"] });
  });
});
