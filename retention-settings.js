'use strict';
// Retention settings (Decision 18, K3; ARCHITECTURE-FREEZE-R 3.2; UI concept 14).
//
// Bounded, audited, administrator-managed periods in whole days, stored in db.settings.retention:
//
//   category               min  default  max
//   memberData               1       14   30   departed / kicked / banned member data (privacy lock -> erasure)
//   officerAttribution       1       14   30   former officer attribution in the Ticket Center
//   unreviewedAttachments    1       14   30   restricted ticket attachments without a privacy review
//   appBackups               7       30   90   application backups
//   auditLogs               30       90  180   minimized audit logs
//
// Policy-managed (not configurable): active bans (until unban, annual necessity review, never automatic expiry),
// tombstones (while resurrection remains possible), privacy-safe technical tickets (while relevant).
//
// DEADLINES (binding for every consumer): a deadline is computed ONCE, when the obligation starts (lock time, loss of
// officer status, review obligation, backup creation), as `start + retention.get(category) days`, and stored with
// the record (e.g. privacy-store lock.eraseAfter). A later change of a setting applies to new obligations only: it
// never restarts, extends or shortens a stored deadline, and increasing a period never resurrects erased data.
// Consumers must therefore never recompute a stored deadline from the current setting.
//
//   const retention = createRetentionSettings({ getDb, save, audit, now })
//   retention.get(category) -> days          always within bounds; corrupt/missing value -> default; unknown category throws
//   retention.all() -> { [category]: { days, min, max, default } }
//   retention.policyManaged() -> { activeBans, tombstones, technicalTickets }   (descriptions, not settings)
//   retention.set(category, days, { actorKey }) -> { old, new }   400 on unknown category / non-integer / out of bounds

const BOUNDS = Object.freeze({
  memberData: Object.freeze({ min: 1, default: 14, max: 30 }),
  officerAttribution: Object.freeze({ min: 1, default: 14, max: 30 }),
  unreviewedAttachments: Object.freeze({ min: 1, default: 14, max: 30 }),
  appBackups: Object.freeze({ min: 7, default: 30, max: 90 }),
  auditLogs: Object.freeze({ min: 30, default: 90, max: 180 }),
});
const POLICY_MANAGED = Object.freeze({
  activeBans: 'Until the ban is lifted in Discord; annual necessity review, never an automatic yearly expiry.',
  tombstones: 'While needed to prevent erased data from coming back (resurrection protection).',
  technicalTickets: 'Privacy-safe technical tickets while they are relevant.',
});
const own = (o, k) => !!o && typeof o === 'object' && Object.prototype.hasOwnProperty.call(o, k);
const badRequest = (message) => Object.assign(new Error(message), { status: 400 });
const valid = (b, v) => typeof v === 'number' && Number.isInteger(v) && v >= b.min && v <= b.max;

function createRetentionSettings({ getDb, save = () => {}, audit = () => {}, now = Date.now } = {}) {
  if (typeof getDb !== 'function') throw new TypeError('createRetentionSettings needs getDb');
  const stored = () => { try { const s = getDb().settings; const r = s && s.retention; return r && typeof r === 'object' && !Array.isArray(r) ? r : {}; } catch { return {}; } };

  function boundsOf(category) {
    if (typeof category !== 'string' || !own(BOUNDS, category)) throw badRequest('Unknown retention category.');
    return BOUNDS[category];
  }
  function get(category) {
    const b = boundsOf(category);
    const r = stored();
    const v = own(r, category) ? r[category] : undefined;
    return valid(b, v) ? v : b.default;
  }
  function all() {
    const out = {};
    for (const [k, b] of Object.entries(BOUNDS)) out[k] = { days: get(k), min: b.min, max: b.max, default: b.default };
    return out;
  }
  // Accepts an integer number or a plain decimal integer string ("14"); anything else is a 400.
  function parseDays(days) {
    if (typeof days === 'string' && /^\d{1,4}$/.test(days.trim())) return Number(days.trim());
    if (typeof days === 'number' && Number.isInteger(days)) return days;
    throw badRequest('Retention periods are whole days.');
  }
  function check(category, days) {
    const b = boundsOf(category);
    const d = parseDays(days);
    if (!valid(b, d)) throw badRequest(`This retention period must be between ${b.min} and ${b.max} days.`);
    return d;
  }
  function set(category, days, { actorKey } = {}) {
    const d = check(category, days);
    const old = get(category);
    if (old === d) return { old, new: d, changed: false };
    const db = getDb();
    db.settings = db.settings && typeof db.settings === 'object' ? db.settings : {};
    db.settings.retention = { ...stored(), [category]: d };
    save();
    // Audit: category, old and new value and the administrator's account key only (no names, no personal data).
    try {
      audit({ key: typeof actorKey === 'string' ? actorKey : '', name: 'Administrator' }, 'privacy.retention.change', { type: 'settings', id: category, name: 'Retention settings' },
        `Retention "${category}" changed from ${old} to ${d} days (applies to new deadlines only; stored deadlines are unchanged).`, { [category]: old }, { [category]: d });
    } catch { /* audit is best effort, never blocks */ }
    void now;
    return { old, new: d, changed: true };
  }
  return { get, all, set, check, bounds: () => BOUNDS, policyManaged: () => ({ ...POLICY_MANAGED }) };
}

module.exports = { createRetentionSettings, BOUNDS, POLICY_MANAGED };
