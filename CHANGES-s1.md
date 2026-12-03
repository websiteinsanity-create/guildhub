# CHANGES – S1: Admin authorization, Retention settings, Safe Mode (D18, D19, K2 Option C, K3, Q5)

Package S1 of the combined release. Base: `/home/claude/r3/s2-frozen` (S2 result, re-seeded per ARCHITECTURE-FREEZE-R §4).
Diff: `/home/claude/r3/s1.diff` (`diff -ruN s2-frozen s1 -x data -x node_modules`). No network, no real IDs, no deployment.

## 1. Files

| File | Owner | Change |
|---|---|---|
| `admin-auth.js` | S1 (new) | K2 Option C administrator authorization (§3.1 API + `publicConfig`, `loginCandidate`). |
| `retention-settings.js` | S1 (new) | D18/K3 bounded retention settings (§3.2 API + `check`, `policyManaged`). |
| `maintenance.js` | S1 (new) | D19 Safe Mode gate and emergency override (§3.3 API + `deactivateOverride`, `noteTick`). |
| `server-admin-privacy.js` | S1 (new) | Admin routes: retention GET/PUT, maintenance GET, override activate/end. |
| `public/privacy-admin.js`, `public/privacy-admin.css` | S1 (new) | Admin > Privacy & Recovery: "Privacy Safe Mode" and "Data Retention Settings" panels, global integrity banner. |
| `server.js` | Principal | Proposed hunks (§7). S2's fallbacks are removed and the real modules are wired. |
| `server-shotcaller.js` | S4 | One proposed hunk (§7): voice-check persistence gate. This is a cross-owner hunk, listed as a deviation. |
| `public/app.js`, `public/index.html`, `package.json` | Principal | Proposed hunks (§7). |
| `test/ban-ledger.test.js` | S2 | One justified assertion change (§6). |
| 8 new test files | S1 | See §5. |

`server-privacy.js` (the safe-mode allowlist) is **unchanged**. The admin bypass lives in the server.js gate, so the `safeModeBlocks()` contract and its existing test stay the same.

## 2. Admin authorization (`admin-auth.js`, K2 Option C)

- **Admin paths.** An admin is a verified, Discord-authenticated session that qualifies on one of two paths:
  - **Role path:** the account has a role from `DISCORD_ADMIN_ROLE_ID`, and the roles are verified.
    - In normal operation they must be fresh per `roleRefresh.isFresh`. Otherwise a bounded live `refreshOne` check runs (default 1500 ms, `DISCORD_ADMIN_CHECK_TIMEOUT_MS` ≤ 5000).
    - In Safe Mode (`live:true`) Discord must have answered within the last ≤ 60 s.
  - **Allowlist path:** the account is on `DISCORD_ADMIN_USER_IDS`. This list is read only from the environment.
- **Fail closed.**
  - Role removed ⇒ not admin. It takes effect at the next refresh or live check.
  - Discord error or timeout ⇒ no admin through the role path.
  - Stale stored roles that lack the admin role are refused outside Safe Mode without a Discord call.
- **Never admin:**
  - passcode/demo sessions, support sessions, Alliance sessions, non-Discord sessions and malformed keys;
  - accounts with no record, kicked accounts, and accounts with `privacy.accessState` locked/banned/erased;
  - accounts on a readable ban list.
- **Officers grant nothing.** Officers are never admins: env officer IDs, officer roles and the Admin > Officers list grant nothing here. An admin gets no officer rights.
- **Safe Mode independence.**
  - `accessState 'unknown'` (store unreadable) and an unreadable ban list block nothing.
  - Neither path reads the privacy store files.
  - For the admin bypass of the 503 gate, the server.js gate calls `admin.check(user, {live:true})`.
- **Admin routes.**
  - `route(..., {admin:true})` means `authorize()` runs `admin.needAdmin(user, {live: inSafeMode()})`.
  - Admin routes do not require the officer or applicant role checks. CSRF/JSON, support and Alliance checks still apply first.
- **`/api/state`.**
  - It returns `user.isAdmin` and `isAdmin`. These are for visibility only.
  - For admins only, it also returns `maintenance` (the banner state).
- **Admin sign-in during Safe Mode (OAuth callback).**
  - A session is issued only to the following accounts:
    - an allowlisted account;
    - an account with the admin role **in the roles Discord returned in that same sign-in**, while in the guild.
  - Both need an existing record that is not kicked. The allowlist may create a minimal applicant-role record.
  - Ban checks: the readable ban ledger is checked if it can be read. A non-member is always checked live against `GET /guilds/{g}/bans/{u}`, failing closed.
  - Everyone else is refused as before, with no writes.
  - The sign-in is audited as `maintenance.admin.signin`.

## 3. Retention settings (`retention-settings.js`, D18/K3)

- **Bounds:** member data, officer attribution and unreviewed attachments are 1/14/30. App backups are 7/30/90. Audit logs are 30/90/180.
  - `activeBans`, `tombstones` and `technicalTickets` are policy-managed and refused with 400.
- **Storage and reads:** values are stored in `db.settings.retention`.
  - Corrupt or out-of-range values read as the default.
  - An unknown category returns 400.
- **Validation:**
  - Values must be integers. Plain decimal strings are accepted.
  - `PUT /api/admin/retention {values:{…}}` is all-or-nothing: everything is validated before anything is written.
- **Audit:** the action is `privacy.retention.change`. The entry holds the category, old and new values in before/after, and the admin key. The name is the fixed string "Administrator", with no names or personal data.
- **Deadline rule for consumers (binding):**
  - A deadline is computed once, when the obligation starts: `start + get(category)` days. It is stored with the record, e.g. `lock.eraseAfter`.
  - A later setting change applies only to new obligations. It never restarts, extends or shortens a stored deadline.
  - Increasing a period never resurrects erased data.
  - S2's privacy store/lifecycle already follows this, and `test/retention-settings.test.js` proves it end to end.
  - S3, for officer attribution and attachments, must snapshot its deadline at loss or review-obligation time the same way. It must never recompute from the current setting.

## 4. Safe Mode / maintenance (`maintenance.js`, D19, GH-X04)

- **Source of Safe Mode:** it comes only from `privacy.safeMode()`, which reflects store health.
  - Before the lifecycle exists, `privacyStore.status()` is used.
  - **A Discord outage never enters Safe Mode (Q5b).**
- **`allows(kind)`:** returns true outside Safe Mode. In Safe Mode it is true only while an override is active **and** the code is readable, i.e. not restricted recovery. Unknown kinds are refused.
- **Restricted recovery:** every code except `state-rollback`, `state-mismatch`, `anchor-missing` and `finalize-pending`. This covers missing/corrupt/unsafe state, missing/corrupt/mismatched pepper, storage errors, an unavailable store, an unavailable ledger and unknown codes.
- **Central gate wired in server.js** (helper `jobAllowed(kind)`):

  | Job | Kind |
  |---|---|
  | Automatic PIN creation + PIN DMs | `discord-notify` |
  | RSVP-fallback attendance | `attendance-write` |
  | Reminder DMs | `discord-notify` |
  | Daily schedule tick and post-persist schedule sync (incl. the queued timer) | `discord-notify` |
  | Shotcaller automatic tracking start + check watchdog hooks | `attendance-write` |
  | Every other tick hook (compliance, recurring materialization, ...) | `personal-data-job` (default for untagged hooks) |
  | Privacy lifecycle tick, backup-reconciliation tick | `self-gated` |
  | Voice-check persistence (`runCheckSafe`, server-shotcaller.js hunk) | `attendance-write` |

  - Self-gated hooks always run: S2 gates `erasure-job`/`personal-data-job` per step inside them, and protective lock effects must not pause.
  - In Safe Mode the voice-check hook neither reads nor writes; the check is rescheduled.
  - S2's membership reconciliation gates itself (`personal-data-job`).
- **Backups:** the code base has **no automatic backup job**. The `backup` kind exists and is paused in Safe Mode. Manual `/api/export` stays available to verified admins as controlled recovery.
- **Not paused:** role refresh (read-only Discord verification), the Shotcaller proxy/voice and diagnostics.
- **Access:**
  - Verified admins pass the 503 gate on every path, including personal data, `/api/export`, the Shotcaller proxy and Admin.
  - Officers, members and everyone else get the existing 503 diagnostic.
- **Emergency override (INS-032, first release only).** `POST /api/admin/maintenance/override {reason, confirm:true}`:
  - Requirements: an admin verified live, `confirm === true`, and a reason of 10–500 characters. The UI also requires typing OVERRIDE.
  - Refusals: 409 when not in Safe Mode, already active, or in restricted recovery.
  - Recording: audit `maintenance.override.activate`, plus a JSONL line appended to `DATA_DIR/maintenance-override.log` (`mode 0600`, best effort, reported as `logged`).
  - Scope: process-local. It resets on restart, is never automatic, and can be ended through `/override/end`, which is audited.
  - It resumes background jobs only. It does **not** lift the HTTP gate for officers or members, does not undo tombstones or bans, and does not bypass authentication.
  - **Q5a:** reconciliation-pending restrictions stay in force. Restored characters stay hidden, sign-in is refused and sessions are refused. maintenance.js never touches lifecycle access decisions.
  - `INS-032` comments mark the entry points in `maintenance.js`, `server-admin-privacy.js` and `public/privacy-admin.js`.
- **Diagnostics:** `GET /api/admin/maintenance` returns the state, the scheduler pass count, skipped counts per kind (no personal data) and an admin config summary without IDs.

## 5. Tests (all in `/home/claude/r3/s1`, Node 22)

New files (added to `npm test`):

| File | Tests | What |
|---|---|---|
| `test/admin-auth.test.js` | 10 | Unit matrix: allowlist; role fresh / stale→live ok / error / timeout; role removed; Safe Mode 60 s live cache; officers (role, env, Admin list), member, applicant, kicked, locked, banned, erased, no record; support, Alliance, demo, non-Discord, malformed/forged sessions; missing/malformed config; no bot; Safe Mode independence; loginCandidate. |
| `test/admin-routes.test.js` | 2 | E2E: 7 admin routes × 12 identity classes. Non-admins get 403; invalid sessions (forged, support without a grant, locked/kicked, anonymous) get 401. Also: role removed via role refresh, `isAdmin` in `/api/state`, no IDs leaked, retention routes (bounds, all-or-nothing, audit without names). Safe Mode: role admin signs in with live roles, outage → refused, allowlist works, role removed → refused, officer refused. |
| `test/admin-privacy-ui.test.js` | 4 | vm UI: one Privacy & Recovery group, non-admins see/fetch nothing, concept 14 panel and save of changes only, concept 15 panel, override dialog (warning, reason, typed confirmation), restricted recovery, global banner. |
| `test/retention-settings.test.js` | 5 | K3 bounds and defaults, validation, corrupt values, audit content, deadline rule (no restart/extension/shortening, no resurrection) on the real S2 lifecycle. |
| `test/safemode-maintenance.test.js` | 6 | allows() matrix, restricted-recovery codes, override rules, audit, append-only log, process-local, unwritable log, Q5b unit, diagnostics. |
| `test/safemode-jobs.test.js` | 1 | GH-X04 E2E: reminder DM, automatic PIN, RSVP fallback, daily schedule post and voice-check persistence are all paused in Safe Mode; admin keeps full access (state, export, Shotcaller proxy); officer/member get 503; override refused in restricted recovery; admin sign-in works, others refused. |
| `test/safemode-override.test.js` | 1 | Override E2E in readable recovery (state-rollback): rules, CSRF, audit + log file, jobs resume. **Q5a:** the restored account stays restricted (no reminder, characters hidden, no sign-in, no session). Officers and members stay restricted. Reset on restart. |
| `test/safemode-discord-outage.test.js` | 1 | **Q5b** E2E: member lookups, member list and ban lists all fail with 500. No Safe Mode, nothing paused, everyone keeps working; the role admin fails closed while the allowlist works; the role admin is verified again once Discord answers. |

**Reproduction on the baseline:** `safemode-jobs.test.js` was copied unchanged into a temporary copy of `s2-frozen` and failed there (GH-X04 confirmed):

```
dms: 4, fallback: true, pin: true, reminderMarked: true, shotCalls: 1
```

The synchronization helper falls back to waiting for the forbidden effect when the maintenance route is missing.

Targeted runs (each file alone, all passing): admin-auth 10/10, admin-routes 2/2, admin-privacy-ui 4/4 (+ reconcile-ui unchanged), retention-settings 5/5, safemode-maintenance 6/6, safemode-jobs 1/1, safemode-override 1/1, safemode-discord-outage 1/1, ban-ledger 5/5, daily-schedule-sync 13/13, tickets-lifecycle 19/19.

Full suite: see §9.

## 6. Changed pre-existing assertions

- **`test/ban-ledger.test.js` ("stale privacy-state backup …", 1 hunk).**
  - **Before:** the env-allowlisted admin `U.OFF` could not sign in during Safe Mode (`state-rollback`).
  - **Now:** that admin **can** sign in. This is required by D19/K2 ("the allowlist path keeps working in Safe Mode"). Ban status is verified by Discord itself: an in-guild member is not banned, and a non-member is checked live against the ban endpoint, failing closed.
  - **Added:** a non-admin officer (`U.OFF2`) still cannot sign in. The "fail closed" property is kept for everyone who is not an admin.
  - **Unchanged:** the 503 from `/api/admin/bans` (store unreadable) and every other assertion.
- **`test/daily-schedule-sync.test.js` is unchanged.** That harness evaluates a slice of server.js in a vm without `maintenance`. The `jobAllowed` helper therefore sits inside that slice and treats an undefined `maintenance` as "allowed". In the running server, `maintenance` is always set before the scheduler starts, and null fails closed.

## 7. Proposed shared-file changes (principal reconciles)

### `server.js` (17 hunks, diff order against s2-frozen)

1. **@@177** – Comment only: the S1 modules replace the fallbacks.
2. **@@315** – `retention` = real `createRetentionSettings`; `maintenance` = real `createMaintenance`, with `privacyStatus` (lifecycle or store status) and `overrideLogFile: DATA_DIR/maintenance-override.log`. **S2's fallbacks are deleted.**
3. **@@833** – `admin` = real `createAdminAuth({…, roleRefresh: () => roleRefresh, privacy: () => privacy, isBanned, HttpError})` and `inSafeMode()`. **S2's fallback is deleted.** `route()` gets the `admin` option.
4. **@@1665** – `jobAllowed(kind)` helper (inside the daily-schedule slice).
5. **@@1827** – Queued schedule-sync timer: re-checks `discord-notify` when it fires.
6. **@@1837** – `afterPersist` gated by `discord-notify`.
7. **@@1858** – `dailyScheduleTick.maintenanceKind = 'discord-notify'`.
8. **@@1887** – Automatic PIN gated (`discord-notify`).
9. **@@1900** – RSVP fallback gated (`attendance-write`).
10. **@@1911** – Reminders gated (`discord-notify`); the tick-hook loop is gated per `maintenanceKind`; `maintenance.noteTick()`.
11. **@@2035** – Ticket Center context gets `maintenance` and `needAdmin` for S3's D16/D17 jobs. They are unused until S3 adopts them.
12. **@@2053** – Shotcaller context gets `maintenance`; its tick hooks are tagged `attendance-write`.
13. **@@2084** – `installAdminPrivacyRoutes(...)`; the `/api/state` wrapper adds `isAdmin`/`maintenance`; the privacy tick is tagged `self-gated`.
14. **@@2100** – The backup-reconcile tick is tagged `self-gated`.
15. **@@2158** – Safe Mode HTTP gate: a verified admin (live) passes. The OAuth callback is no longer short-circuited in Safe Mode; it is handled in hunk 16.
16. **@@2219** – OAuth callback: Safe Mode admin sign-in (§2).
17. **@@2407** – `authorize()`: `r.admin` ⇒ `admin.needAdmin(user, {live: inSafeMode()})`, instead of the officer/applicant checks.

### `server-shotcaller.js` (S4, 1 hunk @@674)

- `runCheckSafe`: if `ctx.maintenance` is present and `allows('attendance-write')` is false, the check is rescheduled with no read and no write.
- It is a no-op without `ctx.maintenance`. S4 should adopt it, or an equivalent, in its D20 commit path.

### `public/app.js` (1 hunk @@342)

- `st.maintenance` is added to the refresh snapshot, so that the banner redraws when the Safe Mode state changes.

### `public/index.html` (2 hunks)

- `<link rel="stylesheet" href="/privacy-admin.css">` after `tickets.css`.
- `<script src="/privacy-admin.js">` after `privacy-reconcile.js`.

### `package.json` (1 hunk)

- Append the 8 new test files.

## 8. Configuration (env) – docs for README / Docker / Portainer

| Variable | Default | Meaning |
|---|---|---|
| `DISCORD_ADMIN_ROLE_ID` | empty = no role admins | Discord role snowflake(s), comma-separated. Members holding it are GuildHub administrators once Discord has verified the role: fresh role refresh or a live check; in Safe Mode, live within ≤ 60 s. |
| `DISCORD_ADMIN_USER_IDS` | empty = none | **Emergency allowlist**, Discord user snowflakes, comma-separated. Env only: works when db.json or the privacy store is damaged and when Discord is down. Keep it to 1–2 trusted people. |
| `DISCORD_ADMIN_CHECK_TIMEOUT_MS` | 1500 (max 5000) | Live role-check timeout. |
| `DISCORD_ADMIN_LIVE_CACHE_MS` | 60000 (max 60000) | Safe Mode live-check cache. It can only be shortened; `0` means every request is live. Mostly for tests. |

- **Safe defaults:**
  - Nothing set ⇒ no administrators. Admin-only areas answer 403, and Safe Mode has no admin access.
  - Invalid entries are ignored and counted in Admin > Safe Mode as "invalid entries"; IDs are never shown.
  - Officers are not administrators.
- **Docker / Portainer:**
  - Set both variables in the stack's `environment:` (compose) or in Portainer → Stack → Environment variables.
  - Values are plain digits, with no quotes or spaces needed: `DISCORD_ADMIN_USER_IDS=123456789012345678,234567890123456789`.
  - A change needs a container **recreate** (Portainer "Update the stack" / `docker compose up -d`). A plain restart keeps the old env.
  - Do not put the allowlist in `config.json` or any file in DATA_DIR. It is env-only by design.
  - The bot must keep reading guild members (role refresh), or the role path fails closed.
- **New file:** `DATA_DIR/maintenance-override.log`. It is an append-only JSONL audit of override activation and deactivation, created with mode 0600 and never read by the app. Include it in operator backups.
- **Migration:**
  - No data migration. `db.settings.retention` is created on the first change; until then the K3 defaults apply.
  - Existing privacy-store deadlines are unaffected.
  - `PRIVACY_DEPARTURE_GRACE_HOURS` stays ignored (S2).
  - Operators must set at least one admin variable before relying on Safe Mode recovery or on the D14/D17 admin screens.

## 9. Final results (`npm test`, `/home/claude/r3/s1`)

- **Run 1:** started before the `jobAllowed` slice fix.
  - 13 `daily-schedule-sync` failures, caused by the extracted-slice harness. They were fixed (§6) and pass 13/13 alone.
  - One `party-stress` "server did not start" (8 s start timeout under load). It passes 1/1 alone.
  - The runner then hung in `features.test.js` under load and was stopped. That file passes 28/28 alone.
- **Run 2 (final code):** **908 tests, 908 pass, 0 fail, 0 cancelled.** Duration 114.6 s.
- **Run 3 (final code, stability):** **908 tests, 908 pass, 0 fail, 0 cancelled.**
- **Count:** the S2 baseline has 878 tests, plus 30 new S1 tests = 908.
- **`mega-stress`:** passed in both final runs. It was not rerun alone.

## 10. Deviations and open questions

1. **Cross-owner hunk.** There is one hunk in S4's `server-shotcaller.js` (voice-check gate). It is needed to prove the D19 voice-persistence pause end to end. It is optional-chained and inert without `ctx.maintenance`.
2. **Ticket Center sweeps.** `server-tickets.js` (S3) runs its own `setInterval` sweeps and retention, which are not tick hooks. They are **not yet gated**. server.js now passes `maintenance`/`needAdmin` in the ticket context; S3 should gate erasure/anonymization sweeps with `allows('erasure-job')`.
3. **Override scope.** The override resumes background jobs only. It does not reopen HTTP access for officers and members. This is the safe variant and a product decision is open. In readable recovery, the privacy store itself still refuses operations, so lifecycle steps stay skipped even under override.
4. **Admin area visibility.** The Admin area is officer-gated client-side (`canSee`). A non-officer admin can call admin APIs but does not see the Admin nav. Admins are expected to be officers; changing nav visibility is principal UI scope.
5. **No automatic backups** exist to gate (`backup` kind reserved). The `appBackups` retention value has no consumer yet.
6. **Passcode/demo mode.** "Never admin" is covered by the unit test (`not-discord-mode`), not end to end.
