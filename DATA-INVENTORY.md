# GuildHub personal-data inventory (A1, combined release)

Source: this tree (baseline RC4 deploy.1 + ticket-center A–G + A1 + A2's `privacy-store.js` / `security-ledger.js` / `security-state.js`). Every row was traced in code; line references are to this tree at the time of writing. "Erasure" means `privacy-lifecycle.js` `scrubIdentity()` as run by `requestErasure()` (trigger `request`, `ban`, or `departure`/`kick` under a configured grace policy) and by `reconcile()` on restored data.

Identity forms used below:
- **K** = account key (Discord user ID; in passcode/demo mode the display name).
- **N** = display name / Discord username / nick.
- **C** = character name.
- **M** = character id (`members[].id`).
- **ref** = `HMAC-SHA256(pepper, K)`. It is pseudonymous but linkable, so it counts as personal data.

Retention: unless stated otherwise, **unbounded**. There is no retention period in code. Periods are a policy decision (INS-025); none were invented here.

Labels used by erasure: `Former member`, `Former coach`, `Not Available Officer` (officer-act attribution fields).

## 1. `db.json` (DATA_DIR) – collections

The default object is in `server.js` (`let db = {...}`) and is completed by `migrate()`. Collections added by feature modules are created in `migrate()` and listed in `backup.js` `LISTS`/`MAPS`.

### 1.1 Accounts and characters

| Collection | Module | Identity fields | Purpose | Action on departure/erasure |
|---|---|---|---|---|
| `users{K}` | `server.js` OAuth callback, `server-community.js` (accept), role-refresh | `id`=K, `name`, `username`, `avatar` (Discord CDN hash), `discordRoles`, `inGuild`, `role`, `accepted`/`acceptedAt`, `applicant`, `coach`, `lastLogin`, `kicked`/`kickedAt`/`kickedBy` (officer N)/`kickDecision` `{reviewed, basis}` (O13; **no `kickReason` since O18** – removed at startup/restore), `privacyEpoch` (A1) | Sign-in, live authorization (`access.js`), role freshness (`lastLogin`, see principal note) | **Deleted.** A legitimate rejoin creates a new record with only fresh sign-in fields + new `privacyEpoch`. Mirrored into the ledger policy (§4). |
| `members[]` | `server-features.js` (create/edit), `server-community.js` (accept, mercenary) | `owner`=K, `name`=C, `discord` (free text, often N), `timezone`, `notes`, gear/role fields, `builds[]`, `questlogs[]` (URLs), `mercenary`/`mercFor` | Roster, parties, attendance, loot | **Deleted** (all characters of K, including mercenary ones). |
| `profiles{K}` | `server-features.js` | free-text profile (bio etc.), `updatedAt` | Player profile | **Deleted.** |
| `prefs{K}` | `server-features.js` | UI/notification preferences | Preferences | **Deleted.** |
| `playerTags{K}` | `server-features.js` | tag ids per player (officer classification) | Officer tagging | **Deleted.** |
| `attendanceStarting{K}` | `server-features.js`, `server-compliance.js` | starting attendance baseline | Compliance | **Deleted.** |
| `gearSkillOwnership{K}` | `server-geargear.js` | owned skill cores | Gear Threads | **Deleted.** |

### 1.2 Events, attendance and voice

| Collection / field | Module | Identity fields | Action on erasure |
|---|---|---|---|
| `events[].rsvps{M}` | `server.js`, `/discord/interactions` | M → yes/no | Entries of K's characters removed |
| `events[].attended[]` | `setAttended()` | M | Removed |
| `events[].parties[].members/leader/builds{M}` | `normParties` | M | Removed; leader cleared; `partiesVersion` bumped |
| `events[].pinEntries{M}` | PIN route (`server.js` ~1851) | M, `by`=N | Removed; `by`=N on others' rows → `Not Available Officer` |
| `events[].voiceTracking.seen{K}` | `server-shotcaller.js` | K, `memberId`, `memberName`=C, mute/deaf state, channel | Entry removed (also entries pointing at M) |
| `events[].voiceTracking.sessionSeen[]` | `server-shotcaller.js` | M | Removed |
| `events[].attendanceUndo` | `setAttended()` | `attended[]` M, `savedBy`=N | M removed; `savedBy` → label |
| `events[].reminderLog[].failed[]` | reminders (`server.js` ~1530) | `{id:K, name:N, error}` | K's entries removed; `by`=N → label |
| `events[].partyPosts[].by` | `server-community.js` | officer N | → label |
| `events[].loaOverride[]` | `server.js` ~1079 | K | Removed |
| `events[].createdBy`, `series[].createdBy` | `server.js`, `server-features.js` | K | → `''` (shared content stays) |
| `presets[].parties`, `presets[].createdBy` | `server.js` | M, officer N | M removed; N → label |
| `points[]` | `syncAttendancePoints`, `POST /api/points` | `memberId`=M, `by`=officer N | **Personal points removed**; `by` on others' rows → label |
| `ev.voiceTest` op (memory only) | `server-shotcaller.js` voice test | `confirmed[].ownerId/name` | Not persisted; lost at restart. Not scrubbed (runtime only). |

### 1.3 Administration and compliance

| Collection | Module | Identity fields | Action on erasure |
|---|---|---|---|
| `loot[]` | `server.js` loot routes, request approval | `memberId`=M, `by`=officer N | **Kept, anonymized** (fixes L5 for erasure): `memberId:null`, `memberName:'Former member'`, `formerMember:true`; `by`=N → `Not Available Officer` |
| `duties[]` | `server.js` | `memberId`, `by`=N | K's removed; `by` → label |
| `requests[]` | `server-features.js` | `memberId`, `by`=N, `byKey`=K, free-text `reason`, `decidedBy` | K's removed; `decidedBy`=N → label |
| `changes[]` (approval queue) | `server-features.js` | `ownerKey`, `byKey`, `by`, `memberId`, `changes` (old/new profile values), `decidedBy` | K's removed; `decidedBy` → label |
| `leaves[]` | `server-compliance.js` | `ownerKey`, `name`, **`reason` (may be health data, Art. 9)**, `by`, `decidedBy` | K's removed; officer names → label |
| `warnings[]` | `server-compliance.js` | `ownerKey`, `name`, `reason`, `by`, `endedBy` | K's removed; officer names → label |
| `explanations[]` | `server-compliance.js` | `ownerKey`, `name`, `reason`, `note`, `decidedBy` | K's removed; `decidedBy` → label |
| `applications[]` | `server-community.js` | `userKey`, `name`, `username`, `avatar`, `character` (C etc.), `about` (free text), `decidedBy`, `note` | K's removed; `decidedBy` → label |
| `notices[]`, `noticeAcks{noticeId}{K}` | `server-features.js` | `createdBy`=officer N; acks `{K:{name, at}}` | K's acks removed; `createdBy` → label |
| `tags[]`, `infoBoard`, `partyBuilderNote`, `gearSectionTypes` | various | none (free text may mention people) | Unchanged (shared content; free text not scanned) |
| `auditLog[]` | `server-audit.js` (5000 cap, drops oldest 1000) | `byKey`, `byName`, `targetId` (K or M), `targetName` (N/C), `description` (N, C, K; **kick reasons removed since O18**, migration `privacy.kick-reason-scrub` audited by count), `before`/`after` | **Kept, identity replaced:** `byKey:''`, `byName` → label; target id cleared, `targetName` → label; names/K replaced in `description`, `before`, `after` (word-boundary match). Coach actions → `Former coach`. |

### 1.4 Coaching and VODs

| Collection | Identity fields | Action on erasure |
|---|---|---|
| `vods[]` | `owner`=K, `postedBy`=K (coach), `note`, `reviews[].by`=K (coach) | K's own VODs removed (with markers). On others' VODs: `postedBy` / `reviews[].by` → `''` + `*Label:'Former coach'`; review text kept |
| `vodMarkers[]` | `createdBy`=K | Markers on K's VODs removed; on others' → `''` + `Former coach` |
| `vodScreenshots[]` (legacy, unused) | `vodId`/`owner`/`memberId` if present | Matching rows removed |
| `coachLinks[]` | `coach`=K, class | Removed. Also mirrored into the ledger policy. |
| `guestCoaches[]` | `discordId`=K, `name`, `avatar`, `invitedBy`=K, `invitedByName` | K's removed; `invitedBy` → `''` + `Not Available Officer`. Ledger-mirrored. |
| `guestCoachInvites[]` | `createdBy`=K, `createdByName`, `redeemedBy`=K, `redeemedByName` (token hashes only) | → `''`/`null` + label. Ledger-mirrored. |

### 1.5 Gear Threads

| Collection | Identity fields | Action on erasure |
|---|---|---|
| `gearScreens[]` | `memberId`, `images[]`/`previews` (upload names), `updatedBy`/`updatedByName` | K's removed, their uploads deleted if unreferenced; `updatedByName` on others → `Former member` |
| `gearFolder[]` | `memberId`, `postedBy`=K, `postedByName`, `image`, `text`, `url` | K's removed (uploads deleted); on others' threads `postedBy` → `''` + `Former member` |
| `gearChat[]` | `memberId`, `by`=K, `byName`, `text` | Chat on K's threads removed; K's messages on others' threads keep text, `by` → `''` + `Former member` |
| `gearSkills`, `gearPotentials`, `gearLinks` `{M:build}` | M in key | Removed |

### 1.6 Settings that name people

| Field | Action on erasure |
|---|---|
| `settings.officerUserIds`, `settings.coachUserIds` | K removed (ledger-mirrored) |
| `settings.shotcaller.candidateUserIds`, `settings.shotcaller.defaultCallerId` | K removed / cleared |
| `settings.allianceAccess.officerUserIds` | K removed (ledger-mirrored) |
| `settings.partyPost.lastMessage`, `settings.dailySchedulePost.current` | Discord message ids only; no person. Unchanged. |

## 2. Other files

### 2.1 DATA_DIR

| File | Contents | Retention | Action / note |
|---|---|---|---|
| `db.json` (+ transient `db.json.tmp`, `db.json.restore-<uuid>`) | §1 | unbounded | Scrubbed by erasure. Startup reconcile writes it synchronously after scrubbing restored data. |
| `uploads/` | Guild icon/background/event art (public); `gearshot-`/`gearthumb-`/`gearfolder-` (private, per build) | until deleted by owner module | Files owned only by K deleted at erasure (if unreferenced). Not removed during import reconcile: files referenced by the live db may be shared, and orphaned files are left. **Open:** sweep of unreferenced uploads. |
| `privacy-journal.json` (A1, 0600) | Per pending op: K, trigger, queuedAt; while running also names, member ids, wasOfficer | Until the op finishes. **Queued `awaiting-policy` cases stay indefinitely** (K + time) | Needed because the store holds refs only. Removed on finish/cancel. If lost (DATA_DIR restore), K is recovered by matching refs. |
| `session-revocations.json`, `session-revocations.pre-ledger.json` | Legacy (pre-ledger) per-K `notBefore` and token hashes | unbounded | Not scrubbed. Enforcement data; legacy mirror only (the ledger is authoritative). **Open (A2/principal).** |
| `support-grants.json` | Support account grant state (role, not a person) | — | No member data. |
| `security-ledger-binding.json` (+ `.enrollment`) | Signed checkpoint `{id, seq, hash}` | — | No personal data. |
| `secret.txt` | Session signing key | — | No personal data. |
| `tickets.json`, `ticket-privacy.json`, `ticket-files/`, `ticket-files/.unreferenced/`, ticket export ZIPs | Ticket texts, attachments, officer K + names, history | Ticket Center (B) | Erasure calls `hooks.identityErased({key, ref, names, trigger, opId})`; B's handler anonymizes to `Not Available Officer`. Retention mechanisms: B (L6). |
| `data/security-ledger/` | Development fallback location of the ledger (§2.2) when `GUILDHUB_LEDGER_DIR` is unset | — | Production must use `GUILDHUB_LEDGER_DIR`. |

### 2.2 Security Ledger directory (`GUILDHUB_LEDGER_DIR`) – owner A2

See A2's `LEDGER-PRIVACY-REVIEW.md` for the full analysis.

- **Journal/archives/snapshot.** Append-only.
  - Contains policy projections: K, `discordRoles`, `lastLogin`, `kicked`, `kickedAt`, and before A2 also `kickedBy`/`kickReason`. Also coach links, guest coaches and invites (with names), and per-character ACL fields keyed by M.
  - Contains session revocations (K), the `import.prepare` copies of the policy, and audit mirror events (before A2: with names and descriptions).
  - **Never shortened; erasure cannot reach history (L4).** Going forward, erasure deletes K from the *current* policy via `save()` → `syncPolicy`. The deletion itself is a `policy.patch` with K in its path.
- **`privacy-state.json` / `.next`, `privacy-pepper.json` (A2).**
  - Contents: tombstones (ref, reason, createdAt, epoch, reviewAfter, rejoinedAt), bans (ref, **reason**, createdBy = officer K), pending ops (ref, trigger, steps).
  - Tombstone review is 45 days and is a flag only. Bans never expire and are reviewed every 365 days. Unban deletes the ban's reason and ref.
  - **Refs are personal data.**
- **Backups of this directory** carry the pepper, refs and ban reasons (L7; backup window unverified).

### 2.3 Exports and backups

| Copy | Contents | Restore protection |
|---|---|---|
| `GET /api/export` (officer) → `guild-backup.json` | Whole `db` (§1) except guest-invite token hashes | `/api/import` runs `reconcile()` on the candidate before commit (A1). Erased identities do not return; a rejoined person keeps the current account. |
| Host/volume backups of DATA_DIR (30-day window per decision; unverified, L7) | Everything in §2.1 | Startup `reconcile()` scrubs restored erased identities before the ledger policy sync and before serving. The journal may roll back; refs recover the key. |
| Host backups of the ledger directory | §2.2 | A2: an older privacy state than the ledger anchor ⇒ recovery state ⇒ **safe mode** (personal-data routes 503). |
| `GET /api/admin/privacy/export` (A1) | One person's data as JSON (data-subject access) | Generated on demand, not stored; audited without personal detail. |
| Ticket exports/backups | Ticket Center (B) | B. |

### 2.4 Logs (stdout/stderr, container logs) – retention set by the host (`[TBD]`)

| Source | Personal data |
|---|---|
| `[reminder manual, by <officer N>]` (`server.js` ~1563) | Officer display name |
| `[shotcaller] … -> status: <JSON>` (`server-shotcaller.js` 50) | Shotcaller error bodies; may contain Discord IDs or names |
| Uncaught-error stack traces (`server.js` 31/32, 2288) | May include request data in rare cases |
| `[privacy] …` (A1) | opIds, triggers and counts only. No K or names. |
| `role refresh:` | Counts and reason codes only |
| Reverse-proxy/host access logs | IP addresses, URLs (incl. `?ownerKey=` of the export route). Outside the app; `[TBD]` |

Runtime memory only (gone at restart):
- `failures`, `inviteFailures`: IP addresses for rate limits.
- `usedOauthStates`.
- role-refresh `checked` map: K → time.
- `dmTest` and voice-test results: K, N.

## 3. External copies (not reachable by erasure; must be named in the policy)

| Recipient | What GuildHub sends | Note |
|---|---|---|
| **Discord** (DMs via bot) | Reminder/PIN/application/warning/party DMs to K, containing names, event titles, warning reasons | The copies stay in Discord. GuildHub cannot delete sent DMs. |
| **Discord** (channel posts) | Party pictures with C, daily schedule posts, mercenary requests | Old posts stay unless deleted by the deletePrevious/daily rollover logic. Not tied to erasure. |
| **Discord CDN** | Avatars loaded by members' browsers (`cdn.discordapp.com`) | L9 |
| **Shotcaller bot** (separate service) | Party line-ups/voice channel assignments and caller IDs (K) per session; GuildHub reads voice presence (K, mute/deaf) | Shotcaller's own retention is outside GuildHub (C2-GH/Shotcaller owner). |
| **Alliance partner Discord** | Partner membership lookups by K | Read-only checks. |
| **External AI services** | Ticket exports, if officers choose to (L10) | Policy decision. |

## 4. Coverage gaps and notes

- **Role-refresh window (principal-owned `role-refresh.js`).**
  - The gap: `candidates()` only re-checks accounts with `lastLogin` within 30 days (`ACTIVE_WINDOW_MS`). A member who stopped signing in more than 30 days ago is never observed as `not_member`, so their departure never queues an erasure (`test/privacy-triggers.test.js`, last test).
  - Proposal (not implemented): a second, bounded pass per tick over accounts that still have an active character or `inGuild:true` but are outside the 30-day window.
    - At most `ROLE_REFRESH_STALE_BATCH` (e.g. 25) per tick, least-recently-checked first.
    - Same 429 handling: the tick stops and `blockedUntil` is honoured. Same rule that only `ok`/`not_member` change data.
    - Must not touch `isFresh` semantics (`lastLogin` stays the freshness input).
- **`lastLogin`** stays in `db.users` and the ledger policy. It is an enforcement input for role freshness.
- **Name-only attribution** (`by`, `decidedBy`, `createdBy`, `savedBy`, `updatedByName`, `byName`, audit text) is matched by exact name. A different person with the same display name is also relabelled (over-anonymization, never under-anonymization).
- **Free text written by others** (notes, reasons, chat, review texts, notices, ticket texts) that mentions the erased person is not scanned, except audit entries.
- **Character delete route (`DELETE /api/members/:id`)** keeps its RC4 semantics: it deletes loot and its audit text keeps C and K (L5 for that route). Proposed shared change in `CHANGES-a1.md`.

## C03–C06 additions (2026-11-30, see CHANGES-c03-c06.md)

| Item | Where | Identity / content | Purpose | Lifecycle |
|---|---|---|---|---|
| `gh_ytc` cookie | browser (session cookie, HttpOnly, SameSite=Strict, no Max-Age) | `HMAC(SECRET, 'youtube-consent'|K|sid)` – derived from the current session token, no new identifier | Proves the session-only YouTube consent (C03) | Ends with the browser session; never valid for another sign-in/account; deleted by withdrawal (`DELETE /api/privacy/youtube-consent`) and logout. Nothing stored server-side, nothing logged. |
| Avatar cache | `avatar-cache.js`, process memory only | K + Discord avatar hash + PNG bytes | Same-origin avatar delivery (C04) | ≤ 500 entries / 8 MiB / 128 KiB each, refetch after 24 h, 10 min failure back-off; purged on session revocation (lock, ban, kick, departure), `identityErased`, avatar change/removal and by a 1-minute sweep; never on disk, never in a backup, lost on restart (regenerated only for still-allowed accounts). |
| `leaves[].reasonRestricted` / `reasonRestrictedAt` / `reasonRemoved{at,by}` | `server-compliance.js` | role only (`owner`/`leadership`/`administrator`) | LOA sensitive-reason restriction and reason-only removal evidence (C05) | Part of the leave record (unchanged retention); `reason` emptied on removal. |
| `warnings[].reviewRequestedAt` / `reviewedAt` / `reviewedBy` (officer N) / `reviewDecision` | `server-compliance.js` | as other warning fields | Human review of a warning (C05) | Part of the warning record (unchanged retention/erasure). |
| `users{K}.kickDecision{reviewed,basis}` | `server.js` kick | enum only, no free text | Minimal record of the human exclusion decision (C05) | Not a ledger policy field; dropped with the account record on erasure. |
