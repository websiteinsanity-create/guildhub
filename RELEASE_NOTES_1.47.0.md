# GuildHub 1.47.0 — release notes (upgrade from Hotfix 5)

| | |
|---|---|
| Release | **GuildHub 1.47.0**, image tag `guild-hall:1.47.0` |
| Upgrades from | **Hotfix 5**: `1.46.2-hotfix.5.rc.4`, package `guildhall-1.46.2-hotfix.5-rc4-deploy.1.zip` (SHA-256 `e72d06a6…bbfa7`). This is the reported production baseline; the running LIVE image has not been verified (INS-028). |
| Built from | The independently accepted release candidate **RC2.3** (combined fingerprint `cfa6a63f6af5a0d5611e18021126a14758b1f075a0ea67a8a8293848eaa3584d`), plus release versioning only. No functional change against RC2.3. |
| Companion | **Shotcaller 4.7.0** (`shotcaller:4.7.0`). This is the only supported pairing; deploy both together (see "Compatibility"). |
| Status | Prepared for release. **Not deployed. Release authorization (owner GO) is still required.** |

Earlier builds of the 1.47.0 work all reported `1.46.2-hotfix.5.rc.4`, the same string as Hotfix 5. From 1.47.0 on, the
version shown in Admin, the API, diagnostics, backups and tickets identifies the release unambiguously.

## Mandatory upgrade steps (summary)

Do the full procedure in one authorized, stopped-writer maintenance window. The operator procedure is
`docs/release/RUNBOOK-*.md`, with `RC3_OPERATIONS.md` for the Security Ledger. Short form:

1. **Identify LIVE first.** Record the running image IDs and the effective configuration, and verify the LIVE source against the Hotfix 5 manifest. Tag the prior images explicitly for rollback (`RUNBOOK-ROLLBACK.md` §0).
2. **Coherent snapshots.**
   - GuildHub: data directory **and** Security Ledger directory together, taken while stopped, preserving owner and modes (`RUNBOOK-BACKUP.md`).
   - Shotcaller: a separate full data snapshot.
3. **Build images from the verified sources** with the resolved base-image digest: `--build-arg NODE_IMAGE=node:22.23.4-alpine@sha256:<digest>`, tag `guild-hall:1.47.0`. Record the image ID.
4. **Shotcaller first:** the mandatory offline runtime migration and its checks (Shotcaller 4.7.0 release notes). Then start and verify Shotcaller.
5. **Configure the administrator tier** before starting GuildHub (new, see "Configuration"). With both values empty, nobody can use backup, restore, privacy or Safe Mode recovery functions.
6. **Start GuildHub 1.47.0.** On first start it migrates its data in place:
   - JSON data;
   - the privacy store, anchored in the Security Ledger and kept outside `DATA_DIR`;
   - removal of stored free-text kick reasons (O18, one-way).

   Then verify:
   - `/health`;
   - `/api/config` → `"version": "1.47.0"` (also Admin → footer, Administration overview and Diagnostics);
   - Discord sign-in and the officer/administrator access matrix.
7. Keep `GUILDHUB_ATTENDANCE_SNAPSHOT` **unset** and optional audio disabled.

Rollback after the migration is **not** "old image on new data" (see "Rollback and recovery").

## New features

- **Ticket Center (officers).** Tickets with types, priorities, status workflow, comments, attachments and history.
  - Attachment Privacy Review: screenshots stay private until reviewed.
  - Note drafts.
  - Anonymisation of former officers and of erased identities.
  - Retention mechanisms and a single export download.
  - Administrator-only permanent deletion and purge.
  - Details: `TICKET-CENTER.md`.
- **Administration V4.1.** The Admin area is reorganised into seven categories (Overview, Guild, Access, Operations, Connectivity, Data Protection, Maintenance), with a fixed sidebar, Save/Discard drafts, management tables and details, and backup history.
- **SupportAI technical views.** Five read-only views for a support session: state summary, configuration, diagnostics, audit action names and Discord check.
  - Each is an allow-list projection with a fail-closed detector (INS-026); any residue blocks the whole response.
  - A SupportAI session is blocked in Safe Mode, and a blocked session can sign out.
- **Privacy lifecycle:**
  - erasure with tombstones that resumes after a crash;
  - restore and import remove erased people again (loot stays as "Former member");
  - per-person export;
  - officer routes for access and erasure requests.
  - Privacy state lives in a separate store outside `DATA_DIR`, anchored in the Security Ledger.
- **Bans from Discord.** Bans are read from Discord, ids only, never the reason text. Unbans are detected. An unban removes the ban entry, and erased data stays erased.
- **Membership reconciliation.** Scheduled reconciliation with Discord, departure and kick locks, and controlled readmission (verified membership; a kick needs an application accepted after the lock). Restore reconciliation checks restored accounts before they regain access.
- **Retention settings.** In Administration: member data 1/14/30 days, app backups 7/30/90, audit logs 30/90/180. Changes are audited without personal data.
- **Safe Mode.** If the privacy store or the ledger are unhealthy, personal-data jobs pause and only administrator recovery stays available. The emergency override is INS-032, see "Disabled features and limitations".
- **Shotcaller operator actions.**
  - Resolve actions and "End with options" (move players or disconnect).
  - Every mutating call carries the Shotcaller `sessionId`, and stale sessions are refused instead of acting on the wrong session.
- **Attendance (existing voice path), track model.**
  - At most one automatic restart per track, then a lockout for manual resolution.
  - Incomplete checks never count as success; partial evidence is recorded.
  - Mercenaries are excluded from credit, statistics and loot qualification.
  - Raw voice IDs are kept only in bounded process memory.
- **Kick review (O13).** A kick needs a selected basis and an explicit review confirmation, enforced on the server.

## Improvements and bug fixes

- **Attendance:**
  - VA-02, VA-03 and VA-04 fixed against the Shotcaller API.
  - Waiting on a Shotcaller 503 no longer uses the retry budget (O16). Retry-After is always honoured, including across the one automatic restart and at the wait deadline (RC2.1).
  - At most 50 presence IDs per query (SEC-3); starts that would exceed it are refused.
- **Shotcaller proxy:**
  - 503/409 answers are relayed with a retry or refresh instruction.
  - On a 401 key mismatch, bot calls pause with back-off instead of signing officers out.
  - 429 is honoured.
- **Discord RSVP buttons (INS-030).** A bounded live membership check replaces the stale stored state.
- **Daily Discord schedule:**
  - The guild game day now changes at **04:00 local guild time on every day, including daylight-saving transitions**. Before, it changed at 05:00 on the spring-forward day and at 03:00 on the fall-back day. Server and dashboard (Daily schedule panel, quote of the day) use the same rule. (RC2.3)
  - Message-slot behaviour is documented in `docs/DAILY-SCHEDULE-MESSAGE-SLOTS.md`.
- **Alliance portal (Alliance Bridge, existing feature):** mute and additional callers carry the Alliance session; partner responses are reduced to what the portal needs (C06).
- **Fonts and media:** local Marcellus and Source Sans 3 (OFL) replace external web fonts. The unused stand-in fonts were removed (RC2.1).
- **Release tooling:**
  - deterministic release ZIP, `RELEASE_FILES.sha256` and a combined fingerprint;
  - manual runbooks for backup, recovery, rollback and external test authorization.

## Security and privacy

- **Administrator tier (K2).** A new role above officers for backup export/import/restore, restore reconciliation, privacy and erasure administration and Safe Mode recovery.
  - It is configured only through Discord roles (`DISCORD_ADMIN_ROLE_ID`, checked live) and/or the emergency allowlist `DISCORD_ADMIN_USER_IDS`.
  - Officers are never administrators. Passcode and demo sessions are never administrators.
  - Fail closed when unset.
- **Administrator-only:**
  - full backup export, import and restore;
  - privacy erase, cancel and per-person export;
  - ticket deletion, purge and attachment deletion.
- **Session and authorization:** live authorization on every request; sessions are revoked on kick, departure and demotion; locked re-applicants see only their own application.
- **Owner visibility:** one predicate decides who can see a person's data (restored accounts, locks, bans). The audit log after a restore follows it.
- **SupportAI and INS-026:**
  - the external AI export of tickets is limited to a technical allow-list;
  - a fail-closed detector refuses identifiers or secrets;
  - there are no raw attachments, notes or people;
  - SupportAI is blocked in Safe Mode.
- **YouTube session consent (C03).** No YouTube resources load before consent; consent can be revoked or reset. Fonts are local, and no external requests happen before consent.
- **Discord avatars (C04)** are served from a bounded same-origin cache, with purge and a local fallback. The browser no longer requests the Discord CDN.
- **LOA (C05):** restricted leave reasons are hidden from officer responses. Significant sanctions need human review, and loot eligibility follows the approved rule.
- **Data minimisation:**
  - kick reason and kicker are no longer written to the Security Ledger;
  - free-text kick reasons are no longer stored or logged, and existing ones are removed on first start (O18);
  - audit copies are kept without names.
- **Per-recipient gates** for PIN and all other DMs. RSVP-fallback credit only for eligible members.
- **Container hardening (O20):**
  - the base image is pinned to `node:22.23.4-alpine`, with the digest supplied at build time;
  - administrator variables are forwarded by compose;
  - the Watchtower auto-update label was removed, so updates are manual.

## Configuration (all new variables are optional; defaults shown)

| Variable | Purpose |
|---|---|
| `DISCORD_ADMIN_ROLE_ID`, `DISCORD_ADMIN_USER_IDS` | Administrator tier (empty = no administrators of that kind, fail closed). **Set at least one** to keep backup, restore and privacy administration usable. Report only yes/no in evidence, never the ids. |
| `GUILDHUB_ATTENDANCE_SNAPSHOT` | New attendance snapshot path. **Leave unset** (disabled). |
| `GUILDHUB_ATTENDANCE_WAIT_LIMIT_MS` | Wait limit on the snapshot path (default 10 min, bounded 1 s–30 min); only relevant if that path is enabled. |
| `MEMBERSHIP_RECONCILE_HOURS`, `MEMBERSHIP_TICK_MS`, `MEMBERSHIP_FIRST_DELAY_MS`, `MEMBERSHIP_PAGE_DELAY_MS` | Membership reconciliation schedule (defaults built in). |
| `TICKET_ANONYMIZE_GRACE_HOURS`, `TICKET_CLOSED_RETENTION_DAYS`, `TICKET_REVIEW_SCREENSHOT_RETENTION_DAYS`, `TICKET_UNREFERENCED_RETENTION_DAYS` | Ticket Center retention mechanisms (see `TICKET-CENTER.md`). |
| `DISCORD_BUTTON_MEMBER_TIMEOUT_MS`, `DISCORD_CDN_BASE` | Bounds for the live RSVP-button check and the avatar cache source (defaults built in). |
| `PRIVACY_DEPARTURE_GRACE_HOURS` | **Superseded.** If set, it is logged as superseded and ignored; deadlines come from the retention settings. |

Unchanged: Security Ledger requirements (`NODE_ENV=production`, `GUILDHUB_LEDGER_DIR=/app/security-ledger`, mounts in
`docker-compose.yml`, `RC3_OPERATIONS.md`). No new ports, services or mounts.

## Disabled features and limitations

- **New attendance snapshot path:** off (`GUILDHUB_ATTENDANCE_SNAPSHOT` unset; Shotcaller 4.7.0 installs no producer). The existing voice attendance path is active as before.
- **Optional audio** (Shotcaller music, entrance clips): disabled in Shotcaller 4.7.0.
- **INS-032 emergency override** (Safe Mode, first release only): present by design.
  - It requires a live-verified administrator, explicit confirmation and a reason, and it is audited.
  - It is process-local (reset on restart) and resumes background jobs only. It does not lift the access gate, undo tombstones or bans, or bypass authentication.
- **Not verified for this release** (acceptance gates A06/A07/A10–A13):
  - the real Docker target images and digests;
  - real Discord, voice and latency;
  - protected backup and synthetic restore;
  - the effective LIVE infrastructure;
  - the legal notice for non-account users.
  - Owner visual approval (A09) is open.

## Compatibility

- **Shotcaller:** requires **4.7.0**.
  - Shotcaller 4.7.0 refuses mutating calls without the current `sessionId`, which GuildHub 1.47.0 sends.
  - GuildHub 1.47.0 handles 4.7.0's 503/409/lockout responses.
  - The supported pair is GuildHub 1.47.0 with Shotcaller 4.7.0.
- **Runtime:** Node.js 22 in the image (`node:22.23.4-alpine`); `engines` allows ≥ 18 for source runs. `util-linux` (`flock`) is required and installed by the Dockerfile.
- **Backups:**
  - JSON exports carry `_guildhubBackup.formatVersion: 1` and, since 1.47.0, `applicationVersion: "1.47.0"`.
  - Import compatibility is decided by `formatVersion`, not by the application version. Hotfix 5 exports (raw, or with `applicationVersion` `1.46.2-hotfix.5.rc.4`) remain importable.
  - Whether Hotfix 5's importer accepts 1.47.0 exports is unverified. Do not use exports as a downgrade path.
- **Data:** migrated in place on first start. Running Hotfix 5 / RC4 on migrated data is unsupported (RC4 refuses an anchored ledger).

## Rollback and recovery

From `docs/release/RUNBOOK-ROLLBACK.md`:
- **Failed deployment:** restore the **coherent pre-update snapshot** (Security Ledger and `DATA_DIR` together) with the **prior image**, typically within about one hour. Then re-apply erasures and revocations made after the snapshot (K4).
- **After longer operation:** prefer a corrective forward release.
- **Never:** an application-only downgrade on migrated data.

## Release identity

- Version 1.47.0 is reported by:
  - `package.json` and `package-lock.json`;
  - `/api/config` (Admin footer, Administration overview);
  - Admin diagnostics;
  - backup and export metadata;
  - new tickets;
  - the Dockerfile label `org.opencontainers.image.version`;
  - the compose tag `guild-hall:1.47.0`;
  - the release ZIP name.

  `test/release-version.test.js` keeps them consistent.
- Historical version references (comments, earlier patch notes and changelogs, protocol notes on Shotcaller 4.6.0 behaviour) are intentionally unchanged.
- Detailed history: `CHANGES-*.md` (S1–S4, remediation r8–r11, integration, C03–C10, O13–O18, RC2–RC2.3) and the acceptance evidence in `docs/release/`.
