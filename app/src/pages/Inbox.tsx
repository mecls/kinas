import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { openCrewPr, type CrewDecision, type CrewSnapshot } from "../api.ts";
import { fleetAsOf } from "../crew/board.ts";
import { FROM_WORKER, boxWords, denyAction, engineKeyFor, engineOffer, isEngineQuestion } from "../crew/answerEngine.ts";
import { ageText, answeredText, approveOffFor, copiedText, heldLine, inboxGroups, reconcileRows, replyText, titleOf } from "../crew/inbox.ts";
import type { SeatedFolder } from "../shell/folders.ts";
import { Dot, EmptyState, InboxItem, Section, SectionHeader, TitleRow } from "../ui/index.ts";
import { armedFor, type Armed } from "../crew/armEscalate.ts";
import { CORRECTION_HINT } from "../ui/InboxItem.tsx";
import { inboxKey } from "../ui/inboxKeys.ts";
import { failedRead } from "./readFailure.ts";

// Inbox (build spec §4 Inbox page; DESIGN.md 1.7; mockup inbox.html): everything waiting on the captain, from the
// fleet — a worker's open decision, or a task Firstmate holds for them. Every item is answered the same way: Approve
// puts `On <task> (<key>): Approved — go ahead.` on the clipboard at once and goes to the first mate's pane; Answer and
// Deny open a box whose Copy and go does the same with the words typed. Kinas sends nothing; the item stays, and
// still counts, until Firstmate closes it in its chat. A, R and D act on a focused item (keymap.md).

export type AnswerKind = "approve" | "answer" | "deny";
/** What an Inbox item sends up: the first mate's three, and the Hermes engine's Retry and Escalate on a held item (slice 9). */
export type InboxSend = AnswerKind | "retry" | "escalate";

/** An item's reply box, opened from here or from the task detail's footer. */
export interface InboxBox {
  task: string;
  key: string;
  kind: "answer" | "deny";
}

const itemId = (d: CrewDecision) => `${d.task_id}\u0000${d.key}`;

function Item({
  d,
  held,
  byNote,
  folders,
  now,
  box,
  text,
  onText,
  onBox,
  onAnswer,
  approveOff = null,
  engine = false,
  allowlist = null,
  escalateArmed = false,
  onDisarm = () => {},
  problem = null,
}: {
  d: CrewDecision;
  held: boolean;
  /** A Linux machine: the answer goes as a note (slice 6.2). */
  byNote: boolean;
  folders: readonly SeatedFolder[];
  now: number;
  box: InboxBox["kind"] | null;
  text: string;
  onText: (t: string) => void;
  onBox: (kind: InboxBox["kind"] | null) => void;
  onAnswer: (kind: InboxSend, text: string) => void;
  /** Why Approve is off for this item (the Hermes engine's facts), or null. */
  approveOff?: string | null;
  /** The Hermes engine (DESIGN.md 1.15): what the item offers follows what it is, and a question's answer goes to the worker. */
  engine?: boolean;
  /** The cloud allow-list in force, which decides whether a held item offers Escalate (the companion refuses an off-list project too); null while it is unknown. */
  allowlist?: readonly string[] | null;
  /** Escalate was pressed once on this item and waits for its second press (crew/armEscalate.ts). */
  escalateArmed?: boolean;
  /** Esc, or focus leaving the item, ends an arming. */
  onDisarm?: () => void;
  /** Why the last try did not go, said under the open box, or under the item when no box is open. */
  problem?: string | null;
}) {
  const offer = engine ? engineOffer(d, allowlist) : undefined;
  const question = engine && isEngineQuestion(d);
  const folder = d.repo ? folders.find((f) => !f.removed && f.repo === d.repo) : undefined;
  const context = held ? (
    heldLine(d, now)
  ) : (
    <>
      {question && (
        <>
          <span data-testid="inbox-from-worker">{FROM_WORKER}</span> ·{" "}
        </>
      )}
      {titleOf(d)} · <span className="ui-mono">{d.key}</span> · {ageText(d.opened_at, now)}
    </>
  );
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === "Escape" && escalateArmed) {
      e.preventDefault();
      onDisarm();
      return;
    }
    const ctx = { boxOpen: box !== null, answered: d.answered !== null };
    const action = offer ? engineKeyFor(e, ctx, offer) : inboxKey(e, ctx);
    if (!action) return;
    e.preventDefault();
    if (action === "approve") {
      if (approveOff === null) onAnswer("approve", "");
    } else if (action === "retry" || action === "escalate") onAnswer(action, "");
    else press(action);
  };
  // Deny on a ready item of the Hermes engine opens the note box; on a worker's question it opens none, and the shell says what to do instead (DESIGN.md 1.15).
  const press = (kind: InboxBox["kind"]) => (engine && kind === "deny" && denyAction(true, d.key) === "notice" ? onAnswer("deny", "") : onBox(kind));
  const writing = engine && box !== null;
  return (
    <li className="inbox-item" data-task={d.task_id} data-key={d.key} data-verb={d.verb}>
      <InboxItem
        cat={folder?.cat}
        keys
        tabIndex={0}
        onKeyDown={onKeyDown}
        onBlur={(e) => {
          if (escalateArmed && !e.currentTarget.contains(e.relatedTarget as Node | null)) onDisarm();
        }}
        escalateArmed={escalateArmed}
        question={d.summary || titleOf(d)}
        context={context}
        state={box ? "answering" : "open"}
        answer={text}
        onAnswerChange={onText}
        copyDisabled={box !== null && (engine ? !boxWords(text, box).on : box === "answer" && text.trim() === "")}
        offer={offer}
        toWorker={question || (engine && box === "deny")}
        boxLabel={engine && box === "deny" ? "Your note" : undefined}
        boxHint={engine && box === "deny" ? CORRECTION_HINT : undefined}
        problem={box !== null ? (problem ?? (writing ? boxWords(text, box).off : null)) : null}
        actionProblem={box === null ? problem : null}
        copied={byNote ? undefined : (copiedText(d.copied_at) ?? undefined)}
        byNote={byNote}
        answered={answeredText(d.answered) ?? undefined}
        reply={replyText(d.answered) ?? undefined}
        // 1.12: Open the PR on a held item that names one — a task id to Rust, never a URL; a refusal changes nothing here.
        extra={held && d.pr_number !== null ? { label: "Open the PR", onClick: () => void openCrewPr(d.task_id).catch(() => {}) } : undefined}
        approveOff={approveOff}
        onApprove={() => onAnswer("approve", "")}
        onAnswer={() => onBox("answer")}
        onDeny={() => press("deny")}
        onRetry={() => onAnswer("retry", "")}
        onEscalate={() => onAnswer("escalate", "")}
        onCopy={() => box && onAnswer(box, text)}
        onCancel={() => onBox(null)}
      />
    </li>
  );
}

export function InboxPage({
  crew,
  error = null,
  folders = [],
  request = null,
  focus = null,
  problem = null,
  allowlist = null,
  armed = null,
  onDisarm = () => {},
  onAnswer = async () => false,
}: {
  crew: CrewSnapshot | null;
  /** The crew's reading itself failed (crew/useCrew.ts): the page keeps the last one and says so. */
  error?: string | null;
  folders?: readonly SeatedFolder[];
  /** A box to open, from the task detail's Answer or Deny; `seq` makes a repeat distinct. */
  request?: (InboxBox & { seq: number }) | null;
  /** An item the palette chose (interface polish, rule 16): scrolled to and focused, where its keys work. */
  focus?: { task: string; key: string; seq: number } | null;
  /** Why the last answer on the Hermes engine did not go (a refusal's sentence, or a door that could not be reached): under the item's open box, or under the item when it is a Retry or an Escalate. */
  problem?: { task: string; key: string; line: string; seq: number } | null;
  /**
   * Resolves true once the answer is done with: on the clipboard (a launcher refusal after that still counts as copied),
   * or, on a Linux machine, delivered or no longer wanted — a door that failed keeps the box for a resend.
   */
  onAnswer?: (task: string, key: string, kind: InboxSend, text: string) => Promise<boolean>;
  /** The cloud allow-list in force (App's own: the engine's reading, or an answer's until the reading changes); null while unknown. A held item of another project is not offered Escalate. */
  allowlist?: readonly string[] | null;
  /** The Escalate pressed once and waiting for its second press (crew/armEscalate.ts), if any. */
  armed?: Armed;
  /** Esc, or focus leaving that item, ends its arming. */
  onDisarm?: (task: string, key: string) => void;
}) {
  const [box, setBox] = useState<(InboxBox & { text: string }) | null>(null);
  const busy = useRef(false);
  /** The line under an open box: set by the shell's answer, gone when the words change or the box closes. */
  const [said, setSaid] = useState<{ task: string; key: string; line: string } | null>(null);
  useEffect(() => setSaid(problem ? { task: problem.task, key: problem.key, line: problem.line } : null), [problem]);
  useEffect(() => {
    if (!box) setSaid(null);
  }, [box]);

  useEffect(() => {
    if (request) setBox({ task: request.task, key: request.key, kind: request.kind, text: "" });
  }, [request]);
  const focused = useRef(0);
  useEffect(() => {
    if (!focus || focus.seq === focused.current || !crew) return;
    const item = document.querySelector<HTMLElement>(`li.inbox-item[data-task="${CSS.escape(focus.task)}"][data-key="${CSS.escape(focus.key)}"] [tabindex="0"]`);
    if (!item) return;
    focused.current = focus.seq;
    item.scrollIntoView({ block: "nearest" });
    item.focus({ preventScroll: true });
  }, [focus, crew]);

  const answer = (d: CrewDecision, kind: InboxSend, text: string) => {
    if (busy.current) return;
    busy.current = true;
    void onAnswer(d.task_id, d.key, kind, text)
      .then((copied) => {
        if (copied) setBox(null);
      })
      .finally(() => {
        busy.current = false;
      });
  };

  const unread = failedRead("crew", error, crew !== null);
  const unreadLine = unread && (
    <p className="crew-error" data-testid="crew-read-error">
      {unread}
    </p>
  );
  if (!crew) {
    return (
      <div className="page-in inbox">
        <TitleRow title="Inbox" />
        {unreadLine}
      </div>
    );
  }
  const groups = inboxGroups(crew);
  const empty = groups.decisions.length === 0 && groups.held.length === 0 && groups.reconcile.length === 0;
  const list = (items: CrewDecision[], held: boolean) => (
    <ul className="ui-inbox inbox-list">
      {items.map((d) => {
          const open = box && box.task === d.task_id && box.key === d.key ? box : null;
          return (
            <Item
              key={itemId(d)}
              d={d}
              held={held}
              byNote={crew.answers_by_note}
              folders={folders}
              now={crew.now}
              box={open?.kind ?? null}
              text={open?.text ?? ""}
              onText={(text) => {
                setSaid(null);
                setBox((b) => (b ? { ...b, text } : b));
              }}
              onBox={(kind) => setBox(kind ? { task: d.task_id, key: d.key, kind, text: open?.text ?? "" } : null)}
              onAnswer={(kind, text) => answer(d, kind, text)}
              approveOff={approveOffFor(crew, d)}
              engine={crew.engine != null}
              allowlist={allowlist}
              escalateArmed={armedFor(armed, d.task_id, d.key, Date.now())}
              onDisarm={() => onDisarm(d.task_id, d.key)}
              problem={said && said.task === d.task_id && said.key === d.key ? said.line : null}
            />
          );
        })}
    </ul>
  );

  return (
    <div className="page-in inbox">
      <TitleRow title="Inbox" />
      {unreadLine}
      {crew.reader.state === "error" && crew.reader.last_error && (
        <p className="crew-error" data-testid="crew-error">
          Crew: {crew.reader.last_error} · showing the last reading
        </p>
      )}
      {empty ? (
        <EmptyState>Nothing waiting on you.</EmptyState>
      ) : (
        <>
          {groups.decisions.length > 0 && (
            <Section data-section="decisions">
              <SectionHeader title="Decisions" caption={fleetAsOf(crew.generated, crew.now) ?? undefined} source="the fleet snapshot's open decisions" />
              {list(groups.decisions, false)}
            </Section>
          )}
          {groups.held.length > 0 && (
            <Section data-section="held">
              <SectionHeader title="Held for you" />
              {list(groups.held, true)}
            </Section>
          )}
          {groups.reconcile.length > 0 && (
            <Section data-section="reconcile">
              <SectionHeader title="Reconcile" caption="information — nothing here is repaired" />
              <ul className="inbox-reconcile">
                {reconcileRows(groups.reconcile).map((r) => (
                  <li key={r.key}>
                    <Dot color="--stale" />
                    {r.line}
                  </li>
                ))}
              </ul>
            </Section>
          )}
        </>
      )}
    </div>
  );
}
