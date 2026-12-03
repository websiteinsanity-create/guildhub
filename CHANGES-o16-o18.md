# CHANGES O16–O18 (owner decisions 2026-11-30), intermediate candidate

- **Base:** `/home/ubuntu/dev/work` at the O13 + C08 state (1058/1058, joint 21/21, browser 7/7). Frozen reference:
  `/home/ubuntu/dev/c8-frozen`.
- **Source of the decisions:** register section "2026-11-30 – Owner-Klärungen zu C03–C05 (Claude)", rows O16–O18. The
  register file itself is not in `/home/ubuntu/dev`, so the decision text was taken from the task brief.
- **Shotcaller tree unchanged:** `diff -rq shotcaller int-frozen-sc -x node_modules` reports no differences.
- **Runs:** Node 24.21.0 as `ubuntu`. No network, Git or deployment.
- **Still disabled in normal runtime:** the new Attendance path and audio.
  - The snapshot consumer still needs `GUILDHUB_ATTENDANCE_SNAPSHOT=1` plus the producer capability. No flag default
    was changed.
  - The new `GUILDHUB_ATTENDANCE_WAIT_LIMIT_MS` only tunes that disabled path.
- **Progress:** `/home/ubuntu/dev/PROGRESS-O16.txt`.
- **Checkpoint:** `/home/ubuntu/dev/ckpt-o16-latest`.
- **Evidence:** logs are in `evidence/o16-o18/`.

## Final results (two consecutive runs each)

| Suite | Run 1 | Run 2 |
|---|---|---|
| `npm test` | **1074/1074** (`o16-final-run1.log`) | **1074/1074** (`o16-final-run2.log`) |
| `npm run test:joint` | **22/22** (`o16-final-joint1.log`) | **22/22** (`o16-final-joint2.log`) |
| `npm run test:browser-privacy` | **7/7** (`o16-final-browser1.log`) | **7/7** (`o16-final-browser2.log`) |

- No run had a failure, cancellation or skip.
- **Where the new counts come from:**
  - `npm test`: 1058 + 6 (O16) + 5 (O17) + 5 (O18).
  - `test:joint`: 21 + 1 new O16 recovery case.
  - The browser suite gained one assertion (O18), not a new test.
- **Intermediate full runs:** two earlier full runs each had one failure in an untouched area, and both are known load
  flakes.
  - `daily-schedule` "persisted HTTP calendar mutations…": also seen in `int-final-gh-run3.log`.
  - `skillcores` "server did not start within 20000 ms": also seen in `int-final-gh-run1.log` and `c8-verify-gh.log`.
  - Both pass when run alone, and neither appeared in the final double runs.

---

## O16 (ATT-3): waiting on Shotcaller 503 does not use the retry budget

**Requirement:**
- On the new Attendance path, waiting on a degraded Shotcaller session or a pending party add (503) must not consume
  the 5-retry budget.
- Waiting runs against a separate wait limit of 10 minutes, as a configurable and bounded constant.
- Only after that limit come the one restart and then the terminal lock (D04).
- Every other failure class keeps consuming the budget.

**Implementation:**

- **`shotcaller-guard.js`:** a 503 that Shotcaller itself returns is now marked `upstream503: true`.
  - GuildHub's own local auth hold (a 503 after a bot 401 or 429) is deliberately not marked. It stays a failure that
    uses the budget.
- **`server-shotcaller.js`, constant:** `ATTENDANCE_WAIT_LIMIT_MS` defaults to 10 minutes.
  - It can be set with `GUILDHUB_ATTENDANCE_WAIT_LIMIT_MS`.
  - Values are clamped to 1 s – 30 min. A non-numeric value falls back to the default.
- **`observeSnapshot`:** turns an `upstream503` into a `snapshotWait` error.
- **`runCheckSafe`, while waiting:**
  - A snapshot wait does **not** increment `checkErrors`.
  - The attempt records `voiceTracking.wait = {since, ms, count}` and the phase `waiting-for-shotcaller`.
  - The next check is scheduled at `min(remaining wait, max(check interval, Retry-After))`.
- **What counts as wait time:**
  - It runs from a 503 until the next non-503 answer, and adds up over the whole attempt.
  - It is persisted, so a GuildHub restart does not reset it.
  - It pauses while Safe Mode pauses the checks.
- **When the limit expires:**
  - At the deadline the attempt ends without another request, so Retry-After is never shortened. The end reason is the
    new continuity reason `wait-expired`, added to `CONTINUITY_REASONS`.
  - Then the existing D04 flow follows: one persisted restart, after which the restarted attempt has its own wait limit.
  - A second continuity end is the terminal lockout. If `/session` is inactive, the restart itself is refused
    (5 tries) and the track locks `restart-unavailable`.
- **Unchanged:**
  - On the snapshot path: invalid, stale or conflicting payloads, incomplete coverage, topology mismatch, network errors
    and the auth hold.
  - The whole legacy path, including its 503s.
- **Contract:** `CONTRACT-GUILDHUB-v2.md` §B (statuses), §G.2 (ATT-2/ATT-3), §G.3.3 and §G.4 (new §G.4.1, "ATT-3 decided").

**Tests:**

- **New `test/o16-att3-wait.test.js` (6 tests, controlled clock):**
  1. 18 × 503 over 9 minutes use no budget and do not restart. After recovery the track completes and credits both
     members.
  2. Beyond 10 minutes: `wait-expired` without a request at the deadline, then exactly one restart. Attempt 2 waits
     on its own limit, then the terminal lockout (`wait-expired`) follows. Automatic tracking is turned off, the first
     sighting is kept, and there is no third attempt.
  3. Mixed failures: 4 invalid answers between 12 × 503 give exactly `checkErrors 4`. The accumulated wait is 520 s, a
     further 503 stretch pushes it past the limit, and the attempt ends `wait-expired`. In attempt 2 a fifth non-503
     failure still ends via the budget (`presence-unavailable`, then lockout).
  4. The wait state survives a GuildHub restart.
  5. Bounds: the default is 10 minutes; a non-numeric value gives the default; 2 min is used as given; values below 1 s
     are clamped up to 1 s, and above 30 min down to 30 min.
  6. Scope: the legacy-path 503 and GuildHub's auth hold still use the budget.
- **Joint (real producer):**
  - The ATT-3 case was rewritten. A degraded session waits out more than 5 × 503 with Retry-After honoured and
    `checkErrors 0`. After the limit (15 s in the test) the attempt ends `wait-expired`, the restart is refused while
    degraded, and the track locks `restart-unavailable`.
  - New case: degraded and then recovered within the limit, with no budget used, no restart, and credit.
- **Failing before** (`evidence/o16-o18/o16-before.log`): 5 of the 6 new tests failed on the unchanged code.
  ```
  ✖ O16: a degraded/pending 503 for 9 minutes consumes no retry budget; after recovery the track credits normally
    AssertionError [ERR_ASSERTION]: the attempt stays open
  ✖ O16: waiting longer than 10 minutes ends the attempt (wait-expired) -> exactly one restart -> terminal lockout; ...
    AssertionError [ERR_ASSERTION]: still waiting just before the limit
  ✖ O16: mixed failures ...   ✖ O16: the wait state survives a GuildHub restart ...
  ✖ O16: the wait limit is a bounded, configurable constant ...  AssertionError: undefined: expired at 600000 ms
  ```
  - The scope test passed before as well. It pins the unchanged legacy and auth-hold behaviour.

**Changed assertions (justification: O16 explicitly reverses the pinned ATT-3 behaviour):**

- **`test/va-snapshot-consumer.test.js` "503 during a dedicated restart…":**
  - Was: `checkErrors === 2`.
  - Now: `checkErrors === 0` and `wait.count === 2`. The test was renamed to match.
- **`test/joint/attendance-c08-contract.test.js`, dynamic party add:**
  - Was: it waited on `checkErrors >= 2`, then asserted "one retry-budget unit per 503".
  - Now: it waits on `wait.count >= 2` and asserts `checkErrors 0` and `wait.count == number of 503s`.
  - The later topology mismatch still uses the budget, and its `presence-unavailable` end is still asserted.
- **Same file, ATT-3 case ("open, documented current behaviour"):**
  - Was: "exactly 5 × 503, then `presence-unavailable`".
  - Now: "more than 5 × 503 without budget, then `wait-expired`, restart refused, `restart-unavailable`".
- **`test/joint/shotcaller-contract.test.js` "503 during party pending":** the wait condition `checkErrors >= 1` became
  `wait.count >= 1`, with an added `checkErrors 0`. All other assertions are unchanged.

---

## O17: more than 25 channels are refused at start on the new path

**Requirement:**
- On the new Attendance path, a track start with more than 25 channels is refused at start with a clear operator
  message.
- No track is created and nothing is persisted.
- The legacy path is unchanged.

**Implementation (`server-shotcaller.js`):**

- **`snapshotCapRefusal(status, total)`:** returns 409 when the attempt would run on the snapshot path
  (`consumerModeFor`) and the monitored set (session parties plus guild and event extra channels) is over 25.
- **Message:** "Attendance tracking was not started: this event would monitor N voice channels, but the new attendance
  path can observe at most 25 at once (session parties plus extra channels). Remove extra channels for this event (or
  in Admin > Events), then start tracking again."
- **Where it is called:**
  - In `validateTrackingChannels`, before the extra-channel probe and therefore before any bot request. This covers
    manual start, Track again, automatic start and the D04 restart.
  - As defence in depth, in `beginVoiceTracking` before the first mutation.
- **Legacy path:** its 50-ID bound (SEC-3) is untouched.
- **Contract:** O17 note in §G.2.

**Tests:**

- **New `test/o17-snapshot-channel-cap.test.js` (5 tests):**
  1. A start with 26 channels, whether through event extras or guild plus event extras, gets 409 with the message.
     Afterwards there is no `voiceTracking`, the db is byte-identical, no snapshot or voice-presence request was sent,
     and there is no audit entry and no timer.
  2. Exactly 25 channels still start and credit.
  3. Track again over the cap is refused, and the previous track and attendance stay unchanged.
  4. An automatic start creates no track, and `voiceAutoStart.reason` carries the message.
  5. On the legacy path (flag off, or capability absent) a start with 26 channels still starts as before.
- **Joint 25-channel case:** a start with 26 IDs gets a real 409. No track exists in the API or in `db.json`, no
  producer request was sent, and there is no audit entry for the event.
- **Failing before** (`evidence/o16-o18/o17-before.log`): 3 of the 5 failed.
  ```
  ✖ O17: a start with 26 channels on the new path is refused with a clear message; ...  AssertionError: expected a refusal
  ✖ O17: "Track again" over the cap is refused ...                                     AssertionError: expected a refusal
  ✖ O17: an automatic start over the cap does not create a track; ...                   AssertionError: no track created
  ```
  - The 25-channel test and the legacy-scope test passed before as well. They pin unchanged behaviour.

**Changed assertion:**

- **Joint 25-channel case:**
  - Was: a start with 26 channels was accepted, then lockout after the single restart (`coverage-unverifiable`,
    `restarts 1`).
  - Now: refused at start with 409; no track; nothing persisted; no request.
- **Justification:** O17 replaces exactly this pinned outcome, which was open item 4 of `CHANGES-o13-c08.md`.

---

## O18: the free-text kick reason is no longer stored or logged

**Requirement:**
- The optional free-text kick reason is no longer stored or logged anywhere: audit, db, logs or notifications.
- Only the basis category and the confirmation are stored.
- Server side, the field is ignored and not echoed.
- The UI no longer offers the field (a minimal change that keeps the C05 dialog).
- A startup migration removes existing reasons. It must be privacy-safe, idempotent and audited by count only.

**Implementation:**

- **`server.js` `POST /api/admin/kick`:**
  - `body.reason`, or any other free-text property, is never read.
  - `delete users{K}.kickReason` runs, which also clears a pre-O18 value on a re-kick.
  - The audit text is fixed: `"<officer> kicked <name>. They can no longer sign in normally and will be sent to re-apply."`
  - Stored decision: `kickDecision = {reviewed:true, basis}`.
  - The O13 validation and the kick-path inventory are unchanged.
  - A kick sends no notification. The Security Ledger mirror was already limited to action, actor and target since A2.
- **`server.js` `scrubKickReasons()`, called at the end of `migrate()`, which runs on every start and on every
  `/api/import`/restore candidate:**
  - It deletes every `users{K}.kickReason`.
  - It rebuilds any `player.kick` audit description that carries a reason part (ending in `(…)` + suffix, or
    truncated) from that entry's own `byName`/`targetName` fields, which are already anonymized where needed.
  - Reason-free rows and all other actions stay byte-identical.
- **Audit entry for the migration:**
  - When something was removed, one entry `privacy.kick-reason-scrub` is written, with `after: {users, auditEntries}`.
  - It names no person and contains no text.
- **Idempotent:** a second pass finds nothing and writes no entry.
- **At startup:** a scrub is written to `db.json` at once (`saveSync`), before anything is served. This follows the same
  pattern as the privacy startup scrub. The console line contains only a count.
- **`public/app.js`:** the C05 dialog's optional "Note for the leadership" input (`kr-reason`) was removed, and the
  submit no longer sends `reason`. Evidence, basis, confirmation and "Decide later" are unchanged.
- **`DATA-INVENTORY.md`:** the `users{K}` and `auditLog[]` rows were updated.

**Tests:**

- **New `test/o18-kick-reason-removed.test.js` (5 tests, real server child process, fake Discord):**
  1. **Startup migration**, on seeded pre-O18 data: two reasons, one empty reason, a kick audit row with a reason, a
     truncated reason row, a reason-free row, and an unrelated row with parentheses.
     - The fields are removed, and the descriptions are rebuilt from the entry's fields.
     - The reason-free and unrelated rows are unchanged.
     - Exactly one count-only scrub entry `{users:3, auditEntries:2}` is written.
     - No file under DATA_DIR contains the marker: `db.json`, the Security Ledger journal, snapshots and `.gz`
       archives, and the privacy store. Nothing is in the logs.
  2. **Idempotent:** a restart adds no second entry and changes no kick row.
  3. **Kick route:** a `reason` (string or object, also `kickReason`/`note`) is not echoed and not stored, and no
     `kickReason` key exists. The audit uses the fixed text and `kickDecision = {reviewed, basis}`. Nothing is on disk,
     in the logs or in fake-Discord state.
  4. **Restore:** a backup with stored reasons is scrubbed by the import migration and audited by count. Nothing reaches
     disk.
  5. **UI/source:** the dialog has no `name="reason"`/`kr-reason`, and the submit sends no reason. The route reads no
     `body.reason` and assigns no `kickReason`.
- **Browser C05 test (added assertion):** the rendered dialog has no `[name="reason"]` but does have basis and confirmation.
- **Failing before** (`evidence/o16-o18/o18-before.log`): all 5 failed.
  ```
  ✖ O18 migration: ...       AssertionError: users[480000000000000005].kickReason removed
  ✖ O18 migration is idempotent: ...  AssertionError: no second scrub entry
  ✖ O18 route: ...           AssertionError: no kickReason field at all
  ✖ O18 restore: ...         AssertionError: Expected values to be strictly equal
  ✖ O18 UI: ...              AssertionError: no free-text field in the dialog
  ```

**Changed assertions (justification: O18 reverses these pins):**

- **`test/privacy-store-minimization.test.js` (end to end):**
  - Was: `assert.match(description, /kicked .*\(Kickzzreason\)/)`, which pinned "the DB audit log keeps the reason".
  - Now: it matches `/kicked /` and asserts `doesNotMatch /Kickzzreason/`.
  - All ledger-minimization assertions are unchanged.
- **`test/privacy-server.test.js`:**
  - The fixture db has a pre-O18 `player.kick` audit row "(spam)", so startup now writes one
    `privacy.kick-reason-scrub` entry.
  - The erasure flow's exact action list is compared without that action, and the scrub entry is asserted exactly
    once.
  - The check that privacy audit entries carry no personal detail still covers the scrub entry.

---

## Open items

1. **The Security Ledger history before A2 (INS-023, unchanged) is not touched.**
   - Ledger events written before the A2 minimization (RC4 era) may still contain kick reasons in signed
     `policy.patch`, `audit` and `import.prepare` payloads. That covers the active journal, snapshots and gzip archives.
   - O18 cannot rewrite them without breaking the hash chain. This needs the reviewed re-keying or crypto-shredding
     procedure from INS-023.
   - New events never carry reasons, since A2 and again under O18.
2. **Copies outside GuildHub:** backup files that operators exported before O18 keep their reasons until they are
   deleted. Re-importing one scrubs it (tested).
3. **O17 automatic start:**
   - "Nothing persisted" applies to the track, which is never created.
   - The automatic start keeps its existing failure record (`voiceAutoStart.status='failed'` with the reason,
     `voiceTrackAuto=false`, audit `event.voicetrack.auto-failed`). This is the only place an operator sees why the
     automatic start did not run, and it is the same mechanism the 50-ID legacy bound already uses.
   - If the owner wants no record at all on that path, that needs another decision.
4. **O17 during a D04 restart:** if extra channels are added during a track so that the restarted set would exceed 25,
   the restart is refused (5 tries) and the track locks `restart-unavailable`. This is consistent with the rule, and
   not separately tested.
5. **O16 wait limit:**
   - The upper bound of 30 minutes and the lower bound of 1 s were chosen by this change, since "bounded" gave no
     values. The owner may want a different ceiling.
   - The wait counts per attempt, so the worst case before lockout is two waits (about 20 minutes by default) plus the
     restart tries.
   - All 503s that Shotcaller sends on the snapshot route count as a wait. These are degraded, recovery, pending
     add/create, transitional lifecycle and gateway not ready; the producer's body does not distinguish them.
6. **Carried over from `CHANGES-o13-c08.md`:**
   - O13-2: the allow-listed non-route kick writers.
   - The dynamic party add under v1 has no topology revision.
   - Unit-only retired-epoch and row cases.
   - Discord and Shotcaller persistence are not real in the fixtures.
   - `RELEASE_FILES.sha256` and the archive manifests were not regenerated (C10).
