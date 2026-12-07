# GuildHub ↔ Shotcaller joint integration (INSANITY Combined Release), 2026-11-28

- **Basis:** GuildHub R10 (`/home/ubuntu/dev/r10-frozen`, 1008/1008) + Shotcaller audit remediation (`/home/ubuntu/dev/sc-r1-frozen`, 225/225). Node 24.21.0, run as `ubuntu`.
- **Shotcaller tree: unchanged.** `diff -rq shotcaller sc-r1-frozen -x node_modules` shows no differences. Every change is on the GuildHub side.
- **Results:**
  - GuildHub `npm test` green twice in a row: **1030/1030** (`/home/ubuntu/dev/int-final2-gh-run1.log`, `-run2.log`). That is 1008 + 22 new tests.
  - Shotcaller `npm test` green twice in a row: **225/225** (`int-final2-sc-run1.log`, `-run2.log`).
  - Joint contract test `npm run test:joint`: **9/9** (`int-final2-joint.log`).
- **Progress and checkpoints:**
  - Progress log: `/home/ubuntu/dev/PROGRESS-INT.txt`.
  - Checkpoints: `/home/ubuntu/dev/ckpt-int-gh` and `/home/ubuntu/dev/ckpt-int-sc` (without `node_modules`), made with `ckpt-int.sh`.
- **No** Git, network, real Discord or deployment.
- **Still disabled:**
  - The new Attendance snapshot path is off on both sides. GuildHub's consumer needs `GUILDHUB_ATTENDANCE_SNAPSHOT=1` plus a producer capability that no Shotcaller build advertises. Shotcaller installs no producer, so the route answers 404.
  - Music and optional audio stay off (`musicEnabled:false`).
  - No new environment switch or API turns any of these on.
- **INS-026 / O9 (fail-closed) is unaffected.**
  - No path was added to the SupportAI read policy (`support-read-policy.js` is unchanged). All Shotcaller proxy routes stay off-limits to SupportAI.
  - Shotcaller error texts and the new `retryable`/`retryAfter` fields never reach a support-readable view.
  - The detector and projection in `support-technical.js` / `ai-detector.js` are unchanged. Wherever anonymization cannot be established, the external-AI path stays blocked (409). Passing the identifier-detection tests is not treated as proof of anonymization.

## Item 1 – sessionId on every mutating call

- **`server-shotcaller.js`, new `sessionBinding(body)`:**
  - A sessionId sent by the browser is forwarded as-is. Shotcaller answers 409 when it is stale.
  - Without one, GuildHub binds to a fresh `GET /session`, never the UI cache.
  - No active session means 409 locally, before any mutation is sent.
- **Routes that now always send `sessionId`:** `/api/shotcaller/mute` (previously `{muted}` only), `/api/shotcaller/additional-callers` (previously `{userIds}` only) and `/api/shotcaller/dedicated`.
- **Unchanged:** `pause` and `main-wait` already required it. `/stop` already sent it through `stopOwnedSession`.
- **Additional callers are validated in GuildHub first** (400, nothing forwarded): the list must be an array of snowflake strings with at most 16 distinct entries (SEC-1), and every ID must be a configured candidate.
- **Rejections:**
  - 400 is relayed with Shotcaller's reason.
  - 409 is relayed with a refresh instruction.
  - A mutation is never retried. Each test asserts exactly one mutation.
- **Alliance proxy (`server-alliance.js`, found during the review):**
  - `/api/alliance/{mute,additional-callers,dedicated,stop}` bind the Alliance guild's sessionId the same way.
  - The proxy uses the same error and lockout guard (item 2).
  - Before this, Alliance mute and extra callers would have been answered 400 by the remediated bot, and a bot 401 reached the portal as 401, which signs the partner out.
- **Existing pages, wire change only (no new UI):** `public/shotcaller.js` (mute, both extra-caller calls) and `public/alliance.js` (mute, extra callers) now send the `sessionId` they rendered.
- **Tests:**
  - `test/int1-session-binding.test.js` (8). Failing before: `int-item1-before.log`, 6 failed.
  - `test/int1b-alliance-binding.test.js` (2). Failing before, against r10-frozen: `int-item1b-before-r10frozen.log`, 2 failed.

## Item 2 – new Shotcaller responses

- **New `shotcaller-guard.js`:** one process-wide guard used by both proxies, because they reach the bot from the same address.
- **503 (restart, recovery, pending party add or channel creation / ATT-2, gateway not ready):**
  - GuildHub answers `{error, retryable:true, retryAfter}` plus a `Retry-After` header. This is set in `server.js`'s error responder and only for errors flagged retryable.
  - Attendance checks do not reschedule sooner than `Retry-After`. The existing 5-try budget applies, as in contract §B.
- **409:** the bot's text plus "Refresh and check the current state before trying again."
- **SEC-5 lockout handling:**
  - **401 (key mismatch):** the officer sees 502 with a configuration message, never 401. All bot calls then pause for 15 s, doubling up to 5 min.
  - **429 + Retry-After:** all bot calls pause for that time; GuildHub answers 503 locally.
  - Any success clears the pause.
  - Measured with a wrong key: at most 2 requests reach the bot over 30 GuildHub calls, so the bot's lockout is never triggered.
- **voice-presence cap (SEC-3, 50 unique IDs):**
  - New `presenceQuery()` dedupes the IDs, sends at most 50 (session channels first) and logs the truncation.
  - A dropped ID counts as unobserved, so the check is incomplete, with the message "exceed Shotcaller's limit of 50".
  - Start and restart validation refuse (409) an event whose session channels plus extras exceed 50.
  - The live counter reports deafened as unknown rather than a partial count.
- **Tests:** `test/int2-shotcaller-responses.test.js` (5). Failing before, against r10-frozen: `int-items12-before-r10frozen.log` (11 failed across items 1 and 2). Examples: a raw 401 reached the officer, a 429 was relayed, and a 60-ID request was sent and the start came back 400.

## Item 3 – backend routes for the new operator actions

- **New routes (officer or admin, `officerOrAdmin`):** `resolve-party-add`, `resolve-pending-create` and `end-persisted`.
  - Existing session controls stay `officer:true`.
  - Cookie sessions go through the global CSRF guard (same-origin JSON).
  - SupportAI cannot reach them: the read policy allows GET only.
  - Success and failure are both audited.
- **`/api/shotcaller/stop` changes:**
  - It now accepts End options. They are validated first, then forwarded with the `sessionId`.
  - For a saved session after a bot restart, it delegates to the persisted End. Before, it would wait for idle and then misreport "cleanup failed" (502), because Shotcaller keeps reporting `stop-failed` while it cleans up.
- **Tests:** `test/int3-operator-routes.test.js` (7). Failing before: `int-item3-before.log`, 7 failed.

## Item 4 – joint contract test (real code on both sides)

- **File:** `test/joint/shotcaller-contract.test.js`, run with `npm run test:joint`. It is not part of `npm test` because it needs the Shotcaller tree (`SHOTCALLER_TREE`, default `/home/ubuntu/dev/shotcaller`).
  - Without the tree, all 9 cases are **skipped** with a message, not passed (verified: `skipped 9`).
- **Setup:**
  - Shotcaller's real `src/api.js` `handleApi` runs in-process over HTTP, with its real config, lifecycle, presence, diagnostics, operations and attendance-snapshot modules.
  - The Discord side uses Shotcaller's own fake, `test/helpers/session-harness.cjs` (the real `session.js` in a vm), plus a fake gateway guild and channel cache.
  - GuildHub is the real `server.js` as a child process.
- **Cases:**
  1. status → mute with sessionId, and a stale ID rejected 409 by the real bot.
  2. Additional-callers validation on both sides (GuildHub 400, bot cap of 16).
  3. Stop with sessionId and Move options ends the real session.
  4. The legacy attendance path is unchanged (3 real checks, credit).
  5. Voice-presence cap (real bot: 51 → 400, 50 → 200; GuildHub refuses an over-cap start without sending it).
  6. The snapshot path is disabled on both sides (real 404, no capability, no GuildHub producer; flag on → legacy with `snapshotUnavailable`).
  7. 503 while a party add is pending (real ATT-2 Retry-After 2; never counted; completes after resolution).
  8. Wrong key: GuildHub backs off and the real bot never locks the address.
  9. Real SEC-5 lockout → GuildHub 503 with Retry-After 60, and nothing is sent during the window.
- **What is not real, and why:**
  - Discord itself.
  - Shotcaller's `Runtime` persistence is not started, because it would need a real gateway client. `endPersisted` is covered by Shotcaller's own tests and by GuildHub's int3 test.
  - For case 7 only, a test shim adds `capabilities.attendanceSnapshot:1` to `GET /session` and installs the preview producer. No Shotcaller build advertises the capability, which is exactly what case 6 asserts.
  - The real SEC-5 lockout map is module-global (per address), so the lockout case runs last.
- **Owner key in case 4:** the player uses a demo owner key. In passcode mode, GuildHub's D20 commit correctly excludes a snowflake owner without a GuildHub account (`excluded.privacy`).

## Item 5 – contract notes

- `CONTRACT-GUILDHUB-v2.md` now has §G "As implemented and jointly tested". It covers the control API table for both sides, the final v1 snapshot field set, activation rules, the 503 cases, the Alliance proxy and the status of the open points.
- Two corrections to the earlier assumptions:
  - `transportSessionId` and `capabilities` are **not** produced.
  - `logicalSessionId` is confirmed.

## Changed existing assertions

- **None.** No existing test file was edited, and the 1008 earlier tests run unchanged.
- **Behaviour changes not covered by any earlier test:**
  - `additional-callers` with a non-array `userIds` is now 400. It used to clear the list.
  - A bot 401 or 429 is no longer passed through as 401/429. It becomes 502/503 with `retryAfter`.
  - `/stop` validates `mode`/`destinationId` when they are given.

## Load note (test host has 2 CPUs)

- The first final run, with one bot and server per case (about 22 extra child servers), hit unrelated start-up and timing flakes:
  - `skillcores.test.js`: "server did not start within 20000 ms".
  - `daily-schedule.test.js`: a synchronization timeout.
- The new files now share one bot and server per file where possible (7 child servers). Afterwards: 1030/1030 twice in a row.
- No assertion was weakened.

## Routes and responses for the Administration V4.1 UI team

All routes are under GuildHub. The browser never calls Shotcaller.

- **Error format:** errors are `{error}`. Retryable errors also carry `retryable:true` and `retryAfter` (seconds), plus a `Retry-After` header.
- **Status handling:**
  - 400: show the field message.
  - 403: access result.
  - 409: refresh the status, do not retry automatically.
  - 503: show "busy, retry in N s".
  - 502: Shotcaller unreachable or misconfigured.

### Session status (existing)

`GET /api/shotcaller/status` (officer) returns Shotcaller's status unchanged. Render:
- `sessionId`, `logicalSessionId`, `lifecycleState`, `sessionState`
- `pendingPartyAdd` (object; unresolved when its `channelId` is null) and `pendingCreate` (zero-based slot or null; **0 is valid**)
- `pendingPartyClose`, `quarantined`, `partyDestinationDefaultId`

GuildHub does not cache this route for more than 3 s.

### Resolve actions (new)

| Route | Auth | Body | Success | Refusals |
|---|---|---|---|---|
| `POST /api/shotcaller/resolve-party-add` | officer or admin, CSRF | `{sessionId?, confirmAbsent?: boolean}` | 200: Shotcaller status plus `party` (`{channelId, name, resolution}`, where `resolution` is `adopted`, `deleted` or `abandoned`) | 400: `confirmAbsent` is not a boolean. 409: no active session, stale `sessionId`, or no unconfirmed party creation. 409 from the bot: "Confirm absence to abandon it" (no audit proof) or "Wait at least 60 seconds…" (O12). 503: busy |
| `POST /api/shotcaller/resolve-pending-create` | same | same | same (`resolution` as returned by Shotcaller) | same, for `pendingCreate` |

Show these actions only when the matching pending field is set. Offer "Confirm no channel exists" (`confirmAbsent:true`) only after an attempt without it was refused, with a warning that an existing channel is kept, logged and never deleted (O12).

### End with options (re-option after a restart)

| Route | Auth | Body | Success | Refusals |
|---|---|---|---|---|
| `POST /api/shotcaller/stop` (existing, extended) | officer, CSRF | `{sessionId, bridgeChoice?, mode?: 'move'\|'disconnect', destinationId?}` (`destinationId` required for move) | 200 `{ok, active:false, sessionState:'inactive'}` once the session is idle; for a saved post-restart session, the `end-persisted` answer below | 400: invalid mode or destination. 409: session changed, Bridge choice needed, or End already running with different options. 502: cleanup failed. 504: still stopping |
| `POST /api/shotcaller/end-persisted` (new) | officer or admin, CSRF | `{mode?, destinationId?, logicalSessionId?}`. Omitted mode = the saved options | 200 `{ok:true, sessionState:'stopping', sessionId:null, logicalSessionId, endOptions}`. **Then poll status** until `sessionState:'inactive'`. While cleanup runs, the bot reports `stop-failed`; that is not a failure here | 400: invalid mode or destination, or the destination is a managed party. 409: no saved session waiting (offer it only when `active:false`, no `sessionId`, `lifecycleState` is `stop-failed` or `degraded` and not `quarantined`), changed `logicalSessionId`, or quarantined ("repair on the bot host") |

Destination options come from `GET /api/shotcaller/voice-channels`. Preselect `partyDestinationDefaultId` when it is valid.

### Mutations that now carry a sessionId (send `status.sessionId`)

- `POST /api/shotcaller/mute` `{muted, sessionId}`
- `POST /api/shotcaller/additional-callers` `{userIds (≤16 snowflakes from the candidates), sessionId}`
- `POST /api/shotcaller/dedicated` `{userIds, sessionId, absenceId?}`
- `pause` and `main-wait` are unchanged.
- Alliance portal: `/api/alliance/{mute,additional-callers,dedicated,stop}` take `sessionId` the same way.

### SupportAI's five technical views

These are existing and unchanged. GET only, read-only, no Safe Mode access. Each is an allow-list projection plus the fail-closed detector; any residue blocks the whole response with 409 (INS-026 / O9).

| Route | Technical content |
|---|---|
| `GET /api/state` | The support user's flags, counts per collection, technical settings (booleans, numbers and section keys only). Collections are empty: no people, no content |
| `GET /api/config` | Game configuration, versions and switches. Guild name, tagline and branding withheld |
| `GET /api/admin/diagnostics` | Process metrics, API timings per route pattern, counts, tracking job states. No titles or run IDs; errors only as a flag |
| `GET /api/admin/audit/actions` | Distinct audit action names only (no entries) |
| `GET /api/admin/discord-check` | Configuration flags, key fingerprint, error codes, channel/role counts, role-refresh stats |

- SupportAI gets nothing from Shotcaller: status, voice channels, voice test and tracking state are excluded.
- A 409 from these views means "blocked: anonymization not established". The UI must show it as blocked and offer no override or preview.

## Remaining gaps

1. **Real Discord:** voice, latency, the real audit-log proof for resolve actions, PlayStation move handling (D02), and the real gateway behaviour behind 503s. Everything here uses fakes.
2. **Node 22 container:** both Dockerfiles use Node 22 (`node:22-alpine`, `node:22-bookworm-slim`); Shotcaller requires `>=22.12.0`. All runs here used Node 24.21.0. Neither suite nor the joint test has been run on Node 22.
3. **Docker and POSIX deployment:** not exercised. That covers `network_mode: host`, `BIND_ADDRESS`, TLS and firewall, and the SEC-5 per-address lockout behind a proxy.
4. **`x-shotcaller-admin: true`** is still sent on every `server-shotcaller.js` call. This predates this change. The handoff wants it only after K2 succeeds. It only matters for gated admin actions (music is off), but it must be fixed before music or library administration is enabled.
5. **ATT-3** (degraded session = permanent 503 and the D04 retry budget): a joint decision is still open.
6. **Quarantine:** there is no repair tool. GuildHub only reports "repair on the bot host".
7. **The auth hold is process-wide** and in memory: a GuildHub restart clears it.
8. **`RELEASE_FILES.sha256`** is stale (it already was before this change) and must be regenerated by `scripts/build-release.py` at freeze.
9. **Vault records were not written** (no `pwsh` or vault access here). The coordinator handles Obsidian.
10. **Release status:** NO-GO stands. No TEST or LIVE deployment, and no Attendance or audio activation.
