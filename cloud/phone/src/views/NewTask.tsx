import { useMutation, useQuery } from "convex/react";
import { useState, type Dispatch, type SetStateAction } from "react";
import { Button } from "../../../../app/src/ui/Button.tsx";
import { api } from "../../../convex/_generated/api";
import { captionOf, type Freshness } from "../model.ts";
import { EMPTY_LIST_LINE, SEND_NOTE, chosenProject, draftAfterAnswer, draftAfterDoorFailure, nextRequest, sendState, submissionRows, submittedLine, type Draft } from "../newTask.ts";

/**
 * New task: a project from the allow-list, one box of words, Send; then where each task sent from this phone stands. The draft
 * lives in the page's memory (the parent holds it, so it survives a visit to another tab) and nowhere else: the words are
 * never written to the browser's storage.
 */
export function NewTask({ token, projects, draft, setDraft, fresh, label, now, onUnpaired }: { token: string; projects: string[]; draft: Draft; setDraft: Dispatch<SetStateAction<Draft>>; fresh: Freshness; label: string; now: number; onUnpaired: () => void }) {
  const submit = useMutation(api.phone.submitTask);
  const sent = useQuery(api.phone.submissions, { token });
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);

  const project = chosenProject(projects, draft.project);
  const state = sendState({ projects, project, words: draft.words, sending: busy });

  const send = () => {
    if (!state.on || state.words === null || project === null) return;
    // Send again keeps the same request id for the same project and words after a failure that got no answer, so a lost reply can't make a second task.
    const memo = nextRequest(draft.memo, project, state.words, draft.last);
    setDraft((d) => ({ ...d, project, memo }));
    setBusy(true);
    setDone(null);
    setProblem(null);
    submit({ token, project, words: state.words, requestId: memo.id })
      .then((r) => {
        const line = submittedLine(r);
        setDraft((d) => draftAfterAnswer(d, line.close));
        setDone(line.done);
        setProblem(line.problem);
      })
      .catch((e: unknown) => {
        if (String((e as { data?: unknown }).data ?? e).includes("unpaired")) onUnpaired();
        else {
          setDraft((d) => draftAfterDoorFailure(d, memo));
          setProblem("Not sent: couldn't reach the store. Your words are kept. Send it again.");
        }
      })
      .finally(() => setBusy(false));
  };

  const rows = sent === undefined ? [] : submissionRows(sent, now);
  return (
    <>
      <h1 className="p-large">New task</h1>
      <p className="p-cap">{captionOf(fresh, label)}</p>
      <div className="p-form">
        <select className="p-input p-select" aria-label="Project" value={project ?? ""} disabled={busy} onChange={(e) => { const p = e.currentTarget.value; setDraft((d) => ({ ...d, project: p })); }}>
          {project === null && (
            <option value="" disabled>
              Choose a project
            </option>
          )}
          {projects.map((p) => (
            <option key={p} value={p}>
              {p}
            </option>
          ))}
        </select>
        <label className="p-cap" htmlFor="new-task-words">
          What do you want?
        </label>
        <textarea id="new-task-words" className="p-input p-area" value={draft.words} readOnly={busy} rows={6} onChange={(e) => { const words = e.currentTarget.value; setDraft((d) => ({ ...d, words })); }} />
        <p className="p-cap">{SEND_NOTE}</p>
        {state.off && <p className="p-err">{state.off}</p>}
        {problem && <p className="p-err" role="alert">{problem}</p>}
        {done && <p className="p-done">{done}</p>}
        <div className="p-acts">
          <Button kind="primary" disabled={!state.on} onClick={send}>
            {busy ? "Sending…" : "Send"}
          </Button>
        </div>
      </div>
      <h2 className="p-title">Sent from this phone</h2>
      {sent === undefined ? (
        <p className="p-cap">reading…</p>
      ) : rows.length === 0 ? (
        <p className="p-cap">{EMPTY_LIST_LINE}</p>
      ) : (
        <div className="p-group">
          {rows.map((r) => (
            <div className="p-row" key={r.key} data-state={r.state}>
              <span className={r.state === "refused" || r.state === "old" ? "p-err" : undefined}>{r.words}</span>
              <span className="p-meta">{r.meta}</span>
            </div>
          ))}
        </div>
      )}
    </>
  );
}
