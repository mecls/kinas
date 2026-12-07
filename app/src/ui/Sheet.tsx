import { type KeyboardEventHandler, type Ref, useState } from "react";
import { Button } from "./Button.tsx";
import { Chip, Tag, type Category } from "./Dot.tsx";
import { Menu } from "./Menu.tsx";
import "./Sheet.css";

// DESIGN.md §4 Sheet (1.15): the first sheet — the New task card (mockup new-task.html). A card with a title, a project picker (a Menu under
// a button holding the project's chip and name), one text box, a quiet line, Cancel and Send, and a refusal line that sits above the buttons
// and after them in Tab order. It only draws: what is offered, whether Send is on and what a refusal says are crew/newTask.ts's, and the
// shell (shell/NewTaskSheet.tsx) holds focus and sends. Tab order: the picker, the box, Cancel, Send, the refusal line.

export interface SheetProject {
  name: string;
  cat?: Category;
  internal?: boolean;
}

export function Sheet({
  title,
  projects,
  project,
  onProject,
  noProjects,
  words,
  onWords,
  wordsRef,
  readOnly = false,
  placeholder,
  note,
  problem,
  problemTestId = "new-task-problem",
  sendLabel = "Send",
  sendOn,
  onSend,
  onCancel,
  dialogRef,
  onKeyDown,
}: {
  title: string;
  projects: readonly SheetProject[];
  project: string | null;
  onProject: (name: string) => void;
  /** The line that replaces the picker when no project is offered. */
  noProjects: string;
  words: string;
  onWords: (words: string) => void;
  wordsRef?: Ref<HTMLTextAreaElement>;
  /** While sending: the words are fixed. */
  readOnly?: boolean;
  placeholder: string;
  /** The quiet line under the box. */
  note: string;
  /** A refusal, or the reason Send is off: in --danger, reachable by Tab, after the buttons. */
  problem: string | null;
  problemTestId?: string;
  sendLabel?: string;
  sendOn: boolean;
  onSend: () => void;
  onCancel: () => void;
  dialogRef?: Ref<HTMLDivElement>;
  onKeyDown?: KeyboardEventHandler<HTMLDivElement>;
}) {
  const [menu, setMenu] = useState(false);
  const chosen = projects.find((p) => p.name === project);
  return (
    <div className="ui-card ui-sheet" role="dialog" aria-modal="true" aria-label={title} data-testid="new-task-sheet" ref={dialogRef} onKeyDown={onKeyDown} onMouseDown={(e) => e.stopPropagation()}>
      <h2 className="ui-sheet-title">{title}</h2>
      <div className="ui-sheet-project">
        <span className="ui-field-label" id="new-task-project-label">
          Project
        </span>
        {projects.length === 0 ? (
          <p className="ui-sheet-quiet" data-testid="new-task-empty">
            {noProjects}
          </p>
        ) : (
          <div className="ui-sheet-picker">
            <button
              type="button"
              className="ui-button ui-sheet-pick"
              data-kind="secondary"
              data-testid="new-task-project"
              aria-haspopup="menu"
              aria-expanded={menu}
              aria-labelledby="new-task-project-label new-task-project-value"
              disabled={readOnly}
              onClick={() => setMenu((m) => !m)}
            >
              <span className="ui-sheet-pick-name" id="new-task-project-value">
                {chosen?.cat !== undefined && <Chip cat={chosen.cat} />}
                <span>{project}</span>
                {chosen?.internal && <Tag>internal</Tag>}
              </span>
              <span aria-hidden="true">▾</span>
            </button>
            {menu && (
              <Menu
                className="ui-sheet-menu"
                label="Projects on the cloud allow-list"
                items={projects.map((p) => ({ id: p.name, label: p.name, onSelect: () => onProject(p.name) }))}
                onClose={() => setMenu(false)}
              />
            )}
          </div>
        )}
      </div>
      <textarea
        ref={wordsRef}
        className="ui-sheet-words"
        data-testid="new-task-words"
        aria-label={placeholder}
        placeholder={placeholder}
        value={words}
        readOnly={readOnly}
        spellCheck
        onChange={(e) => onWords(e.currentTarget.value)}
      />
      <p className="ui-sheet-quiet" data-testid="new-task-note">
        {note}
      </p>
      <div className="ui-sheet-actions">
        <Button kind="text" hint="Esc" data-testid="new-task-cancel" onClick={onCancel}>
          Cancel
        </Button>
        <Button kind="primary" hint="⌘↵" data-testid="new-task-send" disabled={!sendOn} onClick={onSend}>
          {sendLabel}
        </Button>
      </div>
      {problem && (
        <p className="ui-sheet-problem" data-testid={problemTestId} role="alert" tabIndex={0}>
          {problem}
        </p>
      )}
    </div>
  );
}
