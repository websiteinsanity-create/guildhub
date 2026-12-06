# GuildHub hotfix.5 — current deployment guidance (RC3)

> **GuildHub 1.47.0:** this guidance applies unchanged to 1.47.0 (same Security Ledger architecture, mounts and environment). The upgrade from Hotfix 5 to 1.47.0 adds the steps in [RELEASE_NOTES_1.47.0.md](RELEASE_NOTES_1.47.0.md); production image tag `guild-hall:1.47.0`.

RC3 implements a persistent Security Ledger. Production requires explicit GUILDHUB_LEDGER_DIR=/app/security-ledger and NODE_ENV=production; the shipped Dockerfile/Compose now activate this behavior. The host mounts in the shipped docker-compose.yml are /opt/persistent_volume/guildhub/GUILDHUB_LEDGER:/app/security-ledger and /opt/persistent_volume/guildhub/data:/data (corrected in RC4 deploy.1, see RELEASE_NOTES_RC4_DEPLOY1.md; the older path /opt/persistent_volume/data/GUILDHUB_LEDGER (still shown in the historical RC2_MIGRATION_AND_RECOVERY.md) is superseded). The actual LIVE mounts are an operator fact: confirm them from the effective stack configuration. No live stack has been changed.

Follow [RC3_OPERATIONS.md](RC3_OPERATIONS.md) for mount/UID/0700/0600 checks, reviewed first bootstrap, RC2 lock migration, kernel crash recovery, compaction, binding restoration, imports and staging prerequisites. Read [RC3_LEDGER_DESIGN.md](RC3_LEDGER_DESIGN.md) for the trust model. A directory or environment variable alone is not evidence of persistence.

Older RC1 statements that this variable only emits an unsupported-feature warning are obsolete. RC2 runbooks are historical and superseded. Do not run RC2/RC1 against migrated RC3 state or use hotfix.4's lossy importer for rollback.
