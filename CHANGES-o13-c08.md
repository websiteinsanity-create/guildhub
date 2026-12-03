# CHANGES O13 + C08 (INSANITY Combined Release), 2026-11-30

- **Base:** `/home/ubuntu/dev/work` at the C03–C06 state (1052/1052, joint 9/9, browser 7/7). Frozen references:
  `/home/ubuntu/dev/c-frozen` (GuildHub) and `/home/ubuntu/dev/int-frozen-sc` (Shotcaller).
- **Shotcaller tree unchanged:** `diff -rq shotcaller int-frozen-sc -x node_modules` reports no differences. C08 did not
  need any producer change.
- **Runs:** Node 24.21.0 as `ubuntu`. No network, Git or deployment.
- **Still inactive in normal runtime:** the new Attendance path and music. Shotcaller installs no producer and
  advertises no capability. GuildHub's consumer needs `GUILDHUB_ATTENDANCE_SNAPSHOT=1` plus that capability. Both are
  enabled only inside test child processes and harnesses.
- **IDs:** fictional only.
- **Progress and checkpoints:** progress is in `/home/ubuntu/dev/PROGRESS-C8.txt`; the checkpoint is
  `/home/ubuntu/dev/ckpt-c8-latest`.
- **Evidence:** logs are copied to `evidence/o13-c08/`.

**Final results (two consecutive runs each):**

| Suite | Run 1 | Run 2 |
|---|---|---|
| `npm test` | **1058/1058** (`c8-final-run1.log`) | **1058/1058** (`c8-final-run2.log`) |
| `npm run test:joint` | **21/21** (`c8-final-joint1.log`) | **21/21** (`c8-final-joint2.log`) |
| `npm run test:browser-privacy` | **7/7** (`c8-final-browser1.log`) | **7/7** (`c8-final-browser2.log`) |

- No run had a failure, cancellation or skip.
- `npm test` is 1052 + 6 new O13 tests. `test:joint` is 9 + 12 new C08 cases.
- The browser suite ran with `NODE_PATH=<global node_modules> CHROME_PATH=/usr/bin/google-chrome`, as in C03–C06.
- Shotcaller `npm test` was not rerun, because that tree was not changed.

---

## Item 1 – O13: server-side kick review

**Requirement (owner decision O13):** the server refuses every kick that lacks a stated basis or an explicit
confirmation after review. These are the two fields the C05 review dialog already sends. The rule applies on every path.
Automation must never kick. The basis is validated, and storage follows the minimal-logging rules.

### Implementation (`server.js`, `POST /api/admin/kick`; the only change in product code)

- **`basis`:** required. It must be a string of 1–32 characters that exactly matches
  `KICK_BASIS = conduct | attendance | rules | security | other`. No trimming, no case folding, no free text.
- **`reviewed`:** required, and must be the literal boolean `true`. `"true"`, `1`, `null` and `false` are refused.
- **When the checks run:** after the existing ownerKey and self-kick checks, so those keep their status codes.
  Every refusal happens **before** any change: no flag, no deactivation, no session revocation, no erasure and no
  audit entry.
- **Error texts:** fixed. They echo no input: "Pick the basis of the decision." and "Confirm that you reviewed the
  evidence before kicking.".
- **Stored record:** `kickDecision = {reviewed:true, basis}`. It is the same minimal C05 record, now always complete
  (`basis` was nullable before).
  - Nothing new goes into the audit text or the logs.
  - The existing optional `reason` free text and its audit handling are unchanged.
  - DATA-INVENTORY row `users{K}.kickDecision` still applies.

### Kick-path inventory (pinned by a source-scan test)

- **REST:** `POST /api/admin/kick` is the only route that creates a kick decision. It is officer-only, and also reachable
  by administrators. Cookie and Bearer sessions use the same handler.
- **Members:** get 403.
- **Alliance partner sessions:** never reach the route. The dispatcher only lets them use `alliance:true` routes.
- **Discord:** `/discord/interactions` handles only `rsvp:`, `schedrsvp:` and `dmtest:` buttons. It has no kick command
  or button. Shotcaller has no kick code at all (searched with grep).
- **Automation and bulk:**
  - The compliance run (warnings, loot eligibility, attendance) never kicks. This was already true since C05 and is
    now asserted again.
  - There is no bulk kick path.
- **Two other writers of `kicked: true` are allow-listed by content. Neither creates a new decision:**
  1. `privacy-lifecycle.js`: a rejoin re-applies an already recorded kick from a tombstone.
  2. `security-state.js`: Security Ledger restore reconciliation. An account that is missing from the authoritative
     policy is put into a fail-closed quarantine.
  - Changing either would weaken security, so neither was changed. See open item O13-2.

### Tests

- **New:** `test/o13-kick-review-server.test.js`, 6 tests, in `npm test`.
  1. **REST matrix:** 18 invalid bodies, sent three ways (officer cookie, administrator cookie, administrator Bearer).
     - The invalid bodies are: the legacy `{ownerKey, reason}` call, missing basis, missing `reviewed`,
       `reviewed: false / "true" / 1 / null`, and basis empty, blank, null, a number, an array, an object, unknown,
       wrong case, padded or 5000+ characters.
     - Every one gets 400 and echoes no input.
     - The target is not flagged and has no decision record; its characters stay active.
     - No `player.kick` audit entry is written, and the target keeps its session.
     - The refused input is not in the server log.
  2. **Valid kick:** an officer and an administrator kick with a basis and `reviewed:true`. Each gets 200, the record is
     exactly `{reviewed:true, basis}`, and the target's sessions are revoked.
  3. **Members and Alliance partners:** refused, with or without the fields.
  4. **Discord:** signed button and command interactions with kick-like payloads change nothing.
  5. **Automation:** six active warnings plus a compliance run do not kick.
  6. **Inventory:** a source scan shows no other kick writer. The route validates basis and confirmation before the
     first change, and has no optional-field shortcut left.
- **Failing before** (`evidence/o13-c08/o13-before.log`, the unchanged server):
  ```
  ✖ O13 REST: officer and administrator kicks without a stated basis and explicit review confirmation are refused and change nothing
    AssertionError [ERR_ASSERTION]: officer: legacy call without basis/confirmation -> 200 {"ok":true}
  ✖ O13 inventory: no other production code path writes a kick, and the route validates before it mutates
    AssertionError [ERR_ASSERTION]: no optional-field escape hatch
  ```
  - Tests 2–5 passed before as well. They pin existing behaviour (valid kick, members, Alliance, Discord, automation)
    as regressions.
- **Old call shape against the new server:** the unadapted C03–C06 `tickets-access.test.js`, run against the new server,
  now fails with `400 !== 200` at its kick call (`evidence/o13-c08/o13-legacy-shape-after.log`).

### Changed assertions / test call sites (justification)

- **46 kick call lines in 32 existing test files** now send `basis: 'other', reviewed: true` in the request body.
  - Files: admin-routes, b04-bypass, ban-ledger, c04-avatar-route, coach-access, discord, integration-s1-s3,
    loa-access-boundaries, privacy-server, privacy-store-minimization, r10-o10-decision-dm, r10-owner-visibility,
    r10-safemode-admin-paths, r8-audit-retention, r8-override-o1, r8-restore-admin-deadlock, r8-role-refresh-safemode,
    r8-rsvp-fallback, r9-dm-gate, r9-link-owner-o5, r9-override-o4, reconcile-server, restore-safety,
    review-f1-e2e-kick-erasure, safemode-jobs, safemode-override, security-hotfix2-bypass, security-hotfix2,
    security-ledger-integration, security-ledger-rc4, tickets-access, tickets-privacy.
- **No assertion or expected status was changed.** The only edit is the request body.
- **Justification:** the owner decision makes the two fields mandatory. Those calls exercise other behaviour (erasure,
  ledger, Safe Mode, tickets and so on) and need a valid kick as a precondition. Without the fields they would now
  stop at the new 400 instead of testing their subject.
- **Refusal cases get stronger:** the calls that expect a refusal (member 403, self 400, unknown 404, invalid ownerKey
  400, kicked or removed officer 401/403, owner-visibility 409) now send the fields too. Those refusals are now proven
  to come from authorization or validation, not from the missing fields.
- **C05's two calls are unchanged:** they already sent the fields.
- **UI:** `public/app.js` already sends `basis` and `reviewed:true`. No change was needed. The browser C05 dialog test
  is green.

---

## Item 2 – C08: Joint Attendance contract and finalization (fixture-only)

**Requirement:**
- `combined-release-mandatory-handover-2026-11-29.md` row C08.
- Acceptance gate A08 in `combined-final-acceptance-checklist-2026-11-29.md`.
- The contract `INSANITY-ATTENDANCE-INTEGRATION-CONTRACT.md` and `CONTRACT-GUILDHUB-v2.md` §G.
- VA-01–VA-05, Decisions 04, 05 and 20, and Q3.

### Implementation (tests and harness only; no product code changed on either side)

- **`test/joint/sc-world.js` (new harness):**
  - **Real code:** Shotcaller's real `src/api.js` `handleApi`, the real `src/attendance-snapshot.js` producer and the
    real legacy `/session` and `/voice-presence` routes, served over local HTTP.
  - **Simulated:** Discord only.
    - A fake gateway client is an `EventEmitter`, so the producer's real `bindGateway` epoch rotation runs on
      `shardReconnecting`/`shardReady`.
    - The fake guild has voice channels, a member cache and a voice-state cache. Unresolved identities, bots,
      inaccessible channels and mute/deaf can be set up.
    - Shotcaller's session harness provides the real `session.js` in a vm.
  - **Preview producer:** installed only on request (`sessions.attendancePreview`).
  - **Capability advertisement:** a response shim.
  - **Transport replay shim:** re-delivers a previously **recorded real** producer body (duplicate, stale, or a
    conflicting variant with the same revision). It never invents an observation.
- **`test/helpers/strict-shotcaller.js`:** `startGuildHub` gained `{dir, seed}`, so GuildHub can restart a process on
  the same state and start from a seeded database. The change is backward compatible; existing callers are unchanged.
- **`test/joint/attendance-c08-contract.test.js` (10 cases):** passcode-mode GuildHub, child process, with the
  consumer flag only in its environment.
- **`test/joint/attendance-c08-d20.test.js` (2 cases):** Discord-mode GuildHub, with the real privacy lifecycle and store,
  Safe Mode, import reconciliation and fake Discord.
- **Both files run under the existing `npm run test:joint` glob.** Without the Shotcaller tree they are **skipped**, not
  passed.

### A08 evidence table

| A08 / C08 requirement | Joint case (real producer ↔ real consumer) | Key assertions |
|---|---|---|
| **Normal runtime inactive** | contract #1 | Shotcaller `src/` installs no `attendancePreview` and advertises no capability; real handler 404; `/session` has no capabilities; GuildHub hosts no producer route. GuildHub **without the flag** stays plain legacy even when a producer is installed and advertised: zero snapshot requests, legacy credit. |
| **Legacy negotiation / compatibility** | contract #2 (+ #1) | Flag on, no capability: legacy path, `snapshotUnavailable:true`, 3 real legacy checks credit, zero snapshot requests (no mixing of beta and legacy evidence). |
| **Three observations → credit** | contract #3 | Exactly 3 real observations (HTTP 200), one epoch, 3 distinct increasing revisions, bound epoch and last revision persisted; `checksDone 3`; credit for party and extra-channel members. |
| **Requested-only scope (ATT-1)** | contract #3 | A direct real producer request returns only the requested row. Occupants of unrequested channels never leave the producer; parties appear only as `sessionChannelIds`. Every GuildHub request equals the attempt's fixed set. An outsider in an unrequested channel is never seen or credited. |
| **Complete coverage; partial never counts; reliable sightings kept (D05, VA-01/VA-04)** | contract #4 | Real producer marks `identity-unresolved` and `inaccessible` rows `complete:false` (unknown, never empty). The check does not count, and the verified partial sighting is kept (`partialSeen`). The person seen only in the partial check is credited once. Exactly 3 complete checks. |
| **25-channel cap vs 12 parties** | contract #5 | 12 parties + 13 extras = 25 IDs: complete, credit. Real producer refuses 26 (400). GuildHub never sends 26; that attempt cannot count; one restart, then lockout (`coverage-unverifiable`); nothing credited. |
| **Dynamic party add pending → 503, retry budget** | contract #6 | Real ATT-2 `503` with `Retry-After: 2`, honoured (≥ 1.9 s apart). Never counted, attempt open, exactly one budget unit per 503 (contract §B / G.2). After the add, the topology mismatch is not counted; the single restart freezes the new set; 3 complete checks; both parties credited. |
| **Session/epoch, one restart, resume** | contract #7 | A session replacement ends the attempt `session-changed`. `restarts=1` + `restartPending` are on disk in the same save. A **GuildHub process restart** resumes the persisted restart (attempt 2 binds the replaced session). A real Gateway reconnect rotates the producer epoch, so the old epoch is retired: terminal lockout (`epoch-changed`), auto off, audit `event.voicetrack.lockout`, no third attempt. Sightings from both attempts are kept, each once. |
| **No double finalization / idempotent revision** | contract #8 | Re-delivered real observations: a duplicate (same revision) and a stale one (older revision) are rejected as "stale or repeated"; same revision with a different payload is "conflicting". None count. After the finish, scheduler passes, a second `Finish` and a GuildHub restart change nothing (attended, reconciliation, points, no new observation). |
| **Scale: 12 channels / 100 users, 1,200 occupants** | contract #9 | Real producer read of 1,200 occupants in 25 channels: 3–13 ms. GuildHub start → committed: about 0.8–0.9 s (limit 30 s). 1,200 credited once each. Mixed mute/deaf flags. |
| **ATT-3 (open), documented only** | contract #10 | Degraded session: 503 indefinitely; exactly 5 budget units; `presence-unavailable`; the restart is refused while inactive; `restart-unavailable` lockout. Reliable earlier sighting kept (provisional). |
| **Eligibility at commit (D20): locked, erased, restore-restricted, unknown participant** | d20 #1 | Member kicked after observation (O13 fields): excluded at the commit-time recheck. Erased on request after observation: purged from sightings, no ID in the record. Imported unverified account (reconciliation pending): never recorded or credited, character stays restricted. Unknown voice participant: count only, no user or account, the ID never persisted. Only the eligible member is credited. |
| **Mercenaries tracked, never credited (Q3)** | contract #3, d20 #1 | `seen[merc].mercenary=true, credited=false`; `excluded.mercenary ≥ 1`; not in `attended`. |
| **Unknown eligibility → defer; Safe Mode pause; resume** | d20 #2 | Safe Mode (state-rollback) with an attempt in flight: no observation request, no counted check, no retry budget used; the attempt stays open. Under the admin override the remaining checks run, but eligibility is unverifiable: commit **deferred** (`eligibility-unknown`), nothing written. After store recovery (GuildHub restart) the same track commits once, the evidence is cleaned and the unknown voice ID was never persisted. |
| **VA-02/VA-03** | covered by the existing GuildHub suite (`va-repro`, `va-regression`); legacy joint case 4 | Unchanged. The snapshot path takes the real channel name from the producer row. |
| **Retired-epoch late reply, missing/duplicate rows, guild mismatch** | `test/va-snapshot-consumer.test.js` (unit, in `npm test`) | The real producer cannot be made to emit these. They remain covered at unit level. |

### "Failing before" for C08

- C08 changes no product code, so these are **acceptance fixtures**, not regression fixes. They pass on the C03–C06
  product code.
- **Mutation runs** show that they are sensitive. Each run used a temporary copy of the tree, with one guard removed at
  a time; the copy was deleted afterwards.
  - **M1:** the revision/duplicate check in `observeSnapshot` was removed. The no-double-finalization case fails:
    `timed out waiting for: … checkErrors >= n` (the duplicate counted). Log: `c08-mut-M1.log`.
  - **M3:** an incomplete row counted as complete. The partial-coverage case fails (`… checkErrors >= 1`).
    Log: `c08-mut-M3.log`.
  - **M4 (Shotcaller):** ATT-1 requested-only scope disabled in the producer. The requested-only and scale cases fail
    (`Expected values to be strictly deep-equal`). Log: `c08-mut-M4.log`.
  - **M5:** the epoch-change detection was removed. The session/epoch case fails (`… track?.lockout`, no lockout).
    Log: `c08-mut-M5.log`.

### Changed assertions

- **None.** No existing test assertion was changed for C08.
- The helper extension is backward compatible, and the existing 9 joint cases are unchanged and green.

---

## Open items

1. **O13-1:** the optional free-text `reason` of a kick still goes into the audit description, as before. It is the
   C05/RC baseline and is not part of O13. Whether to drop it or bound it further is an owner question.
2. **O13-2:** two non-route `kicked:true` writers are kept and allow-listed (see the kick-path inventory): the tombstone
   rejoin re-applying a recorded kick, and the Security Ledger restore quarantine. They re-apply existing state or fail
   closed. They are not new kick decisions and carry no `kickDecision`.
3. **ATT-3 (OPEN, unchanged):** a degraded session answers 503 indefinitely. Each 503 (and each ATT-2 pending 503)
   consumes the existing 5-try budget, which leads to `presence-unavailable`, one restart that is refused while
   inactive, and then lockout. The joint case pins this and `CONTRACT-GUILDHUB-v2.md` §G.4 documents it. A separate
   elapsed deadline, or not charging degraded or pending time to the D04 budget, needs an owner/joint decision.
4. **Over-cap topology (> 25 snapshot IDs):**
   - GuildHub accepts a start of up to 50 IDs, the legacy cap. On the snapshot path such an attempt can never count,
     so it spends its one restart and then locks out.
   - Refusing at start would be clearer. That is a product change and needs an owner decision; it was not changed.
5. **Dynamic party add under v1:**
   - An added party makes the bound attempt's checks incomplete until the budget runs out, followed by the single
     restart. There is no explicit topology revision.
   - This is consistent with §G.3 point 2. The agreed coverage-revision contract is still open.
6. **Still unit-only:** late replies from a retired epoch, and missing, duplicate or foreign-guild rows, are not
   produced by the real producer. They stay covered in `va-snapshot-consumer.test.js`.
7. **Not real in the fixtures:** Discord (gateway, voice, REST) and the Shotcaller `Runtime` persistence. The real-image
   and production evidence items listed in A08 and A12 remain external.
8. **Not regenerated:** `RELEASE_FILES.sha256` and the archive manifests (C10).
