'use strict';
// TEST-ONLY stand-in for privacy-store.js schema v2 (ARCHITECTURE-FREEZE-R 3.4). Same API and the same idempotence /
// guard rules as the real store, plus the clearly marked test knobs at the bottom (__setStatus, __faults, __state). NOT
// production code: it keeps no ledger anchor and does no two-phase write. With `dir`, state is kept in
// <dir>/privacy-state.stub.json so a test can "restart" (reopen) and see the same durable state.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const DAY = 86400e3;
const REASONS = ['departure', 'kick', 'erasure', 'ban', 'removed'];
const TRIGGERS = ['departure', 'kick', 'ban', 'request', 'removed', 'review', 'reconcile'];
const LOCK_REASONS = ['departure', 'kick', 'ban', 'unbanned', 'review'];
const TOMB_RANK = { departure: 0, erasure: 0, removed: 0, kick: 1, ban: 2 };
const LOCK_RANK = { departure: 0, unbanned: 0, review: 0, kick: 1, ban: 2 };

function openPrivacyStore({ dir, ledger, now = Date.now, log = console } = {}) {
  void ledger; void log;
  const file = dir ? path.join(dir, 'privacy-state.stub.json') : null;
  let state = { pepper: crypto.randomBytes(32).toString('hex'), tombstones: {}, bans: {}, ops: {}, locks: {}, reconciliation: null };
  if (file && fs.existsSync(file)) state = { locks: {}, reconciliation: null, ...JSON.parse(fs.readFileSync(file, 'utf8')) };
  let status = { ok: true };
  if (process.env.PRIVACY_STUB_STATUS === 'recovery') status = { ok: false, code: 'privacy_store_recovery', message: 'Privacy state does not match its ledger anchor (stub).' };
  const faults = {};
  const persist = () => { if (file) { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(file, JSON.stringify(state), { mode: 0o600 }); } };
  const fault = (name) => { if (faults[name]) { const f = faults[name]; if (typeof f === 'function' ? f() : true) throw Object.assign(new Error('injected fault: ' + name), { injected: true }); } };
  const need = (cond, msg) => { if (!cond) throw Object.assign(new TypeError(msg), { status: 400 }); };
  const ready = () => { if (!status.ok) throw Object.assign(new Error('Privacy state is unavailable (stub).'), { status: 503, code: status.code }); };
  const isRef = (r) => typeof r === 'string' && /^[a-f0-9]{64}$/.test(r);
  const clone = (v) => (v == null ? null : JSON.parse(JSON.stringify(v)));
  const newEpoch = () => crypto.randomBytes(8).toString('hex');
  const err = (status, message, code) => Object.assign(new Error(message), { status, code });

  const store = {
    status: () => ({ ...status }),
    ref(accountKey) { need(typeof accountKey === 'string' && accountKey.length > 0 && accountKey.length <= 64, 'invalid account key'); return crypto.createHmac('sha256', Buffer.from(state.pepper, 'hex')).update(accountKey).digest('hex'); },
    tombstone(ref) { need(isRef(ref), 'invalid ref'); ready(); return clone(state.tombstones[ref] || null); },
    listTombstones: () => { ready(); return Object.values(state.tombstones).map(clone); },
    putTombstone({ ref, reason, kick } = {}) {
      need(isRef(ref), 'invalid ref'); need(REASONS.includes(reason), 'invalid reason'); ready();
      fault('putTombstone');
      const k = kick === true || reason === 'kick';
      if (!state.tombstones[ref]) { const t = now(); state.tombstones[ref] = { ref, id: crypto.randomUUID(), createdAt: t, reason, reviewAfter: t + 45 * DAY, epoch: newEpoch(), ...(k ? { kick: true } : {}) }; persist(); }
      else { const cur = state.tombstones[ref]; let ch = false; if (TOMB_RANK[reason] > TOMB_RANK[cur.reason]) { cur.reason = reason; ch = true; } if (k && !cur.kick) { cur.kick = true; ch = true; } if (ch) persist(); }   // mirrors the real store + review F1
      return clone(state.tombstones[ref]);
    },
    markRejoined(ref, { boundary = false } = {}) {
      need(isRef(ref), 'invalid ref'); ready();
      if (!state.tombstones[ref]) throw err(404, 'No tombstone for this reference.', 'not-found');
      if (!boundary && state.bans[ref]) throw err(409, 'This account is banned; a rejoin is not possible.', 'banned');
      fault('markRejoined'); state.tombstones[ref].epoch = newEpoch(); state.tombstones[ref].rejoinedAt = now(); persist(); return state.tombstones[ref].epoch;
    },
    dueForReview(t = now()) { ready(); return [...Object.values(state.tombstones).map((x) => ({ kind: 'tombstone', ...x })), ...Object.values(state.bans).map((x) => ({ kind: 'ban', ...x }))].filter((x) => x.reviewAfter <= t).map(clone); },
    releaseTombstone(ref, { actor } = {}) {
      void actor; need(isRef(ref), 'invalid ref'); ready();
      if (!state.tombstones[ref]) return false;
      if (state.bans[ref]) throw err(409, 'A banned account keeps its tombstone.', 'banned');
      if (Object.values(state.ops).some((o) => o.ref === ref)) throw err(409, 'An erasure is still in progress.', 'op-pending');
      delete state.tombstones[ref]; persist(); return true;
    },
    ban(ref) { need(isRef(ref), 'invalid ref'); ready(); return clone(state.bans[ref] || null); },
    putBan({ ref } = {}) { need(isRef(ref), 'invalid ref'); ready(); fault('putBan'); if (!state.bans[ref]) { const t = now(); state.bans[ref] = { ref, createdAt: t, reviewAfter: t + 365 * DAY, source: 'discord' }; persist(); } return clone(state.bans[ref]); },
    markBanReviewed(ref) { ready(); if (!state.bans[ref]) throw err(404, 'No ban.', 'not-found'); state.bans[ref].reviewedAt = now(); state.bans[ref].reviewAfter = now() + 365 * DAY; persist(); return clone(state.bans[ref]); },
    liftBan(ref) {
      need(isRef(ref), 'invalid ref'); ready(); fault('liftBan');
      if (!state.bans[ref]) return false;
      delete state.bans[ref];
      if (state.tombstones[ref] && state.tombstones[ref].reason === 'ban') state.tombstones[ref].reason = 'removed';
      if (state.locks[ref] && state.locks[ref].reason === 'ban') state.locks[ref].reason = 'unbanned';
      persist(); return true;
    },
    listBans: () => { ready(); return Object.values(state.bans).map(clone); },
    lockOf(ref) { need(isRef(ref), 'invalid ref'); ready(); return clone(state.locks[ref] || null); },
    listLocks: () => { ready(); return Object.values(state.locks).map(clone); },
    lock({ ref, reason, eraseAfter, lockedAt } = {}) {
      need(isRef(ref), 'invalid ref'); need(LOCK_REASONS.includes(reason) && reason !== 'unbanned', 'invalid reason'); ready(); fault('lock');
      const at = lockedAt === undefined ? now() : lockedAt;
      if (state.bans[ref] && !state.locks[ref]) reason = 'ban';
      const cur = state.locks[ref];
      if (cur) { let ch = false; if (LOCK_RANK[reason] > LOCK_RANK[cur.reason]) { cur.reason = reason; ch = true; } if (reason === 'kick' && !cur.kick) { cur.kick = true; ch = true; } if (ch) persist(); return { lock: clone(cur), created: false }; }
      state.locks[ref] = { ref, reason, lockedAt: at, eraseAfter, revokedAt: null, ...(reason === 'kick' ? { kick: true } : {}) }; persist();
      return { lock: clone(state.locks[ref]), created: true };
    },
    banAndLock({ ref, eraseAfter, lockData = true } = {}) {
      need(isRef(ref), 'invalid ref'); ready(); fault('banAndLock');
      const at = now(), created = !state.bans[ref];
      if (created) state.bans[ref] = { ref, createdAt: at, reviewAfter: at + 365 * DAY, source: 'discord' };
      if (state.tombstones[ref] && state.tombstones[ref].reason !== 'ban') state.tombstones[ref].reason = 'ban';
      if (lockData || state.locks[ref]) { if (state.locks[ref]) state.locks[ref].reason = 'ban'; else state.locks[ref] = { ref, reason: 'ban', lockedAt: at, eraseAfter: Math.max(eraseAfter, at), revokedAt: null }; }
      persist();
      return { ban: clone(state.bans[ref]), lock: clone(state.locks[ref] || null), created };
    },
    markLockRevoked(ref) { ready(); fault('markLockRevoked'); if (!state.locks[ref] || state.locks[ref].revokedAt !== null) return false; state.locks[ref].revokedAt = now(); persist(); return true; },
    unlock(ref) { ready(); if (!state.locks[ref]) return false; if (state.bans[ref]) throw err(409, 'banned', 'banned'); delete state.locks[ref]; persist(); return true; },
    beginOp({ opId, ref, trigger }) {
      need(typeof opId === 'string' && opId, 'invalid opId'); need(isRef(ref), 'invalid ref'); need(TRIGGERS.includes(trigger), 'invalid trigger'); ready();
      fault('beginOp');
      if (!state.ops[opId]) { state.ops[opId] = { opId, ref, trigger, createdAt: now(), steps: [] }; persist(); }
      return clone(state.ops[opId]);
    },
    stepOp(opId, step) { ready(); need(state.ops[opId], 'unknown op'); fault('stepOp:' + step); if (!state.ops[opId].steps.includes(step)) { state.ops[opId].steps.push(step); persist(); } },
    finishOp(opId, { dropLock = false } = {}) { ready(); fault('finishOp'); if (state.ops[opId]) { const ref = state.ops[opId].ref; delete state.ops[opId]; if (dropLock) delete state.locks[ref]; persist(); return true; } return false; },
    pendingOps: () => { ready(); return Object.values(state.ops).map(clone); },
    reconciliation: () => { ready(); return clone(state.reconciliation); },
    beginReconciliation({ id, trigger, items = [] }) {
      ready();
      const r = state.reconciliation || { id, trigger, startedAt: now(), discord: { state: 'pending', at: null }, items: {} };
      r.discord = { state: 'pending', at: null };
      for (const it of items) {
        const old = Object.values(r.items).find((x) => x.ref === it.ref);
        if (old && old.status !== 'resolved' && old.status !== 'verified') { old.reasons = [...new Set([...old.reasons, ...(it.reasons || [])])]; if (it.status === 'conflict') old.status = 'conflict'; old.current = old.current && !!it.current; continue; }
        if (old) delete r.items[old.id];
        r.items[it.id] = { id: it.id, ref: it.ref, status: it.status || 'pending', reasons: [...new Set(it.reasons || [])], current: !!it.current, lockedAt: it.lockedAt ?? null, resolution: it.resolution ?? null, resolvedAt: it.resolvedAt ?? null };
      }
      state.reconciliation = r; persist(); return true;
    },
    updateReconciliation({ patches = [], discord } = {}) {
      ready(); fault('updateReconciliation');
      if (!state.reconciliation) throw err(404, 'none', 'not-found');
      if (discord) state.reconciliation.discord = { state: discord.state, at: discord.at ?? null };
      for (const p of patches) { const it = state.reconciliation.items[p.id]; if (!it) throw err(404, 'item', 'not-found'); for (const k of ['status', 'reasons', 'lockedAt', 'resolution', 'resolvedAt', 'current']) if (p[k] !== undefined) it[k] = clone(p[k]); }
      persist(); return true;
    },
    finishReconciliation(id) { ready(); if (!state.reconciliation || (id !== undefined && state.reconciliation.id !== id)) return false; state.reconciliation = null; persist(); return true; },
    peek(ref) {
      need(isRef(ref), 'invalid ref'); ready();
      const r = state.reconciliation, item = r ? Object.values(r.items).find((x) => x.ref === ref) || null : null;
      return { lock: clone(state.locks[ref] || null), ban: !!state.bans[ref], tombstone: clone(state.tombstones[ref] || null), opStarted: Object.values(state.ops).some((o) => o.ref === ref && o.steps.length > 0), reconcile: item ? { status: item.status, current: item.current, discord: r.discord.state } : null };
    },
    info: () => ({ schema: 2, tombstones: Object.keys(state.tombstones).length, bans: Object.keys(state.bans).length, pendingOps: Object.keys(state.ops).length, locks: Object.keys(state.locks).length }),
    // ---- test knobs (not part of the store API) ----
    __setStatus(ok, code = 'privacy_store_recovery', message = 'Privacy state is in recovery (stub).') { status = ok ? { ok: true } : { ok: false, code, message }; },
    __faults: faults,
    __state: () => clone(state),
  };
  return store;
}

module.exports = { openPrivacyStore };
