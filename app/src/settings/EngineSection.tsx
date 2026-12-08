import { useEffect, useRef, useState } from "react";
import { crewErrorCode, crewErrorOf, setDefaultModel, type EngineHeaderView } from "../api.ts";
import { checkRows } from "../crew/engineChecks.ts";
import { confirmSentence, defaultModelId, dialogKey, lastChangeLine, limitRows, modelFailure, modelRows, nextModelId, setModelNotice } from "../crew/engineSettings.ts";
import { tabTarget, type RequestMemo } from "../crew/newTask.ts";
import { Button, Card, Table, Tag } from "../ui/index.ts";
import { Block, Row } from "./Row.tsx";

// Settings → The engine, and Engine limits (PRD rules 3, 13, 17; DESIGN.md 1.15, slice 10; mockup settings-engine.html): the checks of each part, the
// model registry with its confirmation before the default changes, the last change, and the limits. Only while the Hermes engine is the engine.
// Every word is crew/engineChecks.ts's or crew/engineSettings.ts's. There is no install and no repair button, and a key or a sign-in shows only as
// set or not set: no value ever reaches this page.

const CHECK_COLUMNS = [
  { key: "part", label: "Part" },
  { key: "version", label: "Version" },
  { key: "state", label: "State" },
  { key: "why", label: "Why" },
];
const MODEL_COLUMNS = [
  { key: "model", label: "Model" },
  { key: "where", label: "Where" },
  { key: "state", label: "State" },
  { key: "action", label: "" },
];

/** The captain's own clock and zone, for the line that says when the default last changed. */
const dateWords = (ms: number) => new Date(ms).toLocaleString("en-GB", { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", hour12: false });

/** What Tab can land on in the dialog: its two buttons, in the order they are drawn. */
const STOPS = "button:not([disabled])";

export function EngineSection({ engine, active, onChanged }: { engine: EngineHeaderView; active: boolean; onChanged: () => void }) {
  const [asking, setAsking] = useState<string | null>(null);
  const [message, setMessage] = useState<{ text: string; error: boolean } | null>(null);
  /** The last try of a change, so a resend after a door failure keeps its request id (PRD rule 18). */
  const lastTry = useRef<{ memo: RequestMemo | null; last: "answered" | "door-failed" | null }>({ memo: null, last: null });
  const opener = useRef<HTMLElement | null>(null);

  const checks = checkRows(engine);
  const models = modelRows(engine);
  const current = defaultModelId(engine);
  const changed = lastChangeLine(engine.model_changed, dateWords);

  // The dialog belongs to the page: it closes when Settings goes out of view, and when the model it asks about stops being offered (the lab's next reading).
  useEffect(() => {
    if (!active) setAsking(null);
  }, [active]);
  const offered = asking !== null && models.some((m) => m.id === asking && m.canChange);
  useEffect(() => {
    if (asking !== null && !offered) setAsking(null);
  }, [asking, offered]);

  const close = () => {
    setAsking(null);
    const back = opener.current;
    opener.current = null;
    if (back?.isConnected) back.focus({ preventScroll: true });
  };

  return (
    <Block id="engine">
      <Card className="settings-section" data-section="engine">
        <Row id="engine.checks" wide>
          {checks.length === 0 ? (
            <p className="settings-help" data-testid="engine-checks-empty">
              The engine has reported no checks yet.
            </p>
          ) : (
            <Table
              className="engine-checks"
              data-testid="engine-checks"
              columns={CHECK_COLUMNS}
              rows={checks.map((c) => ({
                part: c.part,
                version: <span className="ui-mono">{c.version}</span>,
                state: c.state,
                why: (
                  <>
                    <span>{c.why}</span>
                    {c.help && (
                      <span className="engine-check-help" data-testid="engine-check-help">
                        {c.help}
                      </span>
                    )}
                  </>
                ),
              }))}
              rowKey={(_r, i) => checks[i]!.id}
              rowProps={(_r, i) => ({ "data-check": checks[i]!.id, "data-ok": checks[i]!.ok ? "true" : "false" })}
            />
          )}
          <p className="settings-help">A key or a sign-in is only ever shown as set or not set. Kinas installs and repairs nothing on the lab: a failing part says what to do there.</p>
        </Row>
        <Row id="engine.models" wide>
          {models.length === 0 ? (
            <p className="settings-help" data-testid="engine-models-empty">
              The lab's registry has published no models yet.
            </p>
          ) : (
            <Table
              className="engine-models"
              data-testid="engine-models"
              columns={MODEL_COLUMNS}
              rows={models.map((m) => ({
                model: <span className="ui-mono">{m.id}</span>,
                where: <Tag>{m.where}</Tag>,
                state: m.state,
                action: m.canChange ? (
                  <Button
                    kind="text"
                    data-testid="engine-model-change"
                    data-model={m.id}
                    aria-label={`Change the default local model to ${m.id}`}
                    onClick={(e) => {
                      opener.current = e.currentTarget;
                      setMessage(null);
                      setAsking(m.id);
                    }}
                  >
                    Change…
                  </Button>
                ) : null,
              }))}
              rowKey={(_r, i) => models[i]!.id}
              rowProps={(_r, i) => ({ "data-model": models[i]!.id, "data-default": models[i]!.isDefault ? "true" : "false", "data-available": models[i]!.available ? "true" : "false" })}
            />
          )}
          {changed && (
            <p className="settings-help" data-testid="engine-last-change">
              {changed}
            </p>
          )}
          {message && (
            <p className={message.error ? "problem" : "settings-message"} data-testid="engine-model-message" role="status">
              {message.text}
            </p>
          )}
        </Row>
      </Card>
      {asking !== null && offered && (
        <ModelDialog
          to={asking}
          from={current}
          lastTry={lastTry}
          onCancel={close}
          onDone={(text, error) => {
            setMessage({ text: error ? text : `${text}: ${asking}. The list follows the engine's next reading.`, error });
            close();
            onChanged();
          }}
        />
      )}
    </Block>
  );
}

/**
 * The default-model confirmation (keymap.md): the Sheet's card over the scrim, in the Settings page, with the sentence that names the consequence.
 * Enter confirms and Esc cancels; a held Enter and a second press while the request is on its way send nothing; a refusal keeps it open.
 */
export function ModelDialog({
  to,
  from,
  lastTry,
  onCancel,
  onDone,
}: {
  to: string;
  from: string | null;
  lastTry: { current: { memo: RequestMemo | null; last: "answered" | "door-failed" | null } };
  onCancel: () => void;
  onDone: (text: string, error: boolean) => void;
}) {
  const dialog = useRef<HTMLDivElement>(null);
  const alive = useRef(true);
  /** Set at once, before React re-renders: two presses in one tick are one send. */
  const inFlight = useRef(false);
  const [sending, setSending] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  // The keys come to the dialog itself, not to a button: the Enter that pressed Change… cannot also confirm.
  useEffect(() => {
    alive.current = true;
    dialog.current?.focus({ preventScroll: true });
    return () => {
      alive.current = false;
    };
  }, []);

  const confirm = async () => {
    if (inFlight.current) return;
    inFlight.current = true;
    const memo = nextModelId(lastTry.current.memo, to, lastTry.current.last);
    // Until the companion answers, the try is as good as a failed one: a resend of the same model keeps the id and the companion dedupes.
    lastTry.current = { memo, last: "door-failed" };
    setSending(true);
    setProblem(null);
    try {
      const notice = setModelNotice(await setDefaultModel(to, memo.id));
      lastTry.current = { memo, last: "answered" };
      if (notice.close) {
        if (alive.current) onDone(notice.text, notice.error);
      } else if (alive.current) setProblem(notice.problem);
    } catch (e) {
      lastTry.current = { memo, last: "door-failed" };
      if (alive.current) setProblem(modelFailure(crewErrorCode(e), crewErrorOf(e)));
    } finally {
      inFlight.current = false;
      if (alive.current) setSending(false);
    }
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    const key = dialogKey(e.nativeEvent, (document.activeElement as HTMLElement | null)?.dataset.role === "cancel" ? "cancel" : "other");
    if (key === null) return;
    // Nothing the dialog binds goes on to the page behind it (Esc would otherwise leave Settings).
    e.stopPropagation();
    if (key === "cancel") {
      e.preventDefault();
      onCancel();
    } else if (key === "confirm") {
      e.preventDefault();
      void confirm();
    } else {
      const stops = [...(dialog.current?.querySelectorAll<HTMLElement>(STOPS) ?? [])];
      const at = tabTarget(stops.length, stops.indexOf(document.activeElement as HTMLElement), key === "shift-tab");
      if (at >= 0) {
        e.preventDefault();
        stops[at]!.focus();
      }
    }
  };

  return (
    <div className="overlay" data-testid="engine-model-overlay" onMouseDown={onCancel}>
      <div
        ref={dialog}
        className="ui-card ui-sheet"
        role="dialog"
        aria-modal="true"
        aria-labelledby="engine-model-title"
        tabIndex={-1}
        data-testid="engine-model-confirm-dialog"
        data-model={to}
        onKeyDown={onKeyDown}
        onMouseDown={(e) => e.stopPropagation()}
      >
        <h2 className="ui-sheet-title" id="engine-model-title">
          Change the default local model?
        </h2>
        <p className="ui-sheet-quiet" data-testid="engine-model-sentence">
          {confirmSentence(to, from)}
        </p>
        <div className="ui-sheet-actions">
          <Button kind="text" hint="Esc" data-testid="engine-model-cancel" data-role="cancel" onClick={onCancel}>
            Cancel
          </Button>
          <Button kind="primary" hint="↵" data-testid="engine-model-confirm" disabled={sending} onClick={() => void confirm()}>
            {sending ? "Changing…" : "Change model"}
          </Button>
        </div>
        {problem && (
          <p className="ui-sheet-problem" data-testid="engine-model-problem" role="alert" tabIndex={0}>
            {problem}
          </p>
        )}
      </div>
    </div>
  );
}

/** Engine limits: read-only, each with its number and unit, or the word unknown. */
export function LimitsSection({ engine }: { engine: EngineHeaderView }) {
  return (
    <Block id="limits">
      <Card className="settings-section" data-section="limits">
        <Row id="limits.engine" wide>
          <dl className="engine-limits" data-testid="engine-limits">
            {limitRows(engine.limits).map((l) => (
              <div key={l.id} className="engine-limit" data-limit={l.id}>
                <dt>{l.label}</dt>
                <dd className="ui-mono">{l.value}</dd>
              </div>
            ))}
          </dl>
        </Row>
      </Card>
    </Block>
  );
}
