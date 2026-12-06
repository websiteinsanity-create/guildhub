# Ticket Center (officers only)

Base: GuildHub `1.46.2-hotfix.5.rc.4` (RC4 deploy.1 tree). No change to Shotcaller, Alliance Bridge, members, attendance, events, the Security Ledger or the existing backup format.

## Files

| File | Change |
|---|---|
| `server-tickets.js` | new – routes, storage, workflow, attachments, export and backup |
| `tickets-export.js` | new – INS-026 technical export (allow-list, detection, blocking), screenshot metadata removal, ZIP writer, `ticket.md`/`manifest.json` |
| `tickets-privacy.js` | new – anonymization of former officers (trigger states, name/ID replacement, time limits for restored data) |
| `server.js` | +3 places: module registration (including a read-only identity lookup for former-officer anonymization), body limit for one upload route (3.2 MB), binary responses for `/api/tickets*` only |
| `public/tickets.js`, `public/tickets.css` | new – page (scoped CSS) |
| `public/app.js` | one nav entry `Tickets` (Organization group, after Shotcaller), page guard, icon |
| `public/index.html` | loads the two files |
| `package.json` | the three new test files in `npm test` |
| `test/tickets*.test.js`, `test/ticket-helpers.js` | new tests |

## Access

Every Ticket Center route is an officer route of the existing router: the live role decision is made on every request, and kicked or demoted officers lose access at once. Support and read-only sessions, alliance partners, members and applicants are refused.

Administrators (K2, `admin.needAdmin`, ARCHITECTURE-FREEZE-R 3.1) are a separate set: only they reach the **Attachment Privacy Review** (`/api/tickets/review…`, Admin › Privacy & Recovery) and the **protected operator backup** (`/api/tickets/backup`, live admin check). An admin is not automatically an officer and an officer is never automatically an admin; passcode/demo sessions never qualify.

- every officer may assign, switch intake and download the technical per-ticket export (INS-026 Option A: blocked unless fully anonymized);
- `TICKET_ADMIN_USER_IDS` from the first draft is **not used**;
- an assignee must be a current officer;
- locked, banned or erased accounts (`privacy.accessState`) are refused on every Ticket Center route.

## Configuration

No migration. Optional environment variables:

| Variable | Default | Meaning |
|---|---|---|
| `TICKET_ANONYMIZE_GRACE_HOURS` | **removed** (ignored, warning) | Superseded by the retention setting `officerAttribution` (Decision 16/18: 1–30 days, default 14). Its old range (0–2160 h) does not fit the approved bounds, and an env override would bypass the audited admin setting. |
| `TICKET_CLOSED_RETENTION_DAYS` | unset = off (`awaiting-policy`) | Closed tickets whose `closedAt` is at least this many days old are deleted with their attachments. |
| `TICKET_REVIEW_SCREENSHOT_RETENTION_DAYS` | **removed** (ignored, warning) | Superseded by the retention setting `unreviewedAttachments` (Decision 17/18: 1–30 days, default 14), fixed per attachment when its review obligation starts. |
| `TICKET_UNREFERENCED_RETENTION_DAYS` | unset = off (`awaiting-policy`) | Folders under `ticket-files/.unreferenced/` older than this are purged. |

Retention values are whole days, 1–36500. An invalid value is logged and treated as unset. There is no default period.

## Storage (inside the existing `/data` volume)

- `tickets.json` holds metadata, notes and history.
  - It is written atomically: temp file, fsync, rename, directory fsync.
  - Mode 0600.
- `ticket-files/<TKT-id>/<random>.png|jpg|log` holds the attachments as uploaded.
  - Mode 0600, folders 0700.
  - Attachments are never public: they are served only through the officer API, with `nosniff` and a sandbox CSP.
- If `tickets.json` cannot be read, it is **left untouched**. The Ticket Center then answers 503 and the rest of GuildHub keeps running.
- Attachment files that no ticket references are moved to `ticket-files/.unreferenced/<time>/` at startup and are never deleted.

## Decisions 16–18 (S3, combined release)

### Officer loss and attribution window (Decision 16, Q4)

- **Loss sources** (all authoritative): kick (from its Security Ledger time), Discord departure, missing account, privacy-lifecycle lock or ban (`privacy.accessState`, window start = privacy-store lock time when available), and a **confirmed demotion** (`hooks.authorizationChanged` with `authoritative:true`; emitted by role refresh and by a change of the officer settings).
- **Never a loss:** outages, stale role checks, `accessState: 'unknown'`, being offline or on leave. A member without officer rights and without a confirmed loss is left alone.
- **Access** ends at once through the live officer check of every route (unchanged); locked/banned/erased accounts are refused explicitly too.
- **Window:** `retention.get('officerAttribution')` days, **fixed at loss time** in `ticket-privacy.json` (`pending[h] = {since, reason, until}`); a later settings change never extends or restarts it. A second loss of another kind keeps the earlier deadline.
- **Reinstatement** within the window (officer again, or `authorizationChanged` with `isOfficer:true`) cancels it (`ticket.privacy.reinstated`).
- **Q4:** a demotion only affects officer-derived Ticket Center attribution. It never locks or erases member data; member access and admin rights (K2) are unaffected.
- **Expiry:** anonymization as below (`Not Available Officer`, IDs, `<@id>` and CDN profile links removed); keyed name markers are now kept for every anonymized identity. The ticket's free text is queued for an administrator **text review** and all attachments of affected tickets become **restricted** (Decision 17).
- **Lawful erasure** (`hooks.identityErased`, or `accessState: 'erased'`): at once, no window.
- **Safe Mode:** automatic expiry and deadline deletion run only while `maintenance.allows('personal-data-job')`; deadlines are kept and applied afterwards. Restore re-anonymization (markers, tombstones) is protective and always runs.

### Attachment Privacy Review (Decision 17, UI concept 13)

- **Restricted** = review pending or erasure rewrite pending. Restricted files are excluded from officer downloads, thumbnails/previews, per-ticket exports and ZIPs; only the admin review shows them. Screenshots **and logs**, including files other officers uploaded to tickets that merely mention the person.
- **Admin routes** (Admin › Privacy & Recovery › *Attachment Privacy Review*, `public/tickets-review.js`): `GET /api/tickets/review`, `GET /api/tickets/review/:tid/:aid/file`, `POST /api/tickets/review/:tid/:aid {action: keep|redact|delete, rev, …}`, `POST …/:aid/exception {reason|clear}`, `POST /api/tickets/review/:tid/text {action: keep|redact, patterns}`. The first-build `POST /api/tickets/:id/attachments/:aid/review` (keep) is admin-only now.
- **Redact:** screenshots — rectangles drawn on a canvas in the browser; the server decodes the uploaded PNG completely, checks size = original and every marked pixel opaque black, re-encodes a fresh PNG (IHDR/IDAT/IEND only) under a new attachment ID, then removes the original (JPEG originals become PNG; at most 16 MP). Logs — selected lines become `[redacted line]`, literal patterns `[redacted]`. Pattern text is never stored or audited.
- **Deadline:** `due = review start + retention.get('unreviewedAttachments')` days, fixed per attachment; unresolved restricted attachments are deleted at the deadline (hourly run, `ticket.retention.screenshots`) unless an admin recorded an **exception** with a reason (≥ 10 characters, audited with the reason); removing the exception makes an overdue file due at the next run.
- **GH-X06 durable pending-rewrite:** phase 1 commits anonymized text plus `rewrite: pending` for every log to rewrite; phase 2 writes the files and clears the flag per success. The completion (`privacyApplied`, `ticket.privacy.erasure` audit) is committed only when every write succeeded; otherwise `ticket.privacy.erasure.pending`, the file stays restricted (not even the admin preview; Delete is allowed), the hook throws so the lifecycle retries, and the sweep retries from the stored markers.
- **Free-text review (owner approval "Additional ticket privacy", 2026-11-26; remediation r8 item 12):** a text review flags only the personal items of a ticket - the free-text fields (description, steps, expected/actual behaviour, notes, technical details) that the anonymization changed or that the former officer wrote, and the notes that mentioned or were written by them (`restore-unverified`: every such item from before the tombstone). Title, module and version fields, type/project/priority/environment, status and history are technical content and are never flagged. Until an administrator keeps or redacts the text (`GET /api/tickets/review/:tid/text` shows it, `POST …/text` resolves it) the flagged items are **withheld** from the officer ticket view, from the export preview/download and cannot be edited. **Deadline:** `due = review start + retention.get('unreviewedAttachments')` days (default 14), fixed at the start (a later setting change never moves it); at the deadline the hourly retention run replaces **only** the flagged items with a neutral marker (`ticket.retention.text`, counts and ticket IDs only, plus a `System` history entry) and keeps everything else. Paused in Safe Mode like the attachment deadline. Reviews recorded before r8 get their item list (all personal fields and notes from before the review start) and deadline once.
- **GH-X07 restore verification:** with `erasureLog` wired (privacy-store tombstone times), every sweep checks that the Ticket Center's identity markers reach the newest tombstone and the tombstone count. If not (both marker copies lost or rolled back, or a hook never completed), every ticket with content from before that tombstone gets a text review (`restore-unverified`) and its attachments are restricted; audited as `ticket.privacy.restore-review`. Heuristic: tombstones and markers use different keys, so coverage is checked by time and count, not per person.
- **Operator backup vs. export:** `/api/tickets/backup` is the protected raw operator backup (admin only, live check, `no-store`, audited, `OPERATOR-BACKUP.txt` notice). Restricted originals are included and stay restricted after a restore; files with a pending erasure rewrite are left out. The per-ticket **Download** is the sanitized, shareable export.

### Ticket detail (UI concept 12)

The ticket detail shows an *Officer anonymization & privacy* box when relevant: `Not Available Officer` references, former officers still attributed with their deadline, and what waits for the administrator review (with *Review attachments* for admins, `S.user.isAdmin`). Restricted files show a lock instead of a thumbnail.

### Note drafts (GH-X10)

Unsent notes are kept per ticket across every repaint (status save, list/detail refresh, ticket switch) and cleared only when that text was sent. Focus and caret are restored. Test: `NODE_PATH=$(npm root -g) CHROME_PATH=/usr/bin/google-chrome node --test test/tickets-browser.test.js` (held PUT response; 1920, 1440, 390 px; no sleeps).

## Former officers (anonymization)

**Trigger.** The trigger comes only from GuildHub's authoritative identity data, read live on every check:
- **kicked**: `kicked` set by an officer's kick. It is kept in the Security Ledger policy, so a restored `db.json` cannot undo it. The kick time is `kickedAt`.
- **left the Discord server**: `inGuild: false`. Only an authoritative Discord answer ("Unknown Member") or a sign-in sets it; Discord errors never change it.
- **account no longer exists**.

The condition must hold for the whole grace period. Re-accepting the person, or the person rejoining with the officer role, cancels it.

**Never a trigger:**
- being offline;
- a leave of absence;
- a Discord outage or stale role check (officer rights are only suspended then);
- an officer listed by user ID who left Discord but still has access;
- losing the officer role while staying a member.

The last case is listed in *Ticket Center ⋯ → Former officers* and can be anonymized there on request (two clicks, audited). Current officers cannot be anonymized.

**What changes.** After the grace period the person becomes **`Not Available Officer`** everywhere in the Ticket Center:
- as reporter, assignee, note author, history author and uploader: Discord ID and name snapshot are removed from the record;
- their name snapshots, Discord username, Discord ID and `<@id>` mentions are replaced in:
  - titles, descriptions, steps, notes and technical details;
  - history entries and attachment names;
  - **stored log files**.

Replacement is whole-word only. Names shorter than 3 characters, ticket vocabulary and names shared with another officer are left alone rather than guessed.

Descriptions, steps, findings and the discussion stay.

Each affected ticket gets a `System` history entry and a new revision. The GuildHub audit log gets `ticket.privacy.anonymize`, without name or ID.

**Screenshots.** Screenshots of affected tickets may show the person: their name or avatar in the UI.
- They are marked **Privacy review** and left out of every export.
- An administrator opens each one in the Attachment Privacy Review (Decision 17) and keeps, redacts or deletes it.
- Pixels are never checked automatically.

**Profile images.** The Ticket Center never stores or shows profile pictures: initials for officers, a neutral icon for anonymized people. GuildHub's own account records (needed for kicks, re-applications and the Security Ledger) are governed by the existing rules and are not changed here.

**Restores.**
- `DATA_DIR/ticket-privacy.json` (0600) holds the grace timers, one-way markers (SHA-256) of anonymized identities and, for identity-lifecycle erasures, keyed name markers (HMAC-SHA256 plus name length, key in the same file). It contains no names or IDs in clear. The markers are pseudonymous personal data: anyone who has the file and a candidate name or ID can test it.
- The markers are also stored in `tickets.json`.
- At start-up and before every Ticket Center request, restored older tickets are anonymized again.
- Only contributions from before the anonymization are affected, so someone who came back keeps what they wrote since.
- A restored GuildHub database cannot undo a kick or departure, because the Security Ledger keeps them.

**Do not delete `ticket-privacy.json` when restoring.**

## Identity lifecycle (`hooks.identityErased`)

The general privacy lifecycle (`privacy-lifecycle.js`, ARCHITECTURE-FREEZE 4.2) calls the Ticket Center handler with `{ key, ref, names, trigger, opId }`. The handler is synchronous and idempotent.

1. **Markers first.** It writes the identity marker (`sha256` of the account key) and one keyed name marker per supplied name to `ticket-privacy.json`.
   - A name marker is HMAC-SHA256 with a random key that exists only in that file, plus the name length. No name is stored.
   - If this write fails, the handler throws. The lifecycle keeps the operation pending and retries.
2. **Anonymization at once.** There is no Ticket Center grace period. The person becomes `Not Available Officer` everywhere:
   - as author, assignee, note author, history author and uploader;
   - in titles, texts, notes, history entries, attachment names and stored log files (names from the payload, from ticket name snapshots and from the account record if it still exists);
   - Discord ID and `<@id>` mentions are replaced;
   - Discord CDN profile-image URLs of the account are replaced by `Profile image removed`.
3. **Screenshots.** Every screenshot in an affected ticket goes to privacy review. This includes screenshots that other officers uploaded to a ticket that only mentions the person.
   - If a supplied name is also carried by an active officer or another participant, the text is left alone. Screenshots of tickets that mention that name still go to privacy review, once.
4. **Account record already gone.** This is fine. The handler needs only the key and the payload names.
5. **Ticket Center unreadable.** If `tickets.json` cannot be read, only the markers are stored and the handler returns `{ deferred: true }`. The first start that can read tickets applies them.
6. **Audit.** `ticket.privacy.erasure` with trigger, ticket count and operation ID. No name and no Discord ID. A repeated call that changes nothing writes and audits nothing.

**Label.** Ticket participants are always officers, so the Ticket Center has one label: `Not Available Officer`. It does not distinguish non-officers. A member who is only mentioned in text is also replaced by `Not Available Officer`.

**Overlap with the former-officer grace path.** Both stay:
- The lifecycle hook covers erasures the lifecycle decides: ban, request, and departure or kick once `PRIVACY_DEPARTURE_GRACE_HOURS` is configured.
- The existing detection (kicked, departed, gone, lock/ban, confirmed demotion, plus the `officerAttribution` window) still anonymizes former officers in tickets when the lifecycle has not erased them. Examples: the lifecycle departure policy is `awaiting-policy`, or the lifecycle is not wired.
- Whichever comes first applies. The other then finds nothing left to change.
- A hook erasure clears any pending grace timer for that person.
- Since Decisions 11/16 both windows come from the retention settings (`memberData`, `officerAttribution`).

**Restores after an erasure.**
- Restored tickets of a participant are anonymized again through the identity marker (as before).
- Names known only from the payload (character names, members only mentioned) are found again through the keyed name markers. Every text and log is searched when the marker set differs from what `tickets.json` was last aligned with (`privacyApplied` digest).
- Optional `erasedAt(key)` (wired by the integrator to the privacy store's tombstones): if both marker copies are lost or rolled back, restored contributions of a participant from before the tombstone are still anonymized.

**`ticket-privacy.json` failure modes (tested):**

| Situation | Behavior |
|---|---|
| File lost, `tickets.json` current | Identity markers restored from `tickets.json` and the file is rewritten. **Name markers are lost**: payload-only names return if an older ticket backup is restored later. |
| File corrupt | Kept as `ticket-privacy.json.unreadable-<time>`. The Ticket Center keeps serving. Markers from `tickets.json` apply, and the file is rewritten. |
| Older copy restored | Merged with the markers in `tickets.json` (union). Nothing is lost while `tickets.json` is current. |
| File **and** `tickets.json` both from before the erasure | Without `erasedAt`: the erased participant is visible again (**fail-open**; listed as an integration requirement). With `erasedAt`: re-anonymized. Payload-only names stay visible in either case. |
| `tickets.json` unreadable | Ticket Center 503 (as before). Hook stores markers only. |

`GET /api/tickets/retention` reports `privacyMarkers.file` (`ok`, `missing`, `unreadable`) and the marker counts.

## Retention (mechanisms only)

| Mechanism | Trigger | Audit |
|---|---|---|
| Delete one ticket permanently, with all attachment files | **Administrator only** (owner clarification O2, 2026-11-27; `admin.needAdmin`): ticket ⋯ → *Delete ticket…* (shown to administrators only); `DELETE /api/tickets/:id?rev=<rev>&confirm=<TKT-id>`. Officers close and archive tickets through the status workflow. | `ticket.delete` (ID and file count, no content) |
| Delete one attachment (permanent: the file is unlinked) | **Administrator only** (r9, O2 / K2 "administrative permanent deletion"; `admin.needAdmin`): *Delete file* in the attachment viewer is shown to administrators only; `DELETE /api/tickets/:id/attachments/:aid?rev=<rev>` (not on closed tickets). Officers upload, view and comment. | `ticket.attachment.delete` |
| Purge `ticket-files/.unreferenced/` (set-aside files) | **Administrator only** (O2): ⋯ → *Retention…* (purge button shown to administrators only); `POST /api/tickets/retention/purge-unreferenced {confirm:true, olderThanDays}`. Automatic only with `TICKET_UNREFERENCED_RETENTION_DAYS`. | `ticket.retention.purge` |
| Delete closed tickets | Automatic, hourly and at start-up, only with `TICKET_CLOSED_RETENTION_DAYS` | `ticket.retention.delete` (IDs) |
| Delete restricted attachments still waiting for privacy review | Automatic at each attachment's fixed deadline (`unreviewedAttachments`, default 14 days), unless an admin exception is set. Applies to closed tickets too; a `System` history entry is added. | `ticket.retention.screenshots` |

- `GET /api/tickets/retention` (officers) shows each policy as `configured` or `awaiting-policy`, what is due, and the last automatic run.
- The retention view is an officer route; permanent ticket deletion and the purge are administrator routes (O2). An administrator who is not a guild member reaches the administrator routes iff `admin.needAdmin` passes; no officer route is opened that way. Support and read-only sessions are refused.
- Deleted tickets stay in ticket backups and volume snapshots made earlier, until those expire.
- Ticket IDs are never reused.

## External AI tools (INS-026 Option A, owner decision 2026-11-27; remediation r9 item 10)

- External AI processing is allowed only for **fully anonymized technical content**. Pseudonymization is insufficient. Personal identifiers, identifiable attachments, credentials, API keys and tokens are never included.
- Exports are local downloads only. The Ticket Center opens no network connection: no upload, no API call, no automatic sending. This is tested.
- The per-ticket export is built for this purpose only (`tickets-export.buildAiExport`):
  - **allow-list of technical fields:** id, title, type, status, priority, project, environment, GuildHub/Shotcaller version, affected area, description, steps, expected, actual, diagnostics;
  - **never included:** people (reporter, assignee, note and history authors - not even pseudonyms), internal notes, history, timestamps (only the export date) and **attachments** (screenshots and logs cannot be proven non-identifying, so they are excluded by default);
  - **detection, not redaction:** Discord IDs/snowflakes and mentions, names of every known user and character (db) and of the ticket's participants, e-mail, IPv4/IPv6, URLs with query/fragment/credentials, webhook URLs, authorization/cookie headers, bearer/bot tokens, JWTs, private keys, `key=value` secrets and common token formats;
  - **blocked** (preview `blocked: true` with field + kind, download 409, audit `ticket.export.blocked`) on any finding, while flagged free text awaits the privacy review, or when the name list cannot be read. There is **no override** by preview or confirmation.
- Whether and with which provider exports may be shared remains a legal decision (Diskrepanzbericht L10).

## Limits

| Item | Limit |
|---|---|
| Tickets | 5000 |
| Attachments per ticket | 10 |
| PNG/JPEG screenshot | 2 MB, at most 10000 px per side |
| `.log`/`.txt` | 512 KB, UTF-8 |
| Notes per ticket | 300 |

## Workflow

Main path: `Open → In Review → Planned → In Progress → Resolved → Closed`.

- `On Hold` and `Rejected` can be reached from every active status.
- `Resolved` and `Rejected` go on to `Closed` or `Reopened`.
- `Closed` can only go to `Reopened`, and a closed ticket is read-only. Notes stay possible.

Every change is recorded in the history with author, time and what changed (fields, status from/to, assignment, files). Updates carry the ticket revision: a stale edit is refused with 409 instead of overwriting another officer's change.

## Export (one Download button)

1. The dialog shows the outcome of the server's check: either "blocked" with the findings (field + kind, never the value) or the technical export. There is no confirmation step that could unlock a blocked export.
2. The download is bound to the previewed revision.
3. Every download is written to the audit log (`ticket.export`); a refused one as `ticket.export.blocked` (kinds only).

The ZIP contains only:

```
TKT-0001/ticket.md
TKT-0001/manifest.json        (allow-listed technical fields, excluded counts, SHA-256 of ticket.md; formatVersion 2)
```

The stored ticket is never altered.

## Backup and restore

- `GET /api/tickets/backup` (Ticket Center ⋯ menu, **administrators only**, see Decisions 16–18) returns `guildhub-tickets-operator-backup-<date>.zip` with `tickets.json`, `ticket-files/` and `OPERATOR-BACKUP.txt`. `ticket-privacy.json` is deliberately not in it.
- The existing `/api/export` / `/api/import` (db.json) is unchanged and does not contain tickets. An import never touches tickets.
- Volume backups of `/data` include both automatically.

Restore:
1. Stop the container.
2. Put `tickets.json` and `ticket-files/` from the archive into `/data`. Keep the existing `ticket-privacy.json`.
3. Start the container.

At startup the data is validated, unreferenced files are moved aside, and former officers are anonymized again.

## Open decisions (not decided here)

- **Retention periods:** the mechanisms exist (see Retention), but no period is set. Closed tickets, screenshots waiting for review and unreferenced files are kept until an operator sets the variables or an administrator deletes them (O2). How long technical tickets may be kept is policy-managed ("while relevant", D18); flagged personal free text has the `unreviewedAttachments` deadline (r8 item 12).
- **Grace period:** decided (Decision 16/18): `officerAttribution`, default 14 days, bounds 1–30.
- **Demotion:** decided (Decision 16, Q4): a confirmed demotion starts the attribution window; member data is never affected. Manual anonymization stays available.
- **Old backup archives:** ticket backups and volume snapshots taken before an anonymization still contain the names until those archives expire. Their retention is part of the open retention decision.
