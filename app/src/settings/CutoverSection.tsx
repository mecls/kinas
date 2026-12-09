import { useCallback, useEffect, useRef, useState, type KeyboardEventHandler, type Ref } from "react";
import { backupStore, finishCutover, getCutoverStatus, recordFirstTask, recordRebootCheck, saveEngineAddress, setEngine, type CutoverView } from "../api.ts";
import {
  ADDRESS_LOCKED,
  makeWatcher,
  needsPolling,
  afterAddressSaved,
  addressLine,
  archiveLine,
  canChangeAddress,
  submitAddress,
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
import { Button, Card, Dot, Input, Table } from "../ui/index.ts";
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
const REAL: SectionApi = { getCutoverStatus, backupStore, recordFirstTask, recordRebootCheck, setEngine, finishCutover, saveEngineAddress };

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
  saveAddress = async () => ({ ok: false, text: "" }),
  onAddressSaved = () => {},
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
  /** Save the engine's address: the Mac's answer as a success or its sentence. */
  saveAddress?: (target: string, label: string) => Promise<Outcome>;
  /** The address was saved: the Mac's view is read again. */
  onAddressSaved?: () => void;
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
  /** A row has a body (the meta and what hangs under the label) only when something is to be said; an empty one would add a gap. */
  const hasBody = (r: (typeof rows)[number]) => r.when !== null || r.id === "address" || r.names.length > 0 || r.note !== null || (r.id === "first-task" && choosing && r.enabled);
  const group = (g: ConditionGroup) =>
    !rows.some((r) => r.group === g) ? null : (
    <div className="cutover-group" data-group={g}>
      <h3 className="cutover-group-title">{GROUP_TITLES[g]}</h3>
      <ol className="cutover-steps" role="list" data-testid={`cutover-steps-${g}`}>
        {rows
          .filter((r) => r.group === g)
          .map((r, n) => (
            <li key={r.id} className="cutover-step" data-testid={r.testid} data-done={r.done ? "true" : "false"} data-n={n + 1}>
              <div className="cutover-step-line">
                <span className="cutover-step-n ui-ink2" aria-hidden="true">
                  {n + 1}
                </span>
                {r.done ? <Dot color="--ok" /> : <Dot color="--ink-3" kind="ring" />}
                <span className="cutover-step-label">{r.label}</span>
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
              {hasBody(r) && (
                <div className="cutover-step-body">
                  {r.when && (
                    <p className="settings-help cutover-step-meta" data-testid="cutover-step-meta">
                      {r.when}
                    </p>
                  )}
                {r.id === "address" && <AddressField view={view} busy={busy} save={saveAddress} onSaved={onAddressSaved} />}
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

/**
 * The engine's address, under its condition (DESIGN.md 1.15, slice 11): saved, it is the label, the target and a Change… that is off outside the first
 * stage; not saved, or changing, two inputs and Save. The Mac validates: its sentence is shown under the inputs and nothing is cleared. Enter saves.
 */
export function AddressField({ view, busy, save, onSaved }: { view: CutoverView; busy: boolean; save: (target: string, label: string) => Promise<Outcome>; onSaved: () => void }) {
  const saved = addressLine(view);
  const [editing, setEditing] = useState(false);
  const [target, setTarget] = useState("");
  const [label, setLabel] = useState("");
  const [sending, setSending] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const alive = useRef(true);
  const latest = useRef({ target, label, save, onSaved });
  latest.current = { target, label, save, onSaved };
  const send = useRef<(() => Promise<void>) | null>(null);
  send.current ??= makeConfirm({
    call: () => {
      const draft = submitAddress(latest.current.target, latest.current.label);
      return draft ? latest.current.save(draft.target, draft.label) : Promise.resolve<Outcome>({ ok: false, text: "Fill in both the address and the label." });
    },
    sending: setSending,
    problem: setProblem,
    done: () => afterAddressSaved({ close: () => setEditing(false), reload: () => latest.current.onSaved() }),
    alive: () => alive.current,
  });
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  return (
    <AddressFieldView
      view={view}
      busy={busy}
      editing={editing}
      target={target}
      label={label}
      sending={sending}
      problem={problem}
      onTarget={setTarget}
      onLabel={setLabel}
      onSave={() => void send.current!()}
      onChange={() => {
        setTarget(view.engine_address?.target ?? "");
        setLabel(view.engine_address?.label ?? "");
        setProblem(null);
        setEditing(true);
      }}
      onCancel={() => {
        setEditing(false);
        setProblem(null);
      }}
    />
  );
}

/** The address field as drawn, from its state: what the stateful field holds is passed in, so a test can set any of it. */
export function AddressFieldView({
  view,
  busy,
  editing,
  target,
  label,
  sending,
  problem,
  onTarget,
  onLabel,
  onSave,
  onChange,
  onCancel,
}: {
  view: CutoverView;
  busy: boolean;
  editing: boolean;
  target: string;
  label: string;
  sending: boolean;
  problem: string | null;
  onTarget: (v: string) => void;
  onLabel: (v: string) => void;
  onSave: () => void;
  onChange: () => void;
  onCancel: () => void;
}) {
  const saved = addressLine(view);
  const change = canChangeAddress(view);
  if (saved !== null && !editing) {
    return (
      <div className="cutover-address" data-testid="cutover-address" data-saved="true">
        <span className="cutover-address-label">{saved.label}</span>
        <span className="ui-ink2 ui-mono" data-testid="cutover-address-saved-target">
          {saved.target}
        </span>
        <Button kind="text" data-testid="cutover-address-change" disabled={busy || !change} onClick={onChange}>
          Change…
        </Button>
        {!change && (
          <p className="settings-help cutover-address-locked" data-testid="cutover-address-locked">
            {ADDRESS_LOCKED}
          </p>
        )}
      </div>
    );
  }
  const ready = submitAddress(target, label) !== null;
  return (
    <form
      className="cutover-address"
      data-testid="cutover-address"
      data-saved="false"
      onSubmit={(e) => {
        e.preventDefault();
        if (ready && !busy && !sending) onSave();
      }}
    >
      <Input aria-label="Engine's address" placeholder="user@host or ssh alias" spellCheck={false} autoCapitalize="none" autoCorrect="off" value={target} data-testid="cutover-address-target" onChange={(e) => onTarget(e.currentTarget.value)} />
      <Input aria-label="Label" placeholder="lowercase letters, digits, dashes" spellCheck={false} autoCapitalize="none" autoCorrect="off" value={label} data-testid="cutover-address-label" onChange={(e) => onLabel(e.currentTarget.value)} />
      <Button type="submit" data-testid="cutover-address-save" disabled={busy || sending || !ready}>
        {sending ? "Saving…" : "Save"}
      </Button>
      {saved !== null && (
        <Button kind="text" data-testid="cutover-address-cancel" onClick={onCancel}>
          Cancel
        </Button>
      )}
      {problem && (
        <p className="problem cutover-address-problem" data-testid="cutover-address-problem" role="alert">
          {problem}
        </p>
      )}
    </form>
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
export function CutoverDialog({ kind, view, onCancel, onConfirm, onDone, onSending = () => {} }: { kind: DialogKind; view: CutoverView; onCancel: () => void; onConfirm: () => Promise<Outcome>; onDone: () => void; onSending?: (on: boolean) => void }) {
  const dialog = useRef<HTMLDivElement>(null);
  const alive = useRef(true);
  const latest = useRef({ onConfirm, onDone, onSending });
  latest.current = { onConfirm, onDone, onSending };
  const [sending, setSending] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  /** One function for the life of the dialog, so its one-at-a-time gate survives a render. */
  const confirmRef = useRef<(() => Promise<void>) | null>(null);
  confirmRef.current ??= makeConfirm({ call: () => latest.current.onConfirm(), sending: (on) => {
      latest.current.onSending(on);
      setSending(on);
    },
    problem: setProblem,
    done: () => latest.current.onDone(), alive: () => alive.current });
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
 * The card in Settings, with its state: it reads the Mac's view when Settings comes into view, after every press, when the first-task chooser opens (its list
 * goes stale), and every ten seconds while the page is open and something on it can change (the engine's reading, a task that merges). A beat never
 * lands while a press, a dialog or the address is sending, and never overlaps a load. `onChanged` is asked after a switch, either way, so the pages read
 * the engine that is now the engine.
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
  /** What is on its way to the Mac from this card, so a beat of the poll waits: a press, a dialog's confirm, the address. */
  const watcher = useRef<ReturnType<typeof makeWatcher> | null>(null);
  watcher.current ??= makeWatcher({ load: () => latestLoad.current() });
  const polling = needsPolling(view, active);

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

  // A dialog that closes (or unmounts mid-send) is no longer sending.
  useEffect(() => {
    if (asking === null) watcher.current!.setDialog(false);
  }, [asking]);

  // The beat: while the page is open and something can change, ask again every ten seconds; stopped when the page goes away or the card unmounts.
  useEffect(() => {
    watcher.current!.poll(polling);
  }, [polling]);
  useEffect(() => () => watcher.current!.stop(), []);

  const close = () => {
    setAsking(null);
    const back = opener.current;
    opener.current = null;
    if (back?.isConnected) back.focus({ preventScroll: true });
  };

  /** A press outside a dialog: its refusal is the line under the card. One function for the life of the card, so its gate survives a render. */
  const pressRef = useRef<ReturnType<typeof makePress> | null>(null);
  pressRef.current ??= makePress({
    sending: (on) => {
      watcher.current!.setPress(on);
      setBusy(on);
    }, notice: setNotice, chooser: setChoosing, reload: () => latestLoad.current(), alive: () => alive.current });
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
          if (!open) setChoosing(false);
          else void watcher.current!.open(setChoosing, () => alive.current);
        }}
        onRecord={(id) => press(() => actions.current.firstTask(id))}
        {...openers(onAsk)}
        saveAddress={(t, l) => watcher.current!.address(() => actions.current.saveAddress(t, l))}
        onAddressSaved={() => void load()}
      />
      {asking !== null && (
        <CutoverDialog
          kind={asking}
          view={view}
          onCancel={close}
          onSending={(on) => watcher.current!.setDialog(on)}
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
