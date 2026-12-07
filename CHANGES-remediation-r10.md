# CHANGES – Remediation r10 (GuildHub release candidate)

Working tree `/home/ubuntu/dev/work`, reference `/home/ubuntu/dev/r9-frozen` (997/997). No Git, no network, no deployment, synthetic IDs only. All test runs were done as `ubuntu` on Node v24.21.0.

**Final result: 1008/1008 in two consecutive full runs** (`/home/ubuntu/dev/r10-final-run1.log`, `r10-final-run2.log`; 0 fail, 0 cancelled). That is the r9 baseline of 997 plus 11 new r10 tests. Checkpoints are in `/home/ubuntu/dev/PROGRESS-R10.txt`; the last snapshot is `/home/ubuntu/dev/ckpt-latest`.

**How "failing before" was checked:** every new test was run against `/home/ubuntu/dev/r10-before` (`r9-frozen` plus the new test file). Where an earlier assertion stopped the run before the item's own assertion, a softened copy was also run (noted below). Two follow-up fixes in item 1 were checked against a copy of the r10 tree with only that fix removed.

New tests, all in `npm test`:

| Test file | Items |
|---|---|
| `r10-owner-visibility` | 1 |
| `r10-support-ai` (2 tests) | 2, 3 (Discord handles) |
| `r10-ai-detector` (3 tests) | 3, 9 |
| `r10-audit-restore` | 4 |
| `r10-o10-decision-dm` | 5, 10 |
| `r10-admin-o7-locks` (2 tests) | 6 |
| `r10-safemode-admin-paths` | 7 |

New modules: `owner-visibility.js` (item 1), `ai-detector.js` (item 3), `support-technical.js` (item 2).

---

## 1. One owner-visibility predicate (Q5, D14, O6, O9, O11) – HIGH

**Root cause.** The only check was `hiddenOwner`, and it was applied only to the `members` collection in `stateFor`. Everything else that belongs to a person went out unfiltered: points, loot, change requests, profiles, player tags, the users list, the compliance data (warnings, leaves, explanations), applications, VODs, gear chat, and event references (RSVPs, attendance, parties). Per-owner routes had no check either. `GET /api/gearthreads/:id` returned the restored character, and `canEditMember` let officers edit and delete restored characters.

**Fix.**
- **The predicate.** `server.js` has one predicate, `ownerRestriction(owner)`, which returns one of three values:
  - `'restricted'`: a db restore mark, the store's restore restriction, erased leftovers, or a privacy-marked owner while the store is unreadable;
  - `'locked'`: locked or banned;
  - `null`: no restriction.

  `hiddenOwner` now uses it too, so the roster decision is unchanged. Errors count as `'restricted'`.
- **`owner-visibility.js`** applies the predicate in three ways:
  - **Response scrub.** This is deep and field-aware:
    - records whose owner fields (`owner`, `ownerKey`, `userKey`, `byKey`, `by`, `key`, `id`, `discordId`, `coach`, `postedBy`, …) or character fields (`memberId`, `characterId`) point to a hidden owner are dropped;
    - hidden IDs are removed from ID lists (`attended`, `members`, …) and from ID-keyed maps (`rsvps`, party `builds`, …);
    - a hidden party `leader` becomes `null`;
    - map entries keyed by a hidden account are dropped (`profiles`, `playerTags`, voice-tracking `seen`, …);
    - a hidden key inside any other string becomes `[restricted]`.

    The scrub runs in the dispatcher on every non-admin JSON response. `/api/state` is scrubbed for every viewer, administrators included: the existing roster design already hid restricted restored data from administrators, who review it in Backup Reconciliation. Tickets and binary responses are not scrubbed.
  - **Route guard.** Before the handler runs, the guard collects the owners a route addresses:
    - from the path (members, gear threads, points, loot, requests, duties, changes, leaves, explanations, warnings, applications, VODs, coach links, profile and player-tag keys, warning clearing, guest coaches, mercenary DMs);
    - from the body of a mutation (`owner`, `ownerKey`, `userKey`, `coach`, `discordId`, `memberId`, `memberIds`, `scopeMemberIds`, party members and leaders).

    If any of those owners is restricted, a non-admin gets **404 on a read and 409 on a mutation**. Locked owners stay reachable for officers (the Hotfix 5 kick view) and for the person themself (the re-application path). Administrators pass.
  - **A self exception.** A locked viewer still sees their own records.
- **Other paths:**
  - `merc-event` party lists skip hidden members;
  - private gear media of hidden owners is not served (`gearMediaAccess`, also for administrators);
  - `knownNames` covers more names (see item 3).
- **Follow-up.** A "replace" save cannot see restricted characters, so it would silently delete them. Attendance saves now keep restricted attendance records. Party saves, for events and presets, keep restricted members in their old party, with their build choice and, if the party has no leader now, their leader role (`keepRestrictedInParties`).

**Test.** `r10-owner-visibility`:
- An import restores R with data in 16 collections, a gear-chat message in another member's thread, and an event with RSVP, attendance, party and leader references.
- No R value appears for the officer, the member or the admin in `/api/state`, attendance statistics, duplicate characters, tracking state, the mercenary page, or other threads and their chat.
- R's gear thread: 404 for the officer and the member; 200 for the admin.
- 31 officer mutations return 409, including PUT and DELETE of the member, points, loot, change requests, profile, tags, warnings, leaves, requests, duties, VODs, applications, chat, RSVP, attendance and kick. Member writes are refused too.
- The db collections are byte-identical afterwards.
- Attendance and party saves keep R's references.
- Normal officer work continues.

**Failing before (R9):**
- `admin /api/state leaks restored data … actual: ['Rheachar','Restored Rhea','791000000000000021','rheauser','PROFILENOTE_RHEA','POINTREASON_RHEA','LOOT_RHEA','CHANGE_RHEA',…]`
- Follow-up checks against the r10 tree with only that fix removed:
  - `restored attendance is not removed by a save that could not show it: actual false`
  - `restored party member kept: {"members":[10],"leader":null…}`

**Changed pre-existing assertions:** none for item 1.

## 2. SupportAI under INS-026 (O9, O11) – HIGH

**Root cause.**
- SupportAI used officer-level read access. It could read `/api/state`, audit entries, gear threads and chat, mercenary pages, voice tracking, attendance statistics, duplicate characters, Discord lists, and DM and voice test state.
- The only protection was `support-redaction.js`, which aliases IDs (`ref_…`) and removes secrets. Names, notes and reasons stayed readable, and that is pseudonymization.
- Private gear screenshots were served to SupportAI as well.

**Fix.**
- **Removal first.** `support-read-policy.js` lists only five paths. Everything without a meaningful anonymized technical view was removed.
- **`support-technical.js`.** Every SupportAI response:
  1. is an allow-list projection per path;
  2. has every string checked by the fail-closed detector from item 3 (known names, the operator's game configuration as vocabulary). Keys must be plain identifiers that come from code. Settings keys are limited to `SETTING_DEFAULTS`;
  3. is **blocked with 409 if any residue is found** (kinds and paths only, never values).

  Error messages pass the detector too. The alias/secret redaction remains as a second layer.
- **Private media.** `privateUploadStatus` refuses SupportAI (403).

**Resulting SupportAI capability set.** GET only and read-only. There is no Safe Mode access (unchanged from r9).

| Path | What SupportAI gets |
|---|---|
| `/api/state` | The support user's flags. A count per collection. Technical settings: booleans, numbers and section keys only. Every collection empty; no people and no content. |
| `/api/config` | Game configuration (roles, classes, weapons, event types, …), versions and switches. Guild name, tagline and branding are withheld. |
| `/api/admin/diagnostics` | Process metrics; API timings per route pattern; counts; tracking job states without titles or run IDs; error text only as a flag. |
| `/api/admin/audit/actions` | The distinct action names. No entries. |
| `/api/admin/discord-check` | Configuration flags; key fingerprint as "set"; error codes; channel and role counts; role-refresh statistics; Alliance reason code. |

Removed paths: audit entries, attendance statistics, duplicate characters, gear sections, the skill-core catalog, Discord channel and role lists, DM and voice test state, Shotcaller status and voice channels, event tracking state and live voice tracking, gear threads and chat, mercenary event pages, and private media.

The support UI pages that used these paths now show their error state. No UI code was changed.

**Test.** `r10-support-ai`:
- **E2E** (with an unverified restored account in the data):
  - the five views return 200 and contain no names, keys, notes, event titles, handles or `ref_` aliases;
  - the state view is technical, with counts only;
  - config has no guild name;
  - 17 per-person paths return 403.
- **Unit:**
  - residue blocks the response (409, kinds only);
  - channel names never pass;
  - an unknown path returns 403;
  - the state projection drops content and keeps only default settings keys;
  - an error text containing a name is neutralised.

**Failing before (R9):**
- `SupportAI /api/state leaks actual: ['Memchar','Memberine','memhandle','MEMNOTE_X','PROFILENOTE_MEM','birthday','ref_']`
- Unit: `Cannot find module '../support-technical'`

**Changed pre-existing assertions** (all because of O9; each makes the check stricter):
- **`support-otp-api`.** It asserted that pseudonymized personal content was **visible** to SupportAI: the name `Freki`, profile notes, leave and warning reasons, questlog labels, and an aliased owner in state and tracking state. That is exactly what O9 forbids, so the checks are inverted:
  - none of this content may appear in any readable view;
  - state carries counts only;
  - tracking state, audit, attendance statistics and gear thread return 403.
- **`support-read-only`.**
  - `/api/attendance-stats` and `/api/admin/audit`: 200 → 403.
  - `/api/admin/audit/actions` is the technical view that stays.
  - Policy unit test: `tracking-state` and `gearthreads/:id/chat`: allowed → not allowed.
- **`support-visibility`.** `/api/admin/audit` and `/api/admin/gear-sections`: 200 → 403. Diagnostics and audit actions still return 200.
- **`private-uploads`, `security-hotfix2` (GH-01).** Support media matrix: `[200, 200]` → `[403, 403]`. Image/thread parity still holds.
- **`security-hotfix2-bypass` (B03).**
  - The precondition "support reads media" (200) became "support session is live" (`/api/state` 200), plus a new check that media returns 403.
  - The revocation checks are unchanged.
- **`ban-ledger`.** The support liveness precondition now uses `/api/admin/audit/actions` instead of `/api/admin/audit`.

## 3. Fail-closed INS-026 detector – HIGH

**Root cause.** `aiExportCheck` used exact regular expressions on raw text and word-bounded name matching, and the known names did not include profile Discord handles. All 36 bypass inputs from the reviewer's `det.js`, plus the related gaps, passed:
- spaced, dashed, zero-width, fullwidth, hex, base64 and glued IDs;
- zero-width, Cyrillic, spaced, leet, suffixed and embedded names;
- first names; obfuscated e-mail; tokens with zero-width characters;
- `password is …` and other secrets without `=` or `:`; long letter-only keys;
- obfuscated or integer-form IPs; phone numbers; user directory paths;
- people without an account.

**Fix.**
- **`ai-detector.js`.** It is fail-closed (O11):
  - invisible characters (`\p{Cf}` and zero-width) and control characters are residue;
  - text is NFKC-normalized; any non-ASCII letter, digit or mark that remains is residue (confusables, umlauts);
  - digits:
    - runs of 6 or more digits, also glued to letters;
    - groups split by separators with 8 or more digits in total; strict ISO dates and times are allowed, at most 3;
    - phone numbers;
    - IPv4 obfuscated with `[.]` or `dot`, de-obfuscated first, then the plain rule;
  - URLs of any kind and domain names; Discord mentions and handles (`@name`, `name#1234`); e-mail, also `[at]` and `(dot)` forms; paths into user home directories;
  - keywords followed by a value (password, passwort, kennwort, pin, token, secret, key, credential, cookie, otp, …), with `:` or `=`, with "is / ist / lautet / …", or with a digit or symbol in the value;
  - hex runs, opaque mixed tokens and high-entropy tokens;
  - base64 and base64url tokens are decoded and checked again (depth 2);
  - **names**: every known name is split into folded tokens of 3 or more characters. The fold is case-, leet- and confusable-folded, with separators and invisible characters removed. The full folded name counts as well. A token matches anywhere, also as a substring. A small list of generic role words never counts as a token on its own;
  - **names of people without an account**: two capitalised words, neither of which is in the technical vocabulary (or the operator's game configuration). Also a capitalised unknown word in a reporting context ("X said", "by X", "user X").
- **`tickets-export.aiExportCheck`** keeps the r9 detectors and kinds and adds `detector.detect` on all 9 free-text fields, which are capped (title 160, versions 60, module 120, description and steps 4000, expected and actual 2000, diagnostics 8000). The enumeration fields are checked too. Findings are kinds only.
- **`knownNames`** (`knownPersonNames()` in `server.js`) now also includes:
  - Discord handles (`profiles.discord`, `members.discord`), profile names and nicknames, `users.nick`;
  - applicants and their characters, build names;
  - every name copied into warnings, leaves, explanations, requests, change requests, loot, gear chat and VOD reviews;
  - guest-coach inviters.

**Test.**
- `r10-ai-detector`:
  - All 47 cases block `aiExportCheck` and `buildAiExport`, and the refusal never repeats the value. That is every `det.js` case plus 11 related gaps: handles, first names, embedded names, `passwort lautet`, bracket IP, national phone number, user path, an over-long field, the ASCII name without an account, and others.
  - Every free-text field is checked.
  - Detector unit tests: fold and token outputs.
  - 13 legitimate technical texts pass the detector and the export: version strings such as `1.46.2-hotfix.5.rc.4` and `v24.21.0`, error codes, `TypeError` lines, stack lines like `at handler (/app/server.js:2417:13)` and `node:internal/...:105:5`, HTTP statuses, metrics, an ISO timestamp, title-case labels, Chrome/Windows versions.
- `r10-support-ai`: a profile Discord handle blocks a real ticket export.

**Failing before (R9):** `bypasses that still pass the AI export check … actual: ['snowflake split by spaces', 'snowflake with dashes', 'snowflake zero-width', 'snowflake fullwidth digits', 'snowflake base64', 'snowflake hex', 'snowflake glued', 'name zero-width', 'name cyrillic a', … 'over-long field']` (36 entries). Also `Cannot find module '../ai-detector'`.

**Changed pre-existing assertions:** none. All r9 export tests pass unchanged; the clean r9 fixtures pass the stricter detector.

## 4. Audit log after a restore (O6, O11) – HIGH

**Root cause.** The r9 filter hid only the entries that matched the restricted accounts' keys, names or character IDs as text. A zero-width name, a nickname, or an implicit reference ("She asked …") stayed visible to officers.

**Fix.**
- `backupReconcile.begin()` tags **every** audit entry of the restored db with `restored: <trigger>`. This covers both import and DATA_DIR restore.
- `restrictedAuditPredicate()` applies these rules:
  - while anything is pending (the db mark, the store's pending record, or any restore-restricted account), it hides from non-admins every entry that is tagged, older than the reconciliation start (`restoreReconcile.pending.since`), or has an unreadable time;
  - if the start time is unknown while something is pending, it hides **all** entries (fail closed);
  - entries written after the restore keep the r9 key and name rules, now also with folded name matching.
- Administrators still see everything.
- SupportAI cannot read audit entries at all (item 2).

**Test.** `r10-audit-restore`:
- Restored entries are tagged: the reviewer's zero-width probe entry, a pronoun-only entry, an entry stamped in the future, and one with an unreadable time.
- The officer sees none of them; the admin sees all.
- A post-restore officer action is visible. A post-restore admin action on the restricted character is admin-only.
- No R string appears in the officer view.
- With a pending mark whose start time is missing, the officer total is 0 and the admin still sees entries.

**Failing before (R9):** `restored entry 9905 is tagged actual: false`. The softened copy gives `officer must not see restored entry 9905 actual: false`, which is the reviewer's probe.

**Changed pre-existing assertion.** `r9-audit-o6`: entry 9006 ("Member Mo edited Mochar") also came with the backup, so under O11 it is now admin-only while the reconciliation is pending.
- Was: "unrelated entries stay visible to officers", and "exactly 5 withheld".
- Now: 9006 is hidden from the officer and visible to the admin, and at least every restored entry is withheld.
- Post-restore visibility is asserted in `r10-audit-restore`.

## 5. Decision-DM exception only for kick/departure locks (O10) – MEDIUM

**Root cause.** `dmRecipientOk` accepted any `accessState === 'locked'` for `{purpose:'application'}`. That included review and unbanned locks, and a review recorded on top of a kick lock.

**Fix.** The exception needs all of the following:
- `privacy.lockReasons(k)` returns only `kick` and/or `departure`, never `review`, `unbanned`, `ban` or unknown;
- the account is not restore-restricted (`=== false`);
- it is not being erased;
- it is not on the ban list (`safeBanned`; an unreadable list counts as banned).

Restore marks still refuse first.

**Test.** `r10-o10-decision-dm`, phase 3:
- V is kicked, re-applies, and then gets a Backup Reconciliation "bounded locked review". No restore mark is left after `finish`. V gets **no** decision DM.
- B is banned on Discord, found by the reconciliation check, and is on the Ban Ledger. B gets no DM.
- R is restore-restricted. The officer cannot decide R's application (409, item 1). The admin's decision sends no DM.

**Failing before (R9).** In the softened run, without the item-1 assertion: `review-locked (review recorded on top of the kick lock): no decision DM actual: false`.

## 6. O7: lock reasons and a live ban check – MEDIUM

**Root cause.**
- `LOCK_RANK` gives review and departure the same rank, so a later review lock left `reason: 'departure'` unchanged and nothing was recorded.
- `departureLockedOnly` checked only that primary reason.
- A departure-locked admin is no longer a member, so neither membership reconciliation nor role refresh would see a later Discord ban.

**Fix.**
- **`privacy-store.lock`** records a sticky `review: true` flag, like the existing `kick` flag. The schema validation accepts it, and the primary reason and deadline are kept.
- **`privacy-lifecycle.lockReasons(key)`** returns every reason, or `['unknown']` when the store cannot be read. `sessionAllowed` and `loginGate` treat the review flag like a review lock.
- **`admin-auth.departureLockedOnly`** requires the reasons to be exactly `['departure']`. Without `lockReasons` it refuses.
- **The live ban check.** For a departure-locked allowlisted admin, `check()` calls `discord.guildBan` with a timeout, cached for 60 s (the admin live-check interval):
  - a ban refuses (`banned`);
  - no bot, an error, a timeout or an exception refuses (`ban-unverifiable`); failures are not cached;
  - the session is re-checked after the await.

**Test.** `r10-admin-o7-locks`:
- **Store:** departure, then review: the reason stays `departure`, `review: true` is recorded, and it is still there after a restart.
- **admin-auth:**
  - departure only and not banned: admin, with one lookup;
  - cached within 60 s, looked up again after;
  - banned refuses; unverifiable, a throwing lookup and no bot all refuse;
  - departure plus review refuses; departure plus kick refuses;
  - without `lockReasons`: refused.

**Failing before (R9):**
- `the review lock is recorded actual: undefined`
- `one live ban lookup 0 !== 1`

**Changed pre-existing assertion.** `r9-admin-departure-o7` (unit): the stub now provides `lockReasons` and a not-banned `guildBan`, because admin-auth needs both. All assertions are unchanged, and the r9 e2e passes unchanged against the fake Discord ban endpoint.

## 7. Safe Mode allowed admin paths (O8) – LOW

**Root cause.** `GET /api/admin/privacy`, `/api/admin/security-ledger` and `/api/admin/diagnostics` are on the Safe Mode allow-list, so they skipped the gate. Officers and SupportAI reached them.

**Fix.** In Safe Mode, any `/api/admin/*` request that has a session must come from a live-verified administrator. SupportAI and everyone else get the 503 diagnostic. Anonymous requests get the normal 401. `/api/config` and logout are unchanged.

**Test.** `r10-safemode-admin-paths`:
- Normal mode, precondition: the officer gets 200.
- Safe Mode, for all three paths: officer 503, SupportAI 503, anonymous 401, admin 200.
- `/api/config` is public.

**Failing before (R9):** `officer /api/admin/privacy: 200 expected 503`.

**Changed pre-existing assertion.** `privacy-server`: the plain officer's `GET /api/admin/privacy` in Safe Mode changed from 200 (with `safeMode.code`) to **503**. The diagnostic body still carries `safeMode: true` and `code: 'state-missing'`. Reason: O8.

## 8. Test corrections – LOW

- **`tickets.test`.** The assertion that the stored ticket keeps its original text (`d.diagnostics === secretText`) is back, after the blocked export. A second check after the clean export confirms that the stored ticket is unchanged.
- **`r8-override-o1`.** The Q5 check ran on the officer's 503 body, so it proved nothing. It now checks the administrator's roster during the override:
  - the roster is served (member 10 is present);
  - R's character, name and key are absent (the existing design: hidden from every roster, administrators included, and reviewed in Backup Reconciliation);
  - R's character is kept in the db as restricted (`active: false`, `privacyLocked: true`), not deleted.
- Both corrected tests also pass on R9. The behaviour was right before; the checks were vacuous or missing.

## 9. Blocked-export audit without the title – LOW

**Fix.** `ticket.export.blocked` stores `{ type: 'ticket', id, name: <ticket id> }` and never the title.

**Test.** `r10-ai-detector` (route): a title containing names blocks the export, and the audit target is the ticket ID only.

**Failing before (R9):** `actual: { name: 'Leadra crashes when Rheachar joins' }, expected: { name: 'TKT-0001' }`.

## 10. O10 test – locked re-applicants

`r10-o10-decision-dm`:
- **Phase 1.** K (kick-locked) and D (departure-locked, after leaving Discord) sign in again as applicants and re-apply. The officer's decision reaches both by DM.
- **No profile access.** K's state is the applicant view only: no members, profiles, points, loot or warnings. `PUT /api/profile/K` and the old character's gear thread are refused.
- **Phases 2 and 3.** The review-locked, banned and restore-restricted applicants get no DM (item 5).

---

## Harness and timing changes (no assertion changed)

- **`private-uploads.test`.**
  - The random port could already be taken. The server logged `EADDRINUSE` and kept running, the start timed out, and `after()` then waited forever for an `exit` that had already happened. That stalled the whole suite once.
  - Fix: stderr is piped and watched (`failOn: /EADDRINUSE/`), the start is retried on a fresh port up to 5 times, and `after()` also checks `signalCode`.
- **`r8-backup-admin.test`.** The test read `dbBefore` while a debounced save from the sign-ins was still pending, which failed once. It now waits until db.json has not changed for 3 reads of 250 ms.
- **`daily-schedule.test`.** The `wait()` window for the debounced background sync went from 3 s to 10 s. It failed 3 times in about 12 full runs at that wait, never in isolation (6 runs) or under targeted load (3 runs), and no sync error was logged.

## Open questions and notes

1. **Item 3, false positives (O11 trade-off).** These are deliberately accepted:
   - name tokens of 3 or more characters match as substrings with separators removed: a member called "Eve" blocks "event", and "Second" blocks "seconds";
   - every URL and domain is blocked;
   - more than 3 ISO timestamps per field block;
   - 4-part dotted numbers (`1.46.2.5`) count as IPv4 unless written `v1.46.2.5`;
   - "key/token is …" phrases block.

   Should the owner want fewer false positives, the minimum name-token length and the URL rule are the levers.
2. **Item 3, the name heuristic for people without an account.** It catches non-ASCII names, pairs of capitalised unknown words, and reporting contexts. A single lower-case first name of someone unknown to GuildHub ("ask hans") cannot be detected.
3. **Item 2.** The support UI still has pages (audit log, gear threads, …) whose data paths SupportAI may no longer read; they show an error. Should those pages be hidden for support sessions (a UI-only change, Work-owned)?
4. **Item 1.** Administrators do not see restricted restored data in rosters, scrubbed views or private media. They review it in Backup Reconciliation, and they can open per-owner routes directly. Confirm that this split is intended.
5. **Item 1.** Officers keep seeing locked/banned members' data (the Hotfix 5 kick view, unchanged). Only restore-restricted, erased and unknown-but-marked owners are admin-only.
6. **Item 4.** After a reconciliation finishes, restored audit entries become visible again with the normal r9 rules. Entries of accounts deleted during the reconciliation are not rewritten, as before. Confirm.
7. **Item 6.** A departure-locked allowlisted admin needs a working bot and ban lookup at least every 60 s. During a Discord outage they lose admin access until a lookup succeeds (fail closed, as instructed). Other allowlisted admins are not affected.
