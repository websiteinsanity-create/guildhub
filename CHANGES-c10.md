# CHANGES C10 — final native validation, release manifests, manual runbooks (2026-11-30)

Scope: handover row C10. No product code, configuration, test or dependency change. No deployment, no feature
activation (new Attendance path and optional audio stay disabled). INS-032 emergency override intentionally kept
(subsequent patch).

## Files added/changed in this tree
- `docs/release/RUNBOOK-RECOVERY.md`, `RUNBOOK-BACKUP.md`, `RUNBOOK-ROLLBACK.md`,
  `RUNBOOK-EXTERNAL-TEST-AUTHORIZATION.md`, `ACCEPTANCE-EVIDENCE-2026-11-30.md` (documentation only).
- `RELEASE_FILES.sha256`: regenerated from `scripts/build-release.py` output (was stale since 2026-11-25:
  247 entries; now the candidate's full file list). Excluded from its own manifest by the script.
- `CHANGES-c10.md` (this file).
- `evidence/c03-c04/*`, `evidence/c09/*`: rewritten by the browser suites during the C10 runs (screenshots and
  request logs; not product files). No other file differs from the R11 freeze (`/home/ubuntu/dev/r11-frozen`).

Note: `scripts/build-release.py` excludes every path with a `release` component, so `docs/release/` is **not** in
`RELEASE_FILES.sha256` or the source ZIP. The runbooks/acceptance table ship separately in the final package with
their own checksums.

## Validation results (all as user `ubuntu`, details and log hashes in ACCEPTANCE-EVIDENCE)
- Node 24.21.0 / npm 11.19.0, two consecutive rounds: GuildHub `npm test` 1102/1102 x2, `test:joint` 22/22 x2,
  `test:browser-privacy` 7/7 x2, `test:browser-c09` 4/4 x2; Shotcaller `npm test` 225/225 x2. Zero
  fail/cancelled/skipped/todo. Teardown: no leftover processes, listening ports identical to baseline.
  Finding (harness only, not fixed): test temp directories remain in `/tmp` (about 1,400 per round, mostly
  `gh-privacy-*`).
- Native Node 22 approximation (NOT the production container; A10 stays BLOCKED): Node v22.23.4 / npm 10.9.9 (ABI
  127) on copies of both trees; `@discordjs/opus` 0.10.0 rebuilt offline from source against `/opt/node22` headers;
  native load + Opus round trip PASS; GuildHub 1102/1102, joint 22/22, browser-privacy 7/7, browser-c09 4/4;
  Shotcaller 225/225.
- Shotcaller dependencies: `package-lock.json` identical to the release-preparation lock; installed `node_modules`
  equals the verified Linux bundle (SHA-256 `aadb3b27…1fe3`) except the local Opus rebuild for glibc 2.39.

## Findings for the operator (not changed; documentation only)
- `docker-compose.yml`, `docker-compose.staging.yml` and `.env.example` do not forward `DISCORD_ADMIN_ROLE_ID` /
  `DISCORD_ADMIN_USER_IDS`; all recovery actions are administrator-only. Add them to the effective container
  environment.
- No automatic GuildHub backup job exists (`allows('backup')` has no production caller) and the `appBackups`
  retention value has no deleting consumer: backup creation and retention are operator procedures.
- Referenced procedures absent from the upload: `node22-validation-plan.md`,
  `validate-shotcaller-node22-container.sh`, `protected-backup-evidence.md`,
  `operator-validation-runbook-2026-11-29.md`, `test-environment-procedure.md` (also `acceptance-matrix.md`,
  `acceptance-addendum-2026-11-27.md`). Runbooks were derived from source and the decision register instead.

## Gates
A01/A02/A05 have C10 evidence for this exact candidate; A03/A04/A09 have automated evidence only; A06–A08 external
parts, A10 (Docker), A11 (operator backup/LIVE identity), A12 (infrastructure), A13 (legal) are OPEN/BLOCKED;
A14 NO-GO. See `docs/release/ACCEPTANCE-EVIDENCE-2026-11-30.md`.
