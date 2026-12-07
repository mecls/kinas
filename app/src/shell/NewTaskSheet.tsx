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
import { Sheet } from "../ui/Sheet.tsx";
import type { SeatedFolder } from "./folders.ts";

// The New task sheet (⌘N; DESIGN.md 1.15; keymap.md "The New task sheet"; mockup new-task.html), over the scrim at the top of the window,
// the way the palette is mounted. A project from the cloud allow-list, one text box, Send. The words go to Hermes through the home lab and
// nothing else does. Every rule is crew/newTask.ts's and the card is ui/Sheet's; this holds focus and sends: it takes the keys when it
// opens, keeps Tab inside, and gives them back when it closes — no key in it reaches the terminal, and nothing is typed into any worker.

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

  const project = draft.project !== null && projects.includes(draft.project) ? draft.project : (projects[0] ?? null);
  const state = sendState({ projects, project, words: draft.words, sending });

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

  // A refusal says why; with nothing refused, the reason Send is off, when there is one worth saying (not for an empty box or an empty allow-list, which say it themselves).
  const off = projects.length > 0 ? state.off : null;
  return (
    <div className="overlay" onMouseDown={onClose}>
      <Sheet
        title="New task"
        projects={projects.map((name) => {
          const f = folders.find((x) => x.name === name);
          return { name, cat: f?.cat, internal: f?.internal };
        })}
        project={project}
        onProject={(name) => edit({ project: name })}
        noProjects={EMPTY_ALLOWLIST_LINE}
        words={draft.words}
        onWords={(words) => edit({ words })}
        wordsRef={box}
        readOnly={sending}
        placeholder="What do you want?"
        note={SHEET_NOTE}
        problem={problem ?? off}
        problemTestId={problem ? "new-task-problem" : "new-task-off"}
        sendLabel={sending ? "Sending…" : "Send"}
        sendOn={state.on}
        onSend={() => void send()}
        onCancel={onClose}
        dialogRef={dialog}
        onKeyDown={onKeyDown}
      />
    </div>
  );
}
