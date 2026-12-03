'use strict';
// Backup Reconciliation (Decision 14 + K4; ARCHITECTURE-FREEZE-R 3.4; UI concept 11).
//
// Trigger: POST /api/import, or an application-data restore detected at startup (the DATA_DIR ledger binding is older
// than the ledger head, see server.js). K4: no checkpoint channel, no external checkpoint and no automatic detection of
// a full infrastructure snapshot (that residual risk, GH-X01, is documented in RECOVERY-GUIDE.md).
//
// State lives in privacy-store.js (outside DATA_DIR) as refs + reason codes; names are looked up from the db only for
// the admin view. Flow:
//   begin(db, { trigger, liveUsers })  classify every restored Discord-linked account BEFORE the db is published:
//       tombstoned / erased     -> applied automatically (scrubbed by privacy.reconcile), item resolved 'auto'
//       active Discord ban      -> conflict 'banned', lock applied automatically
//       privacy-store lock      -> conflict 'locked' with the TRUSTWORTHY original lock time (remaining retention)
//       present in the live db  -> 'pending' (current account, not restricted)
//       otherwise               -> 'pending' + 'unverified': restored data restricted to admins (accessState 'locked',
//                                   characters hidden) until Discord verifies the person
//   check()  Discord membership/ban evidence (membership-reconcile.js). Outage = 'unavailable', never a conflict.
//       verified member -> released (no manual review for eligible people); not a member -> conflict 'not-member';
//       in the guild without eligibility -> conflict 'role-missing'.
//   Admin actions (admin.needAdmin): delete now | remaining retention (only with a trustworthy lock time; an expired
//       period is never restarted -> erased now) | bounded locked review (<= memberData days, then erased) |
//       confirmed bulk delete | finish ("unresolved records remain locked": bounded review locks).
// Every decision is audited without personal detail.
const crypto = require('node:crypto');

const DAY = 864e5;
const SNOWFLAKE = /^\d{15,25}$/;
const ITEM = /^[A-Za-z0-9_-]{8,64}$/;
const own = (o, k) => !!o && typeof o === 'object' && Object.prototype.hasOwnProperty.call(o, k);
const httpError = (status, message, code) => Object.assign(new Error(message), { status, code });

function accountKeysOf(db) {
  const out = new Set();
  for (const k of Object.keys((db && db.users) || {})) if (SNOWFLAKE.test(k)) out.add(k);
  for (const m of (db && db.members) || []) if (m && SNOWFLAKE.test(String(m.owner || ''))) out.add(String(m.owner));
  return [...out];
}

// r9 item 1 (Q5/D14/O1/O4): db-level mark of every unverified restored account, independent of its characters and of
// the privacy store. `db.restoreReconcile = { pending: { since, trigger } | null, keys: { <accountKey>: <ms> } }`.
// The store stays authoritative while readable; the mark is what remains reliable while it is NOT readable (Safe Mode):
// it hides the accounts' data (hiddenOwner) and blocks the emergency override (server.js overrideBlock).
// Never exported in a backup (backup.js) and recomputed by begin() on every import.
const MARK = 'restoreReconcile';
const marksOf = (db) => { const m = db && db[MARK]; return m && typeof m === 'object' && !Array.isArray(m) ? m : null; };
function ensureMarks(db) {
  let m = marksOf(db);
  if (!m) { m = { pending: null, keys: {} }; db[MARK] = m; }
  if (!m.keys || typeof m.keys !== 'object' || Array.isArray(m.keys)) m.keys = {};
  if (m.pending !== null && (typeof m.pending !== 'object' || Array.isArray(m.pending))) m.pending = { since: Date.now(), trigger: 'restore' };
  return m;
}
// Fail closed: a malformed mark counts as "pending".
function restorePendingMarked(db) { const m = db && db[MARK]; if (m === undefined || m === null) return false; const v = marksOf(db); if (!v) return true; return !!v.pending || (v.keys && typeof v.keys === 'object' ? Object.keys(v.keys).length > 0 : true); }
function restoreMarked(db, key) { const m = db && db[MARK]; if (m === undefined || m === null) return false; const v = marksOf(db); if (!v || !v.keys || typeof v.keys !== 'object') return true; return Object.prototype.hasOwnProperty.call(v.keys, String(key)); }

function createBackupReconciliation({ store, privacy, membership = null, getDb, save = () => {}, saveNow = null, now = Date.now, log = console, audit = () => {}, decide = null, hasAlternativeAccess = null, maintenance = null, checkEveryMs = 10 * 60e3 } = {}) {
  if (!store || !privacy || typeof getDb !== 'function') throw new TypeError('createBackupReconciliation needs store, privacy and getDb');
  const say = (level, msg) => { try { (log[level] || log.log).call(log, '[reconcile] ' + msg); } catch { /* never break */ } };
  const ok = () => { try { return store.status().ok === true; } catch { return false; } };
  const allows = (kind) => { try { return !maintenance || typeof maintenance.allows !== 'function' || maintenance.allows(kind) === true; } catch { return false; } };
  const decideKey = (key) => { try { return typeof decide === 'function' ? decide(key) : null; } catch { return null; } };
  const alt = (key) => { try { return typeof hasAlternativeAccess === 'function' && !!hasAlternativeAccess(key); } catch { return false; } };
  const doAudit = (user, action, text) => { try { audit(user || null, action, { type: 'privacy', id: '', name: 'Backup reconciliation' }, text); } catch { /* audit never blocks */ } };
  let lastCheckAt = 0, checking = null;

  // Classification of a candidate db before it is published. Synchronous; commits one store generation.
  function begin(db, { trigger, liveUsers = null } = {}) {
    if (!ok()) throw httpError(503, 'Privacy state is unavailable; a restore cannot be reconciled.', 'privacy_store_unavailable');
    const items = [];
    let auto = 0;
    const marks = ensureMarks(db);
    marks.keys = {};                                   // recomputed for this candidate; syncMarks() re-adds older pending ones
    marks.pending = { since: now(), trigger: String(trigger || 'restore') };
    // r10 item 4 (O6/O11): every audit entry that arrives with restored data is tagged, so the audit view can withhold ALL
    // of them from non-admins while the reconciliation is pending - not only those a text match recognises.
    for (const e of Array.isArray(db.auditLog) ? db.auditLog : []) if (e && typeof e === 'object') e.restored = marks.pending.trigger;
    for (const key of accountKeysOf(db)) {
      const ref = store.ref(key);
      const t = store.tombstone(ref), ban = store.ban(ref), lock = store.lockOf(ref);
      const rec = own(db.users, key) ? db.users[key] : null;
      const id = crypto.randomUUID();
      const legit = t && rec && rec.privacyEpoch && rec.privacyEpoch === t.epoch;
      if (t && (!legit || ban) && !lock) { items.push({ id, ref, status: 'resolved', reasons: ['tombstoned'], current: false, lockedAt: null, resolution: 'auto', resolvedAt: now() }); auto++; continue; }
      if (ban) { items.push({ id, ref, status: 'conflict', reasons: ['banned'], current: false, lockedAt: lock ? lock.lockedAt : null, resolution: null, resolvedAt: null }); auto++; continue; }
      if (lock) { items.push({ id, ref, status: 'conflict', reasons: [now() >= lock.eraseAfter ? 'expired' : 'locked'], current: false, lockedAt: lock.lockedAt, resolution: null, resolvedAt: null }); continue; }
      const live = liveUsers && own(liveUsers, key) && liveUsers[key] && typeof liveUsers[key] === 'object';
      items.push({ id, ref, status: 'pending', reasons: live ? [] : ['unverified'], current: !!live, lockedAt: null, resolution: null, resolvedAt: null });
      if (!live) { privacy.hideCharacters(db, key); marks.keys[key] = now(); }   // restored personal data restricted until verified (r9: every key, not only active characters)
    }
    store.beginReconciliation({ id: crypto.randomUUID(), trigger, items });
    say('log', `pending (${trigger}): ${items.length} accounts, ${auto} applied automatically`);
    return { items: items.length, autoApplied: auto };
  }
  // After the db is published: enforce known bans on the live data (idempotent), then a first Discord check.
  function afterCommit() {
    const r = safeRecord(); if (!r) return;
    const db = getDb();
    for (const it of Object.values(r.items)) {
      if (!it.reasons.includes('banned') || it.status === 'resolved') continue;
      const key = privacy.keyForRef(it.ref);
      if (key) { try { privacy.applyDiscordBan(key); } catch (e) { say('error', 'ban could not be applied (' + (e.code || 'error') + ')'); } }
    }
    void db;
    try { syncMarks(); } catch (e) { say('error', 'mark sync failed (' + (e.code || 'error') + ')'); }
  }
  const safeRecord = () => { try { return ok() ? store.reconciliation() : null; } catch { return null; } };
  // r9 item 1: bring the db mark in line with the (readable) store. Fail closed in both directions:
  //  - store pending, db mark missing      -> mark (pending + every restricted item whose key is in the db);
  //  - db marks a key the store does not list (e.g. the store was rolled back to a generation without this
  //    reconciliation)                       -> the reconciliation is (re)started/extended for that key, it stays restricted;
  //  - key's item verified/resolved        -> mark removed;  no store record and no marked keys -> pending mark cleared.
  // finish() clears the db mark durably BEFORE the store record ends, so "marked keys, no record" never means "finished".
  function syncMarks() {
    if (!ok()) return { synced: false };
    const db = getDb();
    let changed = false;
    let r = safeRecord();
    const m0 = marksOf(db);
    const marked = m0 && m0.keys && typeof m0.keys === 'object' ? Object.keys(m0.keys) : [];
    if (db[MARK] !== undefined && db[MARK] !== null && !m0) { db[MARK] = { pending: { since: now(), trigger: 'restore' }, keys: {} }; changed = true; }
    if (!r && !marked.length) { if (m0 && m0.pending) { m0.pending = null; changed = true; } if (changed) save(); return { synced: true, pending: false }; }
    const listed = new Map();
    for (const it of Object.values((r && r.items) || {})) listed.set(it.ref, it);
    const missing = [];
    for (const key of marked) { let ref = null; try { ref = store.ref(key); } catch { ref = null; } if (ref && !listed.has(ref)) missing.push({ key, ref }); }
    if (missing.length) {
      store.beginReconciliation({ id: r ? r.id : crypto.randomUUID(), trigger: r ? r.trigger : 'restore', items: missing.map(({ ref }) => ({ id: crypto.randomUUID(), ref, status: 'pending', reasons: ['unverified'], current: false, lockedAt: null, resolution: null, resolvedAt: null })) });
      say('warn', `${missing.length} restored accounts were marked restricted in the db but not listed in the privacy store; reconciliation (re)started for them`);
      r = safeRecord();
      for (const it of Object.values((r && r.items) || {})) listed.set(it.ref, it);
    }
    const marks = ensureMarks(db);
    if (r && !marks.pending) { marks.pending = { since: r.startedAt || now(), trigger: r.trigger || 'restore' }; changed = true; }
    for (const key of Object.keys(marks.keys)) {
      let ref = null; try { ref = store.ref(key); } catch { ref = null; }
      const it = ref ? listed.get(ref) : null;
      if (it && (it.current || it.status === 'verified' || it.status === 'resolved')) { delete marks.keys[key]; changed = true; }
    }
    for (const it of listed.values()) {
      if (it.current || it.status === 'verified' || it.status === 'resolved') continue;
      const key = privacy.keyForRef(it.ref);
      if (key && !Object.prototype.hasOwnProperty.call(marks.keys, key)) { marks.keys[key] = now(); changed = true; }
    }
    if (changed) save();
    return { synced: true, pending: !!r };
  }

  // Discord check for unresolved items. An outage leaves items 'unavailable' (pending), never conflicts.
  async function check({ force = false } = {}) {
    if (checking) return checking;
    checking = (async () => {
      const r = safeRecord();
      if (!r) return { pending: false };
      if (!force && now() - lastCheckAt < checkEveryMs) return { pending: true, throttled: true };
      lastCheckAt = now();
      if (!membership || !allows('personal-data-job')) { if (r.discord.state !== 'unavailable') store.updateReconciliation({ discord: { state: 'unavailable', at: now() } }); return { pending: true, discord: 'unavailable' }; }
      const open = Object.values(r.items).filter((x) => x.status === 'pending' || x.status === 'unavailable' || (x.status === 'conflict' && (x.reasons.includes('not-member') || x.reasons.includes('role-missing'))));
      const keys = open.map((x) => privacy.keyForRef(x.ref)).filter(Boolean);
      const ev = await membership.collect({ keys });
      membership.apply(ev);                       // bans, roles, readmission, verification of members (liveObservation)
      const db = getDb();
      const now2 = now();
      const fresh = store.reconciliation();
      if (!fresh) return { pending: false };
      const patches = [];
      let unavailable = 0;
      for (const it of Object.values(fresh.items)) {
        if (it.status === 'resolved' || it.status === 'verified') continue;
        const key = privacy.keyForRef(it.ref);
        if (!key) { patches.push({ id: it.id, status: 'resolved', resolution: 'auto', resolvedAt: now2 }); continue; }   // nothing of the person left
        if (membership.banVerdict(ev, key) === 'banned' && !it.reasons.includes('banned')) { patches.push({ id: it.id, status: 'conflict', reasons: [...it.reasons, 'banned'] }); continue; }
        if (store.ban(it.ref)) continue;                                          // still banned: stays a conflict
        if (it.status === 'conflict' && (it.reasons.includes('locked') || it.reasons.includes('expired')) && store.lockOf(it.ref)) continue;   // decided by the admin (or readmission)
        const v = membership.memberVerdict(ev, key);
        if (v === 'unknown') { unavailable++; if (it.status !== 'unavailable' && !it.current) patches.push({ id: it.id, status: 'unavailable', reasons: [...new Set([...it.reasons, 'discord-unavailable'])] }); continue; }
        const d = decideKey(key);
        const eligible = alt(key) || (!!d && !d.kicked && d.role !== 'applicant');
        if (v === 'member' && eligible) {
          patches.push({ id: it.id, status: 'verified', resolution: 'verified', resolvedAt: now2, reasons: it.reasons.filter((x) => x !== 'discord-unavailable') });
          if (privacy.accessState(key) === 'active' || !store.lockOf(it.ref)) { if (privacy.restoreCharacters(db, key)) save(); }
          continue;
        }
        if (it.current) {                  // a current account that left: the normal lifecycle (lock) applies, no manual review
          patches.push({ id: it.id, status: 'resolved', resolution: 'auto', resolvedAt: now2, reasons: [...new Set([...it.reasons, v === 'member' ? 'role-missing' : 'not-member'])] });
          continue;
        }
        patches.push({ id: it.id, status: 'conflict', reasons: [...new Set([...it.reasons.filter((x) => x !== 'discord-unavailable'), v === 'member' ? 'role-missing' : 'not-member'])] });
      }
      const complete = !!(ev.members && ev.members.complete) || (open.length > 0 && unavailable === 0);
      store.updateReconciliation({ patches, discord: { state: complete ? 'complete' : 'unavailable', at: now2 } });
      try { syncMarks(); } catch (e) { say('error', 'mark sync failed (' + (e.code || 'error') + ')'); }
      return { pending: true, discord: complete ? 'complete' : 'unavailable', updated: patches.length };
    })().finally(() => { checking = null; });
    return checking;
  }

  function itemOrThrow(id) {
    const r = safeRecord();
    if (!r) throw httpError(404, 'No backup reconciliation is pending.', 'not-found');
    if (typeof id !== 'string' || !ITEM.test(id) || !own(r.items, id)) throw httpError(404, 'Unknown reconciliation record.', 'not-found');
    return { r, it: r.items[id] };
  }
  // action: 'delete' | 'retain' | 'review'
  async function resolve(id, action, { days, user } = {}) {
    const { it } = itemOrThrow(id);
    if (it.status === 'resolved' || it.status === 'verified') throw httpError(409, 'This record is already resolved.', 'resolved');
    const key = privacy.keyForRef(it.ref);
    const maxDays = privacy.memberDataDays();
    const done = (resolution) => { const x = store.updateReconciliation({ patches: [{ id, status: 'resolved', resolution, resolvedAt: now() }] }); try { syncMarks(); } catch { /* next sync */ } return x; };
    if (!key) { done('auto'); return { state: 'resolved', resolution: 'auto' }; }
    if (action === 'delete') {
      await privacy.requestErasure(key, { trigger: 'reconcile' });
      done('delete'); doAudit(user, 'privacy.reconcile.delete', 'Backup reconciliation: restored personal data of one record deleted.');
      return { state: 'resolved', resolution: 'delete' };
    }
    if (action === 'retain') {
      const lock = store.lockOf(it.ref);
      if (!it.lockedAt || !lock || lock.lockedAt !== it.lockedAt) throw httpError(409, 'Remaining retention needs a trustworthy original lock time from the privacy store; choose delete or bounded review.', 'untrusted-time');
      if (now() >= lock.eraseAfter) {                       // never restart an expired period
        await privacy.requestErasure(key, { trigger: 'reconcile' });
        done('delete'); doAudit(user, 'privacy.reconcile.delete', 'Backup reconciliation: retention had already expired; restored data deleted.');
        return { state: 'resolved', resolution: 'delete', expired: true };
      }
      done('retain'); doAudit(user, 'privacy.reconcile.retain', 'Backup reconciliation: remaining retention applied from the original lock time.');
      return { state: 'resolved', resolution: 'retain', eraseAfter: lock.eraseAfter };
    }
    if (action === 'review') {
      const n = days === undefined ? maxDays : Number(days);
      if (!Number.isSafeInteger(n) || n < 1 || n > maxDays) throw httpError(400, `Review period must be 1 to ${maxDays} days.`, 'invalid-days');
      const r = privacy.lockAccount(key, { reason: 'review', eraseAfter: now() + n * DAY });
      done('review'); doAudit(user, 'privacy.reconcile.review', `Backup reconciliation: bounded locked review (${n} days, then deleted).`);
      return { state: 'resolved', resolution: 'review', eraseAfter: r.lock ? r.lock.eraseAfter : null };
    }
    throw httpError(400, 'Unknown resolution.', 'invalid-action');
  }
  async function bulkDelete({ user } = {}) {
    const r = safeRecord();
    if (!r) throw httpError(404, 'No backup reconciliation is pending.', 'not-found');
    let n = 0;
    for (const it of Object.values(r.items)) if (it.status === 'conflict') { await resolve(it.id, 'delete', { user: null }); n++; }
    doAudit(user, 'privacy.reconcile.bulk-delete', `Backup reconciliation: confirmed bulk deletion of ${n} conflicting records.`);
    return { deleted: n };
  }
  // "Confirm & Continue - unresolved records remain locked": every unresolved, non-current record becomes a bounded review
  // lock (memberData days; an existing lock keeps its earlier deadline), then the pending state ends.
  function finish({ user } = {}) {
    const r = safeRecord();
    if (!r) throw httpError(404, 'No backup reconciliation is pending.', 'not-found');
    // Owner clarification Q5 (2026-11-25): "Confirm & Continue" stays blocked until a membership reconciliation has
    // completed successfully. A Discord outage keeps restored data restricted (automatic retries via tick(), manual
    // retries via /check); it never deletes data and never lets the restore return to normal operation unverified.
    const pendingDiscord = Object.values(r.items).some((it) => !it.current && (it.status === 'pending' || it.status === 'unavailable'));
    if (!r.discord || r.discord.state !== 'complete' || pendingDiscord) {
      throw httpError(409, 'Membership reconciliation has not completed successfully yet (Discord unavailable or records still unverified). Restored data stays restricted; retry the Discord check.', 'reconciliation-incomplete');
    }
    let locked = 0;
    for (const it of Object.values(r.items)) {
      if (it.status === 'resolved' || it.status === 'verified' || it.current) continue;
      const key = privacy.keyForRef(it.ref);
      if (!key) continue;
      try { privacy.lockAccount(key, { reason: 'review' }); locked++; } catch (e) { throw httpError(503, 'An unresolved record could not be locked; nothing was finished.', e.code); }
    }
    // r9 item 1: the db mark ends durably first (the unresolved records are now store locks), then the store record.
    { const db = getDb(); const m = ensureMarks(db); m.pending = null; m.keys = {}; save(); }
    const end = () => {
      store.finishReconciliation(r.id);
      doAudit(user, 'privacy.reconcile.finish', `Backup reconciliation finished; ${locked} unresolved records remain locked for bounded review.`);
      return { finished: true, locked };
    };
    return typeof saveNow === 'function' ? Promise.resolve().then(() => saveNow()).then(end) : end();
  }

  const REASON_TEXT = {
    tombstoned: 'Erased earlier - removed again automatically', banned: 'Active Discord ban - data locked', locked: 'Departed, kicked or banned before the restore - original lock time available',
    expired: 'Retention already expired before the restore', 'not-member': 'Not a member of the Discord server', 'role-missing': 'Required guild role removed', unverified: 'Not yet verified with Discord',
    'discord-unavailable': 'Discord could not be checked (outage) - still pending, not a conflict',
  };
  function status() {
    const r = safeRecord();
    if (!r) return { pending: false };
    const db = getDb();
    const items = Object.values(r.items);
    const count = (pred) => items.filter(pred).length;
    const view = items.filter((x) => x.status === 'conflict' || x.status === 'unavailable' || (x.status === 'pending' && !x.current)).map((x) => {
      const key = privacy.keyForRef(x.ref);
      const rec = key && own(db.users, key) ? db.users[key] : null;
      const lock = store.lockOf(x.ref);
      const trusted = !!(x.lockedAt && lock && lock.lockedAt === x.lockedAt);
      return {
        id: x.id, name: rec && typeof rec.name === 'string' ? rec.name : (key ? 'Restored account' : 'No data left'), status: x.status,
        reasons: x.reasons.map((c) => ({ code: c, text: REASON_TEXT[c] || c })), lockedAt: trusted ? new Date(x.lockedAt).toISOString() : null,
        eraseAfter: lock ? new Date(lock.eraseAfter).toISOString() : null,
        options: x.status === 'conflict' ? ['delete', ...(trusted ? ['retain'] : []), 'review'] : ['delete', 'review'],
      };
    });
    return {
      pending: true, trigger: r.trigger, startedAt: new Date(r.startedAt).toISOString(), discord: r.discord.state, discordCheckedAt: r.discord.at ? new Date(r.discord.at).toISOString() : null,
      counts: { checked: count((x) => x.status !== 'pending'), verified: count((x) => x.status === 'verified'), conflicts: count((x) => x.status === 'conflict'), unavailable: count((x) => x.status === 'unavailable'), pending: count((x) => x.status === 'pending'), autoApplied: count((x) => x.resolution === 'auto' || x.reasons.includes('banned')) },
      reviewMaxDays: privacy.memberDataDays(), items: view,
    };
  }
  async function tick() { if (!safeRecord()) return null; return check(); }
  async function tickAll() { try { syncMarks(); } catch (e) { say('error', 'mark sync failed (' + (e.code || 'error') + ')'); } return tick(); }
  return { begin, afterCommit, check, resolve, bulkDelete, finish, status, tick: tickAll, syncMarks, pending: () => !!safeRecord() };
}

// Admin routes (ARCHITECTURE-FREEZE-R 3.1: admin.needAdmin; never support sessions).
function installReconcileRoutes({ route, need, getEngine, needAdmin }) {
  const admin = async (user) => {
    need(user && !user.support && !user.readOnly, 403, 'Administrator only.');
    need(typeof needAdmin === 'function', 403, 'Administrator only.');
    await needAdmin(user);
  };
  const engine = () => { const e = getEngine(); need(e, 503, 'Backup reconciliation is not available on this server.'); return e; };
  const opts = { applicant: true };   // admin authorization alone decides (independent of officer/member state, K2)
  route('GET', '/api/admin/privacy/reconcile', async ({ user }) => { await admin(user); return engine().status(); }, opts);
  route('POST', '/api/admin/privacy/reconcile/check', async ({ user }) => { await admin(user); await engine().check({ force: true }); return engine().status(); }, opts);
  route('POST', '/api/admin/privacy/reconcile/resolve', async ({ user, body }) => {
    await admin(user);
    const id = body && body.id, action = body && body.action;
    need(typeof id === 'string' && ITEM.test(id), 400, 'Pick a record.');
    need(['delete', 'retain', 'review'].includes(action), 400, 'Pick delete, remaining retention or bounded review.');
    return engine().resolve(id, action, { days: body.days, user });
  }, opts);
  route('POST', '/api/admin/privacy/reconcile/bulk-delete', async ({ user, body }) => {
    await admin(user);
    need(body && body.confirm === 'DELETE', 400, 'Type DELETE to confirm the bulk deletion.');
    return engine().bulkDelete({ user });
  }, opts);
  route('POST', '/api/admin/privacy/reconcile/finish', async ({ user, body }) => {
    await admin(user);
    need(body && body.confirm === true, 400, 'Confirm that unresolved records remain locked.');
    return engine().finish({ user });
  }, opts);
}

module.exports = { createBackupReconciliation, installReconcileRoutes, accountKeysOf, restorePendingMarked, restoreMarked, RESTORE_MARK: MARK };
