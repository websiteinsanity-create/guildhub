# CHANGES – S4: Attendance (ARCHITECTURE-FREEZE-R §3.6; Decisions 03–05, 20; Q3; UI concept 16)

- **Baseline:** `/home/claude/r3/s2-frozen` (re-seed per freeze §4). Diff: `/home/claude/r3/s4.diff`
  (`cd /home/claude/r3 && diff -ruN s2-frozen s4 -x data -x node_modules > s4.diff`).
- **Privacy API:** S2's real lifecycle (`privacy.accessState` / `privacy.eligibility`, `hooks.identityErased`) and
  S2's maintenance/retention fallbacks in `server.js` until S1 lands. Unit tests use a stub with the same API plus two
  tests on S2's real lifecycle (stub store).
- No Shotcaller code changed, no producer activated, no network, no deploy, no real IDs (all IDs synthetic).

## 1. Files

| File | Owner | Change |
|---|---|---|
| `server-shotcaller.js` | S4 | GH-X03/X08/X09, Decision 04/05/20, Q3, disabled v1 consumer (§2). |
| `test/va-continuity.test.js` | S4 (new) | 14 tests: GH-X03, GH-X08, GH-X09, D04, D05. |
| `test/attendance-privacy-d20.test.js` | S4 (new) | 12 tests: GH-X05/D20, maintenance, cleanup, Q3 (VM); 2 on S2's real lifecycle. |
| `test/attendance-mercenary-q3.test.js` | S4 (new) | 1 end-to-end test (real server): Q3 credit, points, statistics, loot qualification. |
| `test/va-snapshot-consumer.test.js` | S4 (new) | 9 tests: v1 consumer off by default; binding, revisions, epochs, 503, topology, requested-only, capability loss. |
| `test/va-harness.js` | S4 (support module of `va-*`) | Optional `privacy/maintenance/notifyAdmins/hooks/retention/db/clock/env`, `bot.fetchHook`, `tick()`, `runTimers()`; exposes `attendanceInternals`. Previous behaviour unchanged when options are absent. |
| `test/mega-stress.test.js` | S4 (setup only) | Setup synchronization (§4). No assertion removed or changed. |
| `test/va-repro.test.js`, `test/va-regression.test.js`, `test/automatic-attendance-scheduler.test.js`, `test/attendance-lifecycle.test.js` | S4 | Justified adjustments (§5.3). |
| `server.js`, `public/app.js`, `package.json` | **Principal** | My copy only; proposed hunks (§8). |
| `CONTRACT-GUILDHUB-v2.md` | S4 | GuildHub section of the contract, proposal pending GPT Work. |
| `evidence/` | S4 | Repro logs on seed, probe logs, full-suite logs, UI 16 screenshots + script. |

## 2. Design (server-shotcaller.js)

- **GH-X03:** legacy check = `/session` → `/voice-presence` (all monitored IDs) → `/session` re-read. The re-read must
  be active, have the bound identity and the same generation (`sessionId`, start `operationId`, sorted channel set) as
  the first read; else the check throws "session changed during the check" and nothing from it is recorded.
- **GH-X08:** `capture()` = `process.hrtime.bigint()` forced strictly increasing, plus a per-process epoch. Observation
  order and "is this sighting newer" use it; `lastSeenAt` stays wall time for display. Captures from an older
  process epoch are older by construction.
- **GH-X09:** a run without `monitored` recovers it from persisted `partyChannels` (start status) and `channels`
  (`frozenBy:'recovered'`), never from current parties. No trustworthy record ⇒ `coverage-unverifiable` (incomplete) ⇒
  Decision 04 path.
- **Decision 04:** `voiceTracking.track = {trackId, restarts, restartPending, lockout, evidence, attempts, notice,
  retiredEpochs}`. Continuity ends (session-changed, identity-missing, presence-unavailable, coverage-unverifiable,
  legacy-run-needs-restart, epoch-changed, capability-lost) persist `restarts=1` + `restartPending` in the same save;
  the scheduler (`performRestart`) restarts from check 1 under the same logical track (same validation as an automatic
  start; 5 tries). Second continuity end ⇒ `lockout`, `voiceTrackAuto=false`, audit `event.voicetrack.lockout`, one
  admin notice via `ctx.notifyAdmins` (Discord DM) gated by `maintenance.allows('discord-notify')`, pending notices
  retried each tick (max 5 tries, then `failed`), no IDs in the text. Manual start/Track again stay available.
- **Decision 05:** incomplete-but-verified checks record occupants of verified channels as `partialSeen` (member ids)
  without counting; evidence is carried across the restart (`track.evidence`); the final union is deduplicated.
- **Decision 20 / GH-X05:** raw observed IDs only in a process-local bounded store (2,500/attempt), dropped at every
  attempt end, on cancel/Track again, on restart and by an orphan sweep each tick; never persisted. `seen` records are
  written only for existing characters whose `accessState` is `active`; erased/banned/locked identities are skipped at
  observation, purged by an `identityErased` subscriber (seen, sessionSeen, partialSeen, track.evidence, raw store).
  `commitAttendance`: candidates → only active, non-mercenary characters with `eligibility==='eligible'`; any
  `unknown` ⇒ the commit is deferred (`reconciliation.state='deferred'`, nothing written, retried each tick, discarded
  as `expired` after `retention.get('memberData')` days); `accessState==='active'` re-checked at the write.
  `maintenance.allows('attendance-write')=false` ⇒ checks pause (no write, no count, no retry budget) and commits wait
  (`paused`). Unknown participants: only `unrecognizedCount`; no profile/user/character is created.
- **Q3:** `characterFor()` prefers the owner's active non-mercenary character; a mercenary registered for the event is
  shown in "Who got tracked" (`mercenary:true, credited:false`) and never enters credit candidates.
- **v1 consumer (contract proposal):** `observeSnapshot()`, used only if `GUILDHUB_ATTENDANCE_SNAPSHOT=1` **and**
  `/session` advertises `capabilities.attendanceSnapshot>=1` at attempt start. Details in `CONTRACT-GUILDHUB-v2.md` §B.
  Only a SHA-256 digest of the last payload is persisted.

### Voice-ID writer audit (Decision 20 "guard every persistent voice-history writer")

| Writer | Result |
|---|---|
| `voiceTracking.seen` (Who got tracked) | Only existing characters with active access; pruned at commit; purged on erasure. |
| `sessionSeen`, `partialSeen`, `track.evidence` | Member ids only; purged on erasure; cleaned at terminal commit. |
| Raw sightings | Memory only (bounded, swept). |
| `observation.*` (v1) | Binding (session/epoch ids), revision, payload digest — no user IDs (asserted in a test). |
| `lastError`, console logs | Channel IDs at most; the check-failure log prints only the public message now. |
| `attendanceUndo` (server.js) | Member ids (existing attendance), no voice IDs. |
| Diagnostics (`server-diagnostics.js`) | Route/status/timing only — no voice data. |
| Admin voice test (`voiceTest.confirmed`) | In-memory only, never saved (unchanged; officer view). |
| Audit texts | No IDs. |

## 3. Q3 exclusions

- **Credit/points:** voice never puts a mercenary into `ev.attended`, so `syncAttendancePoints` creates no entry.
- **Guild statistics:** `event-attendance-summary.js` skips `member.mercenary`; `/api/attendance-stats` builds
  players from active characters (mercenary characters are inactive). Test asserts both.
- **Loot qualification:** the loot panel uses `/api/attendance-stats?from&to` (same `players()`); asserted absent.
- Not changed: PIN entries / roster saves for mercenaries (outside the voice path) — open question 6.

## 4. mega-stress (deterministic investigation)

- **Hypothesis confirmed** with an instrumented probe on the seed (`evidence/mega-stress-probe-on-seed.log`): the
  earlier event (created already 90 min in the past, no PIN) is finalizable at creation; the 500 ms scheduler sweep
  marked it `autoAttended:true` with 0 attendees before the RSVPs existed, and the one-shot fallback never revisits it
  ⇒ "expected 5, actual 0".
- **Fix (setup only):** create the event in the future, seed members + RSVPs, then `PUT` its start 90 min into the
  past; a setup assertion checks 5 RSVPs exist before it becomes finalizable. No assertion removed, no sleep added.
- Same probe wait inserted into the fixed setup: the event stays unswept (`evidence/mega-stress-probe-fixed.log`).
- Runs: alone 3× + 5× pass (`evidence/mega-stress-alone-5x.log`); passed in all three full-suite runs.

## 5. Tests (Node v22.23.4; all commands run in `/home/claude/r3/s4` unless noted)

### 5.1 Reproduce first

- New VA/D20 tests on a /tmp copy of `s2-frozen` + the new test files: **25/26 fail** on their target assertions
  (`evidence/repro-on-seed.log`), e.g. GH-X03 `checksDone 2≠1`, GH-X08 channel `…01≠…02`, GH-X09 frozen set, GH-X05
  erased ID present, Q3 mercenary credited. The 26th ("partial check from a stale observation contributes nothing")
  is a non-regression guard that already held on the seed.
- Q3 e2e on the seed: **fails** (mercenary 4000 credited) — `evidence/repro-q3-on-seed.log`.
- After the fix: 26/26, 1/1.

### 5.2 Targeted runs

| Command | Result |
|---|---|
| `node --test test/va-continuity.test.js test/attendance-privacy-d20.test.js` | 26/26 |
| `node --test test/va-snapshot-consumer.test.js` | 9/9 |
| `node --test test/attendance-mercenary-q3.test.js` | 1/1 |
| `node --test test/va-*.test.js test/attendance-*.test.js test/automatic-attendance-scheduler.test.js test/voice-*.test.js test/shotcaller-*.test.js` (before the 3 newest files existed) | 188/188 |
| `node --test test/voice-attendance.test.js test/voice-track-control.test.js` (after the server.js wiring) | 38/38 |
| `node --test test/mega-stress.test.js` alone | 8/8 runs pass |

### 5.3 Changed existing tests (justified)

| Test | Change | Why |
|---|---|---|
| `va-regression` "RC4-persisted active run without a frozen set freezes it at the next verified check" | Was: `frozenBy:'upgrade'` from current parties, check counted. Now: `coverage-unverifiable`, no check counted, restart pending; the restarted attempt freezes `[V3]` (`frozenBy:'start'`). | The old assertion encodes GH-X09 itself (coverage taken from current parties for a run that persisted none). |
| `va-repro` VA-02b | `readsBefore + 1` → `+ 2` | GH-X03 re-read is a second fresh `/session` read; the UI cache is still never used (other assertions unchanged). |
| `automatic-attendance-scheduler` "concurrent scheduler sweeps…" | `reads === 1` → `2` | One start read + the first check's GH-X03 re-read; still a single start. |
| `attendance-lifecycle` "transient API errors…", "exhausted failed reads…" | Fixture only: the outage hits the targeted `/session` reads (2nd only / 2nd onwards), not check 1's re-read. Assertions unchanged. | GH-X03 added a re-read to check 1. |

### 5.4 Full suite (`npm test`, 914 tests = 878 baseline + 36 new)

| Run | Result | Log |
|---|---|---|
| Baseline (seed, before any change) | 878/878 | (run in s4 before editing) |
| Run 1 | **914/914** | `evidence/npm-test-run1.log` |
| Run 2 | 913/914 — `reconcile-server` (S2's test) failed on a log-line regex | `evidence/npm-test-run2.log` |
| Run 3 | **914/914** | `evidence/npm-test-run3.log` |
| `reconcile-server` alone | 5/5 pass | `evidence/reconcile-server-alone-5x.log` |
| Final run A (after the last code change, payload digest) | **914/914** | `evidence/npm-test-final.log` |
| Final run B (consecutive) | **914/914** | `evidence/npm-test-final2.log` |

Known load flake (not S4): `reconcile-server.test.js` reads the server's combined output right after "running"; the
expected line is written with `console.warn` (stderr) and can arrive after stdout under load. S2-owned, unchanged here.

### 5.5 New tests (36)

`va-continuity` (14): GH-X03 ×2, GH-X08 ×2, GH-X09 ×2, D04 ×4 (restart once + evidence, lockout/notice/manual,
restart count across a GuildHub restart, notice gated by `discord-notify`), D05 ×3, legacy watchdog restart.
`attendance-privacy-d20` (12): erased identity in channel ×2, late observation after erasure, commit-time recheck,
eligibility unknown defers, unknown participants (no profile/ID), maintenance pause, cleanup on all terminal paths,
Q3 ×2, real S2 lifecycle ×2. `va-snapshot-consumer` (9). `attendance-mercenary-q3` (1).

## 6. UI concept 16 (existing attendance view, no redesign)

- Inside the existing "Voice channel tracking and Reminders" panel (event → Officer tools): pills "Snapshots n / 3",
  "Reconciliation: Saved / Pending verification / On hold (Safe Mode) / Expired", "Automatic restart used (1 / 1)" or
  "Restarting once…", notes for exclusions (not eligible / mercenaries) and unrecognized people (count only), and an
  `att-warn` alert for a lockout. "✓ Finished tracking" is hidden while saving is deferred/paused.
- "Who got tracked": mercenaries labelled "Mercenary – tracked, but mercenaries receive no attendance credit".
- Screenshots (synthetic data, real server + Chrome via local Playwright, `evidence/ui16-screenshots.cjs`):
  `evidence/ui16-desktop-event10|11|12.png`, `ui16-desktop-who-got-tracked.png`, `ui16-mobile-event10|11|12.png`
  (10 = saved with exclusions + restart used, 11 = pending verification, 12 = locked).

## 7. Deviations

1. **Partial evidence is credited** (Decision 05), superseding the 2026-11-25 GuildHub "diagnostics only" proposal.
2. **Each attempt end still commits** (through the D20 path) as before, so existing "earlier sightings are kept"
   behaviour holds; evidence is additionally carried into the restart. Dedup makes this single-credit.
3. **Admin recipients** for the lockout notice in my `server.js` copy: `DISCORD_ADMIN_USER_IDS` plus stored users with
   a `DISCORD_ADMIN_ROLE_ID` role, active access only. S1 may prefer its own recipient helper.
4. Without `ctx.privacy` (stand-alone unit fixtures only) identities are treated as active/eligible; production wiring
   always passes S2's lifecycle.

## 8. Proposed shared-file changes (principal reconciles)

### `server.js` (1 hunk, shotcaller install ~line 2056)

Adds to the `require('./server-shotcaller')` ctx: getters `privacy`, `maintenance`, `retention`; `hooks`; and
`notifyAdmins(text)` (Discord DM to admin allowlist + stored admin-role holders with `accessState==='active'`;
returns `'sent'|'unavailable'`). The module itself gates on `maintenance.allows('discord-notify')`.

### `public/app.js` (5 hunks)

1. New `voiceReconciliationStatus(ev)` before `voiceTrackPanel` (UI 16 status; existing `.st-pill`, `.att-sect`,
   `.att-warn`, `esc`).
2. `voiceTrackPanel`: render it after the incomplete note; hide "✓ Finished tracking" while deferred/paused/expired.
3. `voiceAutomaticStatus`: "Tracking completed · saving on hold" when deferred/paused.
4. `voiceSeenReason` / 5. `voiceSeenShortReason`: mercenary reason first.

### `package.json`

Insert `test/va-continuity.test.js test/va-snapshot-consumer.test.js test/attendance-privacy-d20.test.js
test/attendance-mercenary-q3.test.js` after `test/va-regression.test.js`.

## 9. Open questions

1. Contract points in `CONTRACT-GUILDHUB-v2.md` §F (field names of logical/transport session, topology revision,
   elapsed Restart deadline, degraded legacy strategy, deferred-evidence expiry/fencing, partial `reason` codes).
2. Deferred-evidence expiry uses `retention.memberData` (default 14 d) — needs owner confirmation.
3. Dynamic party add (Decision 01) on the legacy path: an added party is neither required nor credited in the running
   attempt; a closed party forces the restart path. Needs the coverage-revision agreement.
4. Decision 03 "Recovering" UI without Cancel Start is not part of S4 (no change).
5. Admin notice recipients (deviation 3) once S1's `admin-auth.js` lands.
6. Q3 scope: mercenary credit via PIN entry or roster save is unchanged (voice path only); confirm whether those
   writers should also refuse mercenaries.
7. The admin voice test keeps observed IDs in memory for its officer view (never persisted); confirm acceptable.

## 10. Final verification

Two consecutive full runs after the last code change: 914/914 and 914/914 (0 fail, 0 cancelled). Screenshots
regenerated after the last UI change. The diff was produced after these runs.
