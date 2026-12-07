import { type Dispatch, type SetStateAction, useEffect, useRef, useState } from "react";
import { crewErrorCode, crewErrorOf, submitCrew } from "../api.ts";
import {
  doorFailureLine,
  draftAfterAnswer,
  draftAfterDoorFailure,
  type Draft,
  EMPTY_ALLOWLIST_LINE,
  nextRequestId,
  SHEET_NOTE,
  sendState,
  sheetKey,
  submittedLine,
  tabTarget,
} from "../crew/newTask.ts";
import { Button, Chip, Menu, Tag } from "../ui/index.ts";
import type { SeatedFolder } from "./folders.ts";

// The New task sheet (⌘N; DESIGN.md 1.15; keymap.md "The New task sheet"; mockup new-task.html): a centred card over the scrim at the top
// of the window. A project from the cloud allow-list, one text box, Send. The words go to Hermes through the home lab and nothing else
// does. Every rule is crew/newTask.ts's; this draws it and holds focus: it takes the keys when it opens, keeps Tab inside, and gives
// them back when it closes — no key in it reaches the terminal, and nothing is typed into any worker.

/** What Tab can land on, in the order the sheet draws them; the menu's own items are not stops (they take the keys while it is open). */
const STOPS = 'select, textarea, button:not([disabled]):not([tabindex="-1"]), [tabindex="0"]';

export function NewTaskSheet({
  projects,
  folders,
  draft,
  setDraft,
  onClose,
  onSent,
}: {
  /** The projects on the cloud allow-list the Mac knows (crew/newTask.ts projectsToOffer); empty when none is. */
  projects: readonly string[];
  folders: readonly SeatedFolder[];
  /** The project and words kept between openings until they are sent (App holds it). */
  draft: Draft;
  setDraft: Dispatch<SetStateAction<Draft>>;
  /** Esc, Cancel or a click on the scrim: the words stay in the draft. */
  onClose: () => void;
  /** The companion made the card (or already had it): close and say it. */
  onSent: (toast: string) => void;
}) {
  const dialog = useRef<HTMLDivElement>(null);
  const box = useRef<HTMLTextAreaElement>(null);
  const alive = useRef(true);
  const [sending, setSending] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [menu, setMenu] = useState(false);

  const project = draft.project !== null && projects.includes(draft.project) ? draft.project : (projects[0] ?? null);
  const state = sendState({ projects, project, words: draft.words, sending });
  const folder = project === null ? undefined : folders.find((f) => f.name === project);

  // The keys come here when the sheet opens, and go back where they were when it closes (the terminal included).
  useEffect(() => {
    const previous = document.activeElement;
    box.current?.focus({ preventScroll: true });
    return () => {
      alive.current = false;
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus({ preventScroll: true });
    };
  }, []);

  const send = async () => {
    if (!state.on || state.words === null || project === null) return;
    const memo = nextRequestId(draft.memo, project, state.words, draft.last);
    setSending(true);
    setProblem(null);
    try {
      const line = submittedLine(await submitCrew(project, state.words, memo.id));
      setDraft((d) => draftAfterAnswer(d, line.close));
      if (line.close) onSent(line.toast!);
      else if (alive.current) setProblem(line.problem);
    } catch (e) {
      // The door failed (a CrewError, or the lab unreachable): nothing was queued, and the same words keep the same request id.
      setDraft((d) => draftAfterDoorFailure(d, memo));
      if (alive.current) setProblem(doorFailureLine(crewErrorCode(e), crewErrorOf(e)));
    } finally {
      if (alive.current) setSending(false);
    }
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    const key = sheetKey(e.nativeEvent);
    if (key === null) return;
    if (key === "close") {
      e.preventDefault();
      e.stopPropagation();
      onClose();
    } else if (key === "send") {
      e.preventDefault();
      void send();
    } else {
      const stops = [...(dialog.current?.querySelectorAll<HTMLElement>(STOPS) ?? [])];
      const to = tabTarget(stops.length, stops.indexOf(document.activeElement as HTMLElement), key === "shift-tab");
      if (to >= 0) {
        e.preventDefault();
        stops[to]!.focus();
      }
    }
  };

  const edit = (next: Partial<Pick<Draft, "project" | "words">>) => {
    setProblem(null);
    setDraft((d) => ({ ...d, ...next }));
  };

  return (
    <div className="overlay" onMouseDown={onClose}>
      <div className="ui-card sheet" role="dialog" aria-modal="true" aria-label="New task" data-testid="new-task-sheet" ref={dialog} onMouseDown={(e) => e.stopPropagation()} onKeyDown={onKeyDown}>
        <h2 className="sheet-title">New task</h2>
        <div className="sheet-project">
          <span className="ui-field-label" id="new-task-project-label">
            Project
          </span>
          {projects.length === 0 ? (
            <p className="sheet-quiet" data-testid="new-task-empty">
              {EMPTY_ALLOWLIST_LINE}
            </p>
          ) : (
            <div className="sheet-picker">
              <button
                type="button"
                className="ui-button sheet-pick"
                data-kind="secondary"
                data-testid="new-task-project"
                aria-haspopup="menu"
                aria-expanded={menu}
                aria-labelledby="new-task-project-label new-task-project-value"
                disabled={sending}
                onClick={() => setMenu((m) => !m)}
              >
                <span className="sheet-pick-name" id="new-task-project-value">
                  {folder && <Chip cat={folder.cat} />}
                  <span>{project}</span>
                  {folder?.internal && <Tag>internal</Tag>}
                </span>
                <span aria-hidden="true">▾</span>
              </button>
              {menu && (
                <Menu
                  className="sheet-menu"
                  label="Projects on the cloud allow-list"
                  items={projects.map((name) => ({
                    id: name,
                    label: name,
                    onSelect: () => edit({ project: name }),
                  }))}
                  onClose={() => setMenu(false)}
                />
              )}
            </div>
          )}
        </div>
        <textarea
          ref={box}
          className="sheet-words"
          data-testid="new-task-words"
          aria-label="What do you want?"
          placeholder="What do you want?"
          value={draft.words}
          readOnly={sending}
          spellCheck
          onChange={(e) => edit({ words: e.currentTarget.value })}
        />
        <p className="sheet-quiet" data-testid="new-task-note">
          {SHEET_NOTE}
        </p>
        <div className="sheet-actions">
          <Button kind="text" hint="Esc" data-testid="new-task-cancel" onClick={onClose}>
            Cancel
          </Button>
          <Button kind="primary" hint="⌘↵" data-testid="new-task-send" disabled={!state.on} onClick={() => void send()}>
            {sending ? "Sending…" : "Send"}
          </Button>
        </div>
        {/* After the buttons in Tab order, above them on screen (sheet.css): the refusal is reachable, and the words stay in the box. */}
        {problem ? (
          <p className="sheet-problem" data-testid="new-task-problem" role="alert" tabIndex={0}>
            {problem}
          </p>
        ) : projects.length > 0 && state.off ? (
          <p className="sheet-problem" data-testid="new-task-off" tabIndex={0}>
            {state.off}
          </p>
        ) : null}
      </div>
    </div>
  );
}
