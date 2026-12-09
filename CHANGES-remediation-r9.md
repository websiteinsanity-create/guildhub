# CHANGES – Remediation r9 (GuildHub release candidate)

Working tree `/home/ubuntu/dev/work`, reference `/home/ubuntu/dev/r8-frozen` (979/979). No Git, no network, no deployment, synthetic IDs only. All test runs were done as `ubuntu` on Node v24.21.0.

**Final result: 997/997 in two consecutive full runs** (`/home/ubuntu/dev/r9-final-run1.log`, `r9-final-run2.log`; 0 fail, 0 cancelled). That is the r8 baseline of 979 plus 18 new r9 tests. Checkpoints after every item are in `/home/ubuntu/dev/PROGRESS-R9.txt`, and the last snapshot is `/home/ubuntu/dev/ckpt-latest`.

**How "failing before" was checked:** every new test was run against a copy of the R8 tree (`/home/ubuntu/dev/r9-before`, which is `r8-frozen` plus the new test file). For item 1 a softened copy of the test was also run, which logs the R8 behaviour instead of asserting on it.

New tests, all in `npm test`:

| Test file | Item |
|---|---|
| `r9-override-o4` (2 tests) | 1, 2 |
| `r9-dm-gate` | 3 |
| `r9-admin-live-gate` (2 tests) | 4 |
| `r9-ticket-admin-early` | 5 |
| `r9-ticket-attachment-delete` | 6 |
| `r9-link-owner-o5` | 7 |
| `r9-audit-o6` | 8 |
| `r9-admin-ui-visibility` (3 tests) | 9 |
| `r9-ai-export` (3 tests) | 10 |
| `r9-harness-port` | 11 |
| `r9-admin-departure-o7` (2 tests) | 12 (O7) |

---

## 1. Restored accounts during the override (Q5, D14, O1, O4)

**Root cause.** Three things combined:
- `backupReconcile.begin` marked restricted restored accounts only through `hideCharacters`, which flags **active** characters only (`privacyLocked`). An account with no active character carried no mark at all.
- While the store is unreadable (Safe Mode), every `accessState` is `unknown`. So `readToken` (`privacyMarkedOwner`) and `hiddenOwner` could not recognise such an account: it got a session, and its inactive character was visible.
- `overrideBlock` fired only for a DATA_DIR `restoreDetected`. A pending reconciliation from an in-app `POST /api/import` did not block the override. In Safe Mode `backupReconcile.pending()` cannot even be read, because the record lives in the unreadable store.

**Fix, part 1: a db-level mark** (`server-reconcile.js`):
- `begin()` records `db.restoreReconcile = { pending: {since, trigger}, keys: {<every unverified restored key>: ms} }`. This covers every restored key, whether or not it has characters, and it needs no store.
- `syncMarks()` keeps the mark in line with the store while the store is readable. It runs at startup, after the commit, after `check()` and `resolve()`, and on every tick. It fails closed in both directions:
  - the store says pending but the mark is missing → the mark is added;
  - a key is marked but the store does not list it (for example, the store was rolled back to a generation without this reconciliation) → the reconciliation is restarted or extended for that key, and the key stays restricted;
  - an item is verified or resolved → its mark is removed.
- `finish()` clears the mark durably (`saveNow`) **before** the store record ends. So "marked keys but no store record" never means "finished".
- `backup.js` never exports the mark, and ignores an imported copy. Every import recomputes it.
- `restorePendingMarked` and `restoreMarked` fail closed on a malformed mark.

**Fix, part 2: blocking and hiding** (`server.js`):
- `overrideBlock` now returns 409 `restore-reconciliation-pending` while **any** reconciliation is pending: the db mark, or the store while it is readable. This covers DATA_DIR restores and in-app imports. The DATA_DIR rules from r8 are unchanged.
- `privacyMarkedOwner` and `hiddenOwner` include marked keys. Their data is hidden in every mode (normal, Safe Mode, override) until they are reconciled, from officers and from the roster.

**Fix, part 3: O4 at the Safe Mode gate.**
- During the override, a request with a session goes through only if:
  - the user is a live-verified administrator (`admin.check`, unchanged); or
  - `overrideSessionDeterminable(u)` is true.
- For a Discord account, `overrideSessionDeterminable(u)` needs all of the following:
  - a **readable privacy store**;
  - `accessState === 'active'`;
  - no restore mark or privacy-locked characters.
  Support and Alliance sessions never qualify.
- Everyone else keeps the 503 diagnostic. Anonymous requests go on to normal authentication. New sign-ins stay administrator-only in Safe Mode, as before.

**Which non-admin sessions can regain access under O4:** in practice **none**.
- Safe Mode means, by definition, that the privacy store is not readable. Without it, locks, bans, erasures and restore restrictions cannot be determined, and no determination is faked.
- Passcode/demo sessions have no Discord privacy lifecycle and would count as determinable. But passcode mode has no administrators (K2/O3), so nobody can activate the override there.
- So the override now **resumes background jobs only**. Verified administrators keep full access.

**Tests.**
- `r9-override-o4`, end to end:
  - An in-app import brings back an account R that has only an inactive character. R is marked, and officers do not see it.
  - In Safe Mode the override is refused with 409.
  - With the mark removed, the override activates, but officer, member and R sessions all get 503. The admin gets 200. Sign-in and anonymous behaviour are unchanged.
- `r9-override-o4`, unit test: when the store loses its record, `syncMarks()` restarts the reconciliation and the account stays restricted.

**Failing before (R8):**
- `TypeError: Cannot read properties of undefined (reading 'pending')`: there was no mark.
- The softened run showed: override during a pending import → 200; admin sees `Rheachar` → true; officer → 200; member → 200; R → 200.
- Unit test: `TypeError … (reading 'keys')`.

**Changed pre-existing assertions:**
- `safemode-override`:
  - New: the override is refused with 409 while the import reconciliation is pending.
  - The rest runs in the same Safe Mode after `restoreReconcile` is removed from db.json (fixture: reconciliation done). R's characters stay hidden, and R stays blocked.
  - Officer and member `/api/state` during the override changed from 200 to **503**. Why: O4 makes O1 precise, and eligibility cannot be determined.
- `r8-override-o1`, the same adaptation:
  - Officer and member: 200 → 503.
  - "Persistent warning data" is now asserted for the admin's `/api/state`. A non-admin no longer receives any app state.
  - "No reason or admin key for non-admins" now checks the 503 body.
  - Officer `/api/admin/retention`: 403 → 503. It is now refused at the Safe Mode gate instead of the route. Both are refusals.

**Note.** `privacy-lifecycle.hideCharacters` was left unchanged (it still marks active characters only). The key-level mark replaces the character marker as the reliable signal. Marking inactive characters with `privacyLocked` would have reactivated them in `restoreCharacters`.

## 2. SupportAI in Safe Mode, also during the override

- **Root cause:** the override let every request through to normal authentication. `/api/support/login` issued support sessions, and `readToken` skips the privacy checks for `u.support`.
- **Fix:** the Safe Mode gate refuses `/api/support/login` and every `support`/`supportGrant` session while Safe Mode is active, with or without the override.
- **Test:** `r9-override-o4`. An existing support session gets 503 during the override. A fresh code generated by the admin cannot sign in (503, no cookie).
- **Failing before:** `SupportAI sign-in blocked in Safe Mode even with the override actual: 200, expected: 503`. The existing support session also got 200.
- **Changed assertions:** none.

## 3. Per-recipient gate for PIN DMs and every other DM

- **Root cause:** `pinRecipients` had no privacy gate. Party leaders, leadership ranks and stored officers were messaged even when locked.
- **Fix:**
  - `pinRecipients.add()` uses `dmRecipientOk(id)`, the same rule as `reminderRecipients`: `accessState === 'active'` and no restore mark.
  - Party leaders also need an **active character**.
  - Grepping `sendDM` / `notify` found DMs in community (applications, party pictures), coaching (VOD notices), compliance (warnings, leave, explanations) and features (change and request decisions), besides the PIN, reminder, test and dm-test DMs. To cover all of them, `discord.sendDM` is wrapped once in `server.js` with the same gate.
  - One exception: an application decision (`{purpose:'application'}` from `server-community.js`) may still reach a **kick/departure-locked** applicant on the Hotfix 5 re-application path. It never reaches a banned, erased, restore-restricted or `unknown` account.
- **Test:** `r9-dm-gate`.
  - A kicked member K, with a stale active character and a stale stored officer role, is a party leader with a leadership rank. K gets no PIN and is not listed. The officer and an eligible leader get it.
  - A change-request decision DM to K is suppressed; the one to the eligible member is sent.
- **Failing before:** `locked K got PIN true`. With that assertion softened: `no decision DM to the locked account actual: false`.
- **Changed assertions:** none.

## 4. Live admin lookup in the Safe Mode gate

- **Root cause:** in Safe Mode, `admin.check({live:true})` called Discord (`refreshOne`) for every signed-in request, including plain members. That wrote `discordRoles`/`inGuild`, and `onChange` attempted departure locks.
- **Fix:**
  - `admin-auth.check` refuses a key whose **cached** roles do not contain a configured admin role without any Discord call, now also in Safe Mode. Allowlisted keys never needed a call.
  - `role-refresh.refreshOne` still writes the role change, because an admin's live check must see a removed role. But it skips `onChange` while `allowed()` (maintenance `personal-data-job`) is false. Skipped changes are counted in `stats().pausedChanges`.
  - Admin live verification is unchanged: a fresh check every 60 s, and a removed role means "not admin".
- **Behaviour change:** in Safe Mode, a role **newly granted** in Discord to someone whose cached roles lack it now takes effect at their next sign-in (the OAuth callback reads roles live). Before, it took effect at any request.
- **Test:** `r9-admin-live-gate`.
  - In Safe Mode: no lookup and no write for a member over 5 requests.
  - The allowlisted admin needs no call. The role admin is verified with exactly one call.
  - A removed role is detected, and `onChange` is skipped (`pausedChanges` 1).
  - Outside Safe Mode, `onChange` still runs.
- **Failing before:** `actual: true, expected: false`. The member whose role had been granted in Discord became admin through a per-request live lookup.
- **Changed assertions:** none.

## 5. Ticket admin routes check authorization before reading the body

- **Root cause:** `registerAdmin` used `{applicant:true}`, so the dispatcher read the body (up to 9 MB) before `needAdmin` refused.
- **Fix:** `registerAdmin` routes are `{admin:true}`. The dispatcher runs `admin.needAdmin` before reading the body. It returns before the applicant gate, so the non-member allowlisted admin from r8 item 9 still gets in; `r8-ticket-admin-applicant` passes unchanged.
- **Test:** `r9-ticket-admin-early`. An officer sends only headers with `Content-Length: 8000000` to the review upload, text review and purge routes and gets 403 at once. The non-member admin still gets 200.
- **Failing before:** `actual: 'no answer before the body', expected: 403`.
- **Changed assertions:** none.

## 6. O2 sibling: attachment deletion is administrator-only

- **Fix:** `DELETE /api/tickets/:id/attachments/:aid` uses `registerAdmin`. It permanently unlinks the file, including files under privacy review.
  - Officers keep upload, view, comment, close and archive.
  - **UI:** "Delete file" shows for admins only.
  - **Docs:** `TICKET-CENTER.md` permission row updated.
- **Test:** `r9-ticket-attachment-delete`. The officer gets 403, the file is kept, and the officer can still view and comment. The admin deletes it.
- **Failing before:** `plain officer cannot delete permanently actual: 200, expected: 403`.
- **Changed pre-existing assertions:**
  - `tickets.test` (passcode mode, which has no admins under K2/O3): the officer's delete is now asserted as 403 with the file kept, and the final attachment count went from 9 to 10. The "deletion removes the file and is recorded" assertions moved to the admin in `tickets-lifecycle`.
  - `tickets-lifecycle`: the admin-route call is now awaited. The plain officer O gets 403. Removal and the history entry are asserted (moved from `tickets.test`).

## 7. O5: link-owner respects every restriction

- **Fix:** `POST /api/admin/link-owner` is still an officer route. It now refuses with 409 when the source or the target key:
  - is restore-marked, or has privacy-locked characters;
  - is kicked;
  - is not `accessState === 'active'` (locked, banned, erased/tombstoned, restricted);
  - is restore-restricted, is being erased, or is on a readable ban list;
  - **or cannot be determined**: store unreadable, or an error (fail closed).

  A pre-Discord display name has no lifecycle and stays allowed. Nothing moves when a request is refused.
- **Test:** `r9-link-owner-o5`. Into, out of, and from active to a locked account → 409. Into and out of a restore-restricted account → 409. An unrestricted correction → 200. No refused request moved anything.
- **Failing before:** `into a locked (kicked) account: {"moved":1} actual: 200, expected: 409`.
- **Changed assertions:** none.

## 8. O6: the audit log after a restore

- **How audit entries reference people:** `byKey`/`byName` (actor), `targetId` (an account key for player targets, a character id for `member` targets), `targetName`, `description` (free text with display names), and `before`/`after` values.
- **Fix:**
  - The restricted set is built from the db marks plus the store's restricted items, while the store is readable.
  - `restrictedAuditPredicate()` hides an entry when its actor or target key is in the set, when its target is one of their characters, or when any of their keys, account names, usernames or character names appears in the entry's names, description or `before`/`after`.
  - `GET /api/admin/audit` applies this filter for non-admins; admins (`admin.check`, live in Safe Mode) see every entry. If the filter cannot be evaluated, it hides everything (fail closed).
  - The filter runs before the query filters, so `?user=<key>` cannot be used to probe.
  - Other audit listings: `/api/admin/audit/actions` returns action names only, which carry no personal data. `/api/export` is admin-only (P4). There is no other audit export.
- **Test:** `r9-audit-o6`. Five restored entries referencing R (by key, by target key, by character id, by character name in the text, by username in `after`) are hidden from the officer and visible to the admin. An unrelated entry stays visible to both. The officer's response contains no R identifier, and a `?user=` probe returns 0.
- **Failing before:** `officer must not see restricted entry 9001 actual: false`.
- **Changed assertions:** none.

## 9. Admin UI for an administrator who is not an officer (K2/P1/P4)

- **Fix** (`public/features.js`, visibility only):
  - A non-officer admin sees the administrator-only panels (`ADMIN_ONLY_PANELS = officersAdmin, adminBackup`) in their usual categories, plus Privacy & Recovery, which stays the default pane. No officer panel opens.
  - A panel that needs data the account does not receive degrades to a note.
  - The Officers form is offered only when the player list includes every chosen officer. An applicant-state admin receives no player list, and saving would silently drop officers.
  - Nothing else in the Administration UI was changed.
- **Test:** `r9-admin-ui-visibility`, rendered in a vm.
  - Non-officer admin: the categories are `people`, `privacy` and `tools`, with the Officers form and the Backup panel, and no officer panels.
  - Officers are unchanged.
  - Members get "Officers only".
  - Incomplete player list: no form.
- **Failing before:** `actual: [ 'privacy' ], expected: [ 'people', 'privacy', 'tools' ]`.
- **Changed pre-existing assertion:** `integration-s1-s3` checked the source text `adminOnly ? ADMIN_CATEGORIES.filter(([key])=>key==='privacy')`. It now checks `ADMIN_ONLY_PANELS` and the new mapping, and the test title was updated. Why: item 9 intentionally widens what this user can see. The rendered behaviour is tested in `r9-admin-ui-visibility`.

## 10. INS-026 Option A: the external AI export

- **The path:** the per-ticket export (`GET /api/tickets/:id/export-preview` and `/download`) is the archive meant for external AI tools. The UI told officers to check it "before uploading this archive to ChatGPT, Claude…". It pseudonymized officers ("Officer A"), redacted text and shipped screenshots and sanitised logs, after a review checkbox. Under Option A, all of that is insufficient.
- **Fix:**
  - `tickets-export.buildAiExport` and `aiExportCheck` replace `buildExport`, which was removed. Its redaction RULES are reused as detectors.
  - **Allow-list of technical fields only:** id, title, type, status, priority, project, environment, versions, module, description, steps, expected, actual, diagnostics.
  - **Never included:** people (not even pseudonyms), internal notes and comments, history, timestamps (except the export date), and **attachments**. Attachments are excluded by default because they cannot be proven non-identifying.
  - **Detectors**, checked on every allow-listed field:
    - Discord IDs/snowflakes (15–25 digits) and mentions;
    - names of every known user and character (`knownNames` from the db: user names, usernames, member and guest-coach names) and of the ticket's participants;
    - e-mail; IPv4; IPv6 (full or compressed form; times like `12:30:45` do not match);
    - URLs with a query, fragment or credentials; webhooks;
    - authorization/cookie headers, bearer/bot tokens, JWTs, private keys, `key=value` secrets, secret-like keywords, and the common token formats.
  - **Blocking:** on any finding, nothing is produced.
    - The preview returns `blocked: true` and the reasons (field and kind, **never the value**).
    - The download returns 409, with text that says there is no override, and is audited as `ticket.export.blocked` (kinds only).
    - The export is also blocked while flagged free text awaits the privacy review, and when the known-name list cannot be read.
  - **No override:** the preview only reports the outcome, and the confirmation checkbox was removed from the UI. Extra query or options parameters are ignored. The binding to the previewed revision is kept; it is a staleness check, not an override.
  - **Docs:** the "External AI tools" and "Export" sections of `TICKET-CENTER.md` were rewritten.
  - **Test helper:** `ticket-helpers.inProcess` passes `knownNames` (the people fixture) to the ticket module.
- **Test:** `r9-ai-export`.
  - Unit: 16 detector cases in each of the 9 technical fields, each blocked with the correct field and kind and without repeating the value. The withheld-text marker blocks. "Override" options are ignored.
  - A clean ticket exports exactly the allow-list, with no people, notes, history, timestamps or attachments.
  - Routes: a participant's name blocks, a confirmation does not unlock, a clean ticket exports with no `attachments/`, and both outcomes are audited.
- **Failing before:** `TypeError: buildAiExport is not a function` and `AI_TEXT_FIELDS is not iterable`. On the routes: `preview.blocked actual: undefined, expected: true`; R8 served a pseudonymized, redacted ZIP.
- **Changed pre-existing assertions** (all because of the owner decision INS-026 Option A; none weakens a privacy guarantee):
  - **`tickets.test` export test.** Rewritten, with the new title "export (INS-026 Option A): …".
    - The ticket with secrets is now **blocked**, with each detector kind asserted. Before, it was redacted, pseudonymized and exported.
    - A known name in diagnostics blocks.
    - After cleaning, the ZIP contains only `ticket.md` and `manifest.json`. Before, it also had 2 screenshots and 1 log.
    - The leak list was extended to names, notes, pseudonyms, file names and history.
    - `manifest.formatVersion` is 2, with `pseudonymization/attachmentsIncluded/overridable: false`.
    - Kept: the revision binding, 401/403, headers, hashes, the stored text unchanged, re-preview after a change, and the audit (plus the blocked-export audit).
  - **`tickets-lifecycle` hook test.** The post-erasure export is now blocked (pending free-text review). Before, it was a ZIP without names or screenshots. "No name or ID" is still asserted, on the preview and on the refusal.
  - **`tickets-lifecycle` token/log test.** Tokens now **block**, with at least 3 kinds and the description and diagnostics fields named, instead of being redacted into a shareable copy. The refusal is checked against every FAKE value. The blocked export is audited. The stored log is still the original, and the no-network-code checks are unchanged.
  - **`tickets-privacy` "ZIP export after anonymization".**
    - Both tickets are blocked: their anonymized free text awaits review.
    - The "Not Available Officer" / "Officer X" header assertions were removed, because people are never exported now.
    - A screenshot reviewed and kept is still not exported (attachments never are). Before, it was exported again.
    - The review flow and "no former-officer name or ID in any export output" are kept.
  - **`r8-ticket-text-review`.** The export of a ticket with flagged text is blocked: 409, reason "free text awaiting privacy review". Before, it was exported with the withheld marker. "Not in the export" is kept.

## 11. Port race in the test harness (`hf2-helpers`)

- **Root cause:** `freePort()` closes its probe socket before the server binds. The server logs `listen EADDRINUSE` as an uncaught exception and **keeps running**, so the harness waited for the 20 s timeout and failed.
- **Fix:**
  - `helpers/server-start.waitForServer` takes a `failOn` RegExp, checked on stdout and stderr.
  - `hf2-helpers` passes `/EADDRINUSE/` and retries the start up to 5 times on a fresh port. `PORT`, `PUBLIC_URL` (when it is the default local URL), `g.port` and `g.base` follow the new port.
  - Every helper request now uses `ctx.base` and `ctx.port`.
- **Assertions:** unchanged.
- **Test:** `r9-harness-port`. The port probe is forced to report an occupied port. The guild starts on a fresh port, answers `/health` and normal authentication, and keeps the port across a restart.
- **Failing before:** `server did not start within 20000 ms … Uncaught exception (server kept running): Error: listen EADDRINUSE`.

## 12. O7: an allowlisted admin who leaves Discord (owner decision received during r9)

This was reviewer finding 6, which was first listed as out of scope. The coordinator then forwarded owner decision O7, so it was implemented.

- **Fix:**
  - `privacy-lifecycle.lockReason(key)` (new, read-only).
  - `admin-auth.departureLockedOnly(key)`: the key is on the env allowlist AND the store lock reason is `departure`. `baseRefusal` does not refuse in that case.
  - Everything else is unchanged:
    - the Decision 12 departure lock still applies: data locked, characters hidden, 14-day lifecycle, sessions from before the lock revoked;
    - kicks, bans (lock reason or ban list), erasures and review locks still refuse;
    - a role admin who is not allowlisted is still refused.
  - `loginGate` already let a departure-locked account sign in again (as an applicant), so it needed no change.
  - Erased or tombstoned data is not brought back: a later sign-in after the erasure gets a new profile (existing `admitAccount` path).
- **Test:** `r9-admin-departure-o7`.
  - Unit: departure lock → admin; kick, review, ban and erasure → refused; kicked flag → refused; a role admin who is not allowlisted → refused.
  - E2E: the admin leaves and is departure-locked. The old session gets 401 (revoked by the lock, unchanged). After signing in again, `isAdmin` is true and admin routes return 200. The character stays hidden or inactive, and the lock stays in the queue.
- **Failing before:** unit `actual: { admin: false, via: null, reason: 'locked' }`; E2E `O7: admin authorization kept actual: false`.
- **Changed assertions:** none.

---

## Open questions and notes

1. **O4 in practice:** during the override no officer or member session can be reliably determined, because Safe Mode means the store is unreadable. The override therefore only resumes background jobs, and the per-recipient gates mean those jobs message nobody whose state is unknown. O1's "reopens normal app access" has no effect. Is a restricted recovery mode for officers wanted later, for example read-only and non-personal?
2. **Item 4:** in Safe Mode, a role admin whose admin role was granted after their last cached role read must sign in again. Live checks run only for keys that already have the role cached.
3. **Item 3:** a kick/departure-locked re-applicant still receives the decision about their own application. Is that intended?
4. **Item 10:**
   - Names shorter than 2 characters are not detected.
   - Common words that are also user or character names block exports (fail closed). Expect false positives with very short or generic names.
   - Timestamps were dropped from the export entirely.
   - SupportAI's read-only access (redaction through `support-redaction.js`) is a different channel and was not changed. The owner should decide whether INS-026 also governs it.
5. **Item 8:** the filter is textual, so an entry that only implicitly refers to a restricted person (a pronoun, a nickname not in the db) cannot be caught. Admins see everything.
6. **Item 12:** after the departure lifecycle has erased the data, the old session is refused (`erased`) until the admin signs in again and gets a new profile. Confirm that this matches O7.
7. **Item 1:** a DATA_DIR restore of a db.json that itself contains a `restoreReconcile` mark from an older pending reconciliation is reconciled by `syncMarks()` (fail closed). It is never silently cleared without a store record.
