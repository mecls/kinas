# Kinas keymap

Every key binding in Kinas, on every surface. A binding is added here **before** the code that
registers it (PRD rule 5). A binding in code that is not listed here is a bug.

## Global (system-wide)

| Chord | Action | Notes |
|---|---|---|
| ⌘⇧Space | Bring Kinas forward and open the palette | Configurable in Settings. Must always contain ⌘ (R30): ⌘ chords never produce terminal input, so the pane contract holds while it is registered. Never ⌘K, never an in-window shortcut or a macOS menu chord. If registration fails, Settings shows "hotkey unavailable" and no other chord is registered. |

## In the Kinas window

| Chord | Action |
|---|---|
| ⌘K | Open the command palette |
| ⌘1 | Go to the Home page (Usage until 2026-09-22, see below) |
| ⌘2 | Go to the Work page |
| ⌘3 | Go to the Crew page (since 2026-09-24, the first mate) |
| ⌘4 | Go to the Usage page |
| ⌘5 | Go to the Inbox page (since 2026-09-25, the first mate) |
| ⌘6 | Go to the Factory page (2026-11-17, the factory in the cloud; lands with its slice 12) |
| ⌘N | Open the New task sheet over the current page (2026-12-06, the crew becomes Hermes and Pi; landed 2026-12-07, slice 7) |
| ⌘S | Hide or show the sidebar (remembered across launches) |
| ⌘, | Open the Settings page (also the gear at the foot of the sidebar) |
| ⌘W | Hide the window (the app, readers and terminal keep running) |
| ⌘H | Hide Kinas (macOS standard) |
| ⌘M | Minimise the window (macOS standard) |
| ⌘Q | Quit Kinas (the terminal child gets SIGHUP, then SIGKILL after 2 s) |

⌘K, ⌘1, ⌘2, ⌘4, ⌘S and ⌘, are defaults: Settings → Keyboard shortcuts rebinds them, and the terminal pane follows.
A shortcut must include ⌘ (so it never takes a key from the terminal), cannot be a macOS menu chord (⌘C ⌘V ⌘X ⌘A
⌘Z ⌘⇧Z ⌘W ⌘H ⌘M ⌘Q) or the global hotkey, and cannot repeat another shortcut. Wherever this file names one of
the six, it means the chord bound to it now.

Amended 2026-09-22 (design system): Home is the first page and takes ⌘1; Usage moves to ⌘4. A chord saved in
Settings before that day that now equals another action's default (a saved ⌘1 for Usage, with nothing saved for
Home) is dropped when read, so the two actions never share a chord; a pair the captain bound on purpose is kept.
The sidebar's other entries — Crew, Inbox, Reader — are click-only and have no palette command (Reader is a panel,
not a page; Crew and Inbox took ⌘3 and ⌘5 with the first mate, below). The theme and the accent in Settings → Appearance have no key.
Amended 2026-09-23 (folder views): the Reader row is gone; see Sidebar.
Amended 2026-09-23 (the first mate, Gate 1, `tasks/first-mate/prd.md`; landed with its code — ⌘3 and Go to Crew on
2026-09-24, Go to the first mate on 2026-09-24, ⌘5 and Go to Inbox on 2026-09-25): ⌘3 goes to
the Crew page and ⌘5 to the Inbox page. Both are defaults Settings can rebind, so the defaults are eight — ⌘K, ⌘1,
⌘2, ⌘3, ⌘4, ⌘5, ⌘S and ⌘, — and the rules above hold for all eight. Crew and Inbox are no longer click-only. The
palette gains three commands: Go to Crew, Go to Inbox, and Go to the first mate (the same as the Crew page's First
mate button). ⌘5 sits after ⌘4 so Usage keeps the chord it took on 2026-09-22.
Amended 2026-09-24 (the reader's layout, Part 3, `tasks/reader-layout/prd.md`): Kinas draws the window's title bar,
and its three buttons are click-only. The **sidebar button** is ⌘S by click: it does exactly what the chord bound to
Hide or show the sidebar does, remembered the same way, and its tooltip names that chord; ⌘S itself is unchanged.
**←** and **→** walk the places visited, pages and files alike, and have no chord, deliberately: if one starts being
missed, this file is where it is added. A click on any of the three moves no keyboard focus, so the terminal keeps
the keys; ← or → onto the Work page gives the terminal the keys as ⌘2 does. No `keydown` handler comes with them.
The rest of the bar moves the window when dragged and zooms it when double-clicked, as macOS's own title bar did.
Amended 2026-09-24 (the first mate, slice 1): ⌘3 and Go to Crew landed — Go to Crew follows Go to Work in the palette.
Until the Inbox's slice the defaults are seven, ⌘5 is still the terminal's, and Go to Inbox is not in the palette.
Amended 2026-09-24 (slice 3): Go to the first mate follows Go to Crew — the launcher, then the Work page with the
terminal holding the keys, as the Crew page's First mate.
Amended 2026-09-25 (slice 5): ⌘5 and Go to Inbox landed — Go to Inbox follows Go to Crew in the palette and in
Settings' list; the defaults are the eight above, and ⌘5 is no longer the terminal's.

Amended 2026-11-17 (the factory in the cloud, Gate 1, `tasks/cloud-factory/prd.md`; lands with its slice 12): ⌘6 goes
to the Factory page, a default Settings can rebind, so the defaults become nine — ⌘K, ⌘1 to ⌘6, ⌘S and ⌘, — and the
rules above hold for all nine. Go to Factory follows Go to Usage in the palette and in Settings' list. Until slice 12
lands, ⌘6 stays the terminal's. *Landed 2026-11-28 (slice 12):* ⌘6 goes to the Factory page (`go.factory`); the terminal no longer receives it.

Amended 2026-12-06 (the crew becomes Hermes and Pi, Gate 1, `tasks/hermes-pi-redirect/prd.md`; lands with its slice 7): ⌘N opens
the New task sheet from any page, a default Settings can rebind, so the defaults become ten — ⌘K, ⌘1 to ⌘6, ⌘N, ⌘S and ⌘, —
and the rules above hold for all ten. ⌘N is not a macOS menu chord in the list above and is not used by the terminal, which never
receives a ⌘ chord. With the first mate (Firstmate) as the engine the chord does nothing and its palette command is hidden:
a task is submitted to Hermes only. The palette gains one command, **New task**, which follows Go to Factory; it opens the same sheet.
The phone has no keys. *Landed 2026-12-07 (slice 7):* `new.task` is the action's name (Settings' list shows it after Go to Factory, as New task), the terminal pane raises it as an app action like ⌘K, and the Crew page's **New task** button, drawn only while the engine is Hermes, does what the chord does and shows the chord bound now; it is click-only otherwise.

### The New task sheet (since 2026-12-06)

| Key, in the sheet | Action |
|---|---|
| typing | The task's words, in the one text box (⇧Enter and Enter make new lines) |
| ⌘Enter | Send; refused with its reason in the sheet, the words kept, when the project is not eligible or the lab is unreachable |
| Esc | Close the sheet; the words are kept for the next time it opens until they are sent |
| Tab / ⇧Tab | Move between the project picker, the text box, Cancel, Send and, last, a refusal's line, wrapping inside the sheet; Send is skipped while it is off |

| Key, in the project picker's open menu | Action |
|---|---|
| ↑ / ↓, Home / End | Move between the projects on the cloud allow-list (the Menu's keys, as under Reader) |
| Enter, Space | Choose the project |
| Esc, Tab | Close the menu only; the sheet stays open and the words are kept |

Opening the sheet puts the keys in the text box. No key in the sheet reaches the terminal, and nothing is typed into any worker. While the
sheet is open the ⌘ chords of the window still work (⌘K, ⌘1 to ⌘6, ⌘S, ⌘,), and ⌘N does nothing; when the sheet closes, focus goes back where it
was, the terminal included. With no project on the cloud allow-list the picker is replaced by a line and ⌘Enter does nothing.

### The default-model confirmation (Settings → The engine; since 2026-12-08, slice 10)

| Key, in the dialog | Action |
|---|---|
| Enter | Confirm: change the default local model (with Cancel focused, Enter presses Cancel). Ignored while a request is on its way and while the key is held down (a repeat) |
| Esc | Cancel: close the dialog and change nothing |
| Tab / ⇧Tab | Move between Cancel and Change model, wrapping inside the dialog |

Change… on a model opens the dialog and puts the keys on the dialog itself, not on a button, and only a new press of Enter confirms, so the Enter that pressed Change… cannot also confirm; closing it gives the keys back to that Change… button. The dialog sits in the Settings
page and closes when the page goes out of view. A refusal keeps the dialog open with the companion's sentence; no key in the dialog reaches the terminal.

## Command palette

| Key | Action |
|---|---|
| typing | Filter commands by title |
| ↑ / ↓ | Move the selection |
| Enter | Run the selected command |
| Esc | Close the palette; focus returns to the element that had it, the terminal included |

Amended 2026-11-15 (the interface polish, `tasks/interface-polish/prd.md` rules 2, 9, 12–19, 23–25): **no chord is added
and none changes meaning.** The palette keeps exactly the four keys above; what it searches grows (files, folders,
tasks, inbox items, workspaces, settings and commands), and typing now filters all of them, not command titles only.
Its rows and the nav rows show the chord bound now as a `Kbd` — never a written-in default. The new controls are
click-only and reachable by Tab, in this order: the sidebar's **Search** row (after the wordmark, before Home; it
opens the palette as ⌘K does), and, after the page and the reader, the **status bar's** readings, crew counts and
VPS line. The readings open the **Usage popover**, which takes the keys only while open, as a Menu does: Esc closes it
and gives focus back to the readings. Settings' search field is the first Tab stop of the Settings page. None of them
takes a key from the terminal pane, which keeps every key without ⌘.

## Terminal pane (Work page), while it has focus

**Every keystroke without ⌘ goes to the PTY**, exactly as xterm.js encodes it, with one exception: ⌫ over a
selection at the prompt (below). No app handler may act on any other key or `preventDefault` it, and no webview
default (Tab focus traversal) may consume it. That explicitly includes:

- Tab, ⇧Tab
- ⌃Tab, ⌃⇧Tab (Herdr's pane-cycling bindings)
- Esc
- every ⌃-letter, including ⌃C ⌃D ⌃Z ⌃R
- arrows, with and without modifiers
- F1–F12
- ⌥ chords — **⌥ is not Meta** (`macOptionIsMeta: false`, matching Ghostty's default)

The only ⌘ chords the app handles in the pane:

| Chord | Action |
|---|---|
| ⌘K | Open the palette |
| ⌘C | Copy the selection, if there is one; otherwise nothing |
| ⌘V | Paste (bracketed when the running program enabled bracketed paste) |
| ⌘1 / ⌘2 / ⌘3 / ⌘4 / ⌘5 / ⌘6 | Switch pages (⌘3 since 2026-09-24; ⌘5 since 2026-09-25; ⌘6 with the factory's slice 12) |
| ⌘N | Open the New task sheet, while the engine is Hermes (since 2026-12-07); with Firstmate it does nothing |
| ⌘S | Hide or show the sidebar |
| ⌘, | Open Settings |
| ⌘W ⌘H ⌘M ⌘Q | Standard macOS meanings, as above |

A mouse selection is also copied when the button is released, and a program's OSC 52 write (how Herdr copies)
reaches the clipboard. Nothing in the pane can read the clipboard.

The one key the app takes without ⌘:

| Key | Action |
|---|---|
| ⌫ | With a selection on one row, the cursor's row, on the normal screen (so not inside Herdr, vim or lazygit): remove the selected text, by moving the cursor to its end and sending one ⌫ per character. Any other time, ⌫ goes to the PTY |

Amended 2026-09-23 (the first mate, Gate 1; landed 2026-09-25): when the focused Herdr pane is a crew worker's, the
line the captain types there is recorded as an order on its task when they press Enter. Recording takes no key: every
keystroke still goes to the PTY exactly as above, and the record is made beside it, never instead of it.

## Settings page

| Key | Action |
|---|---|
| Esc | Back to the page Settings was opened from |
| Change, then a chord with ⌘ | Bind that chord. Esc cancels; while recording, no shortcut runs |

## Reader (the panel on the right, beside whichever page is showing)

Amended 2026-09-18 (three-column shell): the reader left the Work page for a panel on the right of the whole
window, and `kinas open` no longer switches pages.

The reader adds no key bindings of its own. The **Rendered** / **Source** toggle that appears on a markdown or
an `.html` file is **click-only**, and deliberately so: a binding would have to be unique against the palette
and every ⌘ shortcut above, for a two-state control that lives in one header beside the mouse. **Copy**,
**Expand** and **Close** are click-only for the same reason. If one starts being missed, that is the moment to
add it — this file stays the gate. Amended 2026-09-23 (tree changes): the toggle's third button, **Changes**, shown
while the open file has a change mark, is click-only too, and a fold's "N unchanged lines" row unfolds by click.
Amended 2026-09-28 (crew marks, `tasks/crew-marks/prd.md`): the toggle's fourth button, **The crew's**, shown while
the open file has a crew mark, is click-only as well.

Amended 2026-09-23 (the reader's layout, `tasks/reader-layout/prd.md`): **Files** and **Contents**, now in the
header at every width, and the side column's **edge** (drag to resize, double-click for 220 px) are click-only too,
for the same reason. No `keydown` handler comes with them. The **tabs** above the header are click-only as well: a
click shows a tab, its × or a middle-click closes it, and a drag moves it. A tab takes no focus, so the terminal keeps
the keys while tabs are switched.

The header's **▾** menu is the one place the reader handles keys, and only while it is open: it takes focus when
it opens and gives it back when it closes, so that nothing typed at an open menu reaches the terminal.

| Key, in the open ▾ menu | Action |
|---|---|
| ↑ / ↓ | Move to the previous or next item, wrapping, skipping items that cannot be used |
| Home / End | First or last usable item |
| Enter, Space | Run the item |
| Esc, Tab | Close the menu; focus goes back where it was |
| The ⌘ shortcuts above | Unchanged |

| Key | Action |
|---|---|
| Space, ↑ / ↓, Page Up / Page Down, Home / End | Scroll the document: the webview's own keys, only while the reader has focus (after a click inside it) |
| The ⌘ shortcuts above | Unchanged while the reader has focus |

Opening a file (`kinas open`, a link, the file tree), a live reload and the confirmation card for a file outside
the projects root never move keyboard focus. If the terminal had it, it keeps it, so Enter goes to the PTY and can
never accept the card; Open and Dismiss take a click. Closing the reader with × gives the terminal focus while the
Work page is showing; on any other page the terminal is hidden, and focus is left where it was.

## Sidebar (the navigation, Pinned, Files, Client folders)

Added 2026-09-21 (sidebar folders). The sidebar adds no key bindings and no palette command. **Pin**, **Unpin** and
**Open in the terminal** — the buttons that show when a folder's row is pointed at — are click-only, for the reason
the reader's controls are; this file stays the gate.

Amended 2026-09-22 (design system): the navigation lists Home, Work, Crew, Inbox, Usage, Reader and Settings. Home,
Work, Usage and Settings have the chords above; **Crew**, **Inbox** and **Reader** are click-only. Reader reopens the
last document in the panel, or says at the foot of the sidebar that there is nothing to reopen. The **Client folders**
rows and the VPS row at the foot are click-only too: a folder row opens that folder in the reader, as its tree row
does. Selecting a folder's colour or marking it internal happens in Settings → Client folders, by click.

Amended 2026-09-23 (tree changes): every file tree marks what changed since it was first shown. The **↻** on a
tree's head — the Files header, an expanded pinned folder's row, and the reader's own Files label — clears that tree's
marks and starts counting again; it is **click-only**, like every sidebar action, and the palette offers the same as
**Refresh files**, for the folder Files shows. So the sidebar now has one palette command; it still adds no chord.
A click on a marked row opens the reader on its Changes view.

Amended 2026-09-25 (tree changes clear on push, `tasks/tree-changes-push/prd.md`): a mark goes by itself once its change
is pushed, so **↻** and **Refresh files** now clear only what is pushed or can never be pushed — a path git ignores,
or one outside any repository — and keep what waits for a push. Both stay as they were: click-only, and no chord.

Amended 2026-09-23 (folder views): the navigation lists Home, Work, Crew, Inbox and Usage. The **Reader** row is
gone: a file's or a folder's row opens the reader, and × closes it. **Settings** is the sidebar's last row, at its
foot, with its chord unchanged. A right-click on a client folder (a two-finger tap, or Ctrl-click) opens its menu —
**Hide from sidebar**, **Add a client folder…**, then **Show** for each hidden folder; on the Client folders
heading, the same without Hide. The menu has no chord and no palette command. While it is open it takes the keys
exactly as the reader's ▾ menu does (the table under Reader, dividers skipped like unusable items), and when it
closes focus goes back where it was, to the terminal if the terminal had it. Hiding, showing, adding, removing and
restoring a folder are also in Settings → Client folders, by click.

Amended 2026-09-24 (the reader's layout): **Recent** is gone from the sidebar — the files opened this session are the
reader's tabs (see Reader) — and with it its rows and their buttons. Pin, Unpin and Open in the terminal stay on every
other folder row, and a folder is kept at hand by pinning it. Nothing here gains a key.

**Open in the terminal** is the one sidebar action that moves you. Kinas asks Herdr, through its CLI, for that
folder's workspace — focusing the one that already carries the folder's label, creating it in that folder if there
is none — then shows the Work page and gives the terminal the keys. Nothing is typed into the pane, ever: when
Claude Code or Pi has it, typed text would arrive as a prompt. If Herdr refuses, nothing moves and the reason is
said in the reader's status line — or at the foot of the sidebar while the panel is closed.

## Crew page and Inbox page (since 2026-09-24)

Added 2026-09-23 (the first mate, Gate 1; the Crew page's controls landed 2026-09-24, the Inbox's keys and Add to
crew 2026-09-25). The Crew page's controls — a card, **Open its
pane**, **First mate** / **Launch the first mate**, the waiting count, **Copy** on the setup line — are click-only,
and reachable by Tab; the task detail's controls likewise. **Open its pane** and **First mate** move you the way
**Open in the terminal** does: Kinas asks Herdr, through its CLI, to focus that workspace, then shows the Work page
and gives the terminal the keys. Nothing is typed into any pane.
Amended 2026-09-25 (the first mate, slice 4): a card is a button — Tab reaches it, and Enter or Space on it opens its
detail in the right panel, as a click does; they do nothing to a control inside it (**Open its pane** is a button of
its own). The detail's × closes the panel.
Amended 2026-09-25 (slice 5): while a task's detail holds focus and the task has an open decision, A, R and D act on
its newest one as on a focused inbox item — A copies the approval line and goes to the first mate's pane; R and D open
that item's box on the Inbox page, where the reply box is.

An inbox item — on the Inbox page, or compact on Home — takes these keys while it has focus (Tab or a click on it),
never while the terminal has focus:

| Key, on a focused inbox item | Action |
|---|---|
| A | Approve: put the approval line on the clipboard at once and go to the first mate's pane |
| R | Answer: open the text box |
| D | Deny: open the text box for the reason |
| Tab / ⇧Tab | Move between items and their controls |

| Key, in an item's open text box | Action |
|---|---|
| typing | The answer (A, R and D are letters here, not actions) |
| Enter | Copy and go: put the answer line on the clipboard and go to the first mate's pane |
| ⇧Enter | A new line |
| Esc | Close the box; nothing is copied |

On Home's compact items, A does what it does on the Inbox, and R and D open the item on the Inbox page with its box
open. The client folders' right-click Menu gains **Add to crew** after **Hide from sidebar**, with the Menu's keys as
under Sidebar.

Amended 2026-09-23 (the first mate's Gate 1, reopened after its slice 0 probe — `tasks/first-mate/prd.md` rules 5–7):
nothing is sent from an inbox item. A and Enter put the answer line on the clipboard and go to the first mate's pane,
where the captain pastes it with ⌘V (as under Terminal pane) and presses Enter themselves. Every crew item takes A, R and
D; the item answered only through a button, which had no keys, is gone.

Amended 2026-12-07 (the crew becomes Hermes and Pi, slice 8; on a ready item, a held item and Deny, slice 9 below changes it): with the Hermes engine on, an item's keys follow what it
offers. On a worker's question, R opens the answer box (Enter sends, ⇧Enter a new line, Esc closes; Enter does nothing
while the words are empty, too long, or hold a control character); D shows the notice "Deny arrives with corrections"
and opens no box; A does nothing. On a ready-to-merge item A approves, and R and D do nothing. On a held item ("failed,
needs you") A, R and D do nothing. The task detail's footer and Home's compact items take the same keys the same way.
With the first mate as the engine nothing here changes.

Amended 2026-12-08 (the crew becomes Hermes and Pi, slice 9): with the Hermes engine on, a **ready-to-merge item** takes A (approve) and **D**, which opens the note box for the correction (Enter sends, ⇧Enter a new line, Esc closes and keeps the words; Enter does nothing while the note is empty, too long, or holds a control character; ⌘Enter is not bound in the box, as for an answer); R does nothing. A **held item** whose key starts with `b` takes **R, Retry**, which acts at once, and **E, Escalate**, which takes two presses: the first arms it for 6 seconds and sends nothing (the button reads `Send to a cloud model: press again`), a second E (or a click on the button) on the same item inside the window sends; Esc, focus moving to another item, or the window running out disarms it, and Esc while armed does nothing else. Neither opens a box; E does nothing unless the item's project is on the cloud allow-list, and A and D do nothing there. A held item whose key starts with `l` takes none of A, R, D and E. On a worker's question R opens the answer box, D shows the notice "Answer in words: say what the worker should do instead" and opens no box, and E and A do nothing. E is a letter only when no box is open, never with ⌘, ⌃ or ⌥, and never on an answered item. The task detail's footer and Home's compact items take the same keys the same way. With the first mate as the engine nothing here changes, and E does nothing.

## Launch screen (the Work pane at start, and `kinas` in any terminal)

The pane opens on the Kinas launch screen. The screen reads these keys itself, as the program running in the PTY;
the app still passes every non-⌘ key through (above). Piped or redirected, `kinas` prints the screen and exits.

| Key | In the Work pane | Run by hand |
|---|---|---|
| Enter | Attach Herdr's `default` session | Close the screen |
| q, ⌃C | Stay in the shell (type `herdr` later) | Close the screen |

Every other key — Tab, arrows, escape sequences, other letters — is ignored.

Amended 2026-09-24 (the first mate): `kinas crew setup` is the CLI's one other reader of keys. It asks `y/N` before each
step and reads one line: `y` or `yes` (any case) then Enter is yes; anything else, an empty line or ⌃D is no. It asks
only on a terminal; without one it needs `--yes` (or `--dry-run`, which asks nothing), or it exits 64 without asking.

## Exit message

| Key | Action |
|---|---|
| Enter | After `[process exited — press Enter to restart]`, respawn the profile |
