import { useEffect, useState } from "react";
import { crewErrorOf, getCrewTask, openCrewPr, type CrewTaskDetail } from "../api.ts";
import type { SeatedFolder } from "../shell/folders.ts";
import type { KeyboardEvent } from "react";
import { Button, ChecksList, PanelBody, PanelFooter, PanelHeader, QuestionCard, Timeline } from "../ui/index.ts";
import { inboxKey } from "../ui/inboxKeys.ts";
import { BADGE_OF, lanesOf, localMovedLine, reviewLine, shortCommit, worktreeLine } from "./board.ts";
import { bareHead, checksOf, detailFailure, detailFor, prDetail, settingsLine, timelineOf, worktreeWord } from "./detail.ts";
import { ARMED_LABEL, armedFor, type Armed } from "./armEscalate.ts";
import { FROM_WORKER, engineKeyFor, engineOffer, isEngineQuestion } from "./answerEngine.ts";
import { ageText, answeredText, copiedText, replyText } from "./inbox.ts";
import { EnginePanelBody } from "./EngineParts.tsx";
import { approveOff } from "./engine.ts";
import { useWorkerFeed } from "./useWorkerFeed.ts";

// The right panel's second occupant (build spec §4 Task detail; mockup task-detail.html): what Firstmate reports about
// one task, read from Rust with `crew_task`, beside the reader in the aside and switched by `hidden` — the reader stays
// mounted with its tabs. Opening the brief or the report hands the panel back to the reader. An open decision shows as
// on the Inbox, and the footer acts as the Inbox does: Approve copies the answer line and goes to the first mate's pane;
// Answer and Deny open the item's box on the Inbox page, where the reply box lives (as Home's compact items do).

export function TaskDetail({
  id,
  hidden,
  version,
  folders,
  onClose,
  onOpenPath,
  onOpenPane,
  onApprove = () => {},
  onOpenBox = () => {},
  onDecide = () => {},
  allowlist = null,
  armed = null,
  onDisarm = () => {},
}: {
  id: string | null;
  hidden: boolean;
  /** Changes whenever the crew's reading does, so the detail is read again with it. */
  version: number;
  folders: readonly SeatedFolder[];
  onClose: () => void;
  onOpenPath: (path: string) => void;
  onOpenPane: (id: string) => void;
  onApprove?: (task: string, key: string) => void;
  onOpenBox?: (task: string, key: string, kind: "answer" | "deny") => void;
  /** Retry or Escalate on a held item of the Hermes engine: neither takes words (build spec §22 D6). */
  onDecide?: (task: string, key: string, kind: "retry" | "escalate") => void;
  /** The cloud allow-list in force; null while unknown. A held item of another project is not offered Escalate. */
  allowlist?: readonly string[] | null;
  /** The Escalate pressed once and waiting for its second press (crew/armEscalate.ts), if any. */
  armed?: Armed;
  /** Esc, or focus leaving the panel, ends its arming. */
  onDisarm?: (task: string, key: string) => void;
}) {
  /** The last answer, and the id it was for: null when the mirror never held that task. */
  const [answer, setAnswer] = useState<{ id: string; detail: CrewTaskDetail | null } | null>(null);
  /** The last failed read, and the id it was for: another card selected meanwhile is not said to have failed. */
  const [error, setError] = useState<{ id: string; message: string } | null>(null);
  /** Open the PR's refusal (1.12), for the task it was asked for: shown in the panel's one error line. */
  const [prError, setPrError] = useState<{ id: string; message: string } | null>(null);

  // The previous detail stays until `crew_task` answers (§4, Loading); a failure says why under the header.
  useEffect(() => {
    if (!id || hidden) return;
    let live = true;
    getCrewTask(id).then(
      (detail) => {
        if (!live) return;
        setAnswer({ id, detail });
        setError(null);
      },
      (e) => live && setError({ id, message: crewErrorOf(e) }),
    );
    return () => {
      live = false;
    };
  }, [id, hidden, version]);

  // A Hermes worker's feed is read while its panel is open (DESIGN.md 1.15); a Firstmate task has none.
  const feed = useWorkerFeed(id, !hidden && answer !== null && answer.id === id && answer.detail?.engine != null);

  // Another card's detail is never acted on, and never drawn under a selection whose own read failed (detail.ts).
  const view = detailFor(answer, id, error !== null && error.id === id);
  const shown = view.detail;
  const missing = view.current && shown === null;
  const failure = detailFailure(error, id, shown !== null) ?? (prError !== null && prError.id === id ? prError.message : null);
  const openPr = (task: string) => {
    setPrError(null);
    openCrewPr(task).catch((e) => setPrError({ id: task, message: crewErrorOf(e) }));
  };
  const head = bareHead(view, id);
  const lane = shown ? lanesOf([shown.task], folders)[0] : undefined;
  const gone = shown?.task.word === "gone";
  const heldPr = shown && !gone ? shown.held_pr_number : null;
  const pr = shown ? prDetail(shown) : null;
  const review = shown ? reviewLine(shown.task.review) : null;
  const planted = shown ? worktreeLine(shown.task.worktree) : null;
  const moved = shown ? shown.task.local_moved : null;
  const worktree = shown ? worktreeWord(shown) : null;
  /** The footer acts on the newest open decision — of the task selected, never of the one shown before it. */
  const decision = view.current && shown && !gone ? (shown.decisions[0] ?? null) : null;
  // The Hermes engine's ready decision may be off: the engine's facts say why (tests, security, sandbox), and the companion refuses the same again.
  const approveBlocked = decision && shown?.engine ? approveOff(shown.engine) : null;
  // On the Hermes engine the footer offers what the decision is (DESIGN.md 1.15): a question Answer and Deny, a ready one Approve, a held one nothing.
  const offer = decision && shown?.engine ? engineOffer(decision, allowlist) : null;
  const escalateArmed = decision !== null && armedFor(armed, decision.task_id, decision.key, Date.now());
  const act = (action: "approve" | "answer" | "deny" | "retry" | "escalate") => {
    if (!decision) return;
    if (action === "approve") {
      if ((offer === null || offer.approve) && approveBlocked === null) onApprove(decision.task_id, decision.key);
    } else if (action === "retry" || action === "escalate") {
      if (offer && offer[action]) onDecide(decision.task_id, decision.key, action);
    } else if (offer === null || offer[action]) {
      // Deny on a worker's question opens no box; the shell says what to do instead (the Inbox's rule: App.openBox).
      onOpenBox(decision.task_id, decision.key, action);
    }
  };
  // A, R, D and E while the panel holds focus, as on a focused inbox item (keymap.md).
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (!decision || (e.target instanceof HTMLElement && e.target.closest("textarea, input"))) return;
    if (e.key === "Escape" && escalateArmed) {
      e.preventDefault();
      onDisarm(decision.task_id, decision.key);
      return;
    }
    const ctx = { boxOpen: false };
    const action = offer ? engineKeyFor(e, ctx, offer) : inboxKey(e, ctx);
    if (!action) return;
    e.preventDefault();
    act(action);
  };

  return (
    <div
      className="crew-detail"
      hidden={hidden}
      data-task={shown?.task.id}
      onKeyDown={onKeyDown}
      onBlur={(e) => {
        if (escalateArmed && decision && !e.currentTarget.contains(e.relatedTarget as Node | null)) onDisarm(decision.task_id, decision.key);
      }}
    >
      {shown && !missing && (
        <PanelHeader
          cat={lane?.cat ?? undefined}
          folder={lane?.name ?? shown.task.project_name ?? ""}
          title={shown.task.title ?? shown.task.id}
          state={BADGE_OF[shown.task.word]}
          onClose={onClose}
        />
      )}
      {/* No task drawn — on its way, failed, or not in the mirror: the id, and × to close the panel all the same. */}
      {head !== null && <PanelHeader folder="" title={head} onClose={onClose} />}
      {failure && (
        <p className="crew-error crew-detail-note" data-testid="crew-detail-error">
          {failure}
        </p>
      )}
      {missing && <p className="crew-quiet crew-detail-note">Not in the fleet snapshot</p>}
      {shown && !missing && gone && <p className="crew-quiet crew-detail-note" data-testid="crew-detail-gone">No longer in the fleet snapshot</p>}
      {shown && !missing && !gone && (
        <PanelBody>
          {shown.engine && <EnginePanelBody engine={shown.engine} feed={feed} />}
          <h4>State</h4>
          {shown.state_line && (
            <p>
              <span className="ui-mono">{shown.state_line}</span>
            </p>
          )}
          {shown.branch && (
            <p className="ui-ink2 ui-mono" data-testid="task-branch">
              branch {shown.branch}
            </p>
          )}
          <p className="ui-ink2">{settingsLine(shown)}</p>
          {shown.task.has_pane && (
            <Button className="crew-detail-action" aria-label={`Open ${shown.task.title ?? shown.task.id}'s pane`} onClick={() => onOpenPane(shown.task.id)}>
              Open its pane
            </Button>
          )}

          {shown.decisions.length > 0 && (
            <>
              <h4>Decision</h4>
              {shown.decisions.map((d) => (
                <div key={d.key} className="crew-decision" data-key={d.key}>
                  <QuestionCard question={d.summary} />
                  <p className="ui-ink2">
                    {shown.engine && isEngineQuestion(d) && (
                      <>
                        <span data-testid="detail-from-worker">{FROM_WORKER}</span> ·{" "}
                      </>
                    )}
                    {d.verb === "captain-hold" ? "held for you" : <>key <span className="ui-mono">{d.key}</span></>} · {ageText(d.opened_at, Date.now())}
                  </p>
                  {d.copied_at !== null && d.answered === null && <p className="ui-ink2 inbox-copied">{copiedText(d.copied_at)}</p>}
                  {d.answered && <p className="ui-ink2 inbox-answered">{answeredText(d.answered)}</p>}
                  {replyText(d.answered) && <p className="ui-ink2 inbox-reply">{replyText(d.answered)}</p>}
                </div>
              ))}
            </>
          )}

          <h4>The ask</h4>
          <p>{shown.task.title ?? shown.task.id}</p>
          {shown.excerpt && <p className="ui-ink2">“{shown.excerpt}”</p>}
          {shown.brief_path && (
            <Button kind="text" className="crew-detail-action" onClick={() => onOpenPath(shown.brief_path!)}>
              Open the brief
            </Button>
          )}

          {(shown.task.kind !== "scout" || pr || heldPr !== null || review || planted) && (
            <>
              <h4>PR</h4>
              {pr ? <p className="crew-pr" data-testid="crew-detail-pr">{pr}</p> : heldPr === null && <p className="ui-ink2">No PR yet</p>}
              {/* 1.14, the captain's (b): what a merged hook or MCP server would run from, path by path. */}
              {review && (
                <>
                  <p className="crew-review" data-testid="crew-detail-review">
                    {review}
                  </p>
                  {shown.task.review!.paths.length > 0 && (
                    <ul className="crew-review-paths">
                      {shown.task.review!.paths.map((p) => (
                        <li key={p}>{p}</li>
                      ))}
                    </ul>
                  )}
                </>
              )}
              {/* ADR 0028: what the worktree holds that isn't the repository's, path by path — before landing. */}
              {planted && (
                <>
                  <p className="crew-review" data-testid="crew-detail-scan">
                    {planted}
                  </p>
                  {shown.task.worktree!.paths.length > 0 && (
                    <ul className="crew-review-paths" data-testid="crew-detail-scan-paths">
                      {shown.task.worktree!.paths.map((p) => (
                        <li key={p}>{p}</li>
                      ))}
                    </ul>
                  )}
                </>
              )}
              {/* ADR 0029: a local-only task's local default branch moved since launch — both commits, before landing. */}
              {moved && (
                <>
                  <p className="crew-review" data-testid="crew-detail-local-moved">
                    {localMovedLine(moved)}
                  </p>
                  <ul className="crew-review-paths" data-testid="crew-detail-local-moved-commits">
                    <li>at launch {shortCommit(moved.was)}</li>
                    <li>now {shortCommit(moved.now)}</li>
                  </ul>
                </>
              )}
              {/* 1.12: the PR a held task names, opened by its task id — the URL stays in Rust. */}
              {heldPr !== null && shown.task.pr?.number !== heldPr && (
                <p className="crew-pr" data-testid="crew-detail-held-pr">
                  PR #{heldPr}
                </p>
              )}
              {heldPr !== null && (
                <Button kind="text" className="crew-detail-action" onClick={() => openPr(shown.task.id)}>
                  Open the PR
                </Button>
              )}
              {shown.checks.length > 0 && <ChecksList checks={checksOf(shown)} />}
            </>
          )}

          {shown.task.kind === "scout" && (
            <>
              <h4>Report</h4>
              {shown.report_path ? (
                <Button className="crew-detail-action" onClick={() => onOpenPath(shown.report_path!)}>
                  Open the report
                </Button>
              ) : (
                <p className="ui-ink2">Report not written yet</p>
              )}
            </>
          )}

          <h4>Timeline</h4>
          <Timeline items={timelineOf(shown)} />

          {worktree && (
            <>
              <h4>Worktree</h4>
              <p className="ui-ink2" data-testid="crew-detail-worktree" title={shown.worktree_display ?? undefined}>
                {worktree}
              </p>
            </>
          )}
        </PanelBody>
      )}
      {decision && (offer === null || offer.approve || offer.answer || offer.deny || offer.retry || offer.escalate) && (
        <PanelFooter>
          {(offer === null || offer.deny) && (
            <Button kind="text" hint="D" data-testid="detail-deny" onClick={() => act("deny")}>
              Deny
            </Button>
          )}
          {offer?.escalate && (
            <Button kind="text" hint="E" data-testid="detail-escalate" data-armed={escalateArmed ? "true" : "false"} onClick={() => act("escalate")}>
              {escalateArmed ? ARMED_LABEL : "Escalate"}
            </Button>
          )}
          {offer?.retry && (
            <Button hint="R" data-testid="detail-retry" onClick={() => act("retry")}>
              Retry
            </Button>
          )}
          {(offer === null || offer.answer) && (
            <Button hint="R" data-testid="detail-answer" onClick={() => act("answer")}>
              Answer
            </Button>
          )}
          {(offer === null || offer.approve) && (
            <Button kind="primary" hint="A" data-testid="detail-approve" disabled={approveBlocked !== null} onClick={() => act("approve")}>
              Approve
            </Button>
          )}
        </PanelFooter>
      )}
    </div>
  );
}
