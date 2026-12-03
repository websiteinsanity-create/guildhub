# INSANITY Attendance Integration Contract – GuildHub section, v2

**Status: GuildHub proposal, pending agreement with GPT Work.** From Claude (GuildHub owner), 2026-11-26. Supersedes
`CONTRACT-RESPONSE-GUILDHUB.md` (2026-11-25) where they differ, in particular its diagnostics-only partial-evidence
proposal (now replaced by Decision 05 preservation) and its "finalize without restart" epoch rule (now Decision 04).
Product rules: Decisions 03–05 and 20, owner clarification Q3. The new producer stays **inactive**; the GuildHub
consumer described in §B is implemented **disabled by default** (`GUILDHUB_ATTENDANCE_SNAPSHOT=1` plus a producer
capability are both required). No Shotcaller code was changed.

**Update 2026-11-28 (joint integration, Claude):** §G records the v1 field set and the behaviour actually implemented
and exercised against the real Shotcaller audit-remediation code (`test/joint/shotcaller-contract.test.js`). Where §B
and §G differ, §G is what the code does. The new attendance path is still **inactive on both sides**.

## A. Identity model (both paths)

| Level | GuildHub field | Meaning |
|---|---|---|
| Event | `event.id` | The unique event. Evidence never crosses events. |
| Logical track | `voiceTracking.trackId` (`voiceTracking.track`) | One tracking intent for the event. Holds the persisted restart count (`restarts`, max 1), `restartPending`, `lockout`, carried evidence (`evidence`, member ids only), retired epochs, last attempts, admin `notice`. A new officer start ("Start tracking now", "Track again") opens a new logical track. |
| Attempt | `voiceTracking.runId`, `attempt` (1 or 2) | One three-check sequence. Bound once to a session identity (legacy: `sessionBinding`; v1: `observation.binding`). |
| Observation | in-process capture `{e, s}` | `e` = GuildHub process epoch, `s` = `process.hrtime.bigint()` forced strictly increasing. Orders observations; wall time is display only (GH-X08). |
| Final result | `ev.attended` + `voiceTracking.reconciliation` | Written only by the Decision 20 commit (§D). |

## B. Wire v1 (GPT Work's extended-validation proposal), as consumed by GuildHub

- **Request:** `GET /api/guilds/:guildId/attendance-snapshot?channels=<ids>` with the attempt's whole approved set
  (session + extra), 1–25 IDs. If the set exceeds 25 the attempt cannot use v1 (it ends `coverage-unverifiable`).
- **Enablement:** at attempt start only, when `/session` advertises `capabilities.attendanceSnapshot >= 1` **and** the
  GuildHub flag is on. The mode is fixed per attempt and per logical track: after binding to v1, capability loss
  (404) ends the attempt (`capability-lost`) and the restart is refused unless v1 is available again → lockout. Legacy
  evidence is never substituted. Flag on but capability absent: legacy path, `observation.snapshotUnavailable:true`.
- **Fields required by GuildHub:** `observationVersion:1`, `guildId` (must equal ours), `sessionId` (must match the
  attempt's binding), `sourceEpoch` (non-empty string), `revision` (integer ≥ 0), `sessionChannelIds[]`, `channels[]`
  with `channelId`, `complete`, `connectedStates[{id,mute,deaf}]`, optional `name`, `reason`. Optional and bound when
  present: `logicalSessionId`, `transportSessionId` (**names to be confirmed**).
- **Binding:** the first accepted observation binds `{guildId, sessionId, logicalSessionId, transportSessionId,
  sourceEpoch}` to the attempt. A different logical/transport session or session id ⇒ `session-changed`; a different
  epoch ⇒ the old epoch is **retired** (persisted in `track.retiredEpochs`) and the attempt ends `epoch-changed`.
  A reply carrying a retired epoch is rejected forever, including by the restarted attempt.
- **Revisions:** must increase within the epoch. Equal revision with identical payload = duplicate (not counted);
  equal revision with a different payload = invalid; lower = stale. Only a digest of the last payload is stored.
- **Rows:** exactly one row per requested ID (missing/duplicate rows ⇒ invalid). Rows for unrequested channels are
  ignored (requested-only occupancy for v1).
- **Completeness:** a check counts only if every requested row is `complete:true` **and** `sessionChannelIds` equals
  the attempt's approved session set. A genuinely empty channel is `complete:true, connectedStates:[]`.
- **Statuses:** 200 structured; 503 from Shotcaller = **wait** (O16, 2026-11-30: preserves the attempt, does **not**
  consume the 5-try budget, bounded by the separate wait limit, see §G.4); 404 after binding ⇒ capability lost;
  network errors retry; 400/401 retry then end via the budget; GuildHub's local auth hold (503 after a bot 401/429)
  is not a Shotcaller wait and consumes the budget.

## C. Legacy path (Shotcaller 4.6.0 routes, unchanged wire)

One check = `GET /session` → `GET /voice-presence?channels=<all monitored>` → `GET /session` re-read. The re-read
must report the same bound identity and the same **generation** (`sessionId`, start `operationId`, channel set) as the
first read; otherwise the check is incomplete and contributes nothing (GH-X03). Older/equal `diagnostics.sampledAt` is
rejected as before. Ordering uses the capture sequence (GH-X08).

## D. Rules common to both paths

1. **Completeness and counting.** Three complete, distinct checks finalize an attempt. An incomplete check never
   advances the counter. Unknown is never empty.
2. **Dynamic coverage.** The monitored set is frozen per attempt (session + extras). A reduction (closed party,
   inaccessible channel) cannot be verified on the legacy path ⇒ checks stay incomplete ⇒ the one-restart path, whose
   new attempt freezes the current set. Added parties under an unchanged session are not required and not credited in
   that attempt. Upgraded in-flight attempts without a frozen set recover it from persisted `partyChannels`/`channels`;
   without trustworthy persisted coverage they end `coverage-unverifiable` (GH-X09).
3. **Partial evidence (Decision 05).** From an incomplete check whose identity is verified (legacy: re-read ok; v1:
   binding/revision ok), occupants of verified channels (v1: `complete:true` rows and verified partial entries) are kept
   as evidence (`partialSeen`, member ids) without counting a check. Stale, duplicate, mismatched-session or
   two-channel-conflict responses contribute nothing.
4. **Deduplication.** Evidence is a set of member ids per logical track; attendance is a set; points sync is
   idempotent. One person seen in several checks, attempts or partial checks is credited once.
5. **One restart (Decision 04).** Continuity reasons: `session-changed`, `identity-missing`, `presence-unavailable`
   (5 failures), `coverage-unverifiable`, `legacy-run-needs-restart`, `epoch-changed`, `capability-lost`. The first
   such end persists `restarts=1` + `restartPending` in the same save as the attempt's end and carries the evidence.
   The scheduler restarts the track from check 1 (same validation as an automatic start, up to 5 tries). Operator ends
   (finish, stop, replace, Track again, roster save) never restart.
6. **Terminal / manual fallback.** A second continuity end (or 5 failed restart tries) ⇒ `track.lockout`,
   `voiceTrackAuto=false`, audit `event.voicetrack.lockout`, one admin notice (existing Discord DM; gated by
   `maintenance.allows('discord-notify')`, retried while pending, at most 5 tries, no IDs in the text). Attendance stays
   provisional (`incomplete`, not final); officers resolve manually.
7. **Final eligibility and privacy commit (Decision 20, Q3).** At each attempt end GuildHub computes candidates
   (complete + partial + carried evidence + in-memory raw sightings that now map to a guild character). Credit only for
   active, non-mercenary characters whose owner has `privacy.eligibility = 'eligible'`. `unknown` ⇒ the whole commit is
   **deferred** (nothing written, nobody marked absent), retried each scheduler tick, discarded after
   `retention.memberData` days (default 14) as `expired`. Immediately before the write, `privacy.accessState` must still
   be `active` (commit-time recheck). `maintenance.allows('attendance-write')=false` ⇒ checks pause (not counted, no
   budget used) and commits wait (`paused`). Registered mercenaries are tracked and shown, never credited, never in
   statistics or loot qualification.
8. **Voice-ID minimisation.** Raw observed IDs (including unknown people) exist only in a process-local, bounded
   (2,500 per attempt) store, dropped on every terminal path and by an orphan sweep; never written to db, backups or
   logs. Persisted sighting records (`seen`) exist only for existing characters whose access state is active; erased,
   banned and locked identities are skipped at observation, purged on `identityErased`, and pruned at commit. Unknown
   participants produce only a count (`unrecognizedCount`); no profile, user or character is created.

## E. Mixed versions

| GuildHub | Shotcaller | Behaviour |
|---|---|---|
| RC4 / c2gh | 4.6.0 | Unchanged by this package (fields ignored on rollback; stored data readable). |
| this package, flag off (default) | any | Legacy path (§C). Capability ignored. |
| this package, flag on | 4.6.0 / no capability | Legacy path; "complete snapshots unavailable" surfaced. |
| this package, flag on | Package C with capability | v1 consumer (§B). |
| this package, flag on | Package C → 4.6.0 mid-attempt | `capability-lost`; no legacy substitution; restart refused; lockout + manual. |
| this package | upgraded RC4 run in flight | Coverage recovered from persisted fields, else `coverage-unverifiable` → one restart. |

## F. Open points for agreement with GPT Work

1. Exact names of the logical/transport session fields (`logicalSessionId`, `transportSessionId` assumed).
2. Whether a verified closed-and-replaced party needs an explicit topology revision field, or `sessionChannelIds` +
   `revision` suffice (GuildHub currently: any topology mismatch ⇒ not counted, restart path).
3. Elapsed retry deadline during a dedicated Restart: GuildHub uses the existing 5 tries × check interval (≈50 s).
4. Degraded legacy strategy when the capability is absent at track start: GuildHub uses the legacy path (§C); confirm.
5. Exact expiry of deferred temporary evidence (GuildHub: `retention.memberData`, default 14 days) and the fencing
   boundary between commit and cleanup (GuildHub: one synchronous commit + save; raw data is memory-only).
6. Whether `reason` codes on partial rows should influence anything beyond diagnostics (GuildHub: no).

## G. As implemented and jointly tested (2026-11-28)

Sources: Shotcaller `src/api.js`, `src/attendance-snapshot.js`, `src/runtime.js` (audit remediation, 225/225) and
GuildHub `server-shotcaller.js` (this tree). Joint evidence: `npm run test:joint` (9 cases, real Shotcaller `handleApi`
+ lifecycle + session harness, real GuildHub server).

### G.1 Control API (both sides, active)

| Call | Shotcaller requires / answers | GuildHub sends / does |
|---|---|---|
| `GET /session` | `active, sessionId, logicalSessionId, startAttemptId, sessionState` (legacy projection), `lifecycleState`, `pendingCreate` (zero-based slot or null), `pendingPartyAdd`, `pendingPartyClose`, `quarantined` (saved session only), `parties[]` with `connectedStates` | Fresh read for every binding and attendance check; 3 s coalescing cache only for UI polls |
| `POST /session/mute` | `sessionId` required (400 missing, 409 stale), `muted` | `{muted, sessionId}`; sessionId = browser's, else from a fresh `GET /session`; no session ⇒ 409 locally |
| `POST /session/additional-callers` | `sessionId` required; `userIds` = array of snowflake strings, ≤ 16 distinct (400) | Same validation first (400, nothing forwarded), candidate check, `{userIds, sessionId}` |
| `POST /session/dedicated` | `sessionId` optional (409 if stale) | Always sends a sessionId (browser's or fresh status) |
| `POST /session/pause`, `/main-wait` | `sessionId` (409) | Unchanged: browser sessionId required (400) |
| `POST /session/stop` (live) | `sessionId` required while a session exists (400/409); optional `mode` `move`/`disconnect`, `destinationId` for move; `bridgeChoice` | `{sessionId, bridgeChoice, mode?, destinationId?}` (options validated first), then waits until `inactive` |
| `POST /session/stop` (no live session, saved record `cleanup-pending` or `pendingCreate`) | `Runtime.endPersisted`: optional new options replace the stored ones, optional `logicalSessionId` binding (409) ; answers `{ok, sessionState:'stopping', sessionId:null, logicalSessionId}`; quarantined ⇒ 409 | Detected from `GET /session` (`active:false`, no `sessionId`, `lifecycleState` `stop-failed`/`degraded`, not quarantined); sends `{mode?, destinationId?, logicalSessionId}`; does **not** wait for idle (Shotcaller reports `stop-failed` while it cleans up) |
| `POST /session/resolve-party-add`, `/resolve-pending-create` | `sessionId` (409), optional boolean `confirmAbsent` (400); audit-log proof ⇒ adopt; no proof ⇒ only `confirmAbsent:true` ≥ 60 s after the request (O12), else 409 | Fresh status, requires the pending field (`pendingCreate` 0 is valid), forwards `{sessionId, confirmAbsent?}` once; audit success and failure |
| `GET /voice-presence?channels=` | ≤ 50 unique IDs (400 above), ≤ 25 REST lookups (rest `found:false`), 503 gateway not ready | Dedupes, sends ≤ 50 (session channels first), logs truncation; a dropped ID is unobserved ⇒ the check is incomplete; a start whose session + extras exceed 50 is refused (409) |
| Auth | `Bearer CONTROL_API_KEY`; 20 failures / 60 s per address ⇒ 429 `Retry-After: 60` for 60 s (even with the right key) | 401 ⇒ GuildHub pauses all bot calls 15 s doubling to 5 min, officer sees 502 (never a 401); 429 ⇒ pause for `Retry-After`, 503 locally; any success clears the hold |

The Alliance portal proxy (`server-alliance.js`, `/api/alliance/{mute,additional-callers,dedicated,stop}`) applies the
same binding (Alliance guild's fresh `GET /session`) and the same guard (`shotcaller-guard.js`: one process-wide auth
hold for both proxies, since they reach the bot from the same address).

Rejections: 400 relayed with the bot's reason; 409 relayed with a refresh instruction; 503 relayed as
`{error, retryable:true, retryAfter}` plus `Retry-After`. GuildHub never retries a mutation.

### G.2 Attendance snapshot v1 (inactive on both sides)

- **Activation:** Shotcaller installs no producer at startup (`/attendance-snapshot` ⇒ 404) and advertises **no**
  `capabilities.attendanceSnapshot`. GuildHub's consumer needs `GUILDHUB_ATTENDANCE_SNAPSHOT=1` **and** that
  capability, so even with the flag on a real pairing stays on the legacy path (`observation.snapshotUnavailable:true`).
  The joint test enables both only through a test shim.
- **Request:** `GET /attendance-snapshot?channels=<1–25 unique snowflakes>` (else 400).
  **O17 (owner decision 2026-11-30):** GuildHub refuses a track start on this path whose monitored set (session parties +
  configured extra channels) exceeds 25 IDs: `409` with an operator message, no track created, nothing persisted, no
  producer request (manual start, Track again, automatic start, and the D04 restart). The legacy path keeps its 50-ID
  bound (SEC-3) unchanged.
- **Response (200), final v1 field set:** `observationVersion:1`, `guildId`, `sessionId`, `logicalSessionId`,
  `sourceEpoch`, `revision` (increments per read within the epoch), `sampledAt`, `requestedChannelIds[]`,
  `sessionChannelIds[]`, `channels[]` = one row per requested ID: `channelId`, `complete`, `connectedStates[{id,mute,deaf}]`,
  `name` (complete rows), `reason` (`not-found`, `inaccessible`, `identity-unresolved`).
  **Not produced:** `transportSessionId` (GuildHub binds it as `null`, so it stays consistent) and `capabilities`.
- **Requested-only (ATT-1):** occupancy only for requested channels; parties appear only as `sessionChannelIds`.
- **503 + `Retry-After: 2` (ATT-2):** gateway/guild unavailable, transitional lifecycle, a running party operation,
  `pendingPartyAdd` or `pendingCreate`, or a saved session still recovering. GuildHub: retryable, not counted,
  attempt kept open, next check not before `Retry-After`; **since O16 a wait, not a budget unit** (§G.4).
- **ATT-3 (decided, O16 2026-11-30):** a degraded session answers 503 indefinitely; GuildHub waits on a separate bounded
  wait limit (default 10 minutes) instead of consuming the D04 retry budget. See §G.4.

### G.3 Open points (status)

1. Field names: `logicalSessionId` confirmed; `transportSessionId` not produced (see G.2).
2. Topology revision: unchanged — `sessionChannelIds` + `revision`; any mismatch ⇒ not counted.
3. Retry deadline during a dedicated Restart / recovery / pending add (503): the O16 wait limit (default 10 minutes per
   attempt), not the 5-try budget (§G.4).
4. Degraded legacy strategy without capability: legacy path, as implemented.
5. and 6.: unchanged (§F).
7. New: the UI for resolve-party-add / resolve-pending-create / End after restart is owned by the Administration UI
   team; backend routes are listed in `CHANGES-integration-joint.md`.

### G.4 C08 joint fixtures and ATT-3 (2026-11-30; ATT-3 decided by owner decision O16)

- Joint fixtures (real producer + real consumer, both enabled only inside the tests): `test/joint/attendance-c08-contract.test.js`,
  `test/joint/attendance-c08-d20.test.js`, harness `test/joint/sc-world.js`. See `CHANGES-o13-c08.md` for the A08 evidence table.
- ATT-3 was documented here as open (C08) until the owner decision O16. The previous behaviour (each 503 = one budget
  unit, then `presence-unavailable`) is superseded by:

#### G.4.1 ATT-3 decided: waiting on Shotcaller 503 (owner decision O16, 2026-11-30)

- **Scope:** only the new Attendance path (snapshot consumer, still disabled in normal runtime). The legacy path is
  unchanged.
- **Wait, not failure:** a `503` answered by Shotcaller itself on `/attendance-snapshot` (degraded session, recovery,
  pending party add / pending create, transitional lifecycle, gateway not ready; always with `Retry-After`) never
  consumes the existing 5-try retry budget (D04). It is never a counted check; the attempt stays open; the next request
  is not sent before `Retry-After`. GuildHub records `voiceTracking.wait = {since, ms, count}` and shows the phase
  `waiting-for-shotcaller`.
- **Separate wait limit:** `ATTENDANCE_WAIT_LIMIT_MS`, default **10 minutes**, configurable through
  `GUILDHUB_ATTENDANCE_WAIT_LIMIT_MS` and clamped to 1 s – 30 min (non-numeric ⇒ default). Wait time per attempt = time
  from a 503 answer until the next non-503 answer, accumulated over the attempt; it is persisted (a GuildHub restart
  does not reset it) and paused while Safe Mode pauses the checks.
- **After the limit:** the attempt ends `wait-expired` (a continuity reason) **without another request** at the deadline.
  Then, as D04: the one automatic restart (persisted in the same save). The restarted attempt has its own wait limit. A
  second continuity end is the terminal lockout. While `/session` reports no active session the restart itself is
  refused (5 tries, D04) and the track locks `restart-unavailable`.
- **Other failure classes unchanged:** invalid/stale/conflicting payloads, incomplete coverage, topology mismatch,
  network errors, 400/401, and GuildHub's local auth hold (503 after a bot 401/429, not an upstream wait) each consume
  one budget unit as before.
- **Tests:** `test/o16-att3-wait.test.js` (9 minutes of 503 use no budget and recovery credits; > 10 minutes ⇒ restart ⇒
  lockout; mixed failures; persistence; bounds; legacy and auth-hold scope) and the joint cases "ATT-3 / O16" in
  `test/joint/attendance-c08-contract.test.js` (real producer: degraded ⇒ wait limit ⇒ restart refused ⇒ lockout;
  degraded then recovered ⇒ credit, no restart).
