'use strict';
// Durable, restore-resistant privacy state (combined release, ARCHITECTURE-FREEZE 4.1).
//
// Holds deletion tombstones, active bans and in-flight erasure operations OUTSIDE DATA_DIR, inside the Security
// Ledger directory, so that a routine DATA_DIR restore or /api/import cannot roll them back.
//
// Files (all 0600, owned by the process UID, never symlinks; the directory is the ledger's 0700 directory):
//   privacy-pepper.json      {v:1, pepper:<64 hex>}   created once, never rotated automatically
//   privacy-state.json       canonical JSON of the committed state
//   privacy-state.next.json  staged next generation (exists only between phase 1 and phase 3 of a write)
//
// Two-phase durable write: (1) write + fsync privacy-state.next.json, (2) append the Security Ledger event
// privacy.anchor {generation, digest=SHA-256(file bytes)}, (3) rename .next over the state file + fsync the dir.
// Startup loads whichever file matches the ledger's latest anchor. Anything else is a RECOVERY STATE: status()
// reports it and every other method throws a 503 error; nothing is guessed, merged or recreated.
//
// Identity reference: ref = HMAC-SHA256(pepper, accountKey) as hex. Refs are linkable pseudonyms (anyone holding
// the pepper and a Discord ID can recompute them) and are therefore personal data.
// Times are epoch milliseconds (now() result). No retention period is invented here: 45 d tombstone review and
// 365 d ban review are review FLAGS only (nothing is ever deleted automatically by this module).
//
// Schema v2 (lifecycle v2, ARCHITECTURE-FREEZE-R 3.4, Decisions 11-14):
//   locks[ref]        {ref, reason, lockedAt, eraseAfter, revokedAt, kick?, review?}  durable lock of a departed/kicked/banned
//                     account: access is refused from the commit on; eraseAfter is fixed at lock time and never moved
//   bans[ref]         {ref, createdAt, reviewAfter, source, reviewedAt?}     Discord-sourced ban, ref only (no reason
//                     text, no officer key - Decision 13 / K1: Discord is the only ban interface)
//   tombstones[ref]   + reason 'removed' (neutralized ban classification after an unban) and optional kick flag
//   reconciliation    null | pending Backup Reconciliation (Decision 14), refs + reason codes only
// A v1 file is migrated once at open (one anchored two-phase commit; crash-safe and idempotent: until the v2 anchor
// exists the v1 file is the committed state and the migration simply runs again).
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { canonical, strict, atomic, validSecurityKey, fsyncDir } = require('./security-ledger');

const DAY = 864e5;
const TOMBSTONE_REVIEW_MS = 45 * DAY;      // approved: 30-day backups + 15-day buffer; review flag only
const BAN_REVIEW_MS = 365 * DAY;           // approved: yearly review flag; bans never expire
const TOMBSTONE_REASONS = ['departure', 'kick', 'erasure', 'ban', 'removed'];
const TOMBSTONE_REASONS_V1 = ['departure', 'kick', 'erasure', 'ban'];
const OP_TRIGGERS = ['departure', 'kick', 'ban', 'request', 'removed', 'review', 'reconcile'];
const OP_TRIGGERS_V1 = ['departure', 'kick', 'ban', 'request'];
const LOCK_REASONS = ['departure', 'kick', 'ban', 'unbanned', 'review'];
// A stronger reason replaces a weaker one on the same record (never the other way round).
const TOMB_RANK = { departure: 0, erasure: 0, removed: 0, kick: 1, ban: 2 };
const LOCK_RANK = { departure: 0, unbanned: 0, review: 0, kick: 1, ban: 2 };
const BAN_SOURCES = ['discord', 'legacy'];
const RECON_TRIGGERS = ['import', 'restore'];
const RECON_ITEM_STATUS = ['pending', 'verified', 'conflict', 'unavailable', 'resolved'];
const RECON_REASONS = ['tombstoned', 'banned', 'locked', 'not-member', 'role-missing', 'unverified', 'discord-unavailable', 'expired'];
const RECON_RESOLUTIONS = ['verified', 'auto', 'delete', 'retain', 'review', 'readmitted'];
const SCHEMA = 2;
const DEFAULT_LOCK_DAYS = 14;              // K3 default for memberData; used only when no retention getter is supplied
const FILES = { state: 'privacy-state.json', next: 'privacy-state.next.json', pepper: 'privacy-pepper.json' };
const TMP_RE = /^privacy-(?:state|state\.next|pepper)\.json\.[a-f0-9-]{36}\.tmp$/;
const HEX64 = /^[a-f0-9]{64}$/;
const OP_ID = /^[A-Za-z0-9_-]{1,64}$/;
const ITEM_ID = /^[A-Za-z0-9_-]{8,64}$/;
const STEP = /^[a-z][a-z0-9-]{0,31}$/;
const MAX_REASON = 500;

const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
const clone = (v) => JSON.parse(JSON.stringify(v));
const own = (map, k) => Object.hasOwn(map, k);
const plain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const fail = (status, message, code) => Object.assign(new Error(message), { status, code });
const bad = (message) => fail(400, 'Privacy store: ' + message, 'invalid-input');

function checkRef(ref) { if (typeof ref !== 'string' || !HEX64.test(ref)) throw bad('invalid ref'); return ref; }
function checkActor(actor) { if (!validSecurityKey(actor)) throw bad('invalid actor'); return actor; }
function checkTime(t) { if (!Number.isSafeInteger(t) || t < 0) throw bad('invalid clock value'); return t; }
function cleanReason(text) {
  if (text === undefined || text === null) return '';
  if (typeof text !== 'string') throw bad('invalid ban reason');
  const out = text.replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').trim();
  if (out.length > MAX_REASON) throw bad('ban reason too long');
  return out;
}
const pepperIdOf = (pepper) => sha256('guildhub-privacy-pepper-id\u0000' + pepper);

// Structural validation of a parsed state file. Throws on anything unexpected (never repairs). v1 files are accepted
// only so that they can be migrated; every write produces v2.
const exact = (o, keys) => plain(o) && Object.keys(o).sort().join(',') === [...keys].sort().join(',');
const time = (n) => Number.isSafeInteger(n) && n >= 0;
function validateStateShape(s, pepperId) {
  const v = plain(s) ? s.v : undefined;
  const header = v === 1 ? ['v', 'generation', 'pepperId', 'tombstones', 'bans', 'ops'] : ['v', 'generation', 'pepperId', 'tombstones', 'bans', 'ops', 'locks', 'reconciliation'];
  if ((v !== 1 && v !== SCHEMA) || !exact(s, header)) throw Error('invalid state header');
  if (!Number.isSafeInteger(s.generation) || s.generation < 1) throw Error('invalid generation');
  if (s.pepperId !== pepperId) throw Object.assign(Error('pepper does not match state'), { pepper: true });
  if (!plain(s.tombstones) || !plain(s.bans) || !plain(s.ops)) throw Error('invalid maps');
  const reasons = v === 1 ? TOMBSTONE_REASONS_V1 : TOMBSTONE_REASONS;
  for (const [ref, t] of Object.entries(s.tombstones)) {
    const keys = ['ref', 'id', 'createdAt', 'reason', 'reviewAfter', 'epoch', ...(t && t.rejoinedAt !== undefined ? ['rejoinedAt'] : []), ...(v === SCHEMA && t && t.kick !== undefined ? ['kick'] : [])];
    if (!HEX64.test(ref) || !exact(t, keys) || t.ref !== ref || typeof t.id !== 'string' || !time(t.createdAt) || !reasons.includes(t.reason) || !time(t.reviewAfter) || typeof t.epoch !== 'string' || !/^[a-f0-9]{16}$/.test(t.epoch) || (t.rejoinedAt !== undefined && !time(t.rejoinedAt)) || (t.kick !== undefined && t.kick !== true)) throw Error('invalid tombstone');
  }
  for (const [ref, b] of Object.entries(s.bans)) {
    if (v === 1) {
      const keys = ['ref', 'reason', 'createdAt', 'createdBy', 'reviewAfter', ...(b && b.reviewedAt !== undefined ? ['reviewedAt'] : [])];
      if (!HEX64.test(ref) || !exact(b, keys) || b.ref !== ref || typeof b.reason !== 'string' || b.reason.length > MAX_REASON || !time(b.createdAt) || !validSecurityKey(b.createdBy) || !time(b.reviewAfter) || (b.reviewedAt !== undefined && !time(b.reviewedAt))) throw Error('invalid ban');
    } else {
      const keys = ['ref', 'createdAt', 'reviewAfter', 'source', ...(b && b.reviewedAt !== undefined ? ['reviewedAt'] : [])];
      if (!HEX64.test(ref) || !exact(b, keys) || b.ref !== ref || !time(b.createdAt) || !time(b.reviewAfter) || !BAN_SOURCES.includes(b.source) || (b.reviewedAt !== undefined && !time(b.reviewedAt))) throw Error('invalid ban');
    }
  }
  const triggers = v === 1 ? OP_TRIGGERS_V1 : OP_TRIGGERS;
  for (const [opId, o] of Object.entries(s.ops)) {
    if (!OP_ID.test(opId) || !exact(o, ['opId', 'ref', 'trigger', 'createdAt', 'steps']) || o.opId !== opId || !HEX64.test(o.ref) || !triggers.includes(o.trigger) || !time(o.createdAt) || !Array.isArray(o.steps) || o.steps.some((x) => typeof x !== 'string' || !STEP.test(x)) || new Set(o.steps).size !== o.steps.length) throw Error('invalid operation');
  }
  if (v === 1) return;
  if (!plain(s.locks)) throw Error('invalid locks');
  for (const [ref, l] of Object.entries(s.locks)) {
    const keys = ['ref', 'reason', 'lockedAt', 'eraseAfter', 'revokedAt', ...(l && l.kick !== undefined ? ['kick'] : []), ...(l && l.review !== undefined ? ['review'] : [])];
    if (!HEX64.test(ref) || !exact(l, keys) || l.ref !== ref || !LOCK_REASONS.includes(l.reason) || !time(l.lockedAt) || !time(l.eraseAfter) || l.eraseAfter < l.lockedAt || (l.revokedAt !== null && !time(l.revokedAt)) || (l.kick !== undefined && l.kick !== true) || (l.review !== undefined && l.review !== true)) throw Error('invalid lock');
  }
  validateReconciliation(s.reconciliation);
}
function validateReconciliation(r) {
  if (r === null) return;
  if (!exact(r, ['id', 'trigger', 'startedAt', 'discord', 'items']) || !ITEM_ID.test(r.id) || !RECON_TRIGGERS.includes(r.trigger) || !time(r.startedAt)) throw Error('invalid reconciliation');
  const d = r.discord;
  if (!plain(d) || !['pending', 'complete', 'unavailable'].includes(d.state) || !exact(d, ['state', 'at']) || (d.at !== null && !time(d.at))) throw Error('invalid reconciliation discord state');
  if (!plain(r.items)) throw Error('invalid reconciliation items');
  for (const [id, it] of Object.entries(r.items)) {
    if (!exact(it, ['id', 'ref', 'status', 'reasons', 'current', 'lockedAt', 'resolution', 'resolvedAt']) || it.id !== id || !ITEM_ID.test(id) || !HEX64.test(it.ref) || !RECON_ITEM_STATUS.includes(it.status)
      || !Array.isArray(it.reasons) || it.reasons.some((x) => !RECON_REASONS.includes(x)) || new Set(it.reasons).size !== it.reasons.length || typeof it.current !== 'boolean'
      || (it.lockedAt !== null && !time(it.lockedAt)) || (it.resolution !== null && !RECON_RESOLUTIONS.includes(it.resolution)) || (it.resolvedAt !== null && !time(it.resolvedAt))) throw Error('invalid reconciliation item');
  }
}

// v1 -> v2, pure. Bans lose reason text and officer key (Decision 13). Queued (not started) departure/kick erasure ops
// of the v1 grace model become locks whose lock time is the op's creation time (trustworthy: it was written to this
// store); eraseAfter = lockedAt + lockDays (Decision 11 default). Started ops stay ops and resume. A v1 ban whose person
// has neither a tombstone nor a lock becomes a ban lock from the ban's own creation time.
function migrateV1(s, lockDays) {
  const days = Number.isSafeInteger(lockDays) && lockDays >= 1 ? lockDays : DEFAULT_LOCK_DAYS;
  const out = { v: SCHEMA, generation: s.generation, pepperId: s.pepperId, tombstones: clone(s.tombstones), bans: {}, ops: {}, locks: {}, reconciliation: null };
  for (const [ref, b] of Object.entries(s.bans)) out.bans[ref] = { ref, createdAt: b.createdAt, reviewAfter: b.reviewAfter, source: 'legacy', ...(b.reviewedAt !== undefined ? { reviewedAt: b.reviewedAt } : {}) };
  const lockOf = (ref, reason, at) => {
    const cur = out.locks[ref];
    if (cur) { if (LOCK_RANK[reason] > LOCK_RANK[cur.reason]) cur.reason = reason; if (reason === 'kick') cur.kick = true; if (at < cur.lockedAt) { cur.lockedAt = at; cur.eraseAfter = at + days * DAY; } return; }
    out.locks[ref] = { ref, reason, lockedAt: at, eraseAfter: at + days * DAY, revokedAt: null, ...(reason === 'kick' ? { kick: true } : {}) };
  };
  for (const [opId, o] of Object.entries(s.ops)) {
    if ((o.trigger === 'departure' || o.trigger === 'kick') && o.steps.length === 0) { lockOf(o.ref, o.trigger, o.createdAt); continue; }
    out.ops[opId] = clone(o);
  }
  for (const [ref, b] of Object.entries(s.bans)) {
    const running = Object.values(out.ops).some((o) => o.ref === ref);
    if (!own(out.tombstones, ref) && !running) lockOf(ref, 'ban', b.createdAt);
    else if (out.locks[ref]) out.locks[ref].reason = 'ban';
  }
  return out;
}

function openPrivacyStore({ dir, ledger, now = Date.now, log = console, fault = () => {}, lockDays = () => DEFAULT_LOCK_DAYS } = {}) {
  if (typeof dir !== 'string' || !dir) throw TypeError('openPrivacyStore needs dir');
  if (!ledger || typeof ledger.append !== 'function' || typeof ledger.privacyAnchor !== 'function') throw TypeError('openPrivacyStore needs a Security Ledger with privacy-anchor support');
  dir = path.resolve(dir);
  const file = Object.fromEntries(Object.entries(FILES).map(([k, n]) => [k, path.join(dir, n)]));
  let state = null, pepper = null, recovery = null, migratedFrom = null;
  const lockDaysNow = () => { try { const d = typeof lockDays === 'function' ? lockDays() : lockDays; return Number.isSafeInteger(d) && d >= 1 ? d : DEFAULT_LOCK_DAYS; } catch { return DEFAULT_LOCK_DAYS; } };

  const enterRecovery = (code, message) => {
    recovery = { code, message };
    try { log.error?.('[privacy-store] RECOVERY STATE ' + code + ': ' + message); } catch {}
  };
  const exists = (f) => { try { fs.lstatSync(f); return true; } catch (e) { if (e.code === 'ENOENT') return false; throw e; } };
  const readStrict = (f) => { strict(f); return fs.readFileSync(f, 'utf8'); };

  function load() {
    strict(dir, true);
    // Own staging leftovers only (the ledger's cleanup() never touches privacy-* names).
    for (const name of fs.readdirSync(dir)) if (TMP_RE.test(name)) { strict(path.join(dir, name)); fs.unlinkSync(path.join(dir, name)); }
    const anchor = ledger.privacyAnchor();
    const haveState = exists(file.state), haveNext = exists(file.next), havePepper = exists(file.pepper);
    if (!havePepper) {
      if (anchor || haveState) return enterRecovery('pepper-missing', 'privacy-pepper.json is missing while privacy state exists; restore it from the same Security Ledger backup. A new pepper would orphan every tombstone and ban.');
      const text = canonical({ v: 1, pepper: crypto.randomBytes(32).toString('hex') });
      atomic(file.pepper, text); fs.chmodSync(file.pepper, 0o600);
    }
    let p;
    try { p = JSON.parse(readStrict(file.pepper)); } catch (e) { return enterRecovery('pepper-corrupt', 'privacy-pepper.json is unreadable or has unsafe permissions (' + (e.message || 'parse error') + ').'); }
    if (!plain(p) || p.v !== 1 || typeof p.pepper !== 'string' || !HEX64.test(p.pepper) || Object.keys(p).length !== 2) return enterRecovery('pepper-corrupt', 'privacy-pepper.json is malformed.');
    pepper = Buffer.from(p.pepper, 'hex');
    const pepperId = pepperIdOf(p.pepper);

    if (!anchor) {
      // Never anchored: the only legitimate leftover is a staged first write that never reached its anchor.
      if (haveState) return enterRecovery('anchor-missing', 'privacy-state.json exists but the Security Ledger holds no privacy anchor (ledger replaced or state copied in).');
      if (haveNext) { strict(file.next); fs.unlinkSync(file.next); fsyncDir(dir); }
      state = { v: SCHEMA, generation: 0, pepperId, tombstones: {}, bans: {}, ops: {}, locks: {}, reconciliation: null };
      return;
    }
    const candidate = (f) => {
      if (!exists(f)) return { missing: true };
      let text; try { text = readStrict(f); } catch (e) { return { error: 'unsafe file (' + e.message + ')' }; }
      let parsed = null, err = null;
      try { parsed = JSON.parse(text); validateStateShape(parsed, pepperId); } catch (e) { err = e; }
      return { text, digest: sha256(text), parsed, err };
    };
    const main = candidate(file.state), next = haveNext ? candidate(file.next) : { missing: true };
    const matches = (c) => !c.missing && !c.error && c.digest === anchor.digest;
    if (matches(main)) {
      if (main.err) return enterRecovery(main.err.pepper ? 'pepper-mismatch' : 'state-corrupt', 'Anchored privacy-state.json fails validation: ' + main.err.message);
      if (main.parsed.generation !== anchor.generation) return enterRecovery('state-mismatch', 'Anchored privacy-state.json carries the wrong generation.');
      state = main.parsed;
      if (haveNext) { strict(file.next); fs.unlinkSync(file.next); fsyncDir(dir); }   // crash between phase 1 and 2: never committed
      return;
    }
    if (matches(next)) {
      if (next.err) return enterRecovery(next.err.pepper ? 'pepper-mismatch' : 'state-corrupt', 'Anchored privacy-state.next.json fails validation: ' + next.err.message);
      if (next.parsed.generation !== anchor.generation) return enterRecovery('state-mismatch', 'Anchored privacy-state.next.json carries the wrong generation.');
      fs.renameSync(file.next, file.state); fsyncDir(dir);                             // crash between phase 2 and 3: roll forward
      state = next.parsed;
      return;
    }
    // Nothing matches the anchor. Classify only; never pick a file, merge or recreate.
    if (main.missing) return enterRecovery('state-missing', 'privacy-state.json is missing although the Security Ledger anchors generation ' + anchor.generation + '. Restore the matching file from the Security Ledger backup; do not recreate it.');
    if (main.error) return enterRecovery('state-unsafe', 'privacy-state.json: ' + main.error);
    if (main.err) return main.err.pepper ? enterRecovery('pepper-mismatch', 'privacy-pepper.json does not belong to privacy-state.json.') : enterRecovery('state-corrupt', 'privacy-state.json is unreadable or invalid and no staged generation matches the anchor.');
    if (main.parsed.generation < anchor.generation) return enterRecovery('state-rollback', 'privacy-state.json is generation ' + main.parsed.generation + ' but the Security Ledger anchors generation ' + anchor.generation + ' (rolled back / stale backup).');
    return enterRecovery('state-mismatch', 'privacy-state.json does not match the Security Ledger anchor.');
  }

  try { load(); } catch (e) { enterRecovery('storage-error', e.message || 'privacy storage could not be read'); }
  // Schema migration v1 -> v2: one ordinary anchored commit. A crash before the anchor leaves v1 committed (migrates
  // again at the next open); a crash after it leaves an anchored v2 .next that load() rolls forward. Idempotent.
  if (!recovery && state && state.v === 1) {
    try {
      const v1 = state;
      const draft = migrateV1(v1, lockDaysNow());
      commitRaw(draft);
      migratedFrom = 1;
      try { log.log?.('[privacy-store] migrated privacy state v1 -> v2 (' + Object.keys(draft.locks).length + ' locks, ' + Object.keys(draft.bans).length + ' bans)'); } catch {}
    } catch (e) { if (!recovery) enterRecovery('migration-failed', 'privacy state v1 -> v2 migration could not be committed (' + (e.code || e.message) + '); restart to retry.'); }
  }

  function status() {
    try { ledger.check(); } catch { return { ok: false, code: 'ledger-unavailable', message: 'Security Ledger is unavailable.' }; }
    return recovery ? { ok: false, code: recovery.code, message: recovery.message } : { ok: true };
  }
  function ready() {
    if (recovery) throw fail(503, 'Privacy state is unavailable (' + recovery.code + '). Contact an administrator.', recovery.code);
    try { ledger.check(); } catch { throw fail(503, 'Security state is unavailable. Contact an administrator.', 'ledger-unavailable'); }
  }

  // Phase 1 .next + fsync, phase 2 ledger anchor, phase 3 rename + fsync. A fault()/crash between phases leaves the
  // disk exactly as a real crash would; load() resolves it against the anchor.
  function commit(mutate) {
    ready();
    if (state.v !== SCHEMA) throw fail(503, 'Privacy state needs its schema migration; restart the server.', 'migration-pending');
    const draft = clone(state);
    if (mutate(draft) === false) return false;
    return commitRaw(draft);
  }
  function commitRaw(draft) {
    draft.generation = state.generation + 1;
    const text = canonical(draft), digest = sha256(text);
    try { validateStateShape(JSON.parse(text), state.pepperId); } catch (e) { throw bad('refusing to write invalid state: ' + e.message); }
    atomic(file.next, text);
    fault('afterNext');
    try { ledger.append('privacy.anchor', { generation: draft.generation, digest }); }
    catch (e) { try { fs.unlinkSync(file.next); fsyncDir(dir); } catch {} throw e.status ? e : fail(503, 'Privacy anchor could not be recorded.', 'ledger-unavailable'); }
    fault('afterAnchor');
    state = draft;                       // durable from here on: the anchor names this exact generation
    try { fs.renameSync(file.next, file.state); fsyncDir(dir); }
    catch (e) { enterRecovery('finalize-pending', 'Generation ' + draft.generation + ' is anchored but could not be published (' + e.code + '); a restart completes it.'); throw fail(503, 'Privacy state needs a restart to finish a write.', 'finalize-pending'); }
    fault('afterRename');
    return true;
  }

  const newEpoch = () => crypto.randomBytes(8).toString('hex');

  const api = {
    status,
    ref(accountKey) {
      if (!validSecurityKey(accountKey)) throw bad('invalid account key');
      if (!pepper) throw fail(503, 'Privacy pepper is unavailable.', recovery ? recovery.code : 'pepper-missing');
      return crypto.createHmac('sha256', pepper).update(accountKey, 'utf8').digest('hex');
    },
    // ---- tombstones ----
    tombstone(ref) { checkRef(ref); ready(); return own(state.tombstones, ref) ? clone(state.tombstones[ref]) : null; },
    listTombstones() { ready(); return Object.values(state.tombstones).map(clone); },
    putTombstone({ ref, reason, kick } = {}) {
      checkRef(ref); if (!TOMBSTONE_REASONS.includes(reason)) throw bad('invalid tombstone reason');
      ready();
      const kickFlag = kick === true || reason === 'kick';
      if (own(state.tombstones, ref)) {                                                // idempotent: first record wins ...
        const cur = state.tombstones[ref];
        const up = TOMB_RANK[reason] > TOMB_RANK[cur.reason], flag = kickFlag && cur.kick !== true;
        if (up || flag) commit((s) => { if (up) s.tombstones[ref].reason = reason; if (kickFlag) s.tombstones[ref].kick = true; });   // ... except a stronger reason (review F1)
        return clone(state.tombstones[ref]);
      }
      const at = checkTime(now());
      commit((s) => { s.tombstones[ref] = { ref, id: crypto.randomUUID(), createdAt: at, reason, reviewAfter: at + TOMBSTONE_REVIEW_MS, epoch: newEpoch(), ...(kickFlag ? { kick: true } : {}) }; });
      return clone(state.tombstones[ref]);
    },
    // { boundary: true }: an erasure re-draws the epoch boundary (also for a banned ref, review F2); not a rejoin.
    markRejoined(ref, { boundary = false } = {}) {
      checkRef(ref); ready();
      if (!own(state.tombstones, ref)) throw fail(404, 'No tombstone for this reference.', 'not-found');
      if (!boundary && own(state.bans, ref)) throw fail(409, 'This account is banned; a rejoin is not possible.', 'banned');
      const epoch = newEpoch(), at = checkTime(now());
      commit((s) => { s.tombstones[ref].epoch = epoch; s.tombstones[ref].rejoinedAt = at; });
      return epoch;
    },
    dueForReview(at = now()) {
      checkTime(at); ready();
      return [
        ...Object.values(state.tombstones).filter((t) => t.reviewAfter <= at).map((t) => ({ kind: 'tombstone', ref: t.ref, id: t.id, reason: t.reason, reviewAfter: t.reviewAfter })),
        ...Object.values(state.bans).filter((b) => b.reviewAfter <= at).map((b) => ({ kind: 'ban', ref: b.ref, reviewAfter: b.reviewAfter })),
      ];
    },
    releaseTombstone(ref, { actor } = {}) {
      checkRef(ref); checkActor(actor); ready();
      if (!own(state.tombstones, ref)) return false;
      if (own(state.bans, ref)) throw fail(409, 'A banned account keeps its tombstone; lift the ban first.', 'banned');
      if (Object.values(state.ops).some((o) => o.ref === ref)) throw fail(409, 'An erasure for this reference is still in progress.', 'op-pending');
      return commit((s) => { delete s.tombstones[ref]; });
    },
    // ---- bans ----
    ban(ref) { checkRef(ref); ready(); return own(state.bans, ref) ? clone(state.bans[ref]) : null; },
    listBans() { ready(); return Object.values(state.bans).map(clone); },
    // Decision 13 / K1: bans come from Discord only and keep the ref only. reason/actor arguments of the v1 API are
    // accepted for compatibility and deliberately NOT stored.
    putBan({ ref, source = 'discord' } = {}) {
      checkRef(ref); if (!BAN_SOURCES.includes(source)) throw bad('invalid ban source'); ready();
      if (own(state.bans, ref)) return clone(state.bans[ref]);                           // idempotent: first record wins
      const at = checkTime(now());
      commit((s) => { s.bans[ref] = { ref, createdAt: at, reviewAfter: at + BAN_REVIEW_MS, source }; });
      return clone(state.bans[ref]);
    },
    // The yearly review is a flag; reviewing sets the next date (no automatic expiry, Decision 18).
    markBanReviewed(ref, { actor } = {}) {
      checkRef(ref); if (actor !== undefined) checkActor(actor); ready();
      if (!own(state.bans, ref)) throw fail(404, 'No ban for this reference.', 'not-found');
      const at = checkTime(now());
      commit((s) => { s.bans[ref].reviewedAt = at; s.bans[ref].reviewAfter = at + BAN_REVIEW_MS; });
      return clone(state.bans[ref]);
    },
    // Unban (Discord no longer lists the ban): ONE commit deletes the ban entry, neutralizes the tombstone
    // classification ban -> removed and turns a ban lock into an 'unbanned' lock (readmission still has to be
    // verified; erased data stays erased). Decision 13.
    liftBan(ref, { actor } = {}) {
      checkRef(ref); if (actor !== undefined) checkActor(actor); ready();
      if (!own(state.bans, ref)) return false;
      return commit((s) => {
        delete s.bans[ref];
        if (own(s.tombstones, ref) && s.tombstones[ref].reason === 'ban') s.tombstones[ref].reason = 'removed';
        if (own(s.locks, ref) && s.locks[ref].reason === 'ban') s.locks[ref].reason = 'unbanned';
      });
    },
    // ---- locks (Decision 11): lock + session revocation intent in ONE durable commit ----
    lockOf(ref) { checkRef(ref); ready(); return own(state.locks, ref) ? clone(state.locks[ref]) : null; },
    listLocks() { ready(); return Object.values(state.locks).map(clone); },
    // Idempotent. An existing lock keeps lockedAt/eraseAfter (a deadline is never restarted or extended); a stronger
    // reason (ban > kick > departure) replaces a weaker one; the kick flag is sticky.
    lock({ ref, reason, eraseAfter, lockedAt } = {}) {
      checkRef(ref); if (!LOCK_REASONS.includes(reason) || reason === 'unbanned') throw bad('invalid lock reason');
      ready();
      const at = lockedAt === undefined ? checkTime(now()) : checkTime(lockedAt);
      checkTime(eraseAfter); if (eraseAfter < at) throw bad('eraseAfter before lock time');
      if (own(state.bans, ref) && reason !== 'ban' && !own(state.locks, ref)) reason = 'ban';
      const cur = own(state.locks, ref) ? state.locks[ref] : null;
      if (cur) {
        // r10 item 6 (O7): a review lock recorded on top of an existing lock of equal rank (departure) is no longer masked:
        // the sticky `review` flag keeps it, like the kick flag.
        const up = LOCK_RANK[reason] > LOCK_RANK[cur.reason], flag = reason === 'kick' && cur.kick !== true, rflag = reason === 'review' && cur.reason !== 'review' && cur.review !== true;
        if (up || flag || rflag) commit((s) => { if (up) s.locks[ref].reason = reason; if (reason === 'kick') s.locks[ref].kick = true; if (rflag) s.locks[ref].review = true; });
        return { lock: clone(state.locks[ref]), created: false };
      }
      commit((s) => { s.locks[ref] = { ref, reason, lockedAt: at, eraseAfter, revokedAt: null, ...(reason === 'kick' ? { kick: true } : {}) }; });
      return { lock: clone(state.locks[ref]), created: true };
    },
    // GH-X02: a detected Discord ban is ONE commit: ban entry + lock (with revocation intent). Access is refused from
    // this commit on, independent of every later step.
    // lockData=false: nothing of the person is left to lock (already erased, no current account): ban entry plus the
    // tombstone classification only.
    banAndLock({ ref, eraseAfter, source = 'discord', lockData = true } = {}) {
      checkRef(ref); checkTime(eraseAfter); if (!BAN_SOURCES.includes(source)) throw bad('invalid ban source'); ready();
      const at = checkTime(now());
      const cur = own(state.locks, ref) ? state.locks[ref] : null;
      const needBan = !own(state.bans, ref);
      const needLock = (lockData || cur) && (!cur || cur.reason !== 'ban');
      const needClass = own(state.tombstones, ref) && state.tombstones[ref].reason !== 'ban';
      if (needBan || needLock || needClass) commit((s) => {
        if (needBan) s.bans[ref] = { ref, createdAt: at, reviewAfter: at + BAN_REVIEW_MS, source };
        if (needClass) s.tombstones[ref].reason = 'ban';
        if (!needLock) return;
        if (s.locks[ref]) s.locks[ref].reason = 'ban';
        else s.locks[ref] = { ref, reason: 'ban', lockedAt: at, eraseAfter: Math.max(eraseAfter, at), revokedAt: null };
      });
      return { ban: clone(state.bans[ref]), lock: own(state.locks, ref) ? clone(state.locks[ref]) : null, created: needBan };
    },
    markLockRevoked(ref) {
      checkRef(ref); ready();
      if (!own(state.locks, ref) || state.locks[ref].revokedAt !== null) return false;
      const at = checkTime(now());
      return commit((s) => { s.locks[ref].revokedAt = at; });
    },
    // Readmission (verified membership + authorization, not banned) ends the lock; data returns to normal processing.
    unlock(ref) {
      checkRef(ref); ready();
      if (!own(state.locks, ref)) return false;
      if (own(state.bans, ref)) throw fail(409, 'This account is banned; it cannot be readmitted.', 'banned');
      return commit((s) => { delete s.locks[ref]; });
    },
    // ---- Backup Reconciliation (Decision 14): refs and reason codes only ----
    reconciliation() { ready(); return state.reconciliation ? clone(state.reconciliation) : null; },
    // Starts (or extends) the pending reconciliation. Items for refs already listed keep their state unless the new item
    // is more restrictive (a newer restore never clears an older unresolved conflict).
    beginReconciliation({ id, trigger, items = [] } = {}) {
      if (typeof id !== 'string' || !ITEM_ID.test(id)) throw bad('invalid reconciliation id'); if (!RECON_TRIGGERS.includes(trigger)) throw bad('invalid reconciliation trigger');
      ready();
      const at = checkTime(now());
      return commit((s) => {
        const r = s.reconciliation || { id, trigger, startedAt: at, discord: { state: 'pending', at: null }, items: {} };
        r.discord = { state: 'pending', at: null };
        const byRef = new Map(Object.values(r.items).map((x) => [x.ref, x]));
        for (const raw of items) {
          const it = { id: raw.id, ref: raw.ref, status: raw.status || 'pending', reasons: [...new Set(raw.reasons || [])], current: !!raw.current, lockedAt: raw.lockedAt ?? null, resolution: raw.resolution ?? null, resolvedAt: raw.resolvedAt ?? null };
          const old = byRef.get(it.ref);
          if (old && old.status !== 'resolved' && old.status !== 'verified') { old.reasons = [...new Set([...old.reasons, ...it.reasons])]; if (it.status === 'conflict') old.status = 'conflict'; old.current = old.current && it.current; continue; }
          if (old) delete r.items[old.id];
          r.items[it.id] = it;
        }
        s.reconciliation = r;
        validateReconciliation(r);
      });
    },
    // patches: [{ id, status?, reasons?, lockedAt?, resolution?, resolvedAt? }]; discord: { state, at } optional.
    updateReconciliation({ patches = [], discord } = {}) {
      ready();
      if (!state.reconciliation) throw fail(404, 'No backup reconciliation is pending.', 'not-found');
      return commit((s) => {
        const r = s.reconciliation;
        let changed = false;
        if (discord) { const d = { state: discord.state, at: discord.at ?? null }; if (JSON.stringify(d) !== JSON.stringify(r.discord)) { r.discord = d; changed = true; } }
        for (const p of patches) {
          const it = r.items[p.id];
          if (!it) throw fail(404, 'Unknown reconciliation item.', 'not-found');
          for (const k of ['status', 'reasons', 'lockedAt', 'resolution', 'resolvedAt', 'current']) if (p[k] !== undefined && JSON.stringify(p[k]) !== JSON.stringify(it[k])) { it[k] = clone(p[k]); changed = true; }
        }
        if (!changed) return false;
        validateReconciliation(r);
      });
    },
    finishReconciliation(id) {
      ready();
      if (!state.reconciliation || (id !== undefined && state.reconciliation.id !== id)) return false;
      return commit((s) => { s.reconciliation = null; });
    },
    // ---- durable erasure operations ----
    beginOp({ opId, ref, trigger } = {}) {
      if (typeof opId !== 'string' || !OP_ID.test(opId)) throw bad('invalid opId');
      checkRef(ref); if (!OP_TRIGGERS.includes(trigger)) throw bad('invalid trigger');
      ready();
      if (own(state.ops, opId)) {
        const o = state.ops[opId];
        if (o.ref !== ref || o.trigger !== trigger) throw fail(409, 'Operation id already used for another erasure.', 'op-conflict');
        return clone(o);
      }
      const at = checkTime(now());
      commit((s) => { s.ops[opId] = { opId, ref, trigger, createdAt: at, steps: [] }; });
      return clone(state.ops[opId]);
    },
    stepOp(opId, step) {
      if (typeof opId !== 'string' || !OP_ID.test(opId)) throw bad('invalid opId');
      if (typeof step !== 'string' || !STEP.test(step)) throw bad('invalid step name');
      ready();
      if (!own(state.ops, opId)) throw fail(404, 'Unknown erasure operation.', 'not-found');
      if (!state.ops[opId].steps.includes(step)) commit((s) => { s.ops[opId].steps.push(step); });
      return clone(state.ops[opId]);
    },
    // dropLock: the erasure that ends a lock removes the lock in the same commit (no lock without data afterwards).
    finishOp(opId, { dropLock = false } = {}) {
      if (typeof opId !== 'string' || !OP_ID.test(opId)) throw bad('invalid opId');
      ready();
      if (!own(state.ops, opId)) return false;
      const ref = state.ops[opId].ref;
      return commit((s) => { delete s.ops[opId]; if (dropLock && own(s.locks, ref)) delete s.locks[ref]; });
    },
    pendingOps() { ready(); return Object.values(state.ops).map(clone); },
    // Diagnostics without identifiers (counts only).
    info() { ready(); return { schema: state.v, migratedFrom, generation: state.generation, tombstones: Object.keys(state.tombstones).length, bans: Object.keys(state.bans).length, pendingOps: Object.keys(state.ops).length, locks: Object.keys(state.locks).length, reconciliationPending: !!state.reconciliation }; },
    // In-memory read for the per-request access decision (no ledger file checks; the request path already ran
    // securityLedger.check()). Throws 503 in a recovery state so callers fail closed.
    peek(ref) {
      checkRef(ref);
      if (recovery) throw fail(503, 'Privacy state is unavailable (' + recovery.code + ').', recovery.code);
      const r = state.reconciliation;
      const item = r ? Object.values(r.items).find((x) => x.ref === ref) || null : null;
      return {
        lock: own(state.locks, ref) ? { ...state.locks[ref] } : null,
        ban: own(state.bans, ref),
        tombstone: own(state.tombstones, ref) ? { ...state.tombstones[ref] } : null,
        opStarted: Object.values(state.ops).some((o) => o.ref === ref && o.steps.length > 0),
        reconcile: item ? { status: item.status, current: item.current, discord: r.discord.state } : null,
      };
    },
  };
  return api;
}

module.exports = { openPrivacyStore, migrateV1, validateStateShape, TOMBSTONE_REVIEW_MS, BAN_REVIEW_MS, TOMBSTONE_REASONS, OP_TRIGGERS, LOCK_REASONS, FILES, SCHEMA };
