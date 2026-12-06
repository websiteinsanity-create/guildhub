'use strict';
// K3 / Decision 18: minimized audit logs are kept for retention.get('auditLogs') days (30-180, default 90), then removed.
// Remediation r8 item 7. Covers the application audit log (db.auditLog) and S1's append-only emergency-override log
// (DATA_DIR/maintenance-override.log, JSONL). The Security Ledger's own immutable audit mirror is integrity-critical
// historical data (Decision 18 "preserve integrity-critical historical ledger records") and is NOT pruned here.
//
// Rules:
//  - an entry is removed when its timestamp is strictly older than now - days;
//  - an entry without a parseable timestamp is kept (its age cannot be established; nothing is guessed);
//  - the caller runs this as a scheduler job of kind 'erasure-job' (paused in Safe Mode) and audits the pruning
//    itself with counts only - no names, keys or reasons.
const fs = require('node:fs');
const path = require('node:path');

const DAY = 864e5;

function cutoffOf(days, now) {
  const d = Number(days);
  if (!Number.isInteger(d) || d < 1) throw new TypeError('audit retention needs a whole number of days');
  return now - d * DAY;
}

// db.auditLog in place. Returns the number of removed entries.
function pruneAuditLog(db, { days, now = Date.now() } = {}) {
  const cut = cutoffOf(days, now);
  const list = Array.isArray(db && db.auditLog) ? db.auditLog : null;
  if (!list || !list.length) return 0;
  const keep = list.filter((e) => { const t = Date.parse(e && e.at); return !Number.isFinite(t) || t >= cut; });
  const removed = list.length - keep.length;
  if (removed) db.auditLog = keep;
  return removed;
}

// The JSONL override log. Rewritten atomically (temp file + rename, mode 0600) only when something is removed.
// Returns the number of removed lines; a missing file is 0.
function pruneOverrideLog(file, { days, now = Date.now() } = {}) {
  const cut = cutoffOf(days, now);
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) { if (e && e.code === 'ENOENT') return 0; throw e; }
  const lines = text.split('\n').filter((l) => l.length);
  const keep = lines.filter((l) => { let t = NaN; try { t = Date.parse(JSON.parse(l).at); } catch { t = NaN; } return !Number.isFinite(t) || t >= cut; });
  const removed = lines.length - keep.length;
  if (!removed) return 0;
  const tmp = path.join(path.dirname(file), '.' + path.basename(file) + '.' + process.pid + '.tmp');
  fs.writeFileSync(tmp, keep.length ? keep.join('\n') + '\n' : '', { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, file);
  return removed;
}

module.exports = { pruneAuditLog, pruneOverrideLog, DAY };
