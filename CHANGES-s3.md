# CHANGES-s3 – Ticket Center: Decisions 16–18, GH-X06, GH-X07, GH-X10

Package S3. Base: `/home/claude/r3/s2-frozen` (S2 result, re-seed per ARCHITECTURE-FREEZE-R §4). Diff: `/home/claude/r3/s3.diff` (`diff -ruN s2-frozen s3 -x data -x node_modules -x evidence`). Evidence (screenshots, logs, base reproductions): `/home/claude/r3/s3/evidence/`.

Frozen interfaces are consumed as specified: `admin.needAdmin` (§3.1), `retention.get('officerAttribution'|'unreviewedAttachments')` (§3.2), `maintenance.allows('personal-data-job')` (§3.3), `privacy.accessState`, `hooks.authorizationChanged`, `hooks.identityErased` (§3.4). In `server.js` they are late-bound to S2's objects and fallbacks (`admin`, `retention`, `maintenance`), so S1's modules replace them without another change. The in-process tests use stubs with exactly these APIs (`test/ticket-helpers.js`).

## 1. Files

| File | Owner | Change |
|---|---|---|
| `server-tickets.js` | S3 | D16 windows, `authorizationChanged`, lock/ban/erased states, D17 restriction + admin review routes, deadline job, exception, text review, GH-X06 two-phase rewrite, GH-X07 restore verification, protected operator backup, Safe Mode gating, privacy info in ticket detail |
| `tickets-privacy.js` | S3 | `identityState(id, access)`: `locked`/`banned` are losses, `erased` immediate; `LOST` extended |
| `tickets-export.js` | S3 | withhold any restricted attachment (logs too); PNG decoder/encoder for redaction (`decodePng`, `encodePng`) |
| `public/tickets.js` | S3 | GH-X10 drafts; restricted files (lock, no fetch); concept-12 privacy box; texts for window/review; operator backup menu only for admins |
| `public/tickets-review.js` | S3 (new) | Admin › Privacy & Recovery › *Attachment Privacy Review* (concept 13), canvas blackout, log line/pattern redaction, exceptions, text review |
| `public/tickets.css` | S3 | `.tc-plist/.tc-pill/.tc-locked/.tc-restricted`, `.tr-*` (existing tokens) |
| `test/ticket-helpers.js` | S3 | `inProcess`: frozen-interface stubs, async admin routes |
| `test/tickets-review.test.js` | S3 (new) | 13 tests |
| `test/tickets-browser.test.js` | S3 (new) | 4 Chromium tests (not in `npm test`, needs Playwright) |
| `test/tickets-lifecycle.test.js`, `tickets-privacy.test.js`, `tickets.test.js` | S3 | adapted, see §5 |
| `TICKET-CENTER.md` | S3 | new section "Decisions 16–18", config/backup/retention/open decisions updated |
| `server.js`, `server-community.js`, `public/index.html`, `package.json` | **Principal** | proof-of-integration hunks, §7 |

## 2. Design

### D16 – officer loss (Q4 included)
- Loss sources: kick (ledger `kickedAt`), departure, missing account, `accessState` `locked`/`banned` (window start = privacy-store `lockedAt` via new optional `lossAt`), confirmed demotion via `hooks.authorizationChanged` (`authoritative:true` only). Officer settings changes (`PUT /api/admin/officers`) now emit the hook too (principal hunk); role refresh already did (S2).
- Outages never count: non-authoritative payloads are ignored; a non-officer member without a confirmed loss is left alone; `accessState 'unknown'` is not a loss.
- Access: unchanged live officer check per request, plus an explicit refusal of locked/banned/erased accounts.
- Window `pending[h] = {since, reason, until}` in `ticket-privacy.json`, `until = since + officerAttribution` **fixed at loss**; never extended (later settings change or second loss). Older entries without `until` get one once.
- Reinstatement (state `officer`, or hook `isOfficer:true`) cancels → `ticket.privacy.reinstated`.
- Expiry (only if `maintenance.allows('personal-data-job')`): existing anonymization (`Not Available Officer`, IDs/`<@id>`/CDN profile links removed) + name markers for every anonymized identity + `textReview` queued + all attachments of affected tickets restricted.
- Lawful erasure: unchanged hook (immediate) plus `accessState 'erased'` without marker → immediate.
- Q4: nothing in the Ticket Center touches member data; demotion never calls the lifecycle. Tested end-to-end (member role, user record, no lock/erasure audit, admin rights kept).
- `TICKET_ANONYMIZE_GRACE_HOURS`: **removed** (warning if set). Its 0–2160 h range is outside the K3 bounds and an env override would bypass the audited admin setting.

### D17 – Attachment Privacy Review
- Restricted = `review.status==='pending'` or `rewrite.status==='pending'`. Excluded from: officer `GET …/attachments/:aid` (403), thumbnails (never requested), export preview/download (withheld, logs included), operator backup (pending-rewrite only).
- Admin routes (`registerAdmin`: not officer routes; support/read-only/locked refused; `await admin.needAdmin`): queue, file preview, Keep/Redact/Delete, exception (reason ≥ 10 chars, audited with reason; can be cleared), free-text review (keep / literal-pattern redaction across all ticket text). Registered before `/:id`.
- Image redaction: client canvas (pointer drag, undo) → PNG upload → server full decode (CRC, 8-bit grey/RGB/RGBA, non-interlaced, ≤ 16 MP), size = original, every marked pixel opaque black → fresh PNG (IHDR/IDAT/IEND) under a new attachment ID → commit → old file removed. Body limit for this route 9 MB (principal hunk).
- Deadline: `review.due = since + unreviewedAttachments` fixed per attachment; the hourly retention run (now always scheduled) deletes overdue restricted attachments without exception; skipped while `personal-data-job` is not allowed.
- Operator backup (`/backup`): admin only with `{live:true}`, `no-store`, audited, `OPERATOR-BACKUP.txt` notice, restricted originals included (state travels in `tickets.json`), pending-rewrite files left out. Separate from the sanitized per-ticket export.
- `TICKET_REVIEW_SCREENSHOT_RETENTION_DAYS`: **removed** (warning), superseded by `unreviewedAttachments`.

### GH-X06
Two-phase rewrite in `anonymize()`: phase 1 commits text + `rewrite: pending`; phase 2 writes files, a second commit clears flags of successful writes. `privacyApplied` and the `ticket.privacy.erasure` audit only after all writes succeeded; otherwise `ticket.privacy.erasure.pending`, the hook throws (strict), the sweep retries (`retryRewrites` via stored name/ID markers). Pending files: no download/export/backup, no admin preview (Delete allowed).

### GH-X07
Optional `erasureLog()` (privacy-store tombstone times; `null` = store unavailable → nothing concluded). If the newest tombstone is newer than every Ticket Center identity marker, or there are fewer markers than tombstones, all tickets with content from before that tombstone get `textReview: restore-unverified` and their attachments are restricted; `db.privacyVerified` records the checked state (idempotent). Known heuristic limit: per-person matching is impossible (different keys).

### GH-X10
`ST.drafts` (per ticket) feeds the textarea on every repaint; `input` updates it; focus and caret restored; cleared only if the sent text equals the draft. Navigation choice for the review UI: Admin › Privacy & Recovery (one group, §1), no new nav entry; the ticket detail links there for admins.

## 3. Tests run (exact)

| Run | Result |
|---|---|
| Base reproduction: new `tickets-review.test.js` on a copy of `s2-frozen` | 0/12 pass (12 fail; GH-X06: "Missing expected exception") – `evidence/repro-base-tickets-review.txt` (13th test added afterwards, client-only) |
| Base reproduction: `tickets-browser.test.js` on `s2-frozen` client | GH-X10 fails at 1920/1440/390 ("draft preserved after the asynchronous refresh") – `evidence/repro-base-browser-ghx10.txt` |
| Ticket tests `node --test test/tickets*.test.js` (includes browser file) | **61/61** pass |
| `tickets-review.test.js` | 13/13 |
| Browser `NODE_PATH=$(npm root -g) node --test test/tickets-browser.test.js` (Chromium `/usr/bin/google-chrome`) | **4/4** (GH-X10 ×3 viewports, concepts 12/13 incl. real canvas redaction accepted by the server) |
| Full `npm test` | **891/891** pass, 0 fail, 107.5 s (S2 baseline 878 + 13 new) – `evidence/npm-test-full.log`. Run 1 (before the doc changes) was also 891/891. Run 2 hung and was killed by my 900 s limit after 3 failures in files S3 did not touch (`alliance-verify`, `daily-schedule`, `features`: "server did not start" / sync timeouts), most likely load on the shared host; those 3 files alone then passed 51/51, and run 3 (the final one) passed 891/891. Log of run 2: `evidence/npm-test-run2-interrupted.log`. |

New tests: `tickets-review.test.js` – D16 demotion window/outage/fixed deadline; reinstatement + kick time; lock/ban window + lawful erasure; Safe Mode pause; D17 restriction/admin-only/backup; Keep/Redact/Delete/exception/deadline/text review; GH-X06 injected rename failure (hook path); GH-X06 sweep retry; GH-X07 restore verification; PNG codec (filters 1/4, CRC); e2e K2/Q4 demotion; e2e operator backup + wiring; client checks. `tickets-browser.test.js` – GH-X10 at 1920/1440/390 with held PUT response (`route.fetch` + delayed `fulfill`), DOM-identity wait instead of the old harness' 1.2 s sleep (archived harness untouched); concepts 12/13.

Screenshots: `evidence/ticket-officer-anonymization-{1440,390}.png`, `evidence/admin-attachment-review-{1440,390}.png`, `evidence/admin-redact-dialog-1440.png`.

## 4. Deviations
- Logs (not only screenshots) are restricted after anonymization (D17 "logs, filenames … even in files authored by others").
- Operator backup is admin-only (was officer); passcode officers can no longer download it.
- The first-build officer "keep screenshot" route is admin-only.
- Diff excludes `evidence/` (binary screenshots) in addition to `data`/`node_modules`.

## 5. Changed pre-existing assertions (all intentional, D16–D18/K2)
- `tickets-lifecycle`: people stub marks Leadra `admin:true`; hook test reads the log via the admin review route and asserts officer 403 (D17); idempotence test awaits the async admin route; "unset periods" test: review category is now `configured/14` and deletes 3 overdue restricted files, other two still awaiting-policy, the env value is ignored; "configured periods" test: 10 days via `settings.unreviewedAttachments` instead of the removed env, and keeps t1's log in the review (logs restricted too).
- `tickets-privacy`: `LOST` includes `locked`/`banned`; env `TICKET_ANONYMIZE_GRACE_HOURS` replaced by `expireWindows()` (moves the stored deadline into the past while stopped); `DISCORD_ADMIN_USER_IDS` for Leadra; Demotra `demoted` with a 14-day window (was "never"); `graceHours 1` → `attributionDays 14`; Backus readmission now via sign-in (S2 lock ends at verified readmission); log content checked on disk + officer 403; export withholds 2 attachments (log too); restore case 2 asserts the recomputed window (14 days from the authoritative loss time) before expiring it; Demotra is `member` in the last test because her demotion window was lost together with `ticket-privacy.json` in the restore test (documented gap).
- `tickets.test.js`: backup by a passcode officer → 403 `Administrator only.`; the restore drill copies the same two items directly. Archive contents are tested with a Discord admin in `tickets-review.test.js`.

## 6. Open questions
1. **Demotion window after marker-file loss:** a demotion is recorded only in `ticket-privacy.json` (kicks/locks have ledger/store times). Mirror it into `tickets.json`, or have S2 persist demotion time?
2. **`S.user.isAdmin`** (S1, §3.1) is needed for the *Review attachments* button and the backup menu; and an admin who is not an officer must reach Admin › Privacy & Recovery (S1 nav gating).
3. **GH-X07 coverage heuristic** (time + count). Exact per-person matching would need a shared keyed reference with S2.
4. Text review has no deadline/auto action (deleting ticket text automatically seemed unsafe). Confirm.
5. Operator backups are not encrypted; "protected" = admin-only, live check, audited, not shareable notice. Encryption at rest is open.
6. Redaction limit 16 MP; larger images can only be kept or deleted.

## 7. Proposed shared-file changes (principal)
1. **`server.js` @ Ticket Center install (~2038):** pass `accessState`, `retentionSettings:{get}`, `admin:{needAdmin}`, `maintenance:{allows}` (all late-bound), `erasureLog` (store `listTombstones` times, `null` if store not ok), `lossAt` (store `lockOf(ref).lockedAt`). Add `hooks.authorizationChanged.push((p) => tickets.authorizationChanged(p))`.
2. **`server.js` @ readBody limits (~2398):** `/^\/api\/tickets\/review\/[^/]+\/[a-f0-9]{16}$/` → 9e6.
3. **`server-community.js` @ `PUT /api/admin/officers`:** after saving, emit `hooks.authorizationChanged` `{key, wasOfficer, isOfficer, authoritative:true, at}` for removed and added officers (never touches member data).
4. **`public/index.html`:** `<script src="/tickets-review.js">` after `privacy-reconcile.js`.
5. **`package.json`:** append `test/tickets-review.test.js` to `npm test`. `test/tickets-browser.test.js` stays outside (needs Chromium); suggest a separate `test:browser` script.
6. **Docs:** README/DATA-INVENTORY should drop `TICKET_ANONYMIZE_GRACE_HOURS` and `TICKET_REVIEW_SCREENSHOT_RETENTION_DAYS`.
