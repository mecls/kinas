# Kinas's cloud: the summaries store and the phone page

## What it is

The two hosted pieces that let the phone see the factory and answer the first mate while the Mac is closed (ADR 0023):
a Convex deployment that holds only summaries, and a static web page the captain adds to the phone's home screen,
which notifies through Web Push.

## Where

- **Convex** — a project in Miraside's team, region `aws-eu-west-1` (Ireland); the code in `cloud/convex/`. A **dev**
  deployment first; production only on the captain's word. Environment variable **names** in the deployment:
  `COMPANION_SECRET_SHA256`, `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT`.
- **The phone page** — static files built from `cloud/phone/`, hosted on Vercel in Miraside's team; the build reads
  `VITE_CONVEX_URL` and `VITE_VAPID_PUBLIC_KEY`.
- **On the VPS** — `~/.config/kinas/companion.env` (0600): `CONVEX_URL`, `KINAS_COMPANION_SECRET`, and optionally
  `KINAS_COMPANION_LABEL` (a-z, 0-9, `-`, up to 32: the machine's name on the phone; `Linux machine` when absent) and
  `KINAS_PHONE_URL` (the phone page's https address, for the pairing link; absent, the Mac shows the code alone) (`vps.md`).
  The companion reads it only when it is the user's own and mode 0600, and the address must be a `*.convex.cloud` or
  `*.convex.site` https one. *Added 2026-11-27 (slice 7.2).*
- **Generated code** — `cloud/convex/_generated/` is written by `bun cloud/scripts/codegen-offline.ts` (Convex's own
  templates) until the dev deployment exists; the first `npx convex dev` rewrites it, and what it writes is committed.
- **Deploying** — `npx convex deploy` from the Mac with `CONVEX_DEPLOY_KEY` in that command's environment only, never
  saved by Kinas; this is a different key from the usage reader's (`convex-deploy-key.md`).
- **Web Push** — Apple's push service (`*.push.apple.com`) for a home-screen web app on iOS 16.4 or later; standard
  push services for other browsers.

## Who reads it

- `cli/src/companion/cloud.ts` — writes the reading summary, the heartbeat, the factory's events and pairings; takes
  pending answers and settles them.
- `cli/src/companion/scrub.ts` — the words that do cross (a task's title, a held question, the first mate's reply) are
  scrubbed on the companion before they are cut to their cap and sent (2026-12-02, after the check on the real store found
  `fm/readme-files` and a commit id in a question): a branch, a commit id, a path, a link (a pull request keeps its number,
  `#6`, and loses its owner and repository) and a key become `a branch`, `a commit`, `a path`, `a link`, `a key`; fenced
  code, a diff and an import or function line become `code`. A net with named holes, not a proof: the store's own shape
  (no field but the ones named) does the rest. Project and task names are not scrubbed: they are names the captain chose.
- `cloud/convex/` — its own functions and crons: expire answers older than 60 s, watch the heartbeat, send pushes.
- The phone page — reads the summary, the inbox and the weeks; submits answers; pairs; subscribes to pushes.
- The Mac app — nothing: it reads the VPS through the companion, not the cloud.

## What it can do

Hold and serve the summaries of ADR 0023's list, and send a notification to a paired phone. The companion's secret can
write every companion table; a device token can only answer, finish its own pairing and store its own subscription.

## Never

- Any field outside ADR 0023's list — code, diffs, briefs, reports, transcripts, paths, branch names, logs, keys.
- A secret's or token's value stored in the deployment, the repository, a fixture, the Mac's store or a log: only
  SHA-256 hashes are stored; the VAPID private key lives only in the deployment's environment.
- A production deployment, a new region, or a public page without pairing, without the captain's word.
- Deleting factory events.

## Slice 7–10 as built (2026-11-27)

- **Convex functions** (`cloud/convex/`): `companion.ts` (`replaceReading`, `heartbeat`, `takeAnswers`, `settleAnswer`,
  `startPairing`, `phones`, `unpair`, `testNotification`, each starting with the secret), `phone.ts` (`pair`, `reading`,
  `inbox`, `submitAnswer`, `subscribe`, each but `pair` starting with the token), `push.ts` (`"use node"`: `notifyItem`,
  `notifyAlert`, `sendTest`), `crons.ts` (expire answers at 60 s, the heartbeat watch every minute, drop what closed 30 days
  ago). The pure rules are in `lib/` and tested without a deployment; source guards read the files as text.
- **Companion** (`cli/src/companion/`): `cloud.ts` (`summaryOf`, the Convex HTTP door, the file fake), `pair.ts`, `phone.ts`
  (the five-second answer loop and the receipts), `fleet.ts`.
- **Phone page** (`cloud/phone/`): a Vite static app; `VITE_CONVEX_URL` and `VITE_VAPID_PUBLIC_KEY` at build time; its
  Content-Security-Policy is written from the Convex address; `vercel.json` adds the frame and referrer headers.
- **Environment names in the deployment:** `COMPANION_SECRET_SHA256`, `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`,
  `VAPID_SUBJECT`, and optionally `KINAS_TIME_ZONE` (default `Europe/Lisbon`, for the unreachable notification's time).

## Slices 11 and 12 as built (2026-11-28)

- **Convex** (`cloud/convex/`): `companion.ts` gains `appendFactory` (the factory's events, each stored once by task, event
  and time through the `by_key` index, checked by `lib/factory.ts` before any is written, never changed or deleted) and
  `replaceWeeks` (the eight weeks' figures, checked whole by `conforms(weeksPayload, …)` and `lib/weeks.ts`, replacing the
  one `weeks` row); `phone.ts` gains `weeks` (token-checked). The `weeks` table holds numbers only: no task, title, project or
  path. The source guards list both new companion functions and the phone's query.
- **Companion** (`cli/src/companion/`): `factory.ts` (derives the events with `packages/factory` after each reading, keeps them
  append-only in `events.jsonl`, sends them in batches of 200, serves them to the Mac in `rpc bundle` as `factory`, and
  counts the weeks for the phone and sends them when they changed, at most once a minute), `focus.ts` (the Mac's focus spans,
  kept in `focus-spans.json`), the verb `focus-report`. Both files live in the state folder, `~/.local/state/kinas`.
- **Tokens per task** (2026-12-02): `task-usage.ts` counts a merged task's tokens once, when its place is cleaned (or fifteen
  minutes after its merge if it never is): the input, cache-write and output tokens in the assistant lines of Claude Code's
  transcripts under `~/.claude/projects/` for the worktree the task's launch record names, from its dispatch to its cleaning,
  each message once at the most each field reached, cache reads left out. It is one `tokens` event, at the end of the task's
  hours; a task whose transcripts are not found has none. Only the count leaves the machine. The Mac's two tables and the
  phone's eight-week rows show the median (`410k`).
- **Not recorded:** the Claude plan's weekly peak (only the latest reading is kept, and no other source exists). Neither the
  Factory page nor the phone's tab shows it.
- **Deploying it** is the captain's: `cd cloud && npx convex dev --once` (adds the functions and the `weeks` table, removes
  nothing; the `tokensPerTask` field of a week is optional, so the row already stored still conforms), a new Linux companion on the home lab (backup first, a rename swap, the hash checked after), and a rebuilt phone
  page. Until the companion is swapped nothing records events there, so the page says the ledger is off.
