import { useMemo, useState } from "react";
import { crewErrorOf, setCrewAllowlist, type AllowlistChange, type ProjectRow } from "../api.ts";
import { ADD_LABEL, addable, addButton, ALLOWLIST_NOTE, changeLine, IDLE, pressAdd, pressRemove, type AddStep } from "../crew/allowlist.ts";
import { listedFolders, seatFolders } from "../shell/folders.ts";
import { Button, Card, Chip, Table } from "../ui/index.ts";
import { Block, Row } from "./Row.tsx";

// Settings → Cloud allow-list (PRD rule 6; DESIGN.md 1.15; mockup settings-engine.html): the projects whose task text and code
// excerpts Hermes may send to a cloud model. Only while the Hermes engine is the engine (Settings draws it then, and the palette lists
// it then). Removing is safe: one press. Adding takes two, the second naming what it allows. Every decision is crew/allowlist.ts's.

const COLUMNS = [
  { key: "project", label: "Project" },
  { key: "action", label: "" },
];

/**
 * `list`: the allow-list in force (crew/allowlist.ts effectiveAllowlist: the reading, overlaid by the last reply until the reading catches up —
 * App holds it, so the New task sheet offers the same list). `onReply`: hands App each answer; `onChanged`: the crew reading, asked again.
 */
export function AllowlistSection({ list, projects, onReply, onChanged }: { list: readonly string[]; projects: readonly ProjectRow[]; onReply: (answer: AllowlistChange) => void; onChanged: () => void }) {
  const [picked, setPicked] = useState<string | null>(null);
  const [step, setStep] = useState<AddStep>(IDLE);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ text: string; error: boolean } | null>(null);

  const folders = useMemo(() => seatFolders(projects), [projects]);
  const cat = (name: string) => folders.find((f) => f.name === name)?.cat;
  const offered = useMemo(
    () =>
      addable(
        listedFolders(folders).map((f) => f.name),
        list,
      ),
    [folders, list],
  );
  const chosen = picked !== null && offered.includes(picked) ? picked : (offered[0] ?? null);
  const add = addButton(step, chosen, busy);

  const change = async (project: string, on: boolean) => {
    setBusy(true);
    setMessage(null);
    try {
      const answer = await setCrewAllowlist(project, on);
      onReply(answer);
      setMessage(changeLine(answer, project, on));
    } catch (e) {
      // A CrewError in the door's own words: nothing changed.
      setMessage({ text: crewErrorOf(e), error: true });
    } finally {
      setBusy(false);
      setStep(IDLE);
      onChanged();
    }
  };

  const rows = list.map((name) => ({
    project: (
      <span className="allowlist-name">
        {cat(name) !== undefined && <Chip cat={cat(name)!} />}
        <span>{name}</span>
      </span>
    ),
    action: (
      <Button
        kind="text"
        data-testid="allowlist-remove"
        data-project={name}
        aria-label={`Remove ${name} from the allow-list`}
        disabled={busy}
        onClick={() => {
          const call = pressRemove(name, list);
          if (call) void change(call.project, call.on);
        }}
      >
        Remove
      </Button>
    ),
  }));

  return (
    <Block id="allowlist">
      <Card className="settings-section" data-section="allowlist">
        <Row id="allowlist.projects" wide>
          <p className="settings-help" data-testid="allowlist-note">
            {ALLOWLIST_NOTE}
          </p>
          {list.length === 0 ? (
            <p className="settings-help" data-testid="allowlist-empty">
              No project is on the allow-list yet, so Hermes refuses every task.
            </p>
          ) : (
            <Table
              className="allowlist-table"
              data-testid="allowlist-list"
              columns={COLUMNS}
              rows={rows}
              rowKey={(_r, i) => list[i]!}
              rowProps={(_r, i) => ({ "data-project": list[i]! })}
            />
          )}
          <div className="row allowlist-add" data-testid="allowlist-add">
            <select
              className="ui-input field"
              data-testid="allowlist-pick"
              aria-label="Project to add to the allow-list"
              value={chosen ?? ""}
              disabled={offered.length === 0 || busy}
              onChange={(e) => {
                setPicked(e.currentTarget.value);
                setStep(IDLE);
              }}
            >
              {offered.length === 0 && <option value="">No other project folder to add</option>}
              {offered.map((name) => (
                <option key={name} value={name}>
                  {name}
                </option>
              ))}
            </select>
            <Button
              kind={add.kind}
              data-testid="allowlist-add-button"
              data-step={add.label === ADD_LABEL ? "add" : "confirm"}
              disabled={add.disabled}
              onClick={() => {
                const press = pressAdd(step, chosen, offered);
                setStep(press.step);
                if (press.call) void change(press.call.project, press.call.on);
              }}
            >
              {add.label}
            </Button>
          </div>
          {message && (
            <p className={message.error ? "problem" : "settings-message"} data-testid="allowlist-message" role="status">
              {message.text}
            </p>
          )}
        </Row>
      </Card>
    </Block>
  );
}
