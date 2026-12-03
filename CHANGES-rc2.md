# CHANGES RC2 — container-configuration fixes (O20) and runbook corrections (2026-12-01)

Scope: release candidate RC2 of the INSANITY Combined Release, relative to RC1 (= C10 package `/tmp/rc-final`,
combined fingerprint `ef918866…8bc0`). Owner decisions O19 and O20 (register section "2026-12-01 – Owner-Klärungen
nach dem Runbook-Abgleich") and the documentation corrections R1–R15 / A1–A2 from `runbook-reconciliation.md`.
**No product logic change, no new feature, no deployment, no LIVE configuration change.** The new Attendance path and
optional audio stay disabled. INS-032 override still present by design. Package versions are unchanged
(GuildHub `1.46.2-hotfix.5.rc.4`, Shotcaller `4.6.0`); the RC2 identity is the new combined fingerprint
(see `docs/release/ACCEPTANCE-EVIDENCE-2026-12-01.md`).

## 1. Configuration (O20) — the only non-documentation changes

| File | Change | Decision |
|---|---|---|
| GuildHub `Dockerfile` | `FROM node:22-alpine` → `ARG NODE_IMAGE=node:22.23.4-alpine` + `FROM ${NODE_IMAGE}` (+ comment with the operator digest step). All other instructions identical. | O20a |
| Shotcaller `Dockerfile` | `FROM node:22-bookworm-slim` → `ARG NODE_IMAGE=node:22.23.4-bookworm-slim` + `FROM ${NODE_IMAGE}` (+ comment). All other instructions identical. | O20a |
| GuildHub `docker-compose.yml` | Adds `DISCORD_ADMIN_ROLE_ID=${DISCORD_ADMIN_ROLE_ID:-}` and `DISCORD_ADMIN_USER_IDS=${DISCORD_ADMIN_USER_IDS:-}` (same style as the other variables). Removes the `labels:` block with `com.centurylinklabs.watchtower.enable=true`; the stale trailing Watchtower comment now says updates are manual. | O20b, O20c |
| GuildHub `docker-compose.staging.yml` | Adds the same two variables (empty defaults, TEST-only comment). The explicit `watchtower.enable=false` label is untouched. | O20b |
| GuildHub `.env.example` | Documents `DISCORD_ADMIN_ROLE_ID` / `DISCORD_ADMIN_USER_IDS` (empty, K2 semantics: role checked fresh against Discord, allowlist env-only, officers never admins, demo never admin, empty = fail closed). | O20b |

Base-image pinning details: a registry digest cannot be resolved offline, so **no digest was written**. The exact
version tag of the validated Node 22 line is used. The Alpine minor (`node:22.23.4-alpine3.xx`) could not be
determined reliably offline, so the generic `node:22.23.4-alpine` / `node:22.23.4-bookworm-slim` tags are used.
That these tags exist in the registry is unverified offline. Operator step (RUNBOOK-ROLLBACK §0): resolve the digest
on the build host with `docker buildx imagetools inspect <tag>`, record it in the release evidence, and build with
`--build-arg NODE_IMAGE=<tag>@sha256:<digest>`.

## 2. Tests

- GuildHub `test/rc2-container-config-o20.test.js` (4 tests, static file checks, added to the `npm test` list in
  `package.json` — the only `package.json` change): (a) single `FROM ${NODE_IMAGE}`, ARG default
  `node:22.23.4-alpine`, no floating tag, no hard-coded digest, flock/CMD unchanged; (b) both variables forwarded
  exactly once with `${VAR:-}` in both compose files, documented empty in `.env.example`; (c) no Watchtower
  `enable=true` label/service in `docker-compose.yml`, staging keeps `enable=false`.
- Shotcaller `test/rc2-dockerfile-pin.test.cjs` (1 test, picked up by `test/*.cjs`): same checks for the Shotcaller
  Dockerfile.
- Both were run against the RC1 files: 4/4 and 1/1 fail there, pass on RC2.
- Existing `test/security-ledger-rc3.test.js` (Dockerfile/compose assertions) unchanged and passing.
- GuildHub `test/int2-shotcaller-responses.test.js` (test-only teardown fix, made by the principal during its RC2
  verification run): the test "voice-presence cap: an in-flight attempt…" removed its data directory with
  `fs.rmSync(keep, …)` inside `try`, i.e. **before** `gh.stop()`, while the restarted server could still write into
  that directory; under load this failed with `ENOTEMPTY`. The removal now runs in `finally` after
  `gh.stop()` / `bot.server.close()`, as `fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5,
  retryDelay: 100 })` (`dir` is the same directory as `keep`). No assertion changed; no product file changed.

## 3. Documentation in the source tree

- `DEPLOYMENT_HOTFIX5.md`: the ledger host mount said `/opt/persistent_volume/data/GUILDHUB_LEDGER` (pre-RC4-deploy.1);
  corrected to the mounts in the shipped compose (`/opt/persistent_volume/guildhub/{GUILDHUB_LEDGER,data}`), with a
  pointer to `RELEASE_NOTES_RC4_DEPLOY1.md` and the note that the actual LIVE mounts are an operator fact.
- `RC3_OPERATIONS.md` (operator doc, "Its security mount…"): same correction to
  `/opt/persistent_volume/guildhub/GUILDHUB_LEDGER:/app/security-ledger`, with the same pointer and operator note.
- `RC2_MIGRATION_AND_RECOVERY.md` is historical and intentionally **unchanged**; it still shows the old path
  `/opt/persistent_volume/data/GUILDHUB_LEDGER` (line 12). `DEPLOYMENT_HOTFIX5.md` names it as superseded.
- `CHANGES-rc2.md` (this file).

## 4. Release documentation (`docs/release/`, outside `RELEASE_FILES.sha256`)

- `RUNBOOK-BACKUP.md`: R4 (status, operator procedures now exist), R5 (§2 storage expectations and evidence fields,
  UID = root unless remapped, admin precondition with O20b), R6 (snapshot preserves owner/group/mode; Proxmox
  crash-consistency task), R7 adapted to **O19** (monthly/yearly copies = infrastructure snapshots outside the 7–90 d
  bound; K4/D14 re-application and reconciliation still apply; separate documentation = operator task), R8 (rehearsal
  needs a TEST Discord administrator, not demo mode); O20 image retention note.
- `RUNBOOK-RECOVERY.md`: §0 admin variables now forwarded (O20b; Portainer stack still to be checked), R9 (rehearsal
  never on LIVE), reconcile timing precised (#32: first run ~1 min, default 12 h, max 24 h), O19 infrastructure
  snapshot restore = full restore under K4/D14, R10 (Safe Mode does not pause host backups), new §6 images and manual
  updates (O20).
- `RUNBOOK-ROLLBACK.md`: R11 (status: local builds, `:latest` re-pointing, prior image ID/rollback tag, Watchtower check
  on LIVE), new §0 image identity and manual updates (O20: digest resolution and recording, `--build-arg`, release
  version tags, keep prior image, no prune, `pull_policy: build` pitfall), §2 step 1/4 and §6 adjusted, new §7 A10
  container validation outline (addendum A1, with the pinned tag/digest).
- `RUNBOOK-EXTERNAL-TEST-AUTHORIZATION.md`: R12 (status), R13 (existing TEST environment, network, configuration
  names, participants without the unsourced "adult" criterion, common-clock measurement; admin variables adapted to
  O20b), R14 (A07 latency protocol, thresholds = owner decision before the run), R15 (cleanup only test-owned
  resources; token rotation = owner decision; failure loop), addendum A2 (A09 external part).
- `ACCEPTANCE-EVIDENCE-2026-12-01.md` (new): RC2 identity and hashes, R1 (referenced procedures), R2 (A05), R3 adapted
  to O20 (A10), O19/O20 in A11/A12. Gate statuses unchanged in substance (A14 NO-GO).
- `ACCEPTANCE-EVIDENCE-2026-11-30.md`: only a "superseded by 2026-12-01" header added; content kept as the RC1 record.

## 5. Notes and validation

- Vault operator script `validate-shotcaller-node22-container.sh` (not edited; vault files are out of scope):
  (1) its default vault path (argument 1 fallback) is a personal workstation path — always pass the vault root
  explicitly and remove the default; (2) it pulls the floating `node:22-bookworm-slim`; for RC2 it should use the
  pinned `node:22.23.4-bookworm-slim` so that the probe and the build share one digest.
- Load-dependent test flakes observed during RC2 validation (both in test harness timing, none in product code):
  1. `test/daily-schedule.test.js` "persisted HTTP calendar mutations synchronize only the already-published current
     day" — native round 1 (1105/1106): the 10 s wait for the debounced background sync expired. This is the case
     already documented in that test (r10 comment). It passed 3/3 in isolation and in every later full run.
     **Not changed.**
  2. `test/int2-shotcaller-responses.test.js` "voice-presence cap: an in-flight attempt…" — principal's verification
     run: `ENOTEMPTY` from removing the data directory before the server had stopped. **Fixed test-only** (section 2).
     Verified: the file 3×5/5 (principal) and 3×5/5 (RC2 re-run), full `npm test` 1106/1106 twice (principal,
     `rc2-verify2-gh-{1,2}.log`) and once more in native round 4.
- Evidence rounds: rounds 2 and 3 (before the int2 fix) were two consecutive fully green rounds; after the int2 fix
  and the `RC3_OPERATIONS.md` correction, the final tree passed `npm test` three times in a row (principal ×2 +
  round 4) and round 4 also passed joint, both browser suites and Shotcaller. Round 1 logs are kept.

## 6. Diff vs RC1: configuration, tests, `package.json`, `DEPLOYMENT_HOTFIX5.md`, `RC3_OPERATIONS.md`

The `docs/release/` diff is in the RC2 package as `changes/rc2-vs-rc1-docs.diff`; the complete tree diff (excluding
`evidence/` binaries and `RELEASE_FILES.sha256`) as `changes/rc2-vs-rc1.diff`.

```diff
--- a/guildhub/Dockerfile
+++ b/guildhub/Dockerfile
@@ -1,4 +1,9 @@
-FROM node:22-alpine
+# Base image pinned to the validated Node 22 line (owner decision O20a, 2026-12-01). The default is the exact version
+# tag; a registry digest cannot be resolved offline, so none is written here. For a release build the operator resolves
+# the digest on the build host (docker buildx imagetools inspect node:22.23.4-alpine), records it in the release
+# evidence and builds with:  --build-arg NODE_IMAGE=node:22.23.4-alpine@sha256:<digest>
+ARG NODE_IMAGE=node:22.23.4-alpine
+FROM ${NODE_IMAGE}
 RUN apk add --no-cache util-linux && test -x /usr/bin/flock
 ENV NODE_ENV=production
 WORKDIR /app
--- a/guildhub/docker-compose.yml
+++ b/guildhub/docker-compose.yml
@@ -45,6 +45,11 @@
       - DISCORD_OFFICER_USER_IDS=${DISCORD_OFFICER_USER_IDS:-}
       # Optional: only people who also have this role may sign in.
       - DISCORD_MEMBER_ROLE_ID=${DISCORD_MEMBER_ROLE_ID:-}
+      # Administrator tier (K2, owner decision O20b): Discord role id(s) and/or user ids allowed to use the
+      # administrator-only recovery, backup and privacy functions. Officers are never admins automatically.
+      # Empty (the default) = no administrators of that kind (fail closed). See .env.example.
+      - DISCORD_ADMIN_ROLE_ID=${DISCORD_ADMIN_ROLE_ID:-}
+      - DISCORD_ADMIN_USER_IDS=${DISCORD_ADMIN_USER_IDS:-}
       # Without any DISCORD_* settings above, the app falls back to these shared passcodes (demo mode: fine on your
       # own PC, never on the internet). Change them if you use demo mode for anything but a quick local look.
       - MEMBER_PASSCODE=${MEMBER_PASSCODE:-guild}
@@ -81,8 +86,8 @@
     # Harmless to leave in even if Shotcaller is not set up.
     extra_hosts:
       - "host.docker.internal:host-gateway"
-    labels:
-      - com.centurylinklabs.watchtower.enable=true
+    # No Watchtower auto-update label (owner decision O20c, 2026-12-01): updates are manual, following
+    # docs/release/RUNBOOK-ROLLBACK.md (record the prior image, tag images by release version, keep the prior image).
     healthcheck:
       test: ["CMD", "node", "-e",
              "require('http').get('http://localhost:' + (process.env.PORT || 3000) + '/health', r => process.exit(r.statusCode === 200 ? 0 : 1)).on('error', () => process.exit(1))"]
@@ -96,6 +101,5 @@
         max-size: "10m"
         max-file: "3"
 
-  # Optional: checks every 5 minutes whether GitHub published a newer image and restarts the app with it.
-  # Only useful with Option B (a "image:" pulled from ghcr.io) - it has nothing to pull when you build locally.
-  # Remove this block if you prefer to update by hand with:  docker compose pull && docker compose up -
+  # No Watchtower service and no Watchtower label (owner decision O20c, 2026-12-01): an automatic image swap must not
+  # happen during a candidate or rollback window. Update by hand, following docs/release/RUNBOOK-ROLLBACK.md.
--- a/guildhub/docker-compose.staging.yml
+++ b/guildhub/docker-compose.staging.yml
@@ -44,6 +44,10 @@
       - DISCORD_OFFICER_ROLE_IDS=${DISCORD_OFFICER_ROLE_IDS:-}
       - DISCORD_OFFICER_USER_IDS=${DISCORD_OFFICER_USER_IDS:-}
       - DISCORD_MEMBER_ROLE_ID=${DISCORD_MEMBER_ROLE_ID:-}
+      # Administrator tier (K2, owner decision O20b): staging admin role id(s) / user ids from the Discord TEST server
+      # only, never live values. Empty (the default) = no administrators of that kind (fail closed).
+      - DISCORD_ADMIN_ROLE_ID=${DISCORD_ADMIN_ROLE_ID:-}
+      - DISCORD_ADMIN_USER_IDS=${DISCORD_ADMIN_USER_IDS:-}
       - DISCORD_PUBLIC_KEY=${DISCORD_PUBLIC_KEY:-}
       # Passcode (demo) mode is only used when no DISCORD_* login is configured. Never leave the defaults on a
       # staging URL that is reachable from the internet.
--- a/guildhub/.env.example
+++ b/guildhub/.env.example
@@ -27,6 +27,18 @@
 # Optional: only people who have this role may sign in.
 DISCORD_MEMBER_ROLE_ID=
 
+# Administrator tier (K2). Needed for every administrator-only function: backup export/import, restore
+# reconciliation, privacy/erasure administration and Safe Mode recovery. Officers are NOT administrators.
+# An administrator is a Discord-signed-in account that EITHER holds one of these Discord roles (comma separated role
+# ids; checked fresh against Discord - if Discord cannot be reached, the role grants nothing) ...
+DISCORD_ADMIN_ROLE_ID=
+# ... OR is on this emergency allowlist (comma separated Discord user ids; read only from the environment, so it still
+# works while the database or privacy store is damaged). Keep this list short.
+DISCORD_ADMIN_USER_IDS=
+# Empty means "no administrators of that kind" and malformed entries are ignored (fail closed): with both empty
+# nobody can export, import or reconcile a backup. Passcode/demo sessions are never administrators.
+# In evidence, report only whether these are set (yes/no), never the ids.
+
 # Optional: which network address to listen on. Leave empty for all (fine at home and in Docker). Use 127.0.0.1 when a reverse proxy (Caddy, nginx) on the same machine sits in front.
 LISTEN_HOST=
 
--- a/guildhub/DEPLOYMENT_HOTFIX5.md
+++ b/guildhub/DEPLOYMENT_HOTFIX5.md
@@ -1,6 +1,6 @@
 # GuildHub hotfix.5 — current deployment guidance (RC3)
 
-RC3 implements a persistent Security Ledger. Production requires explicit GUILDHUB_LEDGER_DIR=/app/security-ledger and NODE_ENV=production; the shipped Dockerfile/Compose now activate this behavior. The existing intended host mount is /opt/persistent_volume/data/GUILDHUB_LEDGER:/app/security-ledger. No live stack has been changed.
+RC3 implements a persistent Security Ledger. Production requires explicit GUILDHUB_LEDGER_DIR=/app/security-ledger and NODE_ENV=production; the shipped Dockerfile/Compose now activate this behavior. The host mounts in the shipped docker-compose.yml are /opt/persistent_volume/guildhub/GUILDHUB_LEDGER:/app/security-ledger and /opt/persistent_volume/guildhub/data:/data (corrected in RC4 deploy.1, see RELEASE_NOTES_RC4_DEPLOY1.md; the older path /opt/persistent_volume/data/GUILDHUB_LEDGER (still shown in the historical RC2_MIGRATION_AND_RECOVERY.md) is superseded). The actual LIVE mounts are an operator fact: confirm them from the effective stack configuration. No live stack has been changed.
 
 Follow [RC3_OPERATIONS.md](RC3_OPERATIONS.md) for mount/UID/0700/0600 checks, reviewed first bootstrap, RC2 lock migration, kernel crash recovery, compaction, binding restoration, imports and staging prerequisites. Read [RC3_LEDGER_DESIGN.md](RC3_LEDGER_DESIGN.md) for the trust model. A directory or environment variable alone is not evidence of persistence.
 
--- a/guildhub/RC3_OPERATIONS.md
+++ b/guildhub/RC3_OPERATIONS.md
@@ -11,12 +11,15 @@
 GUILDHUB_LEDGER_DIR=/app/security-ledger
 ```
 
-Its security mount is the administrator's intended existing mapping, unchanged:
+Its security mount, as in the shipped `docker-compose.yml` (corrected in RC4 deploy.1, see
+`RELEASE_NOTES_RC4_DEPLOY1.md`; the earlier path `/opt/persistent_volume/data/GUILDHUB_LEDGER` is superseded):
 
 ```
-/opt/persistent_volume/data/GUILDHUB_LEDGER:/app/security-ledger
+/opt/persistent_volume/guildhub/GUILDHUB_LEDGER:/app/security-ledger
 ```
 
+The actual LIVE mount is an operator fact: confirm it from the effective stack configuration.
+
 The existing DATA_DIR mapping, Discord settings, ports, network, secrets and application behavior are retained. Updating a source ZIP does NOT update a separately maintained Portainer stack automatically. Compare the effective stack/environment/mounts deliberately. No live stack was changed by this work.
 
 Production refuses an unset/blank/relative Ledger directory, absent mount directory, symlinked directory/files, wrong UID or modes, inaccessible storage, unavailable flock, inconsistent state or missing binding. Directory must be a real 0700 directory owned by the actual container UID; Ledger files 0600. The Dockerfile retains the existing image UID behavior (normally root); verify the actual UID rather than assuming 1000. Do not chmod/chown unrelated host paths. App DATA_DIR and Ledger must both persist independently and remain outside public/ and proxy static aliases. Merely seeing a directory inside a container does not prove it is a persistent bind mount; inspect the effective host configuration.
--- a/guildhub/package.json
+++ b/guildhub/package.json
@@ -5,7 +5,7 @@
   "main": "server.js",
   "scripts": {
     "start": "node server.js",
-    "test": "node --test --test-concurrency=4 test/private-uploads.test.js test/event-overview.test.js test/recurrence.test.js test/api.test.js test/discord.test.js test/applications.test.js test/check-discord.test.js test/features.test.js test/gear-builds.test.js test/skillcores.test.js test/potentials.test.js test/potentials-ui.test.js test/gear-images.test.js test/persistence.test.js test/compliance.test.js test/audit.test.js test/audit-cap.test.js test/onecharacter.test.js test/mercenaries.test.js test/dm-attachment.test.js test/coaching.test.js test/shotcaller-panel.test.js test/shotcaller-status-ui.test.js test/shotcaller-postparties.test.js test/party-stress.test.js test/pin-load.test.js test/mega-stress.test.js test/voice-attendance.test.js test/attendance-lifecycle.test.js test/voice-test.test.js test/voice-track-control.test.js test/daily-schedule.test.js test/attendance-rework.test.js test/attendance-integrity.test.js test/diagnostics.test.js test/support-read-only.test.js test/support-grants.test.js test/support-redaction.test.js test/support-otp-api.test.js test/support-visibility.test.js test/alliance-access.test.js test/alliance-ui.test.js test/alliance-policy.test.js test/alliance-admin.test.js test/alliance-management-ui.test.js test/automatic-attendance-scheduler.test.js test/daily-schedule-sync.test.js test/request-guard.test.js test/coach-access.test.js test/role-refresh.test.js test/alliance-verify.test.js test/security-hotfix2.test.js test/token-fuzz.test.js test/security-hotfix2-bypass.test.js test/restore-safety.test.js test/b04-invites.test.js test/b04-bypass.test.js test/loa-content.test.js test/loa-access-boundaries.test.js test/hotfix5-security.test.js test/hotfix5-persistence.test.js test/security-ledger.test.js test/security-ledger-integration.test.js test/security-ledger-rc3.test.js test/security-ledger-rc4.test.js test/tickets.test.js test/tickets-access.test.js test/tickets-export.test.js test/tickets-privacy.test.js test/privacy-store.test.js test/privacy-store-crash.test.js test/privacy-store-minimization.test.js test/ban-ledger.test.js test/tickets-lifecycle.test.js test/ins030-event-button-membership.test.js test/va-repro.test.js test/va-regression.test.js test/privacy-lifecycle.test.js test/privacy-triggers.test.js test/privacy-routes.test.js test/privacy-server.test.js test/privacy-real-store.test.js test/review-f3-missed-stores.test.js test/review-f2-ban-epoch.test.js test/review-f1-kick-carry-forward.test.js test/review-f1b-kick-then-request.test.js test/review-f1-e2e-kick-erasure.test.js test/review-authz-matrix.test.js test/review-trigger-safety.test.js test/review-f5-safemode-logout.test.js test/privacy-store-migration.test.js test/privacy-lifecycle-v2.test.js test/ban-sync-crash.test.js test/membership-reconcile.test.js test/membership-ins030-race.test.js test/reconcile-backup.test.js test/reconcile-server.test.js test/reconcile-ui.test.js test/reconcile-outage-q5.test.js test/signin-unknown-ban-q1.test.js test/admin-auth.test.js test/admin-routes.test.js test/admin-privacy-ui.test.js test/retention-settings.test.js test/safemode-maintenance.test.js test/safemode-jobs.test.js test/safemode-override.test.js test/safemode-discord-outage.test.js test/tickets-review.test.js test/va-continuity.test.js test/va-snapshot-consumer.test.js test/attendance-privacy-d20.test.js test/attendance-mercenary-q3.test.js test/integration-s1-s3.test.js test/r8-privacy-admin.test.js test/r8-backup-admin.test.js test/r8-backup-roundtrip.test.js test/r8-rsvp-fallback.test.js test/r8-role-refresh-safemode.test.js test/r8-roleref-departure.test.js test/r8-restore-admin-deadlock.test.js test/r8-audit-retention.test.js test/r8-override-o1.test.js test/r8-ticket-admin-applicant.test.js test/r8-ticket-o2.test.js test/r8-admin-permissions.test.js test/r8-onecharacter-admin.test.js test/r8-ticket-text-review.test.js test/r8-harness-start.test.js test/r9-override-o4.test.js test/r9-admin-live-gate.test.js test/r9-dm-gate.test.js test/r9-ticket-admin-early.test.js test/r9-ticket-attachment-delete.test.js test/r9-link-owner-o5.test.js test/r9-audit-o6.test.js test/r9-admin-ui-visibility.test.js test/r9-ai-export.test.js test/r9-harness-port.test.js test/r9-admin-departure-o7.test.js test/r10-owner-visibility.test.js test/r10-ai-detector.test.js test/r10-support-ai.test.js test/r10-audit-restore.test.js test/r10-admin-o7-locks.test.js test/r10-o10-decision-dm.test.js test/r10-safemode-admin-paths.test.js test/int1-session-binding.test.js test/int1b-alliance-binding.test.js test/int2-shotcaller-responses.test.js test/int3-operator-routes.test.js test/c03-youtube-consent.test.js test/c04-avatar-cache.test.js test/c04-avatar-route.test.js test/c05-loa-warnings-review.test.js test/c06-alliance-data-use.test.js test/o13-kick-review-server.test.js test/o16-att3-wait.test.js test/o17-snapshot-channel-cap.test.js test/o18-kick-reason-removed.test.js test/c09-administration-ui-handover.test.js test/c09-support-technical-ui.test.js test/c09-admin-roles.test.js test/r11-c05-leave-response-projection.test.js test/r11-c04-avatar-purge-flood.test.js test/r11-o16-restart-downtime.test.js test/r11-c03-youtube-external-label.test.js",
+    "test": "node --test --test-concurrency=4 test/private-uploads.test.js test/event-overview.test.js test/recurrence.test.js test/api.test.js test/discord.test.js test/applications.test.js test/check-discord.test.js test/features.test.js test/gear-builds.test.js test/skillcores.test.js test/potentials.test.js test/potentials-ui.test.js test/gear-images.test.js test/persistence.test.js test/compliance.test.js test/audit.test.js test/audit-cap.test.js test/onecharacter.test.js test/mercenaries.test.js test/dm-attachment.test.js test/coaching.test.js test/shotcaller-panel.test.js test/shotcaller-status-ui.test.js test/shotcaller-postparties.test.js test/party-stress.test.js test/pin-load.test.js test/mega-stress.test.js test/voice-attendance.test.js test/attendance-lifecycle.test.js test/voice-test.test.js test/voice-track-control.test.js test/daily-schedule.test.js test/attendance-rework.test.js test/attendance-integrity.test.js test/diagnostics.test.js test/support-read-only.test.js test/support-grants.test.js test/support-redaction.test.js test/support-otp-api.test.js test/support-visibility.test.js test/alliance-access.test.js test/alliance-ui.test.js test/alliance-policy.test.js test/alliance-admin.test.js test/alliance-management-ui.test.js test/automatic-attendance-scheduler.test.js test/daily-schedule-sync.test.js test/request-guard.test.js test/coach-access.test.js test/role-refresh.test.js test/alliance-verify.test.js test/security-hotfix2.test.js test/token-fuzz.test.js test/security-hotfix2-bypass.test.js test/restore-safety.test.js test/b04-invites.test.js test/b04-bypass.test.js test/loa-content.test.js test/loa-access-boundaries.test.js test/hotfix5-security.test.js test/hotfix5-persistence.test.js test/security-ledger.test.js test/security-ledger-integration.test.js test/security-ledger-rc3.test.js test/security-ledger-rc4.test.js test/tickets.test.js test/tickets-access.test.js test/tickets-export.test.js test/tickets-privacy.test.js test/privacy-store.test.js test/privacy-store-crash.test.js test/privacy-store-minimization.test.js test/ban-ledger.test.js test/tickets-lifecycle.test.js test/ins030-event-button-membership.test.js test/va-repro.test.js test/va-regression.test.js test/privacy-lifecycle.test.js test/privacy-triggers.test.js test/privacy-routes.test.js test/privacy-server.test.js test/privacy-real-store.test.js test/review-f3-missed-stores.test.js test/review-f2-ban-epoch.test.js test/review-f1-kick-carry-forward.test.js test/review-f1b-kick-then-request.test.js test/review-f1-e2e-kick-erasure.test.js test/review-authz-matrix.test.js test/review-trigger-safety.test.js test/review-f5-safemode-logout.test.js test/privacy-store-migration.test.js test/privacy-lifecycle-v2.test.js test/ban-sync-crash.test.js test/membership-reconcile.test.js test/membership-ins030-race.test.js test/reconcile-backup.test.js test/reconcile-server.test.js test/reconcile-ui.test.js test/reconcile-outage-q5.test.js test/signin-unknown-ban-q1.test.js test/admin-auth.test.js test/admin-routes.test.js test/admin-privacy-ui.test.js test/retention-settings.test.js test/safemode-maintenance.test.js test/safemode-jobs.test.js test/safemode-override.test.js test/safemode-discord-outage.test.js test/tickets-review.test.js test/va-continuity.test.js test/va-snapshot-consumer.test.js test/attendance-privacy-d20.test.js test/attendance-mercenary-q3.test.js test/integration-s1-s3.test.js test/r8-privacy-admin.test.js test/r8-backup-admin.test.js test/r8-backup-roundtrip.test.js test/r8-rsvp-fallback.test.js test/r8-role-refresh-safemode.test.js test/r8-roleref-departure.test.js test/r8-restore-admin-deadlock.test.js test/r8-audit-retention.test.js test/r8-override-o1.test.js test/r8-ticket-admin-applicant.test.js test/r8-ticket-o2.test.js test/r8-admin-permissions.test.js test/r8-onecharacter-admin.test.js test/r8-ticket-text-review.test.js test/r8-harness-start.test.js test/r9-override-o4.test.js test/r9-admin-live-gate.test.js test/r9-dm-gate.test.js test/r9-ticket-admin-early.test.js test/r9-ticket-attachment-delete.test.js test/r9-link-owner-o5.test.js test/r9-audit-o6.test.js test/r9-admin-ui-visibility.test.js test/r9-ai-export.test.js test/r9-harness-port.test.js test/r9-admin-departure-o7.test.js test/r10-owner-visibility.test.js test/r10-ai-detector.test.js test/r10-support-ai.test.js test/r10-audit-restore.test.js test/r10-admin-o7-locks.test.js test/r10-o10-decision-dm.test.js test/r10-safemode-admin-paths.test.js test/int1-session-binding.test.js test/int1b-alliance-binding.test.js test/int2-shotcaller-responses.test.js test/int3-operator-routes.test.js test/c03-youtube-consent.test.js test/c04-avatar-cache.test.js test/c04-avatar-route.test.js test/c05-loa-warnings-review.test.js test/c06-alliance-data-use.test.js test/o13-kick-review-server.test.js test/o16-att3-wait.test.js test/o17-snapshot-channel-cap.test.js test/o18-kick-reason-removed.test.js test/c09-administration-ui-handover.test.js test/c09-support-technical-ui.test.js test/c09-admin-roles.test.js test/r11-c05-leave-response-projection.test.js test/r11-c04-avatar-purge-flood.test.js test/r11-o16-restart-downtime.test.js test/r11-c03-youtube-external-label.test.js test/rc2-container-config-o20.test.js",
     "test:browser-privacy": "node --test --test-concurrency=1 test/c03-c04-privacy-browser.test.js",
     "test:joint": "node --test --test-concurrency=1 test/joint/*.test.js",
     "check-discord": "node check-discord.js",
--- a/guildhub/test/int2-shotcaller-responses.test.js
+++ b/guildhub/test/int2-shotcaller-responses.test.js
@@ -126,6 +126,9 @@
     assert.ok(sent.length >= 1);
     for (const c of sent) assert.equal(idsOf(c).length, 50);
     assert.match(gh.stderr(), /truncated to 50 of 61/);
-    fs.rmSync(keep, { recursive: true, force: true });
-  } finally { await gh.stop(); bot.server.close(); }
+  } finally {
+    await gh.stop(); bot.server.close();
+    // teardown only after the server stopped writing into the data dir (was a load-dependent ENOTEMPTY race)
+    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
+  }
 });
--- a/guildhub/test/rc2-container-config-o20.test.js
+++ b/guildhub/test/rc2-container-config-o20.test.js
@@ -0,0 +1,53 @@
+'use strict';
+// RC2 (owner decision O20, 2026-12-01): static checks of the shipped container configuration. Reads files only; no Docker.
+//   (a) base image pinned to the exact Node 22 version tag via a build ARG (digest supplied at build time, never invented)
+//   (b) DISCORD_ADMIN_ROLE_ID / DISCORD_ADMIN_USER_IDS reach the container in both compose files, empty defaults,
+//       documented in .env.example without values
+//   (c) no Watchtower auto-update label on the GuildHub service; staging keeps its explicit opt-out
+const { test } = require('node:test');
+const assert = require('node:assert/strict');
+const fs = require('node:fs'), path = require('node:path');
+const root = path.join(__dirname, '..');
+const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
+const live = (s) => s.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');   // ignore comment lines
+
+test('O20a: Dockerfile pins node:22.23.4-alpine through ARG NODE_IMAGE; no floating tag, no invented digest', () => {
+  const d = live(read('Dockerfile'));
+  const froms = d.match(/^FROM .*$/gm);
+  assert.deepEqual(froms, ['FROM ${NODE_IMAGE}'], 'exactly one FROM, taken from the build ARG');
+  const arg = d.match(/^ARG NODE_IMAGE=(\S+)$/m);
+  assert.ok(arg, 'ARG NODE_IMAGE declared with a default');
+  assert.ok(d.indexOf(arg[0]) < d.indexOf('FROM ${NODE_IMAGE}'), 'ARG precedes FROM');
+  assert.equal(arg[1], 'node:22.23.4-alpine');
+  assert.doesNotMatch(d, /node:22-alpine\b/, 'floating tag removed');
+  assert.doesNotMatch(d, /sha256:[0-9a-f]/, 'no digest hard-coded (resolved and recorded on the build host)');
+  // behaviour otherwise unchanged
+  assert.match(d, /RUN apk add --no-cache util-linux && test -x \/usr\/bin\/flock/);
+  assert.match(d, /CMD \["node", "server\.js"\]/);
+});
+
+test('O20b: both compose files forward DISCORD_ADMIN_ROLE_ID and DISCORD_ADMIN_USER_IDS with empty defaults', () => {
+  for (const f of ['docker-compose.yml', 'docker-compose.staging.yml']) {
+    const c = live(read(f));
+    for (const v of ['DISCORD_ADMIN_ROLE_ID', 'DISCORD_ADMIN_USER_IDS']) {
+      const lines = c.split('\n').filter((l) => l.includes(v + '='));
+      assert.equal(lines.length, 1, `${f}: ${v} forwarded exactly once`);
+      assert.equal(lines[0].trim(), `- ${v}=\${${v}:-}`, `${f}: ${v} uses the same empty-default style as the other variables`);
+    }
+  }
+});
+
+test('O20b: .env.example documents both admin variables without values', () => {
+  const e = read('.env.example');
+  for (const v of ['DISCORD_ADMIN_ROLE_ID', 'DISCORD_ADMIN_USER_IDS']) assert.match(e, new RegExp(`^${v}=$`, 'm'), `${v} present and empty`);
+  assert.doesNotMatch(e, /^DISCORD_ADMIN_(ROLE_ID|USER_IDS)=\S/m, 'no real ids');
+  assert.match(e, /fail closed/i, 'fail-closed semantics explained');
+});
+
+test('O20c: GuildHub service has no Watchtower auto-update label; staging keeps enable=false', () => {
+  const c = live(read('docker-compose.yml'));
+  assert.doesNotMatch(c, /com\.centurylinklabs\.watchtower\.enable\s*=\s*true/);
+  assert.doesNotMatch(c, /^\s*watchtower:/m, 'no watchtower service');
+  const s = live(read('docker-compose.staging.yml'));
+  assert.match(s, /- com\.centurylinklabs\.watchtower\.enable=false/, 'staging opt-out untouched');
+});
--- a/shotcaller/Dockerfile
+++ b/shotcaller/Dockerfile
@@ -1,4 +1,9 @@
-FROM node:22-bookworm-slim
+# Base image pinned to the validated Node 22 line (owner decision O20a, 2026-12-01). The default is the exact version
+# tag; a registry digest cannot be resolved offline, so none is written here. For a release build the operator resolves
+# the digest on the build host (docker buildx imagetools inspect node:22.23.4-bookworm-slim), records it in the release
+# evidence and builds with:  --build-arg NODE_IMAGE=node:22.23.4-bookworm-slim@sha256:<digest>
+ARG NODE_IMAGE=node:22.23.4-bookworm-slim
+FROM ${NODE_IMAGE}
 WORKDIR /app
 RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ && rm -rf /var/lib/apt/lists/*
 COPY package*.json ./
--- a/shotcaller/test/rc2-dockerfile-pin.test.cjs
+++ b/shotcaller/test/rc2-dockerfile-pin.test.cjs
@@ -0,0 +1,18 @@
+'use strict';
+// RC2 (owner decision O20a, 2026-12-01): the Shotcaller base image is pinned to the exact Node 22 version tag through a
+// build ARG; the digest is supplied at build time (never hard-coded). Static check only; no Docker.
+const { test } = require('node:test');
+const assert = require('node:assert/strict');
+const fs = require('node:fs'), path = require('node:path');
+
+test('O20a: Dockerfile pins node:22.23.4-bookworm-slim through ARG NODE_IMAGE; build steps unchanged', () => {
+  const d = fs.readFileSync(path.join(__dirname, '..', 'Dockerfile'), 'utf8').split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');
+  assert.deepEqual(d.match(/^FROM .*$/gm), ['FROM ${NODE_IMAGE}']);
+  const arg = d.match(/^ARG NODE_IMAGE=(\S+)$/m);
+  assert.ok(arg && d.indexOf(arg[0]) < d.indexOf('FROM ${NODE_IMAGE}'), 'ARG NODE_IMAGE declared before FROM');
+  assert.equal(arg[1], 'node:22.23.4-bookworm-slim');
+  assert.doesNotMatch(d, /node:22-bookworm-slim\b/, 'floating tag removed');
+  assert.doesNotMatch(d, /sha256:[0-9a-f]/, 'no digest hard-coded');
+  assert.match(d, /RUN npm ci --omit=dev/);
+  assert.match(d, /CMD \["node", "src\/index\.js"\]/);
+});
```

## RC2.1 (2026-12-02, Claude, owner-approved correction after Linux validation of the Work-integrated RC2)

**Reproducible defect in `insanity-release-candidate-rc2-work-integrated-2026-12-01.zip` (fingerprint `5205136b…df87`):**
- `test/c03-youtube-consent.test.js:43` failed deterministically: 1109/1110 in two Node 24 rounds and on Node 22.
- The test still expected four stand-in `@font-face` rules and the Carlito/Pagella licences after Work's switch to the original fonts.

**Owner decision (2026-12-02):** fix the test and remove the stand-ins.

**Changes:**
- `test/c03-youtube-consent.test.js`:
  - Requires the Marcellus display face plus the Source Sans 3 regular and italic variable faces (`font-weight: 200 900`).
  - Checks `OFL-Marcellus.txt` and `OFL-SourceSans3.txt`.
  - Asserts that the removed stand-in files are no longer served as fonts or licence texts (unknown paths fall back to the app shell, `200 text/html`) and that no page, stylesheet or script references them.
  - The same-origin, content-type and real-font checks are unchanged.
- `test/c03-c04-privacy-browser.test.js`: the font assertion used `document.fonts.check()`, which is vacuously true for undeclared families. It now requires `document.fonts.load()` to load Marcellus and Source Sans 3 (regular and italic). The test is strictly stronger.
- `public/features.js`: the canvas party-picture font stacks referenced the removed stand-ins. They now use `"Source Sans 3"` and `Marcellus`, with the existing fallbacks. This product change is a direct consequence of removing the stand-ins.
- Removed from `public/fonts/`: `Carlito-{Regular,Italic,Bold}.ttf`, `texgyrepagella-regular.otf`, `OFL-Carlito.txt`, `GUST-FONT-LICENSE-TeX-Gyre-Pagella.txt`, `README-TeX-Gyre-Pagella.txt`. None was referenced by the CSS any more.

**Second defect: intermittent ATT-3 joint failure (`Retry-After honoured`).**
- Seen once in the RC2 joint rounds; reproduced with a probe (one gap of 972 ms between two 503 answers with `Retry-After: 2`).
- Root cause in `server-shotcaller.js` (O16): after `wait-expired`, the one automatic restart (D04) contacted Shotcaller on the next scheduler pass. It did not wait for the remaining Retry-After of the expired attempt's last 503.
- Affects only the new Attendance snapshot path, which is disabled by default (`GUILDHUB_ATTENDANCE_SNAPSHOT` unset).

**Owner decision (2026-12-02):** fix in RC2.1; the restart must honour Retry-After.

**Changes:**
- `server-shotcaller.js`:
  - Each snapshot-path 503 wait records `vt.wait.retryAt` (time of the 503 plus Retry-After).
  - `finalizeTrack` carries it into the pending restart as `restartPending.notBefore` if it is still in the future.
  - `performRestart` does nothing before `notBefore`. No restart try is consumed while waiting.
  - `runCheckSafe` sends no snapshot request on the deadline run, that is when an open wait's limit ends inside the last Retry-After window. It waits out the remaining limit (at least 1 ms), then the existing `waitExpired` check ends the attempt. It never expires early, and checks outside that window are unchanged.
    - Found by the isolated loop: the deadline timer can fire about 1 ms before `waitExpired()` is true by wall clock, and then a request left after ~1 s instead of 2 s (gaps 1002/1003 ms in 2 of 6 loops).
  - The restart bound (5 tries), the lockout and the wait limit are unchanged.
- `test/joint/attendance-c08-contract.test.js`: new test `RC2.1 / O16: the one restart after wait-expired does not shorten the last Retry-After`.
  - A pending party change keeps `/session` active, so the restart really starts a new attempt. The wait limit is 1 s.
  - Before the fix the test failed 3 of 3 times (gaps of 1003–1206 ms). With both parts of the fix, the three O16 joint tests passed 12 of 12 isolated loops.
  - The existing ATT-3 assertions are unchanged.
- No other changes. Shotcaller is unchanged.

## RC2.2 (2026-12-02, Claude, owner-authorized test-reliability corrections; no production change)

Baseline: RC2.1 (`df1a6b68…9e97`), byte-identical start. Production code (every non-test file except this document,
the new behaviour document and the regenerated `RELEASE_FILES.sha256`) and all Shotcaller sources are unchanged.

**Root cause (investigation 2026-12-02).**
- Intermittent failure in `test/daily-schedule.test.js` "persisted HTTP calendar mutations…".
- The test captured the first Discord message that showed a newly inserted event. By design, GuildHub first **appends** that message, then re-maps all events into chronological message slots (`server.js` `updateScheduleBlock`). The appended message then shows a different event, and the test waited on it forever.
- The server synchronized correctly; this was a race in the test.
- Separately, the file depended on the time of day: guild game day flips at 04:00 Europe/Berlin, and its events at +120..+180 min fell into the next day between about 01:00 and 04:00.
- The calendar test also depended on events left by earlier tests.

**Changes (tests, fixtures, documentation only):**
- `test/daily-schedule.test.js`:
  - **Guild clock:** every spawned server runs on a controlled wall clock via the new `test/helpers/guild-clock.js`. The shared server and the isolated servers start at 12:00 guild time; events are created relative to the server clock.
  - **Calendar-mutation test:** runs on its own isolated server, with only its own events. Messages are selected only once the schedule has *settled*: exactly the expected events, one message each, in chronological order, each with its own title, time and `schedrsvp:<id>:yes|no` buttons. Both former race sites (selection of the renamed and of the "Moved into today" event) use it. The same 100 × 100 ms wait bound as before; no assertion removed or weakened; additional settled checks after each change.
  - **New regression scenario:** every fake Discord edit is delayed by 300 ms. It asserts:
    1. the inserted event is first visible in the appended message while the schedule is unsettled;
    2. after settling, it lives in an older slot, and the appended message shows the last event (text and buttons);
    3. a later rename reaches the settled message, never the appended one.
  - **New game-day boundary scenario** on a day without a DST change (guild clock 03:57, then moved to 04:00:02 over IPC):
    - before 04:00, the previous game day is published; an event 30 s before 04:00 is posted and an event 30 s after 04:00 is not;
    - changes to the next day's event publish nothing;
    - after 04:00, the automatic post deletes the previous day's banner and messages, publishes the new day (banner label and event), and sets `lastPostedDay`;
    - changes to the previous day's event publish nothing.
  - **Existing tests:** the rollover test uses the guild clock ("yesterday" from the server clock). Tests 1–4 are unchanged apart from running on the guild clock; their documented shared-server sequence is intentional.
- `test/helpers/guild-clock.js` (new): test-only `--require` preload. It replaces `Date` with a subclass whose clock is offset (`GUILDHUB_TEST_CLOCK_OFFSET_MS`) and movable via IPC. `instanceof` still works for real Dates. Same approach as the existing in-process `Clock extends Date` harnesses; never loaded by production code.
- `test/fake-discord.js`: optional `state.editDelayMs`; the default 0 is unchanged behaviour.
- `docs/DAILY-SCHEDULE-MESSAGE-SLOTS.md` (new) documents the existing message-slot reuse:
  - temporary duplicate or missing event content;
  - reassociation of reactions and replies;
  - GuildHub buttons versus native Discord interactions;
  - the limits of the fixture-only assessment.
  - It also corrects the root-cause note of 2026-12-02: a rate-limited *edit* is not retried in place; the sync run fails and is retried with back-off.

**Proof (before → after):**
- The RC2.1 test file fails 3/3 with delayed fake edits.
- The new regression scenario with the old first-match selection put back fails 3/3. RC2.2 passes.
- Old file at guild times 02:20/03:20/02:21 (guild zone changed in a copy): 3/4/2 failures. RC2.2: 9/9 in each, and with process TZ America/Los_Angeles, Asia/Tokyo and UTC.

**Observations for the owner (not changed, production code is out of scope):**
- On the two DST-change days a year, the game day (`guildDate(ms - 4 h)`, identical in `server.js` and `public/app.js`) flips at 05:00 guild wall time (spring) or 03:00 (autumn) instead of 04:00.
- The banner label `dayLabel` formats `<day>T00:00:00Z` in the server process time zone. A process TZ west of UTC would show the previous date. Neither the Dockerfile, the compose files nor `.env.example` set `TZ`, so the container default UTC applies and there is no current effect.

## RC2.3 (2026-12-02, Claude, owner-authorized final scoped corrections)

Baseline: RC2.2 (`c2f42bbc…fa05`), byte-identical start; independently verified by Work. Shotcaller sources and
dependencies are unchanged.

### 1. Production defect: guild game-day boundary on DST days (`server.js`, `public/app.js`)
- **Defect:** both `gameDay` helpers computed `guildDate(ms - 4 h)`. On the spring-forward day the game day therefore flipped at 05:00 local guild time; on the fall-back day at 03:00.
- **Correction:** both helpers read the guild-local calendar date and hour (`Intl.DateTimeFormat` with `hourCycle: 'h23'` in `config.defaultTimezone`). Before 04:00 the previous calendar date is used, computed host-TZ independently with `Date.UTC`. The cutover is now 04:00 local on every day.
- **Unchanged:**
  - `guildDate`, `guildHour` and every caller.
  - All consumers keep calling `gameDay`: the Discord daily schedule (automatic tick, manual "Post now", sync, RSVP refresh), the dashboard Daily schedule panel and the quote of the day.
  - On days without a DST change the result is identical to the old rule. Compared every 15 minutes across 2026–2027 in Europe/Berlin and America/New_York (`evidence/game-day/old-vs-new-rule-2026-2027.log`): the two rules differ only in the one hour on each DST-change day.
- **`test/rc23-game-day.test.js` (new):**
  - real server and browser helpers, sliced from the sources;
  - ordinary days, spring forward and fall back (2026 and 2027), each immediately before, exactly at and immediately after 04:00 (including both passes of the repeated hour);
  - another guild zone (America/New_York), month, year and leap-day boundaries;
  - the flip exactly at 04:00:00.000 on every day of 2026–2027;
  - server === browser at every minute of both DST days;
  - 7 host time zones (child processes with different `TZ`);
  - the real dashboard view (Daily schedule panel) and the real quote of the day, in a VM on a controlled clock.
- **`test/daily-schedule.test.js`:** the boundary scenario now runs on an ordinary day, the next spring-forward day and the next fall-back day, each with the automatic and the manual post (6 scenarios). Events sit 30 s before, exactly at and 30 s after 04:00. It replaces the single RC2.2 scenario that excluded DST days; its assertions are kept or strengthened.
- **Test race fixed (found in the first final RC2.3 run, Node 22: 3 failures):**
  - The RC2.2 boundary scenario read `lastPostedDay` once, right after the messages were visible.
  - The automatic post records it only after Discord's response to its last request, so the read could still return the previous day. The manual post was unaffected, because "Post now" returns after the whole block.
  - Reproduced deterministically (post responses +400 ms: every automatic scenario failed). The recorded day is now awaited with the file's existing `waitFor` (6 s bound); the exact expected day is still asserted.
  - New optional fake option `state.postResponseDelayMs` (default 0), plus a permanent regression scenario using it (400 ms).
  - The same latent race existed in RC2.2's single boundary scenario. It did not occur in RC2.2's 40 runs; production behaviour is not affected.

### 2. Test infrastructure: port allocation (tests only)
- **Defect (confirmed in RC2.2, Node 24 round 1):** `voice-track-control.test.js` took a port from `free-port` (probe socket closed before the child binds). Another process took it in between, and the child failed with `EADDRINUSE` and a 20 s start timeout.
- **Audit:** the same reserve-then-release defect, a port chosen before the child binds it, was found in 25 starters:
  - 17 `free-port` callers;
  - `helpers/strict-shotcaller.js`;
  - hand-rolled probe-and-close in `alliance-access`, `alliance-admin` and `voice-test`;
  - random port numbers in `party-stress`, `potentials` and `skillcores`;
  - `voice-attendance` and `potentials`/`skillcores` also re-bound the same port after a restart.
- **Already correct and unchanged:** `hf2-helpers.js` (R9), `private-uploads.test.js` (R10), `helpers/passcode-db.js` and `ticket-helpers.js` (`PORT=0`). Shotcaller tests start no servers on ports.
- **`test/helpers/server-start.js`:**
  - `startOnBoundPort`: `PORT=0`; the OS chooses the port at bind time; the bound port is read from the server's start line, as `passcode-db.js` and `ticket-helpers.js` already did.
  - `startOnReservedPort`: the existing bounded R9 approach, for children that need `PUBLIC_URL` before the start (the OAuth redirect). Only a start that failed with `EADDRINUSE` is repeated on a fresh port, at most 5 attempts; any other failure is reported unchanged.
  - Child output is unchanged: stderr is forwarded as `inherit` did, stdout is drained.
- **Converted to `startOnBoundPort`** (no URL needed):
  - `audit`, `features`, `onecharacter`, `pin-load`, `voice-track-control`, `voice-attendance` (restart binds a fresh port, `base` follows);
  - `attendance-mercenary-q3`, `mega-stress`, `shotcaller-panel`, `shotcaller-postparties`, `voice-test`;
  - `potentials`, `skillcores` (restart binds a fresh port);
  - `helpers/strict-shotcaller.js` (stderr still only collected);
  - `party-stress`: `PORT=0` within its own start wait.
- **Converted to `startOnReservedPort`** (`PUBLIC_URL` needed): `applications`, `coach-access`, `coaching`, `discord`, `gear-builds`, `mercenaries`, `int1b-alliance-binding`, `alliance-access`, `alliance-admin`, and all three server starts in `daily-schedule`.
- **Assertions:** no `assert` line was added or removed in any converted starter. Cleanup paths tolerate a start that never produced a process.
- **`test/rc23-port-allocation.test.js` (new):**
  - a reserved port that is already taken is repeated on a fresh port, and `PUBLIC_URL`/the OAuth redirect follow it;
  - the retry is bounded (5 attempts, then `EADDRINUSE`);
  - a non-port start failure is reported after 1 attempt;
  - `PORT=0` serves on the reported port;
  - a static guard: no test starter binds a pre-chosen port outside the approved mechanisms.
- **`test/r8-harness-start.test.js`:** its static check (every harness that spawns `server.js` uses the 20 s / kill-on-failure start) now also recognises `startOnBoundPort` and `startOnReservedPort`.
  - A new assertion in the same test verifies that both helpers start every child through `waitForServer`, so the r8 invariant stays enforced.
  - Found by the first full RC2.3 run (1126/1127), before which only the converted files had been run; that build was discarded.
- **`package.json`:** only `scripts.test`, which adds the two new test files. Dependencies and lockfile unchanged.

### 3. Documentation
- `docs/DAILY-SCHEDULE-MESSAGE-SLOTS.md`: the DST note now describes the corrected boundary.
- This section.

### Proof (before → after, throwaway copies; logs in the RC2.3 package)
- **Game day on RC2.2 code:** `rc23-game-day.test.js` 0/5 pass; the Discord boundary scenarios pass on ordinary days and fail on all 4 DST scenarios. On RC2.3: 5/5 and 6/6.
- **Port contention** (`evidence/port-contention/contention.js`: the first port `free-port` hands out is already held):
  - `voice-track-control` on RC2.2: `EADDRINUSE`, 18/19. On RC2.3: 19/19 (`free-port` is no longer used).
  - `discord` on RC2.2: 0/22. On RC2.3: 22/22 (the held port was handed out once and the start was repeated on a fresh port).
  - The guard lists 25 unsafe starts in RC2.2 and none in RC2.3.
