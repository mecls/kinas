import { Fragment, useEffect, useMemo, useState, type ReactNode } from "react";
import { getCrewSettings, type CrewSettings, type CrewSnapshot } from "../api.ts";
import { fleetAsOf, fleetShown } from "../crew/board.ts";
import { lanesCaption } from "../crew/lanes.ts";
import { Board } from "../crew/Board.tsx";
import { HermesCard } from "../crew/EngineParts.tsx";
import { ToolTable } from "../crew/ToolTable.tsx";
import { useCleared } from "../crew/useCleared.ts";
import type { SeatedFolder } from "../shell/folders.ts";
import { writeClipboard } from "../terminal/clipboard.ts";
import { Button, EmptyState, Section, SectionHeader, TitleRow } from "../ui/index.ts";
import { failedRead } from "./readFailure.ts";

// Crew (build spec §4; DESIGN.md §5; mockup board.html): the first mate's fleet as Kinas mirrors it, one card per task
// Firstmate knows. Three states: not installed (how to set up, and the tools), installed (Start the first mate now?, the
// pin, the tools — and the fleet below when there is one, since workers outlive a stopped first mate), and running.
// The board (crew/Board.tsx) has a lane per client folder matched by GitHub repository; a card opens its detail in the
// right panel, and Open its pane focuses its worker. Finished work — done or gone — leaves the board at the page's next
// load once the board has shown it (done work clears, crew/useCleared.ts).

/** Before the first launch: the question, the pin, the tools, and what blocks the launch (§4 Crew page, Installed). */
function StartFirstMate({ settings, blocked }: { settings: CrewSettings; blocked: string | null }) {
  const pin = settings.pin.state === "pinned" || settings.pin.state === "moved" ? settings.pin.short : null;
  return (
    <div className="crew-start" data-testid="crew-start">
      <p className="crew-start-q">Start the first mate now?</p>
      <dl className="crew-kv">
        <dt>Firstmate</dt>
        <dd>{pin ? <><span className="crew-mono">{pin}</span>{settings.pin.state === "pinned" ? " (pinned)" : " (moved from the pin)"}</> : "not a clone"}</dd>
      </dl>
      <ToolTable settings={settings} />
      {blocked && <p className="crew-blocked">{blocked}</p>}
    </div>
  );
}

/**
 * The Fleet caption (DESIGN.md 1.12): the snapshot's time, then free lanes while the captain has set a lane cap, then
 * a held dispatch in --warn.
 */
function fleetCaption(crew: CrewSnapshot): ReactNode {
  const asOf = fleetAsOf(crew.generated, crew.now);
  const lanes = lanesCaption(crew.lanes, crew.now);
  const parts: ReactNode[] = [asOf, lanes.count].filter((p): p is string => p !== null);
  if (lanes.held) parts.push(<span key="held" className="crew-held">{lanes.held}</span>);
  if (parts.length === 0) return undefined;
  return parts.map((p, i) => (
    <Fragment key={i}>
      {i > 0 && " · "}
      {p}
    </Fragment>
  ));
}

export function CrewPage({
  crew,
  error = null,
  active,
  folders = [],
  selected = null,
  onSelect = () => {},
  onOpenPane = () => {},
  onLaunch,
  onInbox = () => {},
  onReload = () => {},
  onNewTask,
  newTaskChord,
}: {
  crew: CrewSnapshot | null;
  /** The crew's reading itself failed (crew/useCrew.ts): the page keeps the last one and says so. */
  error?: string | null;
  active: boolean;
  folders?: readonly SeatedFolder[];
  /** The task whose detail the panel shows. */
  selected?: string | null;
  onSelect?: (id: string) => void;
  onOpenPane?: (id: string) => void;
  onLaunch?: () => void;
  onInbox?: () => void;
  /** A fresh crew reading, asked when the page comes on screen: a new load (done work clears). */
  onReload?: () => void;
  /** The Hermes engine's New task sheet (⌘N), and the chord bound to it now; the button shows only while Hermes is the engine. */
  onNewTask?: () => void;
  newTaskChord?: string;
}) {
  const [settings, setSettings] = useState<CrewSettings | null>(null);
  const [copied, setCopied] = useState(false);
  const page = crew?.page;
  // The tools are read when the page shows before the first mate runs; the snapshot carries only what blocks Launch.
  useEffect(() => {
    if (!active || (page !== "uninstalled" && page !== "installed")) return;
    void getCrewSettings().then(setSettings, () => {});
  }, [active, page]);
  const blocked = settings?.blocked ?? crew?.blocked ?? null;
  // What this load shows: every task but the finished ones the board showed in an earlier load.
  const cleared = useCleared("board", active, onReload);
  const tasks = useMemo(() => (crew ? cleared.onScreen(crew.tasks) : []), [crew, cleared, active]);
  // The Fleet section — the board, or its empty line and the reader's error — is drawn only in these states; what it
  // draws is what the board has seen (done work clears, rule 4), so before setup nothing is stamped.
  const fleet = crew !== null && fleetShown(page, tasks.length, crew.reader.state === "error");
  useEffect(() => cleared.shown(fleet ? tasks : []), [cleared, tasks, fleet]);
  const unread = failedRead("crew", error, crew !== null);
  return (
    <div className="page-in crew" data-crew={page}>
      <TitleRow title="Crew">
        {!!crew?.waiting && (
          <Button data-testid="crew-waiting" onClick={onInbox}>
            {crew.waiting} waiting on you
          </Button>
        )}
        {crew?.engine && onNewTask && (
          <Button data-testid="crew-new-task" hint={newTaskChord} onClick={onNewTask}>
            New task
          </Button>
        )}
        {page === "running" && !crew?.engine && (
          <Button kind="primary" onClick={() => onLaunch?.()}>
            First mate
          </Button>
        )}
        {page === "installed" && (
          <Button
            kind="primary"
            aria-disabled={blocked ? "true" : undefined}
            title={blocked ?? undefined}
            onClick={() => {
              if (!blocked) onLaunch?.();
            }}
          >
            Launch the first mate
          </Button>
        )}
      </TitleRow>
      {unread && (
        <p className="crew-error" data-testid="crew-read-error">
          {unread}
        </p>
      )}
      {page === "uninstalled" && (
        <>
          <EmptyState
            data-testid="crew-setup"
            action={{
              label: copied ? "Copied" : "Copy",
              onClick: () =>
                void writeClipboard("kinas crew setup").then((ok) => {
                  setCopied(ok);
                  if (ok) window.setTimeout(() => setCopied(false), 1500);
                }),
            }}
          >
            Set up the crew — run this in the Work pane: <span className="crew-mono">kinas crew setup</span>
          </EmptyState>
          {settings && <ToolTable settings={settings} />}
        </>
      )}
      {page === "installed" && settings && <StartFirstMate settings={settings} blocked={blocked} />}
      {crew && fleet && (
        <Section>
          <SectionHeader title={crew.engine ? "Workers" : "Fleet"} caption={fleetCaption(crew)} source={crew.engine ? "the Hermes engine's reading" : "Firstmate's fleet snapshot"} />
          {crew.reader.state === "error" && crew.reader.last_error && (
            <p className="crew-error" data-testid="crew-error">
              Crew: {crew.reader.last_error} · showing the last reading
            </p>
          )}
          {/* 1.12: a good snapshot can still say a lane reading or the ledger failed — one line each, in their words. */}
          {crew.reader.state === "ok" &&
            crew.reader.last_error
              ?.split("\n")
              .filter((line) => line.trim() !== "")
              .map((line) => (
                <p key={line} className="crew-error" data-testid="crew-note">
                  {line}
                </p>
              ))}
          {crew.engine && <HermesCard engine={crew.engine} tasks={tasks} />}
          {tasks.length === 0 ? (
            <EmptyState>{crew.engine ? "No tasks yet" : "No tasks — ask in the first mate's pane"}</EmptyState>
          ) : (
            <Board tasks={tasks} folders={folders} now={crew.now} selected={selected} onSelect={onSelect} onOpenPane={onOpenPane} />
          )}
        </Section>
      )}
    </div>
  );
}
