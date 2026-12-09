import { useCallback, useEffect, useRef, useState, type KeyboardEventHandler, type Ref } from "react";
import { backupStore, finishCutover, getCutoverStatus, recordFirstTask, recordRebootCheck, setEngine, type CutoverView } from "../api.ts";
import {
  archiveLine,
  candidateRows,
  changesTheEngine,
  conditionRows,
  dialogCall,
  dialogSentences,
  finishState,
  GROUP_TITLES,
  makeActions,
  makeConfirm,
  makePress,
  openers,
  NO_CANDIDATE,
  NOTE_BACKUP_SCOPE,
  NOTE_RESUMES,
  NOTE_STAYS_INSTALLED,
  NOTE_TRIAL,
  resumesCutOver,
  preflightRows,
  stageOf,
  stageWord,
  trialState,
  visibleNotice,
  type CutoverApi,
  type ConditionGroup,
  type DialogKind,
  type Outcome,
} from "../crew/cutover.ts";
import { dialogKey } from "../crew/engineSettings.ts";
import { tabTarget } from "../crew/newTask.ts";
import { Button, Card, Dot, Table } from "../ui/index.ts";
import { Block, Row } from "./Row.tsx";

// Settings → Cut-over (PRD §3.6; DESIGN.md 1.15, slice 11; build spec §26 D3; mockup settings-engine.html): the four conditions with a button for each
// that is not done, the switch with its reason while it is off, and after the switch the archive line, its counts and the way back. Every word and
// every decision is crew/cutover.ts's; this file draws them and holds the state of the card. Nothing here deletes anything: the Mac's commands
// refuse in a sentence, and the sentence is what is shown.

const COLUMNS = [
  { key: "table", label: "Table" },
  { key: "before", label: "Before", align: "right" as const },
  { key: "after", label: "After", align: "right" as const },
];

/** The captain's own clock and zone, for when a step was done. */
const dateWords = (ms: number) => new Date(ms).toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hour12: false });

/** The Mac's commands the card calls. */
export interface SectionApi extends CutoverApi {
  getCutoverStatus: () => Promise<CutoverView>;
}
const REAL: SectionApi = { getCutoverStatus, backupStore, recordFirstTask, recordRebootCheck, setEngine, finishCutover };

export type { DialogKind };

/** What the card is, from the Mac's view. `choosing`: the first-task chooser is open. `notice`: the refusal of the last press outside a dialog. */
export function CutoverCard({
  view,
  when,
  busy,
  choosing,
  notice,
  onBackup,
  onChoosing,
  onRecord,
  onReboot,
  onTrial,
  onFinish,
  onSwitchBack,
}: {
  view: CutoverView;
  when: (ms: number) => string;
  busy: boolean;
  choosing: boolean;
  notice: string | null;
  onBackup: () => void;
  onChoosing: (open: boolean) => void;
  onRecord: (taskId: string) => void;
  onReboot: () => void;
  onTrial: () => void;
  onFinish: () => void;
  onSwitchBack: () => void;
}) {
  const stage = stageOf(view);
  const trialBtn = trialState(view);
  const finishBtn = finishState(view);
  const rows = conditionRows(view, when);
  const candidates = candidateRows(view);
  const pre = preflightRows(view);
  const archive = archiveLine(view);
  const press: Record<string, { testid: string; run: () => void }> = {
    backup: { testid: "cutover-backup-button", run: onBackup },
    "first-task": { testid: "cutover-first-task-button", run: () => onChoosing(!choosing) },
    reboot: { testid: "cutover-reboot-button", run: onReboot },
  };
  const group = (g: ConditionGroup) =>
    !rows.some((r) => r.group === g) ? null : (
    <div className="cutover-group" data-group={g}>
      <h3 className="cutover-group-title">{GROUP_TITLES[g]}</h3>
      <ol className="cutover-steps" data-testid={`cutover-steps-${g}`}>
        {rows
          .filter((r) => r.group === g)
          .map((r) => (
            <li key={r.id} className="cutover-step" data-testid={r.testid} data-done={r.done ? "true" : "false"}>
              <div className="cutover-step-line">
                {r.done ? <Dot color="--ok" /> : <Dot color="--ink-3" kind="ring" />}
                <span className="cutover-step-label">{r.label}</span>
                {r.when && <span className="ui-ink2">· {r.when}</span>}
                {r.action && (
                  <Button
                    data-testid={press[r.id]!.testid}
                    disabled={busy || !r.enabled}
                    title={!r.enabled && r.note ? r.note : undefined}
                    aria-expanded={r.id === "first-task" ? choosing : undefined}
                    onClick={press[r.id]!.run}
                  >
                    {r.action}
                  </Button>
                )}
              </div>
              {r.names.length > 0 && <p className="settings-help cutover-names">{r.names.join(", ")}</p>}
              {r.note && <p className="settings-help cutover-note">{r.note}</p>}
              {r.id === "first-task" && choosing && r.enabled && (
                <div className="cutover-chooser" data-testid="cutover-first-task-chooser">
                  {candidates.length === 0 ? (
                    <p className="settings-help" data-testid="cutover-first-task-none">
                      {NO_CANDIDATE}
                    </p>
                  ) : (
                    <ul className="cutover-choices">
                      {candidates.map((c) => (
                        <li key={c.id} className="cutover-choice" data-id={c.id}>
                          <span>{c.title}</span>
                          <span className="ui-ink2">{c.pr}</span>
                          <Button kind="text" data-testid="cutover-first-task-choice" data-id={c.id} disabled={busy} aria-label={`Record ${c.title} as the first real task`} onClick={() => onRecord(c.id)}>
                            Record
                          </Button>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              )}
            </li>
          ))}
      </ol>
    </div>
  );
  return (
    <Block id="cutover">
      <Card className="settings-section" data-section="cutover" data-testid="cutover-card" data-stage={stage}>
        <Row id="cutover.switch" wide>
          <p className="settings-help cutover-stage" data-testid="cutover-stage">
            {stageWord(view)}
          </p>
          {stage !== "cut-over" && (
            <>
              {group("trial")}
              {group("final")}
            </>
          )}
          {archive && (
            <div className="cutover-after">
              <p className="settings-help cutover-archive" data-testid="cutover-archive-line">
                {archive}
              </p>
              {pre.length > 0 && (
                <details className="cutover-counts" data-testid="cutover-preflight-disclosure">
                  <summary>Counts before and after</summary>
                  <Table
                    className="cutover-preflight"
                    data-testid="cutover-preflight"
                    columns={COLUMNS}
                    rows={pre.map((r) => ({ table: <span className="ui-mono">{r.table}</span>, before: r.before, after: r.after }))}
                    rowKey={(_r, i) => pre[i]!.table}
                    rowProps={(_r, i) => ({ "data-table": pre[i]!.table, "data-equal": pre[i]!.equal ? "true" : "false" })}
                  />
                </details>
              )}
            </div>
          )}
          <div className="cutover-actions">
            {stage === "firstmate" && (
              <>
                <Button kind="primary" data-testid="cutover-trial" disabled={busy || !trialBtn.enabled} title={trialBtn.reason ?? undefined} onClick={onTrial}>
                  Start the trial
                </Button>
                {trialBtn.reason && (
                  <span className="settings-help cutover-reason" data-testid="cutover-switch-reason">
                    {trialBtn.reason}
                  </span>
                )}
              </>
            )}
            {stage === "trial" && (
              <>
                <Button kind="primary" data-testid="cutover-finish" disabled={busy || !finishBtn.enabled} title={finishBtn.reason ?? undefined} onClick={onFinish}>
                  Make the cut-over final
                </Button>
                {finishBtn.reason && (
                  <span className="settings-help cutover-reason" data-testid="cutover-finish-reason">
                    {finishBtn.reason}
                  </span>
                )}
              </>
            )}
            {stage !== "firstmate" && (
              <Button data-testid="cutover-switch-back" disabled={busy || !view.can_switch_back} onClick={onSwitchBack}>
                Switch back to the first mate
              </Button>
            )}
          </div>
          {resumesCutOver(view) && (
            <p className="settings-help" data-testid="cutover-resumes">
              {NOTE_RESUMES}
            </p>
          )}
          {stage === "firstmate" && (
            <>
              <p className="settings-help">{NOTE_STAYS_INSTALLED}</p>
              <p className="settings-help">{NOTE_BACKUP_SCOPE}</p>
            </>
          )}
          {stage === "trial" && <p className="settings-help">{NOTE_TRIAL}</p>}
          {notice && (
            <p className="problem" data-testid="cutover-refusal" role="alert">
              {notice}
            </p>
          )}
        </Row>
      </Card>
    </Block>
  );
}

const TITLE: Record<DialogKind, string> = { trial: "Start the trial?", finish: "Make the cut-over final?", reboot: "Record the restart check?", "switch-back": "Switch back to the first mate?" };
const YES: Record<DialogKind, [string, string]> = { trial: ["Start trial", "Starting…"], finish: ["Make final", "Finishing…"], reboot: ["Record", "Recording…"], "switch-back": ["Switch back", "Switching…"] };

/** The dialog as drawn: the Sheet's card over the scrim (the model change's), with the sentence that names the consequence. */
export function CutoverDialogView({
  kind,
  view,
  problem,
  sending,
  onCancel,
  onConfirm,
  dialogRef,
  onKeyDown,
}: {
  kind: DialogKind;
  view: CutoverView;
  problem: string | null;
  sending: boolean;
  onCancel: () => void;
  onConfirm: () => void;
  dialogRef?: Ref<HTMLDivElement>;
  onKeyDown?: KeyboardEventHandler<HTMLDivElement>;
}) {
  const { main, open } = dialogSentences(kind, view);
  return (
    <div className="overlay" data-testid="cutover-overlay" onMouseDown={onCancel}>
      <div
        ref={dialogRef}
        className="ui-card ui-sheet"
        role="dialog"
        aria-modal="true"
        aria-labelledby="cutover-dialog-title"
        tabIndex={-1}
        data-testid="cutover-confirm"
        data-kind={kind}
        onKeyDown={onKeyDown}
        onMouseDown={(e) => e.stopPropagation()}
      >
        <h2 className="ui-sheet-title" id="cutover-dialog-title">
          {TITLE[kind]}
        </h2>
        <p className="ui-sheet-quiet" data-testid="cutover-confirm-sentence">
          {main}
        </p>
        {open && (
          <p className="ui-sheet-quiet" data-testid="cutover-confirm-open">
            {open}
          </p>
        )}
        <div className="ui-sheet-actions">
          <Button kind="text" hint="Esc" data-testid="cutover-confirm-cancel" data-role="cancel" onClick={onCancel}>
            Cancel
          </Button>
          <Button kind="primary" hint="↵" data-testid="cutover-confirm-yes" disabled={sending} onClick={onConfirm}>
            {sending ? YES[kind][1] : YES[kind][0]}
          </Button>
        </div>
        {problem && (
          <p className="ui-sheet-problem" data-testid="cutover-refusal" role="alert" tabIndex={0}>
            {problem}
          </p>
        )}
      </div>
    </div>
  );
}

const STOPS = "button:not([disabled])";

/**
 * The confirmation with its keys (keymap.md, the default-model dialog's rules): Enter confirms unless it is a repeat or Cancel has the focus, Esc
 * cancels, Tab stays inside, and a second press while the call is on its way sends nothing. A refusal keeps it open and says its sentence.
 */
export function CutoverDialog({ kind, view, onCancel, onConfirm, onDone }: { kind: DialogKind; view: CutoverView; onCancel: () => void; onConfirm: () => Promise<Outcome>; onDone: () => void }) {
  const dialog = useRef<HTMLDivElement>(null);
  const alive = useRef(true);
  const latest = useRef({ onConfirm, onDone });
  latest.current = { onConfirm, onDone };
  const [sending, setSending] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  /** One function for the life of the dialog, so its one-at-a-time gate survives a render. */
  const confirmRef = useRef<(() => Promise<void>) | null>(null);
  confirmRef.current ??= makeConfirm({ call: () => latest.current.onConfirm(), sending: setSending, problem: setProblem, done: () => latest.current.onDone(), alive: () => alive.current });
  const confirm = () => confirmRef.current!();

  // The keys come to the dialog itself, not to a button: the Enter that pressed the opener cannot also confirm.
  useEffect(() => {
    alive.current = true;
    dialog.current?.focus({ preventScroll: true });
    return () => {
      alive.current = false;
    };
  }, []);

  const onKeyDown: KeyboardEventHandler<HTMLDivElement> = (e) => {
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

  return <CutoverDialogView kind={kind} view={view} problem={problem} sending={sending} onCancel={onCancel} onConfirm={() => void confirm()} dialogRef={dialog} onKeyDown={onKeyDown} />;
}

/**
 * The card in Settings, with its state: it reads the Mac's view when Settings comes into view and after every press, never on a timer. `onChanged` is
 * asked after a switch, either way, so the pages read the engine that is now the engine.
 */
export function CutoverSection({ active, onChanged, api = REAL }: { active: boolean; onChanged: () => void; api?: SectionApi }) {
  const [view, setView] = useState<CutoverView | null>(null);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [choosing, setChoosing] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [asking, setAsking] = useState<DialogKind | null>(null);
  const opener = useRef<HTMLElement | null>(null);
  const alive = useRef(true);
  const seq = useRef(0);
  const actions = useRef(makeActions(api));
  actions.current = makeActions(api);
  const latestLoad = useRef<() => Promise<void>>(async () => {});

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  /** Ask the Mac again; the newest answer wins. */
  const load = useCallback(async () => {
    const mine = ++seq.current;
    try {
      const next = await api.getCutoverStatus();
      if (alive.current && mine === seq.current) {
        setView(next);
        setFailed(false);
      }
    } catch {
      if (alive.current && mine === seq.current) setFailed(true);
    }
  }, [api]);

  latestLoad.current = load;
  useEffect(() => {
    if (active) void load();
    else {
      setAsking(null);
      setChoosing(false);
      setNotice(null);
    }
  }, [active, load]);

  // A dialog belongs to the state it asked about: if the engine changes under it, it closes.
  const stage = view ? stageOf(view) : null;
  useEffect(() => setAsking(null), [stage]);

  const close = () => {
    setAsking(null);
    const back = opener.current;
    opener.current = null;
    if (back?.isConnected) back.focus({ preventScroll: true });
  };

  /** A press outside a dialog: its refusal is the line under the card. One function for the life of the card, so its gate survives a render. */
  const pressRef = useRef<ReturnType<typeof makePress> | null>(null);
  pressRef.current ??= makePress({ sending: setBusy, notice: setNotice, chooser: setChoosing, reload: () => latestLoad.current(), alive: () => alive.current });
  const press = (call: () => Promise<Outcome>) => void pressRef.current!(call);

  const ask = (kind: DialogKind) => (e?: HTMLElement | null) => {
    opener.current = e ?? null;
    setNotice(null);
    setAsking(kind);
  };

  if (view === null) {
    return (
      <Block id="cutover">
        <Card className="settings-section" data-section="cutover" data-testid="cutover-card" data-engine="unknown">
          <p className="settings-help" data-testid="cutover-unavailable">
            {failed ? "The cut-over status could not be read from the Mac's store." : "Reading the cut-over status…"}
          </p>
        </Card>
      </Block>
    );
  }

  const onAsk = (kind: DialogKind) => () => ask(kind)(document.activeElement as HTMLElement | null);
  return (
    <>
      <CutoverCard
        view={view}
        when={dateWords}
        busy={busy}
        choosing={choosing}
        notice={visibleNotice(asking, notice)}
        onBackup={() => press(() => actions.current.backup())}
        onChoosing={(open) => {
          setNotice(null);
          setChoosing(open);
        }}
        onRecord={(id) => press(() => actions.current.firstTask(id))}
        {...openers(onAsk)}
      />
      {asking !== null && (
        <CutoverDialog
          kind={asking}
          view={view}
          onCancel={close}
          onConfirm={() => dialogCall(actions.current, asking)()}
          onDone={() => {
            const kind = asking;
            close();
            void load();
            if (changesTheEngine(kind)) onChanged();
          }}
        />
      )}
    </>
  );
}
