# GuildHub Recovery Guide – restores, reconciliation and the GH-X01 residual risk

Scope: lifecycle v2 (Decisions 11–15, K4). Audience: the GuildHub operator and the GuildHub administrators
(`DISCORD_ADMIN_USER_IDS` / admin role, K2). Synthetic examples only.

## 1. What is where

| Location | Contents | Restored by |
|---|---|---|
| `DATA_DIR` (`db.json`, uploads, `privacy-journal.json`, `security-ledger-binding.json`) | Application data | application-data restore, `/api/import` |
| `GUILDHUB_LEDGER_DIR` (Security Ledger, `privacy-state.json`, `privacy-pepper.json`) | Sessions, policy, **tombstones, Discord bans, locks with their original lock time, Backup Reconciliation state** | full snapshot only |

The privacy store lives outside `DATA_DIR`. An application-data restore therefore cannot roll back erasures, bans or
lock deadlines; a **coherent full snapshot** (ledger directory + `DATA_DIR` from the same moment) can.

## 2. Application-data restore (normal case) – automatic Backup Reconciliation

Triggers (Decision 14):
- `POST /api/import` (Admin > Tools & data > restore). The reconciliation-pending state is written to the privacy store
  before the imported data is published.
- A `DATA_DIR` restore detected at start-up: the `DATA_DIR` binding is older than the ledger head. The log shows
  `[reconcile] application-data restore detected`. (A crash between the two checkpoint writes can give the same signal.
  That false positive only costs one reconciliation.)

What happens automatically:
1. Known tombstones are applied: erased people are removed from the restored data again.
2. Active Discord bans are applied: the data stays locked, sessions are refused, and the erase deadline is kept.
3. Locks keep their **original** lock time and deadline. An expired period is never restarted.
4. Restored accounts the live data did not know are **restricted to administrators**: they cannot sign in, existing
   sessions are refused, and their characters are hidden. This lasts until Discord verifies them.
5. A Discord check runs (member list, ban list). Eligible members are released without manual review.
   - A Discord outage is "unavailable", not a conflict. The check repeats about every 10 minutes and on "Check Discord
     again".
   - A verified sign-in also releases the person.

What an administrator does (Admin > Privacy & Recovery > Backup Reconciliation):
- For each conflict, choose one of:
  - **Delete now**
  - **Remaining retention**: only offered when the privacy store has the original lock time
  - **Bounded locked review**: at most `memberData` days, then the data is deleted
- **Delete conflicts**: deletes every conflict at once. Type `DELETE` to confirm.
- **Confirm & Continue**: every still-unresolved record stays locked for a bounded review and is then deleted.

Every decision is audited without personal detail.

## 3. Full pre-update snapshot restore (Decision 15) – manual procedure

Use this only for a failed deployment, typically within about one hour. Restoring an older application binary on
migrated data, or RC4 on the new ledger, is not supported: RC4 refuses an anchored ledger. Prefer a corrective forward
update after longer productive operation.

1. **Before the restore, record the intervening deletions.** Export the current deletion-request log:
   - Admin > Audit, actions `privacy.erasure.request`, `privacy.erasure.completed`, `privacy.reconcile.*`,
     `privacy.lock.readmitted`
   - your written data-subject request register (date, Discord ID, request type)

   The audit entries carry operation ids only. The Discord IDs come from your request register. Keep this list outside
   GuildHub (encrypted, access-limited) until step 6 is done, then destroy it.
2. Stop GuildHub. Restore `GUILDHUB_LEDGER_DIR` and `DATA_DIR` **from the same snapshot**: the ledger, privacy state,
   pepper and binding must belong together. A mixed set starts in Safe Mode (recovery state) by design.
3. Start GuildHub with the binary of the snapshot's version.
   - **K4: this restore is NOT detected automatically**, because the snapshot is internally consistent.
   - **GH-X01 residual risk (accepted):** every erasure, ban and lock made after the snapshot is lost until step 4–6
     re-apply it.
4. **Re-apply the intervening erasures.** For every legal erasure request in the list from step 1, an officer runs
   Admin > Privacy > erase (`POST /api/admin/privacy/erase`). Erasure requests are never delayed (Decision 11).
5. **Verify current Discord bans and membership.**
   - Bans exist only in Discord (K1). The membership/ban reconciliation runs about one minute after start-up (`MEMBERSHIP_FIRST_DELAY_MS`) and then at
     least every 24 hours (`MEMBERSHIP_RECONCILE_HOURS`, default 12, capped at 24).
     Check that GET `/api/admin/bans` (administrators) lists every ban that Discord's server settings list.
   - Departures since the snapshot are locked by the same reconciliation, with the lock time of **now**, because the
     original time is lost with the snapshot.
   - If Discord is unavailable, wait. An outage concludes nothing.
6. Check Admin > Privacy & Recovery. Delete the list from step 1.

## 4. Safe Mode / recovery states

`privacy-state.json` missing, older, mismatched, or the pepper missing → recovery state → Safe Mode. Personal-data
routes, sign-in and scheduled erasure are paused.
- Never recreate the files.
- Restore the matching `privacy-state.json` / `privacy-pepper.json` from the **same** ledger-directory backup
  generation.

## 5. Known limits

- A `db.json`-only replacement that leaves the `DATA_DIR` binding current is not detected as a restore. Tombstones and
  locks are still applied at start-up; no reconciliation-pending state starts. Restore `DATA_DIR` as a whole or use
  `/api/import`.
- Never-registered Discord IDs that are banned in Discord are not stored (data minimization). Such a person is not a
  guild member, so at most an applicant session is possible (application page only). An officer decides any
  application. See the open question in `CHANGES-s2.md`.
- Remaining retention is impossible after a full snapshot restore for events after the snapshot. The lock times are
  not in the restored store.
