# CHANGES – Remediation r8 (GuildHub release candidate)

Working tree `/home/ubuntu/dev/work`, baseline `/home/ubuntu/dev/baseline-frozen` (958/958). No Git, no network, no deployment, synthetic IDs only. Every test run was done as `ubuntu` on Node v24.21.0.

**Final result: 979/979 in two consecutive full runs** (`/home/ubuntu/dev/r8-final-run1.log` 124.0 s, `r8-final-run2.log` 121.8 s; 0 fail, 0 cancelled). Baseline 958 + 21 new r8 tests. Checkpoints after every item are in `PROGRESS.txt`; the last snapshot is `/home/ubuntu/dev/ckpt-latest`.

The probe files `test/zz-probe-{erase,export,rsvp}.test.js` (not in `npm test`) were removed. They are superseded by the regression tests for items 1–3.

New r8 tests, all in `npm test`:

| Test file | Item |
|---|---|
| `r8-privacy-admin` | 1 |
| `r8-backup-admin` | 2 |
| `r8-backup-roundtrip` | 2 |
| `r8-rsvp-fallback` | 3 |
| `r8-role-refresh-safemode` | 4 |
| `r8-roleref-departure` | 5 |
| `r8-restore-admin-deadlock` | 6 |
| `r8-audit-retention` | 7 |
| `r8-override-o1` | 8 |
| `r8-ticket-admin-applicant` | 9 |
| `r8-ticket-o2` | 10 |
| `r8-admin-permissions` | 11 |
| `r8-onecharacter-admin` | 11 |
| `r8-ticket-text-review` | 12 |
| `r8-harness-start` | 13 |

New helpers:
- `test/helpers/server-start.js`
- `test/helpers/passcode-db.js`

New module: `audit-retention.js`.

---

## 1. Privacy erase, cancel and per-person export are administrator-only

- **Root cause:** `server-privacy.js` registered these three routes with `{officer:true}`.
- **Fix:** `POST /api/admin/privacy/erase`, `POST /api/admin/privacy/cancel` and `GET /api/admin/privacy/export` now use `{admin:true}`, which runs `admin.needAdmin` and is checked live in Safe Mode.
  - The queue view `GET /api/admin/privacy` stays an officer route.
  - Support sessions are still refused.
  - Audit texts say "An administrator…".
  - **UI:** there is no client control for these three actions (only the reconcile panel exists), so nothing needed hiding.
- **Test:** `r8-privacy-admin`. A plain officer (env officer by ID) gets 403 and nothing is erased. The allowlisted admin succeeds. Audit entries contain no names.
- **Failing before:** `officer erase: {"opId":…,"state":"done"} actual: 200, expected: 403`
- **Changed pre-existing assertions:**
  - `privacy-routes` (route options): the queue route is officer, the other three are admin. Why: this item.
  - `privacy-server`: the acting officer O is on the allowlist. The Safe Mode part restarts with `DISCORD_ADMIN_USER_IDS=''`, so it still checks a plain officer as before.
  - `review-f1-e2e-kick-erasure`: allowlist env added.

## 2. P4: full backup export, import and restore are administrator-only

- **Root cause:** `GET /api/export` and `POST /api/import` used `{officer:true}`. A plain officer could export the full db, including restored data that was restricted to administrators while a reconciliation was pending.
- **Fix:**
  - Both routes use `{admin:true}`. There is no other restore endpoint (the ticket operator backup was already admin-only).
  - `GET /api/admin/duplicate-characters` (an officer inspection view) now hides owners for which `featuresCtx.hiddenOwner(...,{officer:true})` is true (restricted restored data and erased leftovers), unless the caller is an admin.
  - Other export-like routes: the per-ticket export is unchanged (S3 design). The person export is item 1. `/api/state` was already filtered.
  - **UI:** the Backup panel renders only for `S.user.isAdmin`.
- **Tests:**
  - `r8-backup-admin`: officer export and import get 403 and nothing changes. During a pending reconciliation the officer sees no restored data in export, state or the duplicate view. The admin export stays complete.
  - `r8-backup-roundtrip`: the round-trip guarantees that passcode-mode tests used to prove, now run by an admin in Discord mode.
- **Failing before:** `officer export: {"nextId":500,"members":[…]} actual: 200, expected: 403`
- **Changed pre-existing assertions:**
  - **Passcode mode** (no administrators are possible there, K2):
    - `api.test` "export and import round-trip everything" became "…administrator-only: passcode officer 403". The round trip moved unchanged to `r8-backup-roundtrip`.
    - `compliance` "a backup brings back everything" became a 403 test; it moved the same way.
    - `tickets.test`: the database export/import part asserts 403; the "no tickets in export / import leaves tickets" checks moved.
    - `compliance`, `attendance-integrity`, `attendance-rework` used export plus import only to seed or backdate data. They now edit `db.json` directly: stop the server, edit, start again (`helpers/passcode-db.js`).
  - **Discord mode:** the acting officer was added to `DISCORD_ADMIN_USER_IDS` in:
    - `b04-bypass`, `b04-invites`, `hotfix5-security`, `loa-content`
    - `privacy-store-minimization`, `restore-safety`
    - `security-hotfix2`, `security-hotfix2-bypass`, `ins030-event-button-membership`
    - `security-ledger-integration`, `security-ledger-rc3`, `security-ledger-rc4`
  - **`security-ledger-rc4`:** without the allowlist its export snapshot comparisons would silently compare two 403 bodies.
  - **Probe route changed:** `security-hotfix2` SA-01, SA-02a and SA-02b and `security-hotfix2-bypass` B10 used `/api/export` to prove "has officer rights". They now probe the officer-only `/api/admin/audit`, and SA-01 additionally asserts that the officer gets 403 on export.
  - `tickets-review`: the K2/Q4 test takes its exports as administrator ADM.

## 3. The RSVP fallback credits only eligible members

- **Root cause:** the scheduler's "no PIN, RSVP fallback" credited every "yes" RSVP, including locked members, mercenaries and members whose eligibility was unknown.
- **Fix:** `rsvpFallbackCredit(ev)` in `server.js` applies the S4 voice-commit rules. A candidate is credited only if:
  - the character exists, is active and is not a mercenary;
  - `privacy.eligibility(owner)==='eligible'`;
  - `accessState==='active'`, re-checked at the write.

  Any `unknown` eligibility defers the event: nothing is credited, `autoAttended` stays false and the next tick retries. Reminders for that event still run.
- **Test:** `r8-rsvp-fallback`. A locked member (kicked, with a stale active flag), a registered mercenary and an eligible member are set up. In readable recovery with the override, every eligibility is unknown, so the event is deferred. With the healthy store it finalizes for the eligible member only, with points to match.
- **Failing before:** `eligibility unknown: nothing credited actual: [10, 13, 20], expected: []`
- **Changed assertions:** none.
- **Note:** the tick window is 24 h. An event that stays deferred longer is left for an officer, like an unconfirmed PIN event.

## 4. The role refresh is gated in Safe Mode

- **Root cause:** `roleRefresh.start()` ran its sweep outside the gated scheduler. In Safe Mode it still wrote roles and membership, and could lock accounts through `onChange`.
- **Fix:**
  - `role-refresh.js` takes a new `allowed()` option. A tick where it returns false reads and changes nothing; it is counted as `paused` / `pausedTicks` in stats. A throwing gate counts as false.
  - `server.js` passes `maintenance.allows('personal-data-job')`.
  - `refreshOne` is not gated, so admin live checks and RSVP buttons keep working.
- **Test:** `r8-role-refresh-safemode`.
  - Unit test of the gate.
  - E2E in Safe Mode (`state-missing`): no member lookups by the sweep and stored roles untouched. A role-based admin still passes the gate through a live `refreshOne`.
- **Failing before** (run on the item-3 checkpoint):
  - Unit: `actual: [0, undefined, 1, 1], expected: [1, 1, 0, 0]`
  - E2E: `no role-refresh lookups in Safe Mode actual: 24`
- **Changed assertions:** none.

## 5. Role-refresh departures respect alternative access

- **Root cause:** `observeMembership` called `requestErasure(...'departure')` directly. That bypassed the alternative-access and "established account" checks in `membership-reconcile.js`.
- **Fix:**
  - New exported function `membership-reconcile.departureLockable(db, key, rec, alt)`. It is used by the membership sweep and by `privacy-lifecycle.observeMembership`, with `before.inGuild`.
  - The lifecycle's previously unused `hasAlternativeAccess` option is now wired by `server.js` (`defaultAlternativeAccess`).
  - An error never locks.
- **Test:** `r8-roleref-departure`. Unit test of the rule. In the E2E, an env officer by ID who leaves Discord is not locked and keeps access; an ordinary member who leaves is still locked.
- **Failing before:** `the env officer by ID is not locked: [["lock","departure","…102"],["lock","departure","…103"]]`
- **Changed assertions:** none.

## 6. Restore deadlock for the emergency admin

- **Root cause:** after a detected restore, every restored account is reconciliation-pending, so `accessState` reads `locked`. Three places then refused the allowlisted admin:
  - `admin-auth` refused them as admin;
  - `readToken` / `sessionAllowed` refused their session;
  - `loginGate` refused their sign-in.

  That left nobody who could resolve the reconciliation.
- **Fix:**
  - `admin-auth` gets `isAllowlisted()` and `restoreRestrictedOnly(key)`: the key is env-allowlisted AND `privacy.isRestoreRestricted` (no lock, ban or erasure behind it). That case is not a refusal in `baseRefusal`.
  - `readToken` makes the same exemption.
  - `loginGate(key, {…, emergencyAdmin})` skips only the reconciliation-pending refusal.
  - Real locks, bans and erasures still refuse. Role admins and everyone else still need live verification.
  - The admin's restored data stays hidden from others (`hiddenOwner` is unchanged).
- **Test:** `r8-restore-admin-deadlock`.
  - The non-member allowlisted admin keeps their session, stays admin and can sign in again.
  - Their restored character stays hidden from an officer.
  - The restored sessions of a role admin and of a member are refused; the role admin is accepted after a live sign-in.
- **Failing before:** `actual: 401, expected: 200`
- **Changed assertions:** none.

## 7. K3 audit-log retention

- **Fix:**
  - New `audit-retention.js` with two functions:
    - `pruneAuditLog`: removes entries strictly older than the window. The cutoff entry and entries with an undatable timestamp are kept.
    - `pruneOverrideLog`: prunes the JSONL `maintenance-override.log`; it is rewritten atomically with mode 0600.
  - A `server.js` tick hook of kind **`erasure-job`** (paused in Safe Mode) uses `retention.get('auditLogs')`.
  - The pruning itself is audited as `privacy.retention.audit-prune`, with counts and days only.
  - The Security Ledger's immutable audit mirror is not pruned (integrity, D18). No backup job was invented.
- **Test:** `r8-audit-retention`.
  - Unit bounds test.
  - E2E: the 90-day default; a 30-day setting applies and 29 is refused; the override log is pruned; the prune audit carries no names.
  - E2E: nothing is pruned in Safe Mode, and `skipped['erasure-job']` increases.
- **Failing before:** `entries older than 90 days removed … actual: false`, and `"erasure-job":0` skipped.
- **Changed assertions:** none.

## 8. Emergency override: restored data and O1

### 8a: refusal after a restore, and per-recipient gates

- `maintenance.js` takes a new `overrideBlock()` option. While it names a reason:
  - activation is refused with a clear 409;
  - an active override becomes ineffective;
  - `state().overrideBlocked` is exposed.
- `server.js` blocks when a DATA_DIR restore was detected AND one of these holds: the startup scrub was skipped (Safe Mode at boot), the store is unreadable, or Backup Reconciliation is pending.
- Reminder recipients are gated per owner on `accessState==='active'`. The RSVP fallback does the same (item 3).

### 8b: O1 reopens normal app access during an effective override

- The Safe Mode HTTP gate lets requests through to normal authentication and authorization while `overrideEffective`. Nothing else is relaxed:
  - **No sign-in bypass:** sign-in in Safe Mode stays administrator-only.
  - **Restricted data stays restricted:** while the store is unreadable, `readToken` refuses sessions of owners whose characters carry the lifecycle's `privacyLocked` marker (locked or restricted-restored). The allowlisted admin is exempt. `hiddenOwner` hides those owners from everyone during the override.
  - **Persistent warning:** non-admins get a minimal `maintenance` object (`{override:{active}}`, with no reason or key) and see a persistent banner.
  - **UI text:** the Safe Mode panel, dialog and banner text were updated. `app.js` clears a stale `S.maintenance`.

### Tests and evidence

- **Test:** `r8-override-o1`.
  - Officer and member get 503 before the override, 200 during it and 503 after it ends.
  - The restored account stays blocked and hidden; sign-in is still refused for non-admins.
  - The reminder job runs but messages nobody whose state is unknown.
  - After a detected restore in Safe Mode, activation gets 409 with a clear message.
- **Failing before:**
  - `officer has access during the override actual: 503, expected: 200`
  - After O1 only: `reminderLog[0].sent actual: 1, expected: 0`
- **Changed pre-existing assertions:** `safemode-override`.
  - Officer and member `/api/state` during the override: 503 became 200 (owner decision O1). A 503 assertion after the restart was added.
  - "member reminded": the per-recipient gate (8a) makes `accessState` `unknown` in readable recovery, so no DM is sent. The job's resumption is now proven by its reminder log entry.

## 9. Ticket administrator routes for a non-member admin

- **Root cause:** `registerAdmin` routes hit the generic gate "applicants reach nothing but the application" before `admin.needAdmin` ran.
- **Fix:** `registerAdmin` registers with `{applicant:true}`, so `admin.needAdmin` alone decides. Officer routes (`register`) are unchanged.
- **Test:** `r8-ticket-admin-applicant`.
  - The non-member admin reaches the review and backup routes.
  - Applicants and plain officers get 403.
  - No officer route opens for the non-member admin or for applicants.
- **Failing before:** `{"error":"Your application has to be accepted first."} actual: 403`
- **Changed assertions:** none.

## 10. O2: permanent ticket deletion and purge are administrator-only

- **Fix:** `DELETE /api/tickets/:id` and `POST /api/tickets/retention/purge-unreferenced` now use `registerAdmin`. Officers keep the close and archive workflow and the read-only retention view.
- **UI:** the "Delete ticket…" item and the purge button show only for admins.
- **Docs:** the deletion and purge rows in `TICKET-CENTER.md` were updated, and a stale line ("an officer reviews screenshots") was corrected.
- **Test:** `r8-ticket-o2`.
- **Failing before:** `officer delete … actual: 200, expected: 403`
- **Changed assertions:** `tickets-lifecycle`.
  - The in-process purge/delete test awaits the now-async admin routes; officer Otto gets 403.
  - In the Discord authz test, the officer gets 403 and the allowlisted ADM deletes.

## 11. P1–P6 permission table

**Category visibility never grants authority:** the server enforces every route.

| Rule | Route | Old | New |
|---|---|---|---|
| P1 | `PUT /api/admin/officers` | officer | **admin** |
| P2 | `PUT /api/admin/coaches`, `POST /api/admin/coach-links`, `DELETE /api/admin/coach-links/:id`, `GET`/`POST /api/admin/guest-invites`, `DELETE /api/admin/guest-invites/:id`, `PUT /api/guest-coaches/:id/class`, `DELETE /api/guest-coaches/:id` | officer | **officer or admin** (new route option `officerOrAdmin`) |
| P3 | `POST /api/admin/support-access/generate`, `…/revoke` | officer | **admin** |
| P3 | `GET /api/admin/support-access` (status) | officer | officer (unchanged) |
| P4 | `GET /api/export`, `POST /api/import` | officer | **admin** (item 2) |
| P5 | `POST /api/admin/enforce-one-character` (system-wide destructive) | officer | **admin** |
| P5 | `GET /api/admin/duplicate-characters` (inspect) | officer | officer (now filtered, item 2) |
| P5 | Ticket delete / purge | officer | **admin** (O2, item 10) |
| P6 | `PUT /api/settings`, `/api/admin/discord`, `/api/admin/mercenaries`, compliance, gear and other settings, `GET /api/admin/diagnostics`, `POST /api/admin/link-owner` (targeted ownership fix, not system-wide) | officer | officer (unchanged) |

- **UI:**
  - The Officers form is read-only for non-admins.
  - The SupportAI generate and revoke buttons show only for admins.
  - The dormant one-character repair panel stays unexposed, and its apply button is admin-only.
- **Tests:**
  - `r8-admin-permissions` checks every boundary: officer 403 and admin 200 where changed; unchanged routes stay as they were; an admin is not an officer for general settings.
  - `r8-onecharacter-admin` holds the cleanup-cascade assertions moved from `onecharacter`.
- **Failing before:** `P1 officer actual: 200, expected: 403`
- **Changed pre-existing assertions:**
  - **Officer grants by an admin (P1):**
    - `tickets-review`: ADM changes the officer grants; LEAD gets 403.
    - `discord.test`: A is allowlisted.
    - `tickets-access`, `private-uploads`, `security-ledger-rc4`: allowlist env added.
  - **Passcode-mode SupportAI tests (P3):**
    - Affected: `support-read-only`, `support-visibility`, `support-otp-api`, the `tickets-access` and `tickets-lifecycle` support tests.
    - Each now asserts officer generate → 403.
    - The code is then issued operator-side with the server stopped, through the same ledger-backed `support-grants` module. This is `helpers/passcode-db.js` `operatorSupportCode`; it adds no HTTP backdoor.
    - In `support-otp-api`, the renew, revoke and audit assertions moved to its Discord test, where the admin acts.
  - **`onecharacter` cleanup test (P5):** it became "officer and member 403, nothing removed"; the cascade moved to `r8-onecharacter-admin`.
  - The `api.test.js` harness now uses the helper.

## 12. Ticket free-text review deadline

- **Fix** (`server-tickets.js`):
  - **What is flagged:** a text review records the personal items (`items: {fields, comments}`):
    - free-text fields (description, steps, expected, actual, notes, diagnostics) that the anonymization changed, or that the lost person wrote;
    - notes that mentioned the person or were written by them;
    - for `restore-unverified`: every such item from before the tombstone.
  - **What is never flagged:** title, module, versions, type, status and history. These are technical content.
  - **Deadline:** `due = since + unreviewedAttachments` (default 14), fixed at the start of the review.
  - **While pending:**
    - flagged items are withheld from the officer detail, export preview and download;
    - they cannot be edited (409); the unchanged placeholder is ignored;
    - admins read them through the new `GET /api/tickets/review/:tid/text`.
  - **At the deadline** (hourly retention run, paused in Safe Mode): only the flagged items are replaced by a neutral marker. A System history entry is written, and the audit `ticket.retention.text` carries counts and IDs only. Everything else is retained.
  - **Legacy reviews:** pending reviews without an item list are normalized once and treated fail-closed (all personal fields).
  - **UI:** the admin dialog shows the flagged text and the deadline; the officer privacy box mentions the removal date.
  - **Docs:** `TICKET-CENTER.md` documents this.
- **Test:** `r8-ticket-text-review`. It checks the configured and default deadline, withholding in view, export and edit, admin access, that a setting change does not move the deadline, the Safe Mode pause, that only flagged items are removed, idempotence, and that a "keep" before the deadline is never removed.
- **Failing before:** `due … actual: undefined`
- **Changed pre-existing assertions:**
  - `tickets-lifecycle`:
    - anonymized text is read through the admin review route or the stored copy, and the officer view is asserted as withheld;
    - the retention audit lists now include `ticket.retention.text`.
  - `tickets-review`:
    - diagnostics are read from the stored copy plus a withheld assertion;
    - the free-text review step moved before the 15-day jump, because unreviewed text now expires at that deadline.
  - `tickets-privacy`: notes and description are read through the admin route; the export shows the withheld marker instead of the anonymized note.

## 13. Test harness start-up

- **Fix:** new `test/helpers/server-start.js` `waitForServer()`, with the same semantics as party-stress:
  - a 20 s limit;
  - on a timeout, an early exit or a spawn error, the child is killed with SIGKILL and its close awaited before the rejection;
  - listeners are removed;
  - data directories (and local fakes, where applicable) are removed on failure.
- **Applied to 26 harnesses**, including `hf2-helpers.js`, `ticket-helpers.js`, `potentials`, `skillcores`, `alliance-*`, and `security-ledger-integration`, which had no limit at all.
- **Stop functions** no longer wait for the `exit` of a child that has already exited.
- **Hang found and fixed during the work:** a first version of my own `passcode-db` helper removed `exit` listeners on later stdout chunks, which hung `compliance` under parallel load. Restarts now bind `PORT=0`, so there is no port reuse race.
- **Assertions:** unchanged.
- **Test:** `r8-harness-start` (helper behaviour plus a structural check over all spawning harnesses).
- **Failing before** (on the item-12 checkpoint): `Cannot find module './helpers/server-start'`, and 26 harnesses listed as uncorrected.

---

## Not fixed / open questions

1. **Passcode/demo mode now has no in-app full backup, import, SupportAI codes, officer-grant management or cleanup.** This follows strictly from K2 (passcode sessions are never admins) together with P1/P3/P4/P5. Operators back up `DATA_DIR`; the README now says so. Should demo mode get an operator CLI?
2. **Under an effective override every `accessState` is `unknown`** (the store cannot be read). The per-recipient gate (8a) therefore sends no reminders and the RSVP fallback defers. PIN DMs and the daily schedule post still resume. Is that the intended outcome of combining 8a with O1?
3. **O1 reopens access for existing sessions only.** New non-admin sign-ins stay refused in Safe Mode, because `loginGate` needs the store to rule out tombstones, bans and running erasures. Confirm.
4. **During the override, locked and restricted-restored owners cannot be told apart** (both are recognized by `privacyLocked`). Both are hidden from everyone, including admins in the roster, and both have their sessions refused. This is stricter than normal mode, where officers see locked members as inactive.
5. **A non-officer admin sees only Privacy & Recovery in the Admin UI** (`integration-s1-s3` asserts this). The Backup panel and the Officers form are therefore reachable in the UI only for admins who are also officers, although the server routes accept any admin.
6. **Item 12 scope:** title, module and version are treated as technical and are never withheld or removed (names in them are scrubbed automatically). History entries are retained. There is no exception flag for text, unlike attachments. Confirm.
7. **`POST /api/admin/link-owner`** (a targeted ownership correction) was left an officer route under P6. Should it count as a P5 "destructive correction"?
8. **The audit log of a restored backup** (`/api/admin/audit`, an officer route) can still show restored entries about restricted accounts. It is not filtered per account (out of scope here).
9. **A permanently deferred RSVP-fallback event** (eligibility unknown for more than 24 h) is never finalized automatically and stays for an officer to resolve.
