// One command registry, two doors (PRD R36): the CLI and the ⌘K palette import this same list. Each door
// supplies the context its commands need; a command a door cannot run is not offered there.

import type { StatusResult } from "./status.ts";

export type Door = "cli" | "palette";

export interface CommandContext {
  now: number;
  /** Both doors: the CLI reads the store read-only, the palette asks the app. */
  getStatus?: () => Promise<StatusResult>;
  /** CLI only: the context packet, rendered for the operator or for an agent. */
  getContext?: () => Promise<string>;
  /** CLI only: the lines that point at the file being opened. */
  openFile?: () => Promise<string[]>;
  /** CLI only: `kinas crew setup` or `kinas crew status`, run by the door with its arguments; its exit code. */
  crew?: () => Promise<number>;
  /** CLI only, on the VPS: `kinas companion rpc`, run by the door with its arguments; its exit code (ADR 0024). */
  companion?: () => Promise<number>;
  /** Palette only. */
  navigate?: (page: "home" | "usage" | "factory" | "work" | "crew" | "inbox") => void;
  /** Palette only: the Crew page's First mate — the launcher, then the Work page with the terminal holding the keys. */
  firstMate?: () => void;
  refresh?: () => Promise<void>;
  /** Refreshes the tree Files shows (tree changes rule 16); false when Files shows no folder. */
  refreshFiles?: () => Promise<number | null>;
  toggleSidebar?: () => void;
  openSettings?: () => void;
  /** Palette only: opens the New task sheet over the current page (the Hermes engine's only). */
  newTask?: () => void;
}

export interface CommandOutput {
  /** Text to show: printed by the CLI, shown inside the palette. */
  lines?: string[];
  /** Preformatted text, printed as is. */
  text?: string;
  result?: StatusResult;
  /** The exit code of a command that decides its own (`crew`). */
  exit?: number;
}

export interface Command {
  id: string;
  title: string;
  /** The CLI subcommand, when the command has a CLI door. */
  cliName?: string;
  doors: readonly Door[];
  /** Offered only while this is the engine; a command with none is on both. */
  engine?: "hermes";
  run(ctx: CommandContext): Promise<CommandOutput>;
}

/** Whether a command is offered under an engine: New task is the Hermes engine's, everything else is on both. */
export function availableOn(command: Command, engine: "firstmate" | "hermes"): boolean {
  return command.engine === undefined || command.engine === engine;
}

function need<T>(value: T | undefined, what: string): T {
  if (value === undefined) throw new Error(`${what} is not available here`);
  return value;
}

export const commands: readonly Command[] = [
  {
    id: "status",
    title: "Status",
    cliName: "status",
    doors: ["cli", "palette"],
    async run(ctx) {
      const result = await need(ctx.getStatus, "status")();
      return { result };
    },
  },
  {
    // The context packet (CLI v0): `kinas context` for the operator, `--agent` for the start of an agent session.
    id: "context",
    title: "Context",
    cliName: "context",
    doors: ["cli"],
    async run(ctx) {
      return { text: await need(ctx.getContext, "context")() };
    },
  },
  {
    // Hands a file or folder to the running app's reader over its socket, and prints the resolved path
    // (tasks/prd-kinas-open.md, tasks/prd-reader-any-file.md). The reader is a panel of the window, opened by naming
    // a file rather than by going somewhere, so there is no palette door (5A).
    id: "open",
    title: "Open a file",
    cliName: "open",
    doors: ["cli"],
    async run(ctx) {
      return { lines: await need(ctx.openFile, "open")() };
    },
  },
  {
    // The crew (the first mate, build spec §4 The CLI): `kinas crew setup` installs Firstmate and its tools, asking y/N
    // before each step; `kinas crew status` reads the app's mirror. Setup writes, so there is no palette door.
    id: "crew",
    title: "Crew",
    cliName: "crew",
    doors: ["cli"],
    async run(ctx) {
      return { exit: await need(ctx.crew, "crew")() };
    },
  },
  {
    // The part of Kinas that runs on the VPS (the factory in the cloud, ADRs 0022–0024): `kinas companion rpc` answers
    // one request from the Mac's door. It writes its own state, so there is no palette door.
    id: "companion",
    title: "Companion",
    cliName: "companion",
    doors: ["cli"],
    async run(ctx) {
      return { exit: await need(ctx.companion, "companion")() };
    },
  },
  {
    // Writes, and the CLI is read-only (R7).
    id: "refresh",
    title: "Refresh readings",
    doors: ["palette"],
    async run(ctx) {
      await need(ctx.refresh, "refresh")();
      return {};
    },
  },
  {
    // Tree changes (rule 16): what the Files header's ↻ does, for the folder Files shows. The sidebar's actions are
    // click-only, and this is their keyboard path (keymap.md, Sidebar).
    id: "files.refresh",
    title: "Refresh files",
    doors: ["palette"],
    async run(ctx) {
      // Tree changes clear on push (rule 15): null is no folder in Files; a count is the marks ↻ left waiting for a push.
      const left = await need(ctx.refreshFiles, "refreshing files")();
      if (left === null) return { lines: ["No folder in Files to refresh"] };
      return left > 0 ? { lines: [`${left} ${left === 1 ? "change" : "changes"} not pushed yet`] } : {};
    },
  },
  {
    id: "go.home",
    title: "Go to Home",
    doors: ["palette"],
    async run(ctx) {
      need(ctx.navigate, "navigation")("home");
      return {};
    },
  },
  {
    id: "go.usage",
    title: "Go to Usage",
    doors: ["palette"],
    async run(ctx) {
      need(ctx.navigate, "navigation")("usage");
      return {};
    },
  },
  {
    id: "go.factory",
    title: "Go to Factory",
    doors: ["palette"],
    async run(ctx) {
      need(ctx.navigate, "navigation")("factory");
      return {};
    },
  },
  {
    // The Hermes engine's New task sheet (keymap.md, 2026-12-06): follows Go to Factory; hidden while the engine is Firstmate.
    id: "new.task",
    title: "New task",
    doors: ["palette"],
    engine: "hermes",
    async run(ctx) {
      need(ctx.newTask, "the New task sheet")();
      return {};
    },
  },
  {
    id: "go.work",
    title: "Go to Work",
    doors: ["palette"],
    async run(ctx) {
      need(ctx.navigate, "navigation")("work");
      return {};
    },
  },
  {
    id: "go.crew",
    title: "Go to Crew",
    doors: ["palette"],
    async run(ctx) {
      need(ctx.navigate, "navigation")("crew");
      return {};
    },
  },
  {
    id: "go.inbox",
    title: "Go to Inbox",
    doors: ["palette"],
    async run(ctx) {
      need(ctx.navigate, "navigation")("inbox");
      return {};
    },
  },
  {
    id: "go.firstmate",
    title: "Go to the first mate",
    doors: ["palette"],
    async run(ctx) {
      need(ctx.firstMate, "the first mate")();
      return {};
    },
  },
  {
    id: "sidebar",
    title: "Hide or show the sidebar",
    doors: ["palette"],
    async run(ctx) {
      need(ctx.toggleSidebar, "the sidebar")();
      return {};
    },
  },
  {
    id: "settings",
    title: "Settings",
    doors: ["palette"],
    async run(ctx) {
      need(ctx.openSettings, "settings")();
      return {};
    },
  },
];

export function commandsFor(door: Door): Command[] {
  return commands.filter((c) => c.doors.includes(door));
}

export function cliCommand(name: string): Command | undefined {
  return commands.find((c) => c.doors.includes("cli") && c.cliName === name);
}

export function paletteMatches(query: string): Command[] {
  const q = query.trim().toLowerCase();
  return commandsFor("palette").filter((c) => q === "" || c.title.toLowerCase().includes(q));
}

export * from "./status.ts";
export * from "./crew-status.ts";
export * from "./crew-words.ts";
