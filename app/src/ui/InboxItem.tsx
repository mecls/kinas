import { useEffect, useRef, type HTMLAttributes, type KeyboardEvent, type ReactNode } from "react";
import { Button } from "./Button.tsx";
import { Chip, type Category } from "./Dot.tsx";
import { ARMED_LABEL } from "../crew/armEscalate.ts";
import "./InboxItem.css";

// DESIGN.md §4 Inbox item: the question, then what its source carries — a quiet context line (1.4: the crew's task,
// key and age), the recommendation — and three actions, Approve (primary), Answer, Deny (text), with their keys A, R
// and D drawn beside them (keymap.md: they act while the item has focus, which its caller wires). 1.7: Answer and Deny
// open a text box whose button is Copy and go, with one quiet hint line; after a copy the item says so in one quiet
// line and keeps its actions. The box owns its keys: Enter copies, ⇧Enter is a new line, Esc closes. 1.14 (slice 6.2):
// with the agents on a Linux machine the answer goes as a note, so the box's button is Send, and an answered item says
// so in one quiet line, with the first mate's reply on its own line under it, and its three actions are gone (a second
// click could only be refused as Already answered) until Firstmate closes the item.

export const ANSWER_HINT = "Goes on the clipboard for the first mate's pane · Enter copies, ⇧Enter a new line, Esc closes";
export const SEND_HINT = "Goes to the first mate · Enter sends, ⇧Enter a new line, Esc closes";
/** The Hermes engine (DESIGN.md 1.15): the answer goes to the worker that asked. */
export const WORKER_SEND_HINT = "Goes to the worker · Enter sends, ⇧Enter a new line, Esc closes";
/** Deny on a ready item (slice 9): the note goes back to the worker as a correction, and is counted. */
export const CORRECTION_HINT = "Goes back to the worker as a correction · Enter sends, ⇧Enter a new line, Esc closes";

/**
 * Which actions an item offers; the first mate's three unless its caller says otherwise (the Hermes engine's items, DESIGN.md 1.15). Retry and
 * Escalate are the engine's, for a held item (slice 9); left out they are not offered.
 */
export interface Offer {
  approve: boolean;
  answer: boolean;
  deny: boolean;
  retry?: boolean;
  escalate?: boolean;
}
const ALL: Offer = { approve: true, answer: true, deny: true };

export function InboxItem({
  cat,
  question,
  context,
  recommendation,
  approveLabel = "Approve",
  approveHint,
  keys = false,
  state = "open",
  answer = "",
  copyDisabled = false,
  copied,
  byNote = false,
  answered,
  reply,
  compact = false,
  extra,
  approveOff,
  offer = ALL,
  toWorker = false,
  boxLabel = "Your answer",
  boxHint,
  problem,
  actionProblem,
  escalateArmed = false,
  onAnswerChange,
  onApprove,
  onAnswer,
  onDeny,
  onRetry,
  onEscalate,
  onCopy,
  onCancel,
  className,
  ...rest
}: {
  cat?: Category;
  question: ReactNode;
  /** One quiet line under the question: the crew's `<title> · <key> · <age>`. */
  context?: ReactNode;
  recommendation?: ReactNode;
  approveLabel?: string;
  /** The key drawn on Approve alone (the plan story); `keys` draws A, R and D on all three. */
  approveHint?: string;
  keys?: boolean;
  /** `answering`: the text box is open in place of the actions. */
  state?: "open" | "answering";
  answer?: string;
  copyDisabled?: boolean;
  /** `Copied 15:02 — paste it into the first mate's pane`, under the item. */
  copied?: string;
  /** The answer goes as a note in the first mate's inbox (a Linux machine): the box's button is Send. */
  byNote?: boolean;
  /** `Answered from the Mac at 14:05 · read by the first mate at 14:06`, under the item; the actions are gone while it shows. */
  answered?: string;
  /** The first mate's reply, on its own line under `answered`. */
  reply?: string;
  compact?: boolean;
  /** One more action, before Deny (1.12: Open the PR on a held item): a text button with no key, click and Tab only. */
  extra?: { label: string; onClick: () => void };
  /** Why Approve cannot be pressed yet (the Hermes engine: tests not run, a failed check, no proven sandbox): the button is off and the reason is said under the item. */
  approveOff?: string | null;
  /** The actions offered; one not offered is not drawn (a held item on the Hermes engine offers none, a ready item Approve alone). */
  offer?: Offer;
  /** The answer goes to a worker on the Hermes engine: the box's button is Send, and its hint says where it goes. */
  toWorker?: boolean;
  /** What the open box is called to a screen reader: "Your answer", or "Your note" for a Deny's correction. */
  boxLabel?: string;
  /** The hint under the open box, when it is not the default for where the words go. */
  boxHint?: string;
  /** The one line that says why the last try did not go: a refusal's own sentence, or a door that could not be reached. Under the open box. */
  problem?: string | null;
  /** The same, for a Retry or an Escalate that was refused: under the item, since no box is open. */
  actionProblem?: string | null;
  /** Escalate was pressed once and waits for the second (crew/armEscalate.ts): the button says what the next press does. */
  escalateArmed?: boolean;
  onAnswerChange?: (text: string) => void;
  onApprove: () => void;
  onAnswer: () => void;
  onDeny: () => void;
  /** A held item on the Hermes engine: try the card again; send it to a cloud model. Neither takes words. */
  onRetry?: () => void;
  onEscalate?: () => void;
  onCopy?: () => void;
  onCancel?: () => void;
} & Omit<HTMLAttributes<HTMLDivElement>, "onCopy">) {
  const box = useRef<HTMLTextAreaElement>(null);
  const answering = state === "answering";
  // The box takes the keys the moment it opens.
  useEffect(() => {
    if (answering) box.current?.focus({ preventScroll: true });
  }, [answering]);

  const onBoxKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    // Every key typed here is the answer's (A, R and D are letters in the box); none reaches the item's own keys.
    e.stopPropagation();
    if (e.key === "Enter" && !e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey) {
      e.preventDefault();
      if (!copyDisabled) onCopy?.();
    } else if (e.key === "Escape") {
      e.preventDefault();
      onCancel?.();
    }
  };

  return (
    <div
      className={className ? `ui-inbox-item ${className}` : "ui-inbox-item"}
      data-state={state}
      data-compact={compact ? "true" : undefined}
      {...rest}
    >
      <div className="ui-inbox-main">
        <div className="ui-inbox-question">
          {cat !== undefined && <Chip cat={cat} />}
          <span>{question}</span>
        </div>
        {context && <p className="ui-inbox-rec ui-inbox-context">{context}</p>}
        {recommendation && <p className="ui-inbox-rec">{recommendation}</p>}
        {answering && (
          <div className="ui-inbox-answer">
            <textarea
              ref={box}
              className="inbox-answer"
              aria-label={boxLabel}
              data-testid="inbox-box-text"
              value={answer}
              onChange={(e) => onAnswerChange?.(e.target.value)}
              onKeyDown={onBoxKey}
            />
            <div className="ui-inbox-answer-row">
              <span className="ui-inbox-hint" data-testid="inbox-box-hint">
                {boxHint ?? (toWorker ? WORKER_SEND_HINT : byNote ? SEND_HINT : ANSWER_HINT)}
              </span>
              <Button kind="primary" data-testid="inbox-box-send" disabled={copyDisabled} onClick={() => onCopy?.()}>
                {byNote || toWorker ? "Send" : "Copy and go"}
              </Button>
            </div>
            {problem && (
              <p className="ui-inbox-rec ui-inbox-problem" data-testid="inbox-answer-error" role="alert">
                {problem}
              </p>
            )}
          </div>
        )}
        {copied && <p className="ui-inbox-rec inbox-copied">{copied}</p>}
        {answered && <p className="ui-inbox-rec inbox-answered">{answered}</p>}
        {reply && <p className="ui-inbox-rec inbox-reply">{reply}</p>}
        {actionProblem && !answering && (
          <p className="ui-inbox-rec ui-inbox-problem" data-testid="inbox-action-error" role="alert">
            {actionProblem}
          </p>
        )}
        {approveOff && offer.approve && !answering && !answered && (
          <p className="ui-inbox-rec inbox-approve-off" data-testid="inbox-approve-off">
            Approve is off: {approveOff}
          </p>
        )}
      </div>
      {!answering && !answered && (offer.approve || offer.answer || offer.deny || offer.retry || offer.escalate || extra) && (
        <div className="ui-inbox-acts">
          {extra && (
            <Button kind="text" className="ui-inbox-extra" onClick={extra.onClick}>
              {extra.label}
            </Button>
          )}
          {offer.deny && (
            <Button kind="text" hint={keys ? "D" : undefined} data-testid="inbox-deny" onClick={onDeny}>
              Deny
            </Button>
          )}
          {offer.escalate && (
            <Button kind="text" hint={keys ? "E" : undefined} data-testid="inbox-escalate" data-armed={escalateArmed ? "true" : "false"} onClick={() => onEscalate?.()}>
              {escalateArmed ? ARMED_LABEL : "Escalate"}
            </Button>
          )}
          {offer.retry && (
            <Button hint={keys ? "R" : undefined} data-testid="inbox-retry" onClick={() => onRetry?.()}>
              Retry
            </Button>
          )}
          {offer.answer && (
            <Button hint={keys ? "R" : undefined} data-testid="inbox-answer" onClick={onAnswer}>
              Answer
            </Button>
          )}
          {offer.approve && (
            <Button kind="primary" hint={keys ? "A" : approveHint} data-testid="inbox-approve" disabled={Boolean(approveOff)} onClick={onApprove}>
              {approveLabel}
            </Button>
          )}
        </div>
      )}
    </div>
  );
}

export function Inbox({ children }: { children: ReactNode }) {
  return <div className="ui-inbox">{children}</div>;
}
