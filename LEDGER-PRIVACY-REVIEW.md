# Security Ledger – privacy review and privacy-store design (A2, combined release)

Scope: RC4 deploy.1 + ticket-center patch (`baseline/`) plus the A2 changes in this copy. All claims below are from the source in this tree; test evidence is listed in `CHANGES-a2.md`. Production state was not inspected.

## 1. What the Security Ledger is

| Aspect | Behaviour (source) |
|---|---|
| Location | `GUILDHUB_LEDGER_DIR` (production: mandatory, absolute, outside `public/`). Development fallback: `DATA_DIR/security-ledger` with a warning (`server.js` ledger bootstrap). Directory 0700, files 0600, owner = process UID, no symlinks (`strict()`). |
| Key storage | `key.json` = `{v:1, id, key}`; `key` is 32 random bytes (hex) used as HMAC-SHA256 key. Stored in plain text in the ledger directory. Never rotated. Whoever holds the directory holds the key. |
| Event envelope | One JSON line per event in `events.jsonl` / `journal-<uuid>.jsonl`: `{v:1, id, seq, at, type, data, prev, mac}`. `seq` strictly +1, `prev` = SHA-256 of the previous line, `mac` = HMAC-SHA256(key, canonical(event without mac)). |
| Checkpoints | `head.json` (in ledger dir) and the **binding** `DATA_DIR/security-ledger-binding.json`, both signed `{v:1,id,seq,hash}`, rewritten after every append. Startup requires both to authenticate and to match a hash in retained history (rollback of either the journal or the binding is detected). Missing binding on an established ledger ⇒ refuse to start. |
| Enrollment | `DATA_DIR/security-ledger-binding.json.enrollment`, signed `{v:1,id,status:'initializing'|'established'}`; prevents replay of an old genesis intent after establishment. |
| Initialization | `initialization.json` durable intent (key + genesis + head) before publishing components; resumed after a crash. |
| Lock | `writer.lock` + Linux `flock` (kernel lock on a stable inode). One writer process. |
| Compaction | At `compactBytes` (default 4 MiB) the active journal is gzip-archived (`archive-<first>-<last>-<sha>.gz`), a signed snapshot of the full state (`snapshot-<seq>-<sha>.json`) and a fresh journal are written, then a signed `layout.json` publishes the generation. Archives are immutable and **never pruned** ("No automatic pruning or forgetting", `RC3_OPERATIONS.md`). Budget 512 MiB total; warnings at 50/75 %. |
| Integrity guarantee | HMAC + hash chain detect corruption and unauthenticated edits; checkpoints detect journal rollback; binding detects ledger-directory rollback. **Not** protected: a coherent co-rollback of every trust anchor by someone controlling key, ledger, DATA_DIR binding and enrollment (documented RC3 limit). |
| Backup / restore | `/api/export` / `/api/import` never contain ledger files. `/api/import` records `import.prepare` → DB replace → `import.commit`/`import.abort`, and reconciles the imported DB against the ledger policy (kicks, departures, roles, revocations cannot be rolled back by an import). An operator backup of the ledger directory contains the key, all archives and (now) the privacy files; restoring it alone is refused by the binding check. Offline verification: `scripts/ledger-recover.js`. |

### 1.1 Event types and payloads

| Type | `data` fields | Personal data |
|---|---|---|
| `bootstrap` | full initial state: `policy`, `sessions{revoked, notBefore}`, `burned`, `support`, `migration` | yes – full policy projection at genesis (see 1.2) |
| `policy` (RC2 legacy) | full `policy` | yes (1.2) |
| `import` (RC2 legacy) | `policy`, `burned[]` | yes (1.2) |
| `policy.patch` | `set:[{path,value}]`, `del:[path]` relative to `policy` | yes – changed projection values; paths contain account keys (Discord IDs) |
| `session.user` | `key` (account key), `at` | account key + revocation time (kick, ban, officer removal, guest-coach removal) |
| `session.token` | `hash` = SHA-256(token signature), `exp` | pseudonymous token hash (logout) |
| `session.cutoff` | `at` | no |
| `session.merge` | `revoked{hash:exp}`, `notBefore{key:ms}` | account keys |
| `support` | `pending{hash,salt,expiresAt}|null`, `session{id,expiresAt}|null` | no person (support account is a role) |
| `import.prepare` | `policy` (candidate projection), `restrictivePolicy` (current ledger policy), `burned[]`, `operationId`, `databaseDigest`, `actor` (officer key), `pendingInvalidated` | yes – two full policy copies + officer key |
| `import.commit` / `import.abort` | `operationId` | no |
| `audit` (server-audit mirror) | RC4: `action`, `actor`, `target{type,id,name}`, `description` (≤400 chars) – **after A2:** `action`, `actor`, `target{type,id}` | RC4: names + kick reasons in free text; after A2: actor key + target id only |
| `audit` (import) | `operationId`, `action`, `actor` | officer key |
| `privacy.anchor` (**new**) | exactly `{generation, digest}`; any other field is rejected before signing | none |

Mirrored audit actions (regex unchanged): `guestcoach.*`, `coach.*`, `officer.*`/`officers.*`, `player.kick`, `application.accept`, `alliance.permissions*`, `support.*`.

### 1.2 Policy projection (`security-state.js extract()`)

| Part | Fields | Enforcement use |
|---|---|---|
| `users[accountKey]` | RC4: `accepted, inGuild, discordRoles, lastLogin, kicked, kickedAt, kickedBy, kickReason, role, applicant, coach` – **after A2:** without `kickedBy`, `kickReason` | restored over every imported DB (`reconcile`) |
| `settings` | `officerUserIds, officerRoleIds, coachUserIds, coachRoleIds, allianceAccess` | officer/coach/alliance grants |
| `coachLinks` | whole records: `id, coach (key), class, linkedAt` | class coaching rights |
| `guestCoaches` | whole records: `id, discordId, name, avatar, addedAt, via, inviteId, invitedBy, invitedByName` | guest-coach grant (only `discordId`/existence is security relevant) |
| `guestCoachInvites` | whole records: `id, tokenHash, class, createdBy, createdByName, createdAt, expiresAt, status, redeemedAt, redeemedBy, redeemedByName, revokedAt, revokedByName, invalidationReason` | single-use invites |
| `members[id]` | `owner, primaryWeapon, secondaryWeapon, mercenary, pendingApproval, mercFor, securityQuarantined, builds[{id, primaryWeapon, secondaryWeapon, securityQuarantined}]` | content ownership / class ACL |

## 2. Personal data in the ledger

### 2.1 Stored today (RC4 / baseline) – all of it immutable once written

- Account keys (Discord IDs) as `users` keys, `members.owner`, `coachLinks.coach`, `session.user.key`, `notBefore` keys, `actor` fields, `audit.target.id`.
- Per account: Discord role IDs, guild membership, acceptance, role, coach flag, **every `lastLogin` value** (each Discord sign-in produces a `policy.patch`), `kicked`, `kickedAt`, **`kickedBy` (officer display name)**, **`kickReason` (free text)**.
- Guest coaches: display name, avatar hash, inviting officer key and name; invitations: officer names, redeemer key and name.
- Audit mirror: officer and target **display names** in `target.name` and in `description`, **kick reasons** in the `player.kick` description, character names in `application.accept`, Discord IDs in `guestcoach.*` descriptions.
- `import.prepare`: two complete copies of all of the above per import (candidate + restrictive policy).
- Session revocations (who was revoked when) and token hashes.

### 2.2 Changed by A2 (future events only)

| Item | Change | Proof that nothing depends on it |
|---|---|---|
| `kickReason` | removed from `USER` projection | `grep` over all `.js`/`.html`: written only in `server.js` kick route; **no reader** in server, modules, `public/`, tickets, access. |
| `kickedBy` | removed from `USER` projection | same grep: written only in the kick route, never read. |
| `lastLogin` | **kept** | `server.js rolesFresh()` and `role-refresh.js freshness()/candidates()` use it as role-freshness input; officer rights are suspended when stale. If not restored from the ledger, an imported (crafted) backup could make stale roles look fresh. Enforcement path ⇒ not removable under the freeze rule. |
| `kickedAt` | kept | Ticket Center former-officer anonymization timing (`server-tickets.js` via `identity()`). |
| ledger `audit` | `{action, actor, target:{type,id}}`; no `target.name`, no `description` | ledger `audit` events are never applied to state and never read by code (`apply()` ignores them; no other reader). The full sentence stays in the erasable DB audit log. |
| `import.prepare` copies | automatically minimized: `policy` = `extract(candidate)`; `restrictivePolicy` = ledger policy, which loses `kickedBy/kickReason` at the first `syncPolicy` after upgrade (runs at every startup) | covered by `test/privacy-store-minimization.test.js` |

Upgrade effect: the first `syncPolicy` after start appends one `policy.patch` whose `del` lists `users.<key>.kickReason` / `kickedBy` **paths only** (no values). `reconcile()` no longer touches those two DB fields (they stay as the DB has them).

### 2.3 What remains in immutable history after the change

- Every event written before the upgrade, byte-for-byte: kick reasons, officer names, target names, full audit descriptions, `import.prepare` copies with `kickReason/kickedBy`, all in the active journal, snapshots and gzip archives. **A2 does not rewrite or prune them** (freeze rule). Removing them requires a reviewed re-keying/re-chaining procedure or crypto-shredding design (open item INS-023).
- Going forward still stored: account keys, Discord role IDs, membership flags, every `lastLogin`, `kicked/kickedAt`, guest-coach and invitation records **including display names and avatar hashes** (wholesale projection; minimizing them needs a merge-based `reconcile`, not done here), session revocations, officer keys as actors, target ids (Discord IDs for `player.kick`, `guestcoach.*`, `officer.remove`).
- An erased person (A1) disappears from the current policy via a `policy.patch` delete, but remains in history.

## 3. privacy-store.js

### 3.1 Files and location

Inside the ledger directory (decision: the freeze default; checks below show it is tolerated):

| File | Content | Mode |
|---|---|---|
| `privacy-pepper.json` | `{v:1, pepper:<32 random bytes hex>}`, created once on first open, never rotated | 0600 |
| `privacy-state.json` | canonical JSON `{v:1, generation, pepperId, tombstones, bans, ops}` | 0600 |
| `privacy-state.next.json` | staged next generation, exists only during a write | 0600 |

Ledger tolerance (verified in code and `test/privacy-store.test.js`):
- `cleanup()` deletes only `archive-*/snapshot-*/journal-*/events.jsonl` and its own `*.tmp` patterns – privacy files untouched; the store removes its own stale `privacy-*.json.<uuid>.tmp`.
- `check()` and `strict()` inspect only the ledger's own files.
- First-boot rule "directory must be empty except `writer.lock`/`*.tmp` when `key.json` is missing" now also refuses a directory containing privacy files ⇒ fails closed (tested).
- `countBytes()` includes privacy files in the capacity budget (small).
- `scripts/ledger-recover.js` replays `privacy.anchor` through the shared `apply()`; no change needed.

### 3.2 Integrity and recovery

Write = (1) write + fsync `.next` (atomic tmp+rename+dir fsync), (2) append `privacy.anchor {generation, digest=SHA-256(file bytes)}` to the ledger, (3) rename `.next` → `privacy-state.json`, fsync dir. Ledger state keeps only the latest anchor (`privacyAnchor`); generations must be strictly consecutive.

Startup decision table:

| Situation | Result |
|---|---|
| no anchor, no files | empty store, generation 0 |
| no anchor, only `.next` | crash before first anchor ⇒ `.next` deleted, empty store |
| no anchor, state file present | recovery `anchor-missing` |
| state file matches anchor | load; stale `.next` (crash between 1 and 2) deleted |
| `.next` matches anchor | crash between 2 and 3 ⇒ roll forward (rename) |
| state file missing | recovery `state-missing` |
| unsafe mode/owner/symlink | recovery `state-unsafe` |
| unparsable / invalid | recovery `state-corrupt` |
| older generation | recovery `state-rollback` (e.g. stale backup still containing a lifted ban) |
| same/newer generation, other digest | recovery `state-mismatch` |
| pepper missing while state/anchor exists | recovery `pepper-missing` (never regenerated) |
| pepper differs from the one the state was written with | recovery `pepper-mismatch` |
| ledger poisoned/closed | `status()` → `ledger-unavailable` |

In recovery, `status()` returns `{ok:false, code, message}`; every other method throws `status 503`; nothing is recreated, merged or re-anchored. `isBanned()` therefore throws, and the OAuth callback refuses sign-in (fail closed). Resolution is operator-only: restore the matching `privacy-state.json` / `privacy-pepper.json` from the same ledger-directory backup generation.

### 3.3 Identity references

`ref = HMAC-SHA256(pepper, accountKey)` hex. A ref is a **linkable pseudonym**: anyone with the pepper (ledger-directory access or backup) and a candidate Discord ID can recompute it. Refs are personal data. The pepper lives beside the ledger key; both are equally sensitive. Refs never enter the ledger journal (only the state digest does).

### 3.4 Records

- Tombstone `{ref, id, createdAt, reason∈departure|kick|erasure|ban, reviewAfter=createdAt+45 d, epoch(16 hex), rejoinedAt?}`. Idempotent (first record wins). `markRejoined` keeps the tombstone and issues a new epoch; refused for a banned ref (409). `dueForReview` flags only. `releaseTombstone` is the only deletion (explicit, actor required; refused while banned or while an op for the ref is pending).
- Ban `{ref, reason(≤500, control chars stripped), createdAt, createdBy(officer key), reviewAfter=+365 d, reviewedAt?}`. No expiry. `liftBan` deletes the record (reason and ref) entirely; the separate erasure tombstone stays.
- Op `{opId, ref, trigger∈departure|kick|ban|request, createdAt, steps[]}`; `finishOp` removes it.
- Times are epoch milliseconds.

What a lifted ban leaves behind: nothing in the current state; the ledger keeps only SHA-256 digests of earlier generations (not invertible without the exact file bytes); older copies of `privacy-state.json` may exist in **operator backups** of the ledger directory until those age out (L7, backup window not verified); filesystem blocks of replaced files are not securely wiped.

## 4. Ban Ledger (`server-bans.js`)

`GET /api/admin/bans[?ownerKey=]`, `POST /api/admin/ban {ownerKey, reason}`, `POST /api/admin/unban {ownerKey}`: officer-only route flag + explicit refusal of support/read-only sessions (403); 503 while the store is in recovery. Ban: store entry, `revokeUserSessions(owner,'ban')`, `ctx.requestErasure(owner,{trigger:'ban',actor})` if provided. DB audit entries `player.ban` / `player.unban` contain neither the reason nor any identifier of the banned person (not even the ref), so an unban leaves no linkable residue in the audit log. A kick never calls the ban store. Enforcement helper `isBanned(accountKey)`; wired (in this copy) into the Discord OAuth callback and application acceptance.

## 5. Rollback analysis – **rollback unsafe, forward recovery only**

Measured with the unmodified RC4 library from `baseline/` against ledgers written by this copy (probe script and outputs reproduced in `CHANGES-a2.md`):

| Ledger state written by the new binary | RC4 `openLedger` | RC4 `ledger-recover.js` |
|---|---|---|
| minimization patches + new-format `audit`, pepper file present, **no anchor** | **opens** | verifies |
| ≥1 `privacy.anchor` in the active journal | refused: `unknown event type` | refused |
| anchor only in an archive (after compaction) | refused: `invalid snapshot` (snapshot v3) | refused: `unknown event type` |

Why snapshot v3: RC4's `loadLayout()` accepts any v2 snapshot whose state passes `validateState` (extra fields ignored) and only replays the active journal. Without the version bump an RC4 binary would start silently on a compacted anchored ledger and ignore every ban/tombstone. A2 writes `v:3` exactly when the state has `privacyAnchor` (and requires that pairing on load); ledgers that never anchored keep v2.

Consequences:
- **After the first anchor (first tombstone/ban/op write) the release cannot be rolled back to RC4.** RC4 refuses to start (fail closed), which also means downtime. Recovery is forward only: fix and redeploy the new binary. Do not restore an older ledger directory to make RC4 start: the binding refuses it, and forcing it would lose revocations, bans and tombstones.
- **Existing ledgers that never anchored are not affected**: opening the store creates only the pepper file (not a ledger event). RC4 can still start on them. Side effect of such a downgrade: RC4's `reconcile()` deletes `kickReason/kickedBy` from `db.users` because the ledger record no longer carries them (display-only fields; no security effect).
- Before production: back up the ledger directory and DATA_DIR together, and decide a go/no-go point; after the first ban/erasure there is no binary rollback.

## 6. Assumptions and limits

- Same trust model as RC3/RC4: whoever controls the ledger directory and DATA_DIR binding can co-roll back everything, including privacy state. No external trust anchor.
- Single writer per ledger directory (kernel lock); the store must be opened once per process, after the ledger.
- Development fallback puts the ledger (and privacy files) inside DATA_DIR – a whole-folder DATA_DIR restore then restores both coherently. Production must use a separate `GUILDHUB_LEDGER_DIR`.
- Retention of ledger history, ban reasons and ledger-directory backups is not decided (INS-025); nothing here deletes automatically.
