# R11 - post-C09 review remediation

Base: C09 (`/home/ubuntu/dev/c9-frozen`; npm test 1092/1092, joint 22/22, browser-privacy 7/7, browser-c09 4/4).
Minimal, targeted fixes only. No new features, no redesign. Attendance (new) and audio stay disabled, and no security
check or assertion was weakened. Every fix has a regression test that failed before the fix. The "before" logs are in
`/home/ubuntu/dev/r11-item*-before.log`, and progress is in `/home/ubuntu/dev/PROGRESS-R11.txt`.

## 1. MEDIUM C05/LOA - restricted leave reason in officer responses
- **Finding:** `PUT /api/leaves/:id` (approve/reject, date change) returned the raw record to officers, including a
  restricted reason.
- **Fix:** `server-compliance.js` now has one shared projection, `leaveView(l, user)`:
  `reasonRestricted && ownerKey !== user.key ? { ...l, reason: '' } : l`. It is identical to the earlier `extraState`
  expression and is now used by `extraState` (`/api/state`), `POST /api/leaves` and `PUT /api/leaves/:id`.
- **Other routes checked:**
  - `DELETE /api/leaves/:id` returns `{ok}`.
  - `/reason/*` return ids and flags only.
  - Kick-review returns dates and status only.
  - `GET /api/admin/leave-reason-reviews` is the administrator review and shows the reason by design (unchanged).
- **Test:** `test/r11-c05-leave-response-projection.test.js` (4 tests). Before the fix: 2 failed ("PUT status=approved
  must not carry the restricted reason", "PUT dates-only must not carry the restricted reason").
  - POST: a new record is never restricted, so no failing-before case exists. The test checks that both POST paths
    still return the author's own text.
  - The reviewer probe `probe-c05.test.js`, run against the fixed tree, shows no leaks (PUT, PUT dates, state,
    kick-review).

## 2. LOW C09 D3 - blocked SupportAI session had no sign-out
- **Fix:** `public/app.js` `showSupportBlocked()` adds a "Sign out" button with the existing `btn` class and
  `data-act="support-blocked-logout"`.
  - The button clears the blocked notice and calls the existing `logout()`, which sends `POST /api/logout` and
    revokes the session.
  - `showLogin()` hides the button, so only the blocked view shows it.
- **Test:** `test/c09-admin-support-browser.test.js`, blocked test, desktop 1440 and mobile 390. It checks that:
  - the control is present and visible, and the page requests `POST /api/logout`;
  - the old session gets 401 on `/api/state`;
  - the control and the notice are gone afterwards;
  - there are no external requests and no page errors.
- **Before the fix:** "blocked view has a sign-out control" failed.
- **Test-only adjustment:** generating a support code revokes earlier support access. So the existing "no longer
  blocked after rename" check now uses a fresh support session, and is preceded by a new "still blocked before the
  rename" check. The assertion itself is unchanged.

## 3. LOW C04 - attacker-driven flushing of the avatar purge map
- **Fix:** in `avatar-cache.js`, `purge()` now tracks only a valid snowflake id that has a cache entry or an in-flight
  fetch.
  - Malformed or unknown keys (for example from `GET /api/avatars/:key`) are a no-op and never grow or clear the
    generation map.
  - The 10,000 backstop stays.
- **Test:** `test/r11-c04-avatar-purge-flood.test.js` (3 tests). Before the fix: 2 failed. A flood of 10,050 malformed
  keys, or of unknown snowflakes, after purging an in-flight id let the purged image be served and stored
  ("purged while in flight: not served").

## 4. LOW O16 - wait limit counted GuildHub's own downtime
- **Fix:** in `server-shotcaller.js`, `closeWait(vt, at)` takes an optional closing time. A new `closeStaleWait()` runs
  at the start of `runCheckSafe`, before the Safe Mode and wait-expired decisions.
  - A wait that this process did not open (GuildHub restart or restore; tracked per process with a WeakSet) is closed
    at its last observed 503 (`lastErrorAt`). The accumulated wait is kept, so the limit is not reset.
  - The next check is a fresh one. Only a 503 seen by the running process reopens the wait.
  - The 10-minute default and 30-minute maximum are unchanged (owner-approved O16).
- **Test:** `test/r11-o16-restart-downtime.test.js` (2 tests):
  - a 3-minute wait, then 15 minutes of GuildHub downtime, then restart: no wait-expired, exactly one fresh snapshot
    read, the 3 minutes are kept, and further waiting still expires at the 10-minute total;
  - the same, with Shotcaller ready at restart: the fresh check succeeds and the track completes and credits.
- **Before the fix:** both failed ("GuildHub downtime does not count as Shotcaller waiting").
- **Existing test adjusted:** in `test/o16-att3-wait.test.js`, "wait state survives a GuildHub restart" kept its
  assertion (wait-expired after the restart, limit not reset). Its loop window went from 2.5 to 3.5 minutes because the
  unobserved gap after the last 503 no longer counts. That is still far below a reset 10-minute limit.

## 5. LOW C03 - "Open on YouTube" notice was only a tooltip
- **Fix:** in `public/app.js` `vodRow()`, the link text is now `Open on YouTube ↗ (external: YouTube)`.
  - This visible text replaces the screen-reader-only span "(external site: YouTube)".
  - The class, attributes and tooltip are unchanged, and there is no other visual change.
- **Test:** `test/r11-c03-youtube-external-label.test.js` (VM test against the real `app.js`). Before the fix: the
  visible text was `Open on YouTube ↗`.

## 6. Docs
- `CHANGES-c09.md` (merge-map row) now says that `administration-ui.js` differs from the handover only by D1 plus
  CRLF→LF normalisation.
  - The handover file has mixed line endings (11 CRLF lines) and the integrated file is LF-only.
  - Verified: with CR removed, `diff` shows only the D1 hunks.

## Files changed
- **Production:**
  - `server-compliance.js`
  - `avatar-cache.js`
  - `server-shotcaller.js`
  - `public/app.js`
- **Tests:**
  - New: `test/r11-c05-leave-response-projection.test.js`, `test/r11-c04-avatar-purge-flood.test.js`,
    `test/r11-o16-restart-downtime.test.js`, `test/r11-c03-youtube-external-label.test.js`
  - Modified: `test/c09-admin-support-browser.test.js`, `test/o16-att3-wait.test.js`
- **Other:**
  - `package.json`: the 4 new test files were added to `test`.
  - `CHANGES-c09.md`, `CHANGES-r11.md`
- **Unchanged:** `/home/ubuntu/dev/shotcaller`, the frozen trees, the handovers, `server.js`, `public/index.html`.

## Results (Node 24.21.0, run as `ubuntu`)
| Run | npm test | joint | browser-privacy | browser-c09 |
|---|---|---|---|---|
| 1 | 1102/1102 | 22/22 | 7/7 | 4/4 |
| 2 | 1101/1102 | 22/22 | 7/7 | 4/4 |
| 3 | 1102/1102 | 22/22 | 7/7 | 4/4 |
| 4 | 1102/1102 | 22/22 | 7/7 | 4/4 |

- **Runs 3 and 4 are the two consecutive green runs** (`/home/ubuntu/dev/r11-final-*{3,4}.log`).
- **Run 2:** one known load flake. `test/skillcores.test.js` failed with "server did not start within 20000 ms" (a
  startup timeout). This test was not touched in R11. The same flake was seen before in `int-final-gh-run1`,
  `c8-verify-gh` and `o18-full`, and the test passes alone (5/5, `r11-skillcores-alone.log`).
- **npm test count:** 1092 + 10 new tests = 1102 (4 + 3 + 2 + 1).
