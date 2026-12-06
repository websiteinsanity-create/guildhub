# CHANGES – S2: Lifecycle v2, membership, bans, restore (ARCHITECTURE-FREEZE-R §3.4)

- **Baseline:** `/home/claude/r3/base`.
- **Diff:** `/home/claude/r3/s2.diff` (`cd /home/claude/r3 && diff -ruN base s2 -x data -x node_modules > s2.diff`).
- **Stubs:** §3.1–3.3 are consumed through stubs with the frozen API. They are test stubs, plus fail-closed fallbacks in
  my copy of `server.js`, used only when S1's modules are absent.

## 1. Files

| File | Owner | Change |
|---|---|---|
| `privacy-store.js` | S2 | Schema **v2**: `locks`, Discord-only `bans` (ref only), tombstone reason `removed` + `kick` flag, `reconciliation` record, `peek()` (in-memory access read), `lock/banAndLock/markLockRevoked/unlock`, `liftBan` neutralizes ban→removed in the same commit, `finishOp({dropLock})`. Crash-safe v1→v2 migration at open. |
| `privacy-lifecycle.js` | S2 | Lifecycle v2: `accessState`, `eligibility`, `sessionAllowed`, `lockAccount`, `applyDiscordBan/Unban`, `liveObservation`, readmission, expiry erasure, maintenance gates, `authorizationChanged`. The v1 grace queue is removed. The access export lists directed notices. |
| `membership-reconcile.js` | S2 (new) | D12 sweep of all registered Discord-linked accounts plus Discord ban sync. Paginated, rate-limit aware, per-user fallback. |
| `server-bans.js` | S2 | Read-only. `POST /api/admin/ban` and `/unban` are removed. `GET /api/admin/bans` is admin-only (`needAdmin`) and lists refs only. `isBanned` is kept. |
| `server-reconcile.js` | S2 (new) | Backup Reconciliation engine and admin routes (D14/K4). |
| `public/privacy-reconcile.js` | S2 (new) | Admin › Privacy & Recovery › Backup Reconciliation (concept 11). |
| `RECOVERY-GUIDE.md` | S2 (new, my copy) | K4 procedure, GH-X01 residual risk, manual re-application, verification. |
| `test/privacy-store-migration.test.js`, `test/privacy-lifecycle-v2.test.js`, `test/ban-sync-crash.test.js`, `test/membership-reconcile.test.js`, `test/membership-ins030-race.test.js`, `test/reconcile-backup.test.js`, `test/reconcile-server.test.js`, `test/reconcile-ui.test.js` | S2 (new) | See §6. |
| `test/helpers/privacy-store-stub.js`, `test/helpers/privacy-fixture.js` | S2 (privacy test helpers) | Stub mirrors the v2 API. The harness takes `retention`/`maintenance`; `policy` is ignored. |
| `test/privacy-*.test.js`, `test/ban-ledger.test.js`, `test/review-authz-matrix.test.js`, `test/review-trigger-safety.test.js` | S2 | Adapted where D11/D13 intentionally changed behaviour (§7). |
| `server.js`, `server-features.js`, `discord.js`, `public/index.html`, `package.json` | **Principal** | My copy only, to prove end-to-end behaviour (§9). |
| `test/fake-discord.js`, `test/security-hotfix2-bypass.test.js` | unassigned shared test files | Proposed changes (§9). |

## 2. State model (privacy store, outside DATA_DIR)

```
active (no record) --departure/kick (one commit)--------------> locked {reason, lockedAt, eraseAfter, revokedAt, kick?}
active --Discord ban (one commit: bans[ref] + lock)-----------> locked{reason:'ban'} + bans[ref]
locked --verified readmission (not banned)--------------------> active   (lock deleted, hidden characters restored)
locked --now >= eraseAfter (erasure op, A1 steps)-------------> erased   (tombstone; finishOp drops the lock in the same commit)
any    --legal erasure request (immediate)--------------------> erased
bans[ref] --absent from a complete Discord list / per-user 404 10026--> deleted; tombstone ban->removed; lock ban->unbanned
```

- **`eraseAfter`:**
  - Set to `lockedAt + retention.get('memberData')` days (K3 1–30, default 14), fixed at lock time.
  - A repeated or stronger lock never moves it.
  - A changed setting applies to new locks only.
- **Records:**
  - A lock is stored by ref only. No names are stored.
  - A ban has `{ref, createdAt, reviewAfter, source}`. It never carries reason text or an officer key.
- **Lock reasons:**
  - `departure|kick|ban|unbanned|review`.
  - `review` is the bounded locked review of Backup Reconciliation.
  - Ranking is `ban > kick > departure`. The kick flag is sticky.
- **Tombstone reasons:** `departure|kick|erasure|ban|removed`.
  - Expiry maps `departure→departure`, `kick→kick` (+ kick flag), `ban→ban`, `unbanned→removed`, `review/request/reconcile→erasure`.
  - An active ban at erasure time always classifies as `ban`.
- **`reconciliation`:** `null`, or `{id, trigger:import|restore, startedAt, discord:{state,at}, items{id:{ref,status,reasons[codes],current,lockedAt,resolution,resolvedAt}}}`. It holds refs and reason codes only.

### Access decision (per request, in memory)

`server.js readToken()` calls `privacy.sessionAllowed(key, iat)` for every Discord session (support and Alliance are
excluded as before).

| `accessState` | Rule |
|---|---|
| `active` | Allowed. |
| `unknown` | Allowed here. The store is in recovery, so the Safe-Mode gate already blocks every personal-data route. |
| `banned`, `erased` | Refused. |
| `locked` | Refused for every session issued up to the lock commit (`iat ≤ lockedAt`). A later session is allowed only while `access.decide()` says `applicant`. That is the Hotfix 5 re-application path for kick/departure. `review` locks and restricted restored accounts refuse every session. |

**GH-X02:** refusal follows from the single store commit. It does not depend on the later `revokeUserSessions`, which still runs and is recorded (`revokedAt`); `tick()` re-runs it until it is recorded.

### Lock effects

- **Data:** stays in the db. Characters are deactivated with a `privacyLocked` marker, and only marked characters are re-activated on readmission. That takes them out of events, RSVP, attendance and reminders through the existing `active` classification.
- **Roster** (`server-features.js` `stateFor`):
  - Locked and banned owners are hidden from non-officers. Officers keep seeing them as inactive, as in the Hotfix 5 kick view.
  - Erased leftovers and restricted restored accounts are hidden from everyone.
- **Discord buttons:** RSVP buttons refuse any non-`active` state.
- **Qualification data:** loot, points and attendance records are untouched.

### Readmission (verified membership + authorization, never while banned)

- **Departure / unbanned / review locks:** an authoritative observation saying "member" readmits. The observation comes from a role-refresh 200 (`observeMembership`), the membership sweep, or a live OAuth sign-in (`loginGate(key, {inGuild, role})`).
- **Kick:** readmitted by an application accepted **after** the lock (`acceptedAt > lockedAt`, kick flag cleared, live decision not applicant). This happens in `tick()`, or immediately on the person's first request with the new session.
- **Not readmission:** a stale stored `inGuild:true`, or an acceptance older than the lock.

## 3. Migration (v1 candidate → v2)

- **Store (`privacy-store.js` `migrateV1`):**
  - Runs at open, as one ordinary anchored two-phase commit.
  - Crash before the anchor: v1 stays committed and the migration runs again.
  - Crash after the anchor: the anchored `.next` rolls forward.
  - Pure, deterministic and idempotent. The info flag `migratedFrom: 1` is set once.
  - **Bans:** reason and `createdBy` are dropped. `source: 'legacy'`.
  - **Queued (not started) `departure`/`kick` ops** (the v1 awaiting-policy/grace model) become **locks**. `lockedAt` is the op's `createdAt` (trustworthy: it came from this store), and `eraseAfter = lockedAt + memberData`. An already expired window is not restarted; the next `tick()` erases it.
  - **Started ops** stay ops and resume.
  - **A v1 ban with neither tombstone nor op** becomes a ban lock from the ban's `createdAt`.
- **Journal (`privacy-journal.json`, DATA_DIR):**
  - v1 queue entries become orphans when their op disappears. `resumePending()` removes them, because the store is authoritative.
  - Entries recorded while the store was unavailable (`storeMissing`) are adopted as locks.
- **`PRIVACY_DEPARTURE_GRACE_HOURS`:** removed. `policyFromEnv` is gone. If set, `server.js` logs that it is superseded and ignores it; it no longer refuses to start.
- **Production:** none with this candidate. The migration is still tested from a hand-built anchored v1 state (§6).

## 4. Bans from Discord only (D13, K1)

- **Sweep:** `membership-reconcile.js` reads `GET /guilds/{g}/bans?limit=1000&after=` page by page, keeping ids only; Discord's reason text is never read. If the list fails, it falls back to per-user `GET /guilds/{g}/bans/{u}` (200 = banned, 404 code 10026 = not banned).
- **Banned:** `privacy.applyDiscordBan(key)` makes one commit (ban + lock + revocation intent), then runs the idempotent follow-up steps. Ids GuildHub never knew are not stored. Known ones are registered accounts, character owners or tombstoned refs.
- **Unbanned:** a stored ban that a **complete** list no longer contains, or a per-user 10026, is lifted. One commit deletes the ban entry, sets the tombstone to `removed` and the lock to `unbanned`. Erased data stays erased. A new profile is possible after verified readmission (`loginGate` no longer flags `removed` as kicked).
- **`discord.js` helpers** (principal file, my copy): `listGuildMembersPage`, `listGuildBansPage`, `guildBan`, and a shared classifier `botGet`.

## 5. Membership reconciliation (D12) and Backup Reconciliation (D14/K4)

**Membership sweep:**
- **Coverage and schedule:**
  - Covers every `db.users` snowflake. The 30-day cut-off does not apply. `isFresh` is unchanged: role-refresh freshness is not touched, and a test proves it.
  - Runs about one minute after start-up, then each hour if the last **complete** pass is older than `MEMBERSHIP_RECONCILE_HOURS` (default 12, capped at 24).
- **Reading members:**
  - `GET /guilds/{g}/members?limit=1000&after=` page by page.
  - Only a complete pass, or an explicit per-user 10007, concludes "not a member". Errors, timeouts and partial passes conclude nothing.
  - A 429 with Retry-After ≤ 5 s is waited out (max 3 retries). A longer one aborts and backs off.
  - Without list access (401/403) there is a bounded per-user fallback (100 accounts, least recently checked first).
- **Rules for registered accounts:**
  - Alternative access is respected: env/Admin officers by id, coaches by id, guest coaches, Alliance officers. These are never locked for missing membership.
  - Only "established" accounts are locked (accepted, stored `inGuild:true`, or owner of a non-mercenary character). Applicants who were never in the guild are not.
  - Losing the member role without acceptance or alternative access also locks (D12 "role eligibility").
- **`hooks.authorizationChanged`** `{key, wasOfficer, isOfficer, authoritative:true, at}` is emitted on:
  - an officer lock (loss)
  - readmission (regain)
  - sweep-observed role changes
  - role-refresh `onChange` (my `server.js` copy).
  It is never emitted on errors.
- **INS-030:**
  - `refreshOne` is kept.
  - `buttonAccessLive` now re-checks ban, lock/erasure (`accessState`) and kick **after** the awaited lookup.
  - The lookup timeout is `min(2000, DISCORD_BUTTON_MEMBER_TIMEOUT_MS || 1500)`.

**Backup Reconciliation (`server-reconcile.js`):**
- **Triggers:**
  - `/api/import`: `begin()` runs before the candidate is published, so the pending state is durable first.
  - A detected DATA_DIR restore: the DATA_DIR binding seq is lower than the ledger `head.json` seq, both read before `openLedger`. This is the freeze's "security-ledger-binding" signal.
- **Classification:** known tombstones are applied automatically, and so are known bans (the lock is applied after publish). Store locks keep the trustworthy original time. Accounts unknown to the live db are restricted (`accessState 'locked'`, characters hidden, sign-in refused) until verified.
- **Discord check:** via the sweep, every scheduler tick (throttled to 10 min) or on demand. An outage marks items `unavailable`, never a conflict. Verified members are released without review. Conflicts carry reason codes and texts.
- **Admin actions** (`admin.needAdmin`; support refused; officer status irrelevant):
  - delete now
  - remaining retention: only when the store lock time equals the item's recorded `lockedAt`; an expired lock is erased now, never restarted
  - bounded locked review: 1..memberData days, then erased; an existing earlier deadline is kept
  - confirmed bulk delete: body `confirm:'DELETE'`
  - finish: `confirm:true`; unresolved records become bounded review locks
  - Every action is audited without personal detail.
- **K4:** no checkpoint channel, no external checkpoint, no full-snapshot detection. See `RECOVERY-GUIDE.md`.

**Maintenance gates (§3.3):**

| Kind | Gated jobs |
|---|---|
| `erasure-job` | Expiry erasures and the retry of started erasures in `tick()`. |
| `personal-data-job` | Readmission, the membership sweep, Discord checks of Backup Reconciliation. |
| Not gated | Protective steps: lock-commit follow-up (revocation, hiding data). |
| `discord-notify` | Not used. No S2 job sends Discord messages. |

## 6. Tests – commands and exact results (all in `/home/claude/r3/s2`, Node 22)

| Command | Result |
|---|---|
| `node --test test/privacy-store-migration.test.js` | 9/9 |
| `node --test test/privacy-lifecycle-v2.test.js` (stub) / `PRIVACY_TEST_STORE=real …` | 9/9 / 9/9 |
| `node --test test/ban-sync-crash.test.js` (GH-X02, real store + real server) | 10/10 |
| `node --test test/membership-reconcile.test.js` | 14/14 |
| `node --test test/membership-ins030-race.test.js` | 2/2 |
| `node --test test/reconcile-backup.test.js` / `reconcile-server` / `reconcile-ui` | 6/6, 1/1, 3/3 |
| `node --test test/privacy-real-store.test.js` (lifecycle + triggers + v2 on the real store) | 60/60 |
| S2 + affected suites together (see §10) | 277/277 |
| `npm test` (final) | 876/876 (see §10) |

Reproduce-then-fix evidence:
- **GH-X02 on `base`:**
  - Script `/tmp/repro/x02-base.js` (outside the packages, runs base code against temp dirs; base unchanged, verified with `find -newer`).
  - After an A2 `putBan` commit with no revocation, the old session still answered **`/api/state` 200**.
  - On s2 the same situation (`banAndLock` only, then restart) gives **401** and refused sign-in (`ban-sync-crash` test 10).
- **INS-030 fixes:** in my copy I reverted each fix temporarily, and `membership-ins030-race.test.js` failed both:
  - "interaction answered after 10011 ms"
  - "refused at the point of action: We could not find your character…"
  Restored: 2/2.
- **Directed notices:** base `collectPerson` has no `directedNotices` field. The new test asserts it.
- **F1 on the v2 expiry path:** added; passes on stub and real store.

Crash points covered by `ban-sync-crash.test.js` (each followed by a restart: memory lost, last durable db, store reopened):
- inside the ban commit (`afterNext`, `afterAnchor`, `afterRename`)
- after the commit, before revocation
- during revocation
- after revocation, before it is recorded
- while saving hidden characters
- in an `authorizationChanged` subscriber

After restart, every case asserts the same things:
- the account is refused
- an old-iat session is refused, and so is a new one
- sign-in is refused
- eligibility is `ineligible`
- the deadline equals `lockedAt + 14 d` and `tick()` never moves it
- `tick()` completes revocation and hiding
- loot qualification is preserved
- expiry erases, keeps the ban and leaves tombstone `ban`

## 7. Adapted existing assertions (each intentional, D11/D13/D18)

| Test | Was | Now |
|---|---|---|
| `privacy-store.test.js` bans test | ban stores reason/createdBy; 400 on bad reason; tombstone keeps `ban` after unban | reason/actor accepted but **not stored**; source validated; tombstone `ban→removed` on unban (D13) |
| `privacy-store.test.js` crash/compaction tests (3 asserts) | `ban(ref).reason === 'retry'/'anchored'/'kept'` | presence of the ban (no reason text exists any more) |
| `privacy-lifecycle.test.js` (8 tests: kick carry-forward, policyFromEnv, policy unset/set, rejoin cancels, old acceptance, cancel, store recovery) | v1 grace queue (`awaiting-policy`, `PRIVACY_DEPARTURE_GRACE_HOURS`, ban erased at once) | lock with fixed 14-day deadline; expiry erasure; Discord ban locks; readmission; locks adopted after recovery. Each rewritten test carries a `D11 adaptation` comment. |
| `privacy-triggers.test.js` | "queued" = pending ops; erasure after grace; rejoin cancels the queued op | "queued" = ops + locks (every "nothing queued" check now also asserts no lock); erasure after 14 d; rejoin readmits |
| `privacy-routes.test.js` audit test | cancel of a queued kick case audited | a kick locks, so cancel answers 404 with no audit entry |
| `privacy-server.test.js` | `automaticErasure:'awaiting-policy'`; kick queued + cancellable; invalid grace env refuses start | `'retention'`, `memberDataDays:14`; kick locks (deadline 14 d, old session 401, cancel 404); the env var is ignored with a warning |
| `ban-ledger.test.js` (rewritten) | GuildHub POST ban/unban routes | routes 404; GET admin-only (officer ≠ admin → 403); bans synced from Discord; data locked, not erased; Discord reason never stored. Kept: kick never bans, session revoked, sign-in/acceptance refused, survives restart + old-backup import, unban → sign-in, stale privacy-state fails closed |
| `review-authz-matrix.test.js` | rows for POST ban/unban | those rows removed (routes no longer exist; their 404 is asserted in `ban-ledger`); the 5 new admin reconcile routes added; all other assertions unchanged |
| `review-trigger-safety.test.js` | departure = 1 pending op; grace unset → never executes | departure = 1 lock; erased exactly at the 14-day window end |
| `security-hotfix2-bypass.test.js` B05 precondition (unassigned file) | the old session of a departed member still answers as `applicant` | 401 (refused at lock commit, D11) **or** applicant; the RSVP-refusal assertions are unchanged |

`review-f1*`, `review-f2`, `review-f3` and `review-f5` are unchanged and green.

## 8. Deviations and limitations

1. **API additions beyond §3.4.** Lifecycle: `sessionAllowed`, `lockAccount`, `applyDiscordBan/Unban`, `liveObservation`, `isRestoreRestricted`, `hideCharacters/restoreCharacters`, `memberDataDays`, `refOf`, `bannedRefs`. Store: `peek`, the lock and reconciliation methods. `eligibility()` returns `eligible` for an applicant who owns an active **mercenary** character (existing mercenary attendance).
2. **`requestErasure(key, {trigger:'departure'|'kick'})` now locks.** The kick route is unchanged and therefore locks. Triggers `request`, `reconcile`, `review`, `removed` and `ban` erase immediately (`ban` is used by expiry).
3. **No `demotion` lock.** Officer demotion emits `authorizationChanged` only; member data is not locked. S3 owns attribution.
4. **Restore detection** compares the DATA_DIR binding with the ledger head. A crash between the two checkpoint writes gives one false positive, which costs one reconciliation. A `db.json`-only swap is not detected; tombstones and locks still apply at boot.
5. **Admin UI:** `S.user.isAdmin` is not added to `/api/state`. The panel shows the server's 403 for non-admins.
6. **Safe-Mode allowlist** for the reconcile routes is not changed; that is S1's part of `server-privacy.js`. In Safe Mode the store is unreadable, so reconciliation cannot run anyway.
7. **Never-registered banned ids** are not stored. They can only reach the applicant page as non-members.
8. **Not tested:** real Discord (K1 runtime), Docker, real power loss of the whole server process during a sweep. GH-X02 store phases and step crashes are covered; the server-level crash is simulated by an offline commit.

## 9. Proposed shared-file changes (principal reconciles)

### `server.js` (13 hunks, diff order)

1. **@@ -177** – declare `retention, maintenance, admin, backupReconcile, membershipReconcile, restoreDetected`.
2. **@@ -297** – before `openLedger`: read the seq of `DATA_DIR/security-ledger-binding.json` and `head.json`. Binding < head ⇒ `restoreDetected`.
3. **@@ -304** – `PRIVACY_DEPARTURE_GRACE_HOURS` is warned and ignored (`policyFromEnv` is removed). `retention` comes from `./retention-settings` or a defaults-only fallback. The store opens with `lockDays: () => retention.get('memberData')`. `maintenance` comes from `./maintenance` or a fallback (allows only while the store is healthy). The lifecycle gets `decide`, `retention`, `maintenance` and the `authorizationChanged` hook getter.
4. **@@ -367** – `readToken()`: after `access.resolve`, `privacy.sessionAllowed(u.key, sessionGuard.issuedAt(payload))` for Discord sessions (GH-X02).
5. **@@ -388** – `buttonAccessLive`: refuse non-`active` `accessState` up front. Clamp the timeout to ≤ 2000 ms. Re-check ban/accessState/kick after the awaited `refreshOne`.
6. **@@ -480** – role-refresh `onChange`: emit `hooks.authorizationChanged` on officer loss/regain.
7. **@@ -508** – `hooks.authorizationChanged: []`.
8. **@@ -816** – `admin` = `./admin-auth` or an env-allowlist-only fallback (fail closed: Discord session, not support/alliance/kicked, `accessState` active). `banCtx = {route, need, store, needAdmin, syncStatus}`.
9. **@@ -1484** – `/api/import`: `backupReconcile.begin(candidate, {trigger:'import', liveUsers})` before `privacy.reconcile`.
10. **@@ -1501** – after the import commit: `afterCommit()`, a forced Discord check, and `reconciliation` in the response.
11. **@@ -2038** – `featuresCtx.hiddenOwner(owner, {officer})`.
12. **@@ -2049** – create and start `membershipReconcile`, using env `MEMBERSHIP_RECONCILE_HOURS`, `MEMBERSHIP_TICK_MS`, `MEMBERSHIP_FIRST_DELAY_MS`, `MEMBERSHIP_PAGE_DELAY_MS`. Create `backupReconcile` and install the reconcile routes. On `restoreDetected` call `begin(db, {trigger:'restore'})`. Push the tick hook.
13. **@@ -2171** – OAuth: `loginGate(u.id, {inGuild, role})` with `role = member` for an in-guild accepted, non-kicked account (as in `access.js`).

When S1 merges, delete the fallbacks in hunks 3 and 8 and keep only the `require` path.

### `server-features.js` (2 hunks)

- **@@ -91** – a per-request `hiddenOwner` cache in `stateFor`.
- **@@ -115** – the roster filter `!hiddenOwner(m.owner)`.

### `discord.js` (1 hunk, @@ -302)

- `botGet`, `listGuildMembersPage`, `listGuildBansPage`, `guildBan`, and the export list.

### `public/index.html` (1 hunk)

- `<script src="/privacy-reconcile.js">` after `tickets.js`.
- The panel finds or creates the single `privacy` / "Privacy & Recovery" `ADMIN_CATEGORIES` entry, so S1's `privacy-admin.js` can add its panels in any load order.

### `package.json` (1 hunk)

- Append the 8 new test files.

### `test/fake-discord.js` (2 hunks, unassigned helper)

- Off-by-default member list and ban list/per-user endpoints with failure modes, plus `memberHold` (held lookup). Older tests see identical behaviour.

### `test/security-hotfix2-bypass.test.js` (1 hunk, unassigned)

- B05 precondition, see §7.

### Docs (principal)

- `README.md`, `DATA-INVENTORY.md` and `TICKET-CENTER.md` still mention `PRIVACY_DEPARTURE_GRACE_HOURS` and the v1 ban routes. They should point to the retention settings, Discord-only bans and `RECOVERY-GUIDE.md`.

## 10. Final results

**Targeted run.** Concurrency 4, 277 tests: **277 pass, 0 fail**. Files:
- `test/privacy-*.test.js`
- `test/ban-*.test.js`
- `test/membership-*.test.js`
- `test/reconcile-*.test.js`
- `test/review-*.test.js`
- `ins030-event-button-membership`, `role-refresh`, `discord`, `loa-access-boundaries`, `security-hotfix2-bypass`

**`npm test` runs:**

| Run | Result |
|---|---|
| Final, after all changes | **876 tests, 876 pass, 0 fail, 0 cancelled, 0 skipped**, exit 0, 109.9 s. `mega-stress` passed in this run. |
| Earlier: #1, before the officer-roster/kick-readmission fixes | 866 tests, 861 pass, 5 fail: the kick/re-apply flow in `discord.test.js` (3 tests), `loa-access-boundaries` B2, `security-hotfix2-bypass` B05. All were fixed (§2 lock effects, kick readmission) or adapted (§7 B05). |
| Earlier: #2 | 866 tests, 865 pass, 1 fail: `skillcores.test.js` "Startup timeout". |

**`skillcores` failure in run #2:**
- **What happened:** the runner hung because the server child never listened. The test picks a random port 40000–60000 without a free-port check, and `server.js` keeps running after an uncaught listen error. I killed the orphan server process.
- **Harness:** the test's harness is identical to `base` (diffed).
- **Rerun:** alone, 5/5. In the final full run it passed.
- **Classification:** a pre-existing port-collision flake class. `mega-stress` did not fail in any of my runs.

## 11. Open questions

1. Should Discord-banned ids that never used GuildHub be stored as refs, to refuse even applicant sign-in? Currently they are not stored (minimization).
2. **Tombstone review flag:** still 45 days (`TOMBSTONE_REVIEW_MS`, a flag only). D18 says "while restorable". Should it become `appBackups` + buffer?
3. **Mercenary eligibility:** is an applicant with an active mercenary character `eligible` for attendance finalization (S4)?
4. **Demotion:** should a confirmed officer demotion ever lock member data? Currently it only emits `authorizationChanged` (D16 is S3).
5. **"Confirm & Continue" during a Discord outage:** the server allows it and turns every unverified record into a bounded review lock. Should finish be refused until one complete Discord check has succeeded?

## 12. Owner clarifications Q1–Q5 (2026-11-25, 19:52) – applied by the principal

| Q | Requirement | Status in S2 |
|---|---|---|
| Q1 | No persistent ban records for unknown people; Discord stays authoritative; unknown banned people get no access and no profile | Added: a live Discord per-user ban check at OAuth sign-in for non-members. Ban ⇒ refused. Unverifiable ⇒ refused (fail closed), before any profile or session exists. `test/signin-unknown-ban-q1.test.js`, which fails on the pre-fix `server.js`. The fake Discord now answers per-user ban lookups like real Discord by default (404/10026). |
| Q2 | Keep the 45-day review reminder (informational only); tombstones are never auto-deleted | Already so (`TOMBSTONE_REVIEW_MS`, flag only). No change. |
| Q3 | Mercenaries: tracked, shown in "Who got tracked", but no attendance credit, statistics or loot qualification | Belongs to S4 (attendance). Forwarded. |
| Q4 | Demotion never triggers the member lock or erasure lifecycle | Already so: demotion only emits `authorizationChanged`. Officer-derived permissions follow the existing live role check. |
| Q5 | Application restore: Confirm & Continue blocked until the reconciliation has completed successfully; no deletion because of an outage; retries allowed | Fixed: `finish` refuses with 409 `reconciliation-incomplete` while Discord is incomplete or any record is still unverified. `test/reconcile-outage-q5.test.js` fails on the pre-fix code (200). `test/reconcile-backup.test.js` was adapted because it encoded the superseded behavior. Override boundary: belongs to S1. |

Full suite after Q1/Q5: run, see `/home/claude/r3/s2-q-full.log` (878 tests). The only failure was the superseded `reconcile-backup` expectation, adapted above (6/6 after the change).
