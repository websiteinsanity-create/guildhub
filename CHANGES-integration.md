# Integration S2 + S1 + S3 + S4 (principal), 2026-11-26

Order: `s2-frozen` → S1 (`s1.diff`) → S3 (`s3.diff`) → S4 (`s4.diff`). All diffs were made against `s2-frozen`.

## Conflicts resolved by hand

| File | Conflict | Resolution |
|---|---|---|
| `package.json` | All three packages changed the test script | The script is the union: S2 tests + 8 from S1 + 1 from S3 + 4 from S4 + 1 integration test. |
| `public/index.html` | S1 and S3 each appended a script tag | Both are kept: `privacy-admin.js` (S1), then `tickets-review.js` (S3). |
| `server-shotcaller.js` `runCheckSafe` | S1 added a temporary Safe Mode gate; S4 replaced it with its own `allows()` helper | S4's version is used. It fails closed when the maintenance module throws. S4's handling of `error.paused` and its sanitized error log are kept. |

## Integration changes

- **`server.js` Ticket Center wiring:** S3 already passes `admin`, `maintenance` and `retentionSettings` late-bound. S1's leftover keys (`maintenance`, `needAdmin`) on the same call are removed because they were redundant.
- **Admins who are not officers** (S3 open point; K2):
  - `public/app.js`: the Admin nav entry is visible to officers **or** admins (`officerOrAdmin`). This is visibility only; the server enforces `needAdmin`.
  - `public/features.js`: for a non-officer admin, `VIEWS.admin` shows only the **Privacy & Recovery** category.
- **`test/reconcile-server.test.js`** (an S2 test that failed intermittently under load):
  - A fixed 300 ms sleep is replaced by polling until `db.json` has been flushed.
  - The stderr warning is awaited with polling instead of being checked straight after start.
  - The assertions themselves are unchanged.
- **New `test/integration-s1-s3.test.js`** checks these together, end to end:
  - The admin retention setting drives the ticket attribution window, and the K3 maximum is enforced.
  - A non-officer admin gets `isAdmin`, can reach the ticket review and cannot reach the ticket list.
  - Safe Mode pauses the ticket personal-data jobs.

## Results

- Full suite, run 1 (before the integration test was added): **957/957**.
- Full suite, run 2: see `int-full-2.log`.
