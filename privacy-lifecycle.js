'use strict';
// GuildHub privacy lifecycle v2 (ARCHITECTURE-FREEZE-R 3.4; Decisions 11-13, D14 hooks).
//
// Account states (privacy-store.js, outside DATA_DIR):  active (no record) -> locked {reason, lockedAt, eraseAfter}
//   -> erased (tombstone).  Departure, kick and Discord ban LOCK the account in one durable store commit (lock +
//   session-revocation intent); access is refused from that commit on for every existing session (sessionAllowed /
//   accessState), independent of any later step (GH-X02). eraseAfter = lockedAt + retention.get('memberData') days,
//   fixed at lock time. While locked the data stays in the db but leaves normal processing (characters deactivated
//   with a restore marker; RSVP/attendance/roster use the existing 'active' classification), attendance and loot
//   qualification data stay untouched. Verified readmission inside the window unlocks and restores; expiry erases
//   (scrubIdentity, the A1 step model) and writes a tombstone. A legal erasure request runs immediately.
//
//   const lifecycle = createPrivacyLifecycle({ getDb, save, saveNow, store, hooks, revokeUserSessions, audit, now, log,
//                                              retention, maintenance, decide, isOfficerKey, journalFile, removeUpload })
//   lifecycle.accessState(key)  -> 'active'|'locked'|'banned'|'erased'|'unknown'   (sync, in-memory)
//   lifecycle.eligibility(key)  -> 'eligible'|'ineligible'|'unknown'
//   lifecycle.sessionAllowed(key, iat) -> boolean   (per request, for every existing session)
//   lifecycle.lockAccount(key, { reason })   lifecycle.applyDiscordBan(key)   lifecycle.applyDiscordUnban(key)
//   lifecycle.liveObservation(key, { inGuild, member, source })  (authoritative membership seen: readmission)
//   lifecycle.requestErasure(key, { trigger:'request'|'reconcile' })  -> Promise<{ opId, state }>
//   lifecycle.tick() / resumePending() / reconcile(db, opts) / loginGate(key, live) / admitAccount(key, opts)
//
// Erasure steps, each idempotent and recorded with store.stepOp: revoke -> tombstone -> scrub-db -> hooks -> persist.
// The tombstone is durable before anything is scrubbed; scrub-db is re-run until `persist` is recorded. A journal
// (journalFile, 0600, DATA_DIR) keeps key + names while an op runs; if lost, keys are recovered by matching refs.
// PRIVACY_DEPARTURE_GRACE_HOURS (v1 grace model) is superseded by retention settings and no longer read.
//
// Labels are exactly: 'Former member', 'Former coach', 'Not Available Officer'. Log lines carry counts and opIds only.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const LABEL = Object.freeze({ member: 'Former member', coach: 'Former coach', officer: 'Not Available Officer' });
const STEPS = Object.freeze(['revoke', 'tombstone', 'scrub-db', 'hooks', 'persist']);
const TRIGGERS = Object.freeze(['departure', 'kick', 'ban', 'request', 'removed', 'review', 'reconcile']);
const LOCK_TRIGGERS = new Set(['departure', 'kick']);      // requestErasure() with these locks (Decision 11) instead of erasing
const TOMBSTONE_REASON = Object.freeze({ departure: 'departure', kick: 'kick', ban: 'ban', request: 'erasure', removed: 'removed', review: 'erasure', reconcile: 'erasure' });
const EXPIRY_TRIGGER = Object.freeze({ departure: 'departure', kick: 'kick', ban: 'ban', unbanned: 'removed', review: 'review' });
const NOT_NAMES = new Set([LABEL.member, LABEL.coach, LABEL.officer, 'Restored account', 'System', 'system', 'automatic']);
// Fields a freshly signed-in account record may carry over when a tombstoned identity legitimately comes back.
const FRESH_ACCOUNT_FIELDS = ['id', 'name', 'username', 'avatar', 'role', 'inGuild', 'applicant', 'coach', 'discordRoles', 'lastLogin'];
// Ledger-mirrored account fields (security-state.js USER) kept on a stub for an account that the authoritative state still holds.
// kickedBy/kickReason deliberately left out (A2 removed them from the ledger projection; a stub never carries them).
const POLICY_FIELDS = ['accepted', 'inGuild', 'discordRoles', 'lastLogin', 'kicked', 'kickedAt', 'role', 'applicant', 'coach'];

const DAY = 864e5;
const own = (o, k) => !!o && typeof o === 'object' && Object.prototype.hasOwnProperty.call(o, k);
const arr = (v) => (Array.isArray(v) ? v : []);
const obj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : null);
const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const { departureLockable } = require('./membership-reconcile');   // r8 item 5: one shared departure-lock rule
function httpError(status, message, code) { const e = new Error(message); e.status = status; if (code) e.code = code; return e; }

// Stand-in when privacy-store.js cannot be loaded or opened: always in recovery, so the server runs in safe mode
// (no personal data served) instead of silently running without erasure protection.
function unavailableStore(code, message) {
  const err = () => httpError(503, 'Privacy state is unavailable (' + code + '). Contact an administrator.', code);
  const api = { status: () => ({ ok: false, code, message }) };
  for (const m of ['ref', 'tombstone', 'listTombstones', 'putTombstone', 'markRejoined', 'dueForReview', 'releaseTombstone', 'ban', 'putBan', 'liftBan', 'listBans', 'beginOp', 'stepOp', 'finishOp', 'pendingOps',
    'lock', 'lockOf', 'listLocks', 'unlock', 'banAndLock', 'markLockRevoked', 'markBanReviewed', 'peek', 'info', 'reconciliation', 'beginReconciliation', 'updateReconciliation', 'finishReconciliation']) api[m] = () => { throw err(); };
  return api;
}

// ---------------------------------------------------------------------------------------------------- retention
// Days for a new lock (ARCHITECTURE-FREEZE-R 3.2). Only K3 bounds; anything odd from the getter falls back to the default.
const MEMBER_DATA = Object.freeze({ min: 1, def: 14, max: 30 });
function memberDataDays(retention) {
  let d;
  try { d = retention && typeof retention.get === 'function' ? retention.get('memberData') : undefined; } catch { d = undefined; }
  return Number.isSafeInteger(d) && d >= MEMBER_DATA.min && d <= MEMBER_DATA.max ? d : MEMBER_DATA.def;
}

// ---------------------------------------------------------------------------------------------------- journal
// { version: 1, ops: { [opId]: { opId, key, trigger, queuedAt, names?, memberIds?, wasOfficer?, storeMissing? } } }
function createJournal(file) {
  let mem = { version: 1, ops: {} };
  if (file && fs.existsSync(file)) {
    try { const x = JSON.parse(fs.readFileSync(file, 'utf8')); if (obj(x) && obj(x.ops)) mem = { version: 1, ops: x.ops }; }
    catch { mem = { version: 1, ops: {} }; }      // unreadable: survivable, keys are recovered from refs
  }
  function write() {
    if (!file) return;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    const fd = fs.openSync(tmp, 'w', 0o600);
    try { fs.writeFileSync(fd, JSON.stringify(mem)); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.renameSync(tmp, file);
    try { fs.chmodSync(file, 0o600); } catch { /* best effort */ }
  }
  return {
    get: (opId) => (own(mem.ops, opId) ? clone(mem.ops[opId]) : null),
    put(entry) { mem.ops[entry.opId] = clone(entry); write(); },
    remove(opId) { if (own(mem.ops, opId)) { delete mem.ops[opId]; write(); } },
    all: () => Object.values(mem.ops).map(clone),
  };
}

// ---------------------------------------------------------------------------------------------------- identity
// Every account key referenced anywhere in a database (used to match refs against tombstones).
function keysIn(db) {
  const out = new Set();
  const add = (v) => { if (typeof v === 'string' && v && v.length <= 64) out.add(v); };
  for (const k of Object.keys(obj(db.users) || {})) add(k);
  for (const m of arr(db.members)) add(m && m.owner);
  for (const a of arr(db.applications)) add(a && a.userKey);
  for (const k of ['leaves', 'warnings', 'explanations']) for (const r of arr(db[k])) add(r && r.ownerKey);
  for (const c of arr(db.changes)) { add(c && c.ownerKey); add(c && c.byKey); }
  for (const r of arr(db.requests)) add(r && r.byKey);
  for (const k of ['prefs', 'playerTags', 'profiles', 'attendanceStarting', 'gearSkillOwnership']) for (const x of Object.keys(obj(db[k]) || {})) add(x);
  for (const acks of Object.values(obj(db.noticeAcks) || {})) for (const x of Object.keys(obj(acks) || {})) add(x);
  for (const n of arr(db.notices)) for (const x of arr(n && n.recipients)) add(x);   // review F3
  for (const v of arr(db.vods)) { add(v && v.owner); add(v && v.postedBy); for (const r of arr(v && v.reviews)) add(r && r.by); }
  for (const mk of arr(db.vodMarkers)) add(mk && mk.createdBy);
  for (const l of arr(db.coachLinks)) add(l && l.coach);
  for (const g of arr(db.guestCoaches)) { add(g && g.discordId); add(g && g.invitedBy); }
  for (const i of arr(db.guestCoachInvites)) { add(i && i.createdBy); add(i && i.redeemedBy); }
  for (const r of arr(db.gearChat)) add(r && r.by);
  for (const r of arr(db.gearFolder)) add(r && r.postedBy);
  for (const ev of arr(db.events)) {
    add(ev && ev.createdBy);
    for (const k of arr(ev && ev.loaOverride)) add(k);
    for (const k of Object.keys(obj(ev && ev.voiceTracking && ev.voiceTracking.seen) || {})) add(k);
    for (const r of arr(ev && ev.reminderLog)) for (const f of arr(r && r.failed)) add(f && f.id);
  }
  for (const se of arr(db.series)) add(se && se.createdBy);
  for (const e of arr(db.auditLog)) { add(e && e.byKey); if (e && e.targetType !== 'member') add(e && e.targetId); }
  const st = obj(db.settings) || {};
  for (const k of [...arr(st.officerUserIds), ...arr(st.coachUserIds), ...arr(obj(st.shotcaller) && st.shotcaller.candidateUserIds), ...arr(obj(st.allianceAccess) && st.allianceAccess.officerUserIds)]) add(String(k));
  if (obj(st.shotcaller) && st.shotcaller.defaultCallerId) add(String(st.shotcaller.defaultCallerId));
  return out;
}

// Names and character ids that belong to one account key (taken BEFORE scrubbing; hooks need them afterwards).
function identityOf(db, key, { isOfficerKey } = {}) {
  const names = new Set(), memberIds = new Set();
  const addName = (n) => { if (typeof n === 'string') { const t = n.trim(); if (t.length >= 2 && !NOT_NAMES.has(t)) names.add(t); } };
  const rec = own(db.users, key) ? db.users[key] : null;
  if (obj(rec)) { addName(rec.name); addName(rec.username); }
  for (const m of arr(db.members)) if (m && m.owner === key) { memberIds.add(m.id); addName(m.name); }
  for (const a of arr(db.applications)) if (a && a.userKey === key) { addName(a.name); addName(a.username); addName(a.character && a.character.name); }
  for (const g of arr(db.guestCoaches)) if (g && g.discordId === key) addName(g.name);
  for (const k of ['leaves', 'warnings', 'explanations']) for (const r of arr(db[k])) if (r && r.ownerKey === key) addName(r.name);
  let wasOfficer = !!(obj(rec) && rec.role === 'officer');
  try { if (!wasOfficer && typeof isOfficerKey === 'function') wasOfficer = !!isOfficerKey(key); } catch { /* display label only */ }
  const st = obj(db.settings) || {};
  if (arr(st.officerUserIds).map(String).includes(key)) wasOfficer = true;
  const wasCoach = !!(obj(rec) && rec.coach) || arr(db.coachLinks).some((l) => l && l.coach === key) || arr(db.guestCoaches).some((g) => g && g.discordId === key);
  // display name first (hooks contract: [displayName, characterNames...])
  const display = obj(rec) && typeof rec.name === 'string' && names.has(rec.name.trim()) ? [rec.name.trim()] : [];
  return { names: [...display, ...[...names].filter((n) => !display.includes(n))], memberIds: [...memberIds], wasOfficer, wasCoach };
}

function makeReplacer(key, names) {
  const pats = [...new Set(names)].filter((n) => typeof n === 'string' && n.length >= 2).sort((a, b) => b.length - a.length)
    .map((n) => new RegExp(`(?<![\\p{L}\\p{N}_])${escapeRe(n)}(?![\\p{L}\\p{N}_])`, 'gu'));
  if (typeof key === 'string' && key) pats.unshift(new RegExp(`(?<![\\p{L}\\p{N}_])${escapeRe(key)}(?![\\p{L}\\p{N}_])`, 'gu'));
  const text = (s, label) => { if (typeof s !== 'string' || !s) return s; let out = s; for (const re of pats) out = out.replace(re, label); return out; };
  const deep = (v, label) => {
    if (typeof v === 'string') return text(v, label);
    if (Array.isArray(v)) return v.map((x) => deep(x, label));
    if (v && typeof v === 'object') { const o = {}; for (const [k, x] of Object.entries(v)) o[text(k, label)] = deep(x, label); return o; }
    return v;
  };
  return { text, deep };
}

// ---------------------------------------------------------------------------------------------------- scrub
// Removes or anonymizes everything about one account key in `db` (mutates it). Pure apart from `removeUpload`.
// info: identityOf(db, key) taken before any change (names, memberIds, wasOfficer). Idempotent.
function scrubIdentity(db, key, info, { removeUpload } = {}) {
  const r = { removed: 0, anonymized: 0, uploadsRemoved: 0 };
  const ids = new Set((info && info.memberIds) || []);
  for (const m of arr(db.members)) if (m && m.owner === key) ids.add(m.id);
  const nameSet = new Set((info && info.names) || []);
  const isName = (v) => typeof v === 'string' && nameSet.has(v.trim());
  const rep = makeReplacer(key, [...nameSet]);
  const actorLabel = info && info.wasOfficer ? LABEL.officer : LABEL.member;
  const uploads = new Set();
  const keep = (list, pred) => { const a = arr(list); const out = a.filter(pred); r.removed += a.length - out.length; return out; };
  const anon = (rec, field, value) => { if (rec[field] !== value) { rec[field] = value; r.anonymized++; } };
  // officer-act attribution stored as a name only (decidedBy, endedBy, by, createdBy, savedBy)
  const officerName = (rec, field) => { if (rec && isName(rec[field])) anon(rec, field, LABEL.officer); };

  // ---- account and characters
  if (obj(db.users) && own(db.users, key)) { delete db.users[key]; r.removed++; }
  db.members = keep(db.members, (m) => !(m && (m.owner === key || ids.has(m.id))));
  // ---- points: personal points removed; officer attribution on others' rows anonymized
  db.points = keep(db.points, (p) => !(p && ids.has(p.memberId)));
  for (const p of arr(db.points)) officerName(p, 'by');
  db.duties = keep(db.duties, (d) => !(d && ids.has(d.memberId)));
  for (const d of arr(db.duties)) officerName(d, 'by');
  // ---- loot: history kept, recipient anonymized (L5)
  for (const l of arr(db.loot)) {
    if (!l) continue;
    if (ids.has(l.memberId)) { l.memberId = null; l.memberName = LABEL.member; l.formerMember = true; r.anonymized++; }
    officerName(l, 'by');
  }
  // ---- requests / approvals / compliance / applications
  db.requests = keep(db.requests, (x) => !(x && (ids.has(x.memberId) || x.byKey === key)));
  for (const x of arr(db.requests)) officerName(x, 'decidedBy');
  db.changes = keep(db.changes, (x) => !(x && (ids.has(x.memberId) || x.ownerKey === key || x.byKey === key)));
  for (const x of arr(db.changes)) officerName(x, 'decidedBy');
  for (const k of ['leaves', 'warnings', 'explanations']) {
    db[k] = keep(db[k], (x) => !(x && x.ownerKey === key));
    for (const x of arr(db[k])) { officerName(x, 'decidedBy'); officerName(x, 'endedBy'); officerName(x, 'by'); officerName(x, 'reviewedBy'); }   // C05: warning review attribution
  }
  db.applications = keep(db.applications, (a) => !(a && a.userKey === key));
  for (const a of arr(db.applications)) officerName(a, 'decidedBy');
  // ---- per-person maps
  for (const k of ['prefs', 'playerTags', 'profiles', 'attendanceStarting', 'gearSkillOwnership']) if (obj(db[k]) && own(db[k], key)) { delete db[k][key]; r.removed++; }
  for (const acks of Object.values(obj(db.noticeAcks) || {})) if (obj(acks) && own(acks, key)) { delete acks[key]; r.removed++; }
  for (const n of arr(db.notices)) {
    officerName(n, 'createdBy');
    // review F3: a notice addressed to selected players keeps its other recipients; the person's key is removed
    if (n && Array.isArray(n.recipients) && n.recipients.includes(key)) { n.recipients = n.recipients.filter((k) => k !== key); r.removed++; }
  }
  // review F3: officer-act attribution stored only as a display name elsewhere
  for (const u of Object.values(obj(db.users) || {})) officerName(u, 'kickedBy');
  for (const l of arr(db.loot)) officerName(l, 'proofConfirmedBy');
  // ---- events, parties, attendance, voice sightings
  const dropParty = (p) => {
    if (!p || !Array.isArray(p.members) || !p.members.some((id) => ids.has(id))) return p;
    const builds = { ...(obj(p.builds) || {}) }; for (const id of ids) delete builds[id];
    return { ...p, members: p.members.filter((id) => !ids.has(id)), leader: ids.has(p.leader) ? null : p.leader, builds };
  };
  for (const ev of arr(db.events)) {
    if (!ev) continue;
    for (const id of ids) {
      if (own(ev.rsvps, id)) { delete ev.rsvps[id]; r.removed++; }
      if (own(ev.rsvps, String(id))) { delete ev.rsvps[String(id)]; r.removed++; }
      if (own(ev.pinEntries, id)) { delete ev.pinEntries[id]; r.removed++; }
    }
    if (Array.isArray(ev.attended) && ev.attended.some((id) => ids.has(id))) { ev.attended = ev.attended.filter((id) => !ids.has(id)); r.removed++; }
    if (Array.isArray(ev.parties) && ev.parties.some((p) => p && arr(p.members).some((id) => ids.has(id)))) { ev.parties = ev.parties.map(dropParty); ev.partiesVersion = (ev.partiesVersion || 0) + 1; r.removed++; }
    for (const pe of Object.values(obj(ev.pinEntries) || {})) officerName(pe, 'by');
    if (Array.isArray(ev.loaOverride) && ev.loaOverride.includes(key)) { ev.loaOverride = ev.loaOverride.filter((k) => k !== key); r.removed++; }
    const vt = obj(ev.voiceTracking);
    if (vt) {
      if (obj(vt.seen)) for (const [k, s] of Object.entries(vt.seen)) if (k === key || (s && ids.has(s.memberId))) { delete vt.seen[k]; r.removed++; }
      if (Array.isArray(vt.sessionSeen) && vt.sessionSeen.some((id) => ids.has(id))) { vt.sessionSeen = vt.sessionSeen.filter((id) => !ids.has(id)); r.removed++; }
    }
    const undo = obj(ev.attendanceUndo);
    if (undo) { if (Array.isArray(undo.attended) && undo.attended.some((id) => ids.has(id))) { undo.attended = undo.attended.filter((id) => !ids.has(id)); r.removed++; } officerName(undo, 'savedBy'); }
    for (const rl of arr(ev.reminderLog)) { if (!rl) continue; if (Array.isArray(rl.failed) && rl.failed.some((f) => f && f.id === key)) { rl.failed = rl.failed.filter((f) => !(f && f.id === key)); r.removed++; } officerName(rl, 'by'); }
    for (const pp of arr(ev.partyPosts)) officerName(pp, 'by');
    officerName(obj(ev.mercRequest), 'by');   // review F3
    if (ev.createdBy === key) anon(ev, 'createdBy', '');
  }
  for (const se of arr(db.series)) if (se && se.createdBy === key) anon(se, 'createdBy', '');
  for (const p of arr(db.presets)) {
    if (!p) continue;
    if (Array.isArray(p.parties) && p.parties.some((q) => q && arr(q.members).some((id) => ids.has(id)))) { p.parties = p.parties.map(dropParty); p.partiesVersion = (p.partiesVersion || 0) + 1; r.removed++; }
    officerName(p, 'createdBy');
  }
  // ---- coaching / VODs
  const goneVods = new Set(arr(db.vods).filter((v) => v && v.owner === key).map((v) => v.id));
  db.vods = keep(db.vods, (v) => !(v && v.owner === key));
  for (const v of arr(db.vods)) {
    if (v.postedBy === key) { anon(v, 'postedBy', ''); v.postedByLabel = LABEL.coach; }
    for (const rv of arr(v.reviews)) if (rv && rv.by === key) { anon(rv, 'by', ''); rv.byLabel = LABEL.coach; }
  }
  db.vodMarkers = keep(db.vodMarkers, (mk) => !(mk && goneVods.has(mk.vodId)));
  for (const mk of arr(db.vodMarkers)) if (mk.createdBy === key) { anon(mk, 'createdBy', ''); mk.createdByLabel = LABEL.coach; }
  db.vodScreenshots = keep(db.vodScreenshots, (s) => !(s && (goneVods.has(s.vodId) || s.owner === key || ids.has(s.memberId))));
  db.coachLinks = keep(db.coachLinks, (l) => !(l && l.coach === key));
  db.guestCoaches = keep(db.guestCoaches, (g) => !(g && g.discordId === key));
  for (const g of arr(db.guestCoaches)) if (g.invitedBy === key) { anon(g, 'invitedBy', ''); g.invitedByName = LABEL.officer; }
  for (const i of arr(db.guestCoachInvites)) {
    if (!i) continue;
    if (i.createdBy === key) { anon(i, 'createdBy', ''); i.createdByName = LABEL.officer; }
    if (i.redeemedBy === key) { anon(i, 'redeemedBy', null); i.redeemedByName = LABEL.coach; }
  }
  // ---- Gear Threads (and their private uploads)
  for (const row of arr(db.gearScreens)) if (row && ids.has(row.memberId)) { for (const n of arr(row.images)) uploads.add(n); if (row.image) uploads.add(row.image); for (const n of Object.values(obj(row.previews) || {})) uploads.add(n); }
  for (const row of arr(db.gearFolder)) if (row && ids.has(row.memberId) && row.image) uploads.add(row.image);
  db.gearScreens = keep(db.gearScreens, (x) => !(x && ids.has(x.memberId)));
  db.gearFolder = keep(db.gearFolder, (x) => !(x && ids.has(x.memberId)));
  db.gearChat = keep(db.gearChat, (x) => !(x && ids.has(x.memberId)));
  for (const x of arr(db.gearChat)) if (x.by === key) { anon(x, 'by', ''); x.byName = LABEL.member; }
  for (const x of arr(db.gearFolder)) if (x.postedBy === key) { anon(x, 'postedBy', ''); x.postedByName = LABEL.member; }
  for (const x of arr(db.gearScreens)) { if (x.updatedBy === key) anon(x, 'updatedBy', ''); if (isName(x.updatedByName)) anon(x, 'updatedByName', LABEL.member); }
  for (const k of ['gearSkills', 'gearPotentials', 'gearLinks']) for (const mk of Object.keys(obj(db[k]) || {})) if (ids.has(Number(mk.split(':')[0]))) { delete db[k][mk]; r.removed++; }
  // ---- settings lists that name the person
  const st = obj(db.settings);
  if (st) {
    for (const k of ['officerUserIds', 'coachUserIds']) if (Array.isArray(st[k]) && st[k].map(String).includes(key)) { st[k] = st[k].filter((x) => String(x) !== key); r.removed++; }
    const aa = obj(st.allianceAccess);
    if (aa && Array.isArray(aa.officerUserIds) && aa.officerUserIds.map(String).includes(key)) { aa.officerUserIds = aa.officerUserIds.filter((x) => String(x) !== key); r.removed++; }
    const sc = obj(st.shotcaller);
    if (sc) {
      if (Array.isArray(sc.candidateUserIds) && sc.candidateUserIds.map(String).includes(key)) { sc.candidateUserIds = sc.candidateUserIds.filter((x) => String(x) !== key); r.removed++; }
      if (String(sc.defaultCallerId || '') === key) anon(sc, 'defaultCallerId', '');
    }
  }
  // ---- audit log: entries stay, identity replaced by the label
  for (const e of arr(db.auditLog)) {
    if (!e) continue;
    const coachAction = /^(?:coach\.|guestcoach\.)/.test(String(e.action || ''));
    const byMe = e.byKey === key;
    const targetMe = (e.targetId === key) || (e.targetType === 'member' && ids.has(Number(e.targetId))) || isName(e.targetName);
    const label = coachAction ? LABEL.coach : byMe ? actorLabel : LABEL.member;
    if (byMe) { anon(e, 'byKey', ''); anon(e, 'byName', coachAction ? LABEL.coach : actorLabel); }
    else if (isName(e.byName)) anon(e, 'byName', actorLabel);
    if (targetMe) { if (e.targetId === key || e.targetType === 'member') anon(e, 'targetId', ''); anon(e, 'targetName', coachAction ? LABEL.coach : LABEL.member); }
    const d = rep.text(e.description, label);
    if (d !== e.description) anon(e, 'description', d);
    for (const f of ['before', 'after']) if (e[f] && typeof e[f] === 'object') { const s = JSON.stringify(e[f]); const n = rep.deep(e[f], label); if (JSON.stringify(n) !== s) { e[f] = n; r.anonymized++; } }
  }
  // ---- uploads that nothing references any more
  if (uploads.size && typeof removeUpload === 'function') {
    const all = JSON.stringify(db);
    for (const n of uploads) if (typeof n === 'string' && n && !all.includes(n)) { try { removeUpload(n); r.uploadsRemoved++; } catch { /* a stray file is swept by its owner module */ } }
  }
  return r;
}

// Everything stored about one person, as plain JSON (data-subject access request). Read-only.
function collectPerson(db, key, { now = Date.now } = {}) {
  const info = identityOf(db, key);
  const ids = new Set(info.memberIds);
  const by = (list, pred) => arr(list).filter((x) => x && pred(x)).map(clone);
  const mapEntry = (m) => (obj(m) && own(m, key) ? clone(m[key]) : undefined);
  const events = [];
  for (const ev of arr(db.events)) {
    if (!ev) continue;
    const row = { eventId: ev.id, title: ev.title, start: ev.start };
    let hit = false;
    const rsvp = {}; for (const id of ids) if (own(ev.rsvps, id)) { rsvp[id] = ev.rsvps[id]; hit = true; }
    if (hit) row.rsvps = rsvp;
    const att = arr(ev.attended).filter((id) => ids.has(id)); if (att.length) { row.attended = att; hit = true; }
    const pins = {}; for (const id of ids) if (own(ev.pinEntries, id)) { pins[id] = clone(ev.pinEntries[id]); hit = true; }
    if (Object.keys(pins).length) row.pinEntries = pins;
    const parties = arr(ev.parties).filter((p) => p && arr(p.members).some((id) => ids.has(id))).map((p) => ({ name: p.name, leader: ids.has(p.leader) }));
    if (parties.length) { row.parties = parties; hit = true; }
    const seen = obj(ev.voiceTracking && ev.voiceTracking.seen); if (seen && own(seen, key)) { row.voiceSighting = clone(seen[key]); hit = true; }
    if (arr(ev.loaOverride).includes(key)) { row.leaveOverride = true; hit = true; }
    if (hit) events.push(row);
  }
  const user = obj(db.users) && own(db.users, key) ? clone(db.users[key]) : null;
  return {
    format: 'guildhub-personal-data-export', formatVersion: 1, generatedAt: new Date(now()).toISOString(), accountKey: key,
    account: user,
    characters: by(db.members, (m) => m.owner === key),
    points: by(db.points, (p) => ids.has(p.memberId)),
    loot: by(db.loot, (l) => ids.has(l.memberId)),
    duties: by(db.duties, (d) => ids.has(d.memberId)),
    requests: by(db.requests, (x) => ids.has(x.memberId) || x.byKey === key),
    changes: by(db.changes, (x) => ids.has(x.memberId) || x.ownerKey === key || x.byKey === key),
    leaves: by(db.leaves, (x) => x.ownerKey === key),
    warnings: by(db.warnings, (x) => x.ownerKey === key),
    explanations: by(db.explanations, (x) => x.ownerKey === key),
    applications: by(db.applications, (x) => x.userKey === key),
    profile: mapEntry(db.profiles), preferences: mapEntry(db.prefs), playerTags: mapEntry(db.playerTags), attendanceStarting: mapEntry(db.attendanceStarting),
    noticeAcknowledgements: Object.entries(obj(db.noticeAcks) || {}).filter(([, a]) => obj(a) && own(a, key)).map(([noticeId, a]) => ({ noticeId, ...clone(a[key]) })),
    // Cross-audit "access projection omits directed-notice membership": notices addressed to selected players that
    // include this person (only this person's own membership is shown, never the other recipients).
    directedNotices: arr(db.notices).filter((n) => n && Array.isArray(n.recipients) && n.recipients.includes(key)).map((n) => ({ noticeId: n.id, title: n.title, createdAt: n.at || n.createdAt || null, active: n.active !== false })),
    events,
    vods: by(db.vods, (v) => v.owner === key),
    vodReviewsWritten: arr(db.vods).flatMap((v) => arr(v && v.reviews).filter((rv) => rv && rv.by === key).map((rv) => ({ vodId: v.id, ...clone(rv) }))),
    vodMarkersCreated: by(db.vodMarkers, (mk) => mk.createdBy === key),
    coachLinks: by(db.coachLinks, (l) => l.coach === key),
    guestCoach: by(db.guestCoaches, (g) => g.discordId === key),
    gear: {
      screens: by(db.gearScreens, (x) => ids.has(x.memberId)), folder: by(db.gearFolder, (x) => ids.has(x.memberId)), chat: by(db.gearChat, (x) => ids.has(x.memberId) || x.by === key),
      skills: Object.fromEntries(Object.entries(obj(db.gearSkills) || {}).filter(([k]) => ids.has(Number(k.split(':')[0])))),
      potentials: Object.fromEntries(Object.entries(obj(db.gearPotentials) || {}).filter(([k]) => ids.has(Number(k.split(':')[0])))),
      links: Object.fromEntries(Object.entries(obj(db.gearLinks) || {}).filter(([k]) => ids.has(Number(k.split(':')[0])))),
      skillOwnership: mapEntry(db.gearSkillOwnership),
    },
    auditEntries: by(db.auditLog, (e) => e.byKey === key || e.targetId === key || (e.targetType === 'member' && ids.has(Number(e.targetId)))),
    notIncluded: [
      'Ticket Center (tickets.json, attachments): handled by the Ticket Center module.',
      'Security Ledger history and session revocations: append-only security records (see DATA-INVENTORY.md).',
      'Uploaded image files: referenced by name in gear.screens / gear.folder.',
      'Free-text written by other people that mentions this person.',
    ],
  };
}

// ---------------------------------------------------------------------------------------------------- lifecycle
// Default live decision when no access.js decide() is injected (unit tests): kicked -> applicant; otherwise a member
// while the stored record says inGuild:true (or accepted in passcode mode). Production injects access.decide.
function defaultDecide(getDb) {
  return (key) => {
    const rec = own(getDb().users, key) ? getDb().users[key] : null;
    if (!obj(rec)) return null;
    if (rec.kicked) return { role: 'applicant', coach: false, kicked: true };
    return { role: rec.role === 'officer' ? 'officer' : rec.inGuild === true ? 'member' : 'applicant', coach: !!rec.coach, kicked: false };
  };
}

function createPrivacyLifecycle({
  getDb, save = () => {}, saveNow = async () => {}, store, hooks = {}, revokeUserSessions = () => {}, audit = () => {},
  now = Date.now, log = console, retention = null, maintenance = null, decide = null, hasAlternativeAccess = null,
  journalFile = null, removeUpload = null, isOfficerKey = null, policy,
} = {}) {
  if (typeof getDb !== 'function' || !store) throw new TypeError('createPrivacyLifecycle needs getDb and store');
  void policy;                                // v1 grace policy: superseded (retention settings), accepted and ignored
  const journal = createJournal(journalFile);
  const running = new Map();               // opId -> promise (one execution per op at a time)
  const decideLive = typeof decide === 'function' ? decide : defaultDecide(getDb);
  const say = (level, msg) => { try { (log[level] || log.log).call(log, '[privacy] ' + msg); } catch { /* never break on logging */ } };
  const storeOk = () => { try { const s = store.status(); return !!(s && s.ok === true); } catch { return false; } };
  const allows = (kind) => { try { return !maintenance || typeof maintenance.allows !== 'function' || maintenance.allows(kind) === true; } catch { return false; } };
  const stepsOf = (op) => new Set(arr(op && (op.steps || op.completed)));
  const findOp = (opId) => { try { return store.pendingOps().find((o) => o.opId === opId) || null; } catch { return null; } };
  const validKey = (k) => typeof k === 'string' && /^\d{15,25}$/.test(k);
  const refOf = (key) => { try { return store.ref(String(key)); } catch { return null; } };
  const auditOnce = (action, opId, text) => {
    const db = getDb();
    if (arr(db.auditLog).some((e) => e && e.action === action && e.targetId === opId)) return;
    try { audit(null, action, { type: 'privacy', id: opId, name: 'Privacy operation' }, text); } catch { /* audit must not stop erasure */ }
  };
  const emit = (name, payload) => { for (const h of arr(hooks[name])) { try { const r = h(payload); if (r && typeof r.catch === 'function') r.catch(() => {}); } catch { /* a subscriber never breaks the lifecycle */ } } };
  const officerNow = (key) => { try { return typeof isOfficerKey === 'function' && !!isOfficerKey(key); } catch { return false; } };
  const deadline = (at) => at + memberDataDays(retention) * DAY;

  function keyForRef(db, ref) {
    for (const k of keysIn(db)) { try { if (store.ref(k) === ref) return k; } catch { /* invalid key shape */ } }
    return null;
  }

  function safeMode() {
    let s;
    try { s = store.status(); } catch (e) { s = { ok: false, code: 'privacy_store_error', message: e.message }; }
    if (s && s.ok === true) return null;
    return { code: (s && s.code) || 'privacy_store_unavailable', message: 'Privacy state is in recovery, so personal data is not served. An administrator must resolve the privacy store state (see the server log and RECOVERY-GUIDE.md).', detail: (s && s.message) || '' };
  }

  // ------------------------------------------------------------------ access decision (in-memory)
  const restrictedItem = (it) => !!it && !it.current && it.status !== 'verified' && it.status !== 'resolved';
  function peekKey(key) {
    if (!validKey(String(key))) return { skip: true };
    const ref = refOf(key);
    if (!ref) return { unknown: true };
    try { return { ref, ...store.peek(ref) }; } catch { return { unknown: true }; }
  }
  function accessState(key) {
    const p = peekKey(String(key));
    if (p.skip) return 'active';                       // passcode/demo keys have no Discord lifecycle
    if (p.unknown) return 'unknown';
    if (p.ban || (p.lock && p.lock.reason === 'ban')) return 'banned';
    if (p.opStarted) return 'erased';
    if (p.lock) return 'locked';
    if (p.tombstone) {
      const rec = own(getDb().users, key) ? getDb().users[key] : null;
      if (!(obj(rec) && rec.privacyEpoch && rec.privacyEpoch === p.tombstone.epoch)) return 'erased';
    }
    if (restrictedItem(p.reconcile)) return 'locked';
    return 'active';
  }
  // Per request, for every existing session. Locked/banned/erased refuse every session issued up to the lock commit.
  // A session issued after a kick/departure lock may exist only as an applicant (re-application path, Hotfix 5).
  // 'unknown' (store in recovery) is left to the safe-mode gate, which already blocks every personal-data surface.
  function sessionAllowed(key, iat) {
    const st = accessState(key);
    if (st === 'active' || st === 'unknown') return true;
    if (st !== 'locked') return false;
    const p = peekKey(String(key));
    if (!p.lock || p.lock.reason === 'review' || p.lock.review === true) return false;   // r10 item 6: a review flag is never masked
    if (!(Number.isFinite(iat) && iat > p.lock.lockedAt)) return false;
    let d = null; try { d = decideLive(String(key)); } catch { d = null; }
    if (!!d && d.role === 'applicant') return true;
    // A kicked person's NEW session after an application accepted after the lock: readmission now (Hotfix 5 flow).
    try { return p.lock.reason === 'kick' && maybeReadmitKick(String(key), p.lock); } catch { return false; }
  }
  // Kick readmission = an application accepted AFTER the lock (kick flag cleared, accepted, live decision not applicant).
  function kickReadmissible(key, lock) {
    const rec = own(getDb().users, key) ? getDb().users[key] : null;
    if (!(obj(rec) && !rec.kicked && rec.accepted === true && Date.parse(rec.acceptedAt) > lock.lockedAt)) return false;
    let d = null; try { d = decideLive(key); } catch { d = null; }
    return !!d && !d.kicked && d.role !== 'applicant';
  }
  function maybeReadmitKick(key, lock) {
    if (!kickReadmissible(key, lock) || !allows('personal-data-job') || store.ban(lock.ref)) return false;
    readmit(key, lock.ref, 'accepted application');
    return true;
  }
  // r9 item 12 (O7): the reason of the account's privacy-store lock ('departure' | 'kick' | 'review' | 'ban') or null.
  const lockReason = (key) => { try { const p = peekKey(String(key)); return p.lock && typeof p.lock.reason === 'string' ? p.lock.reason : null; } catch { return null; } };
  // r10 item 6: EVERY lock reason recorded for the account (primary reason plus the sticky kick / review flags), or null
  // when there is no lock; ['unknown'] when the store cannot be read.
  const lockReasons = (key) => {
    try {
      const p = peekKey(String(key));
      if (p.unknown) return ['unknown'];
      if (!p.lock) return null;
      const out = new Set([String(p.lock.reason)]);
      if (p.lock.kick === true) out.add('kick');
      if (p.lock.review === true) out.add('review');
      return [...out].sort();
    } catch { return ['unknown']; }
  };
  const isRestoreRestricted = (key) => { const p = peekKey(String(key)); return !p.skip && !p.unknown && !p.lock && restrictedItem(p.reconcile); };
  function eligibility(key) {
    const st = accessState(key);
    if (st === 'unknown') return 'unknown';
    const p = peekKey(String(key));
    if (st === 'locked' && !p.lock && p.reconcile && (p.reconcile.status === 'pending' || p.reconcile.status === 'unavailable')) return 'unknown';
    if (st !== 'active') return 'ineligible';
    if (p.skip) return 'eligible';
    let d = null; try { d = decideLive(String(key)); } catch { return 'unknown'; }
    if (!d || d.kicked) return 'ineligible';
    if (d.role !== 'applicant') return 'eligible';
    return arr(getDb().members).some((m) => m && m.owner === key && m.mercenary && m.active) ? 'eligible' : 'ineligible';
  }

  // ------------------------------------------------------------------ lock effects (data stays, normal processing stops)
  function hideCharacters(db, key) {
    let n = 0;
    for (const m of arr(db.members)) if (m && m.owner === key && m.active) { m.active = false; m.privacyLocked = true; n++; }
    return n;
  }
  function restoreCharacters(db, key) {
    let n = 0;
    for (const m of arr(db.members)) if (m && m.owner === key && m.privacyLocked) { delete m.privacyLocked; m.active = true; n++; }
    return n;
  }
  // Idempotent follow-up of a lock commit: revocation (recorded), hidden characters. Safe to repeat after any crash.
  function applyLockEffects(key, lock) {
    if (lock.revokedAt === null || lock.revokedAt === undefined) {
      revokeUserSessions(key, lock.reason === 'ban' ? 'ban' : 'privacy lock');
      store.markLockRevoked(lock.ref);
    }
    if (hideCharacters(getDb(), key)) save();
  }
  function lockCommitted(key, lock, wasOfficer) {
    applyLockEffects(key, lock);
    if (wasOfficer) emit('authorizationChanged', { key, wasOfficer: true, isOfficer: false, authoritative: true, at: now() });
  }

  // Decision 11: departure / kick (and 'review' from Backup Reconciliation) lock the account. One store commit.
  function lockAccount(accountKey, { reason, eraseAfter } = {}) {
    const key = String(accountKey);
    if (!validKey(key)) throw httpError(400, 'A valid account key is required.');
    if (!['departure', 'kick', 'review'].includes(reason)) throw httpError(400, 'Unknown lock reason.');
    if (!storeOk()) throw httpError(503, 'Privacy state is unavailable; the lock cannot be recorded.', 'privacy_store_unavailable');
    const ref = store.ref(key);
    const t = store.tombstone(ref);
    const rec = own(getDb().users, key) ? getDb().users[key] : null;
    if (t && !(obj(rec) && rec.privacyEpoch === t.epoch) && !keysIn(getDb()).has(key)) return { state: 'erased' };   // nothing left to lock
    const wasOfficer = officerNow(key) || !!(obj(rec) && rec.role === 'officer');
    const at = now();
    const { lock, created } = store.lock({ ref, reason, lockedAt: at, eraseAfter: eraseAfter !== undefined ? eraseAfter : deadline(at) });
    lockCommitted(key, lock, created && wasOfficer);
    if (created) say('log', `account locked (reason=${lock.reason})`);
    return { state: 'locked', lock: { reason: lock.reason, lockedAt: lock.lockedAt, eraseAfter: lock.eraseAfter } };
  }

  // Decision 13 + GH-X02: a Discord ban detected by reconciliation. Step 1 is ONE commit (ban + lock + revocation
  // intent); from there on every existing session is refused (sessionAllowed) and the erase deadline is fixed.
  // Steps 2..n (revoke, hide, hooks) are idempotent and are re-done by tick()/resumePending() after any crash.
  function applyDiscordBan(accountKey) {
    const key = String(accountKey);
    if (!validKey(key)) return { state: 'invalid' };
    if (!storeOk()) throw httpError(503, 'Privacy state is unavailable; the ban cannot be recorded.', 'privacy_store_unavailable');
    const ref = store.ref(key);
    const db = getDb();
    const rec = own(db.users, key) ? db.users[key] : null;
    const hasData = keysIn(db).has(key);                 // anything of the person in the db is locked until expiry
    const wasOfficer = officerNow(key) || !!(obj(rec) && rec.role === 'officer');
    const r = store.banAndLock({ ref, eraseAfter: deadline(now()), lockData: hasData || !!store.lockOf(ref) });
    if (r.lock) lockCommitted(key, r.lock, r.created && wasOfficer);
    else revokeUserSessions(key, 'ban');
    return { state: r.lock ? 'locked' : 'banned', created: r.created };
  }
  // Unban: Discord no longer lists the ban (complete authoritative list, or a per-user 404). Ban entry deleted, tombstone
  // classification neutralized, ban lock becomes 'unbanned' (readmission must still be verified). Erased stays erased.
  function applyDiscordUnban(accountKey, { ref: givenRef } = {}) {
    if (!storeOk()) throw httpError(503, 'Privacy state is unavailable.', 'privacy_store_unavailable');
    const ref = givenRef || store.ref(String(accountKey));
    return { lifted: store.liftBan(ref) };
  }

  // Authoritative membership observation (role-refresh 200, a complete membership pass, a live OAuth sign-in).
  // Readmission = verified membership + authorization (member role / accepted application / officer), not banned.
  function liveObservation(accountKey, { inGuild, member, source = 'discord' } = {}) {
    const key = String(accountKey);
    if (!validKey(key) || !storeOk()) return { readmitted: false };
    const ref = store.ref(key);
    const out = { readmitted: false, verified: false };
    // Backup Reconciliation: a restored account proven by Discord needs no manual review (Decision 14).
    try {
      const r = store.reconciliation();
      const it = r && Object.values(r.items).find((x) => x.ref === ref);
      if (it && inGuild === true && member === true && it.status !== 'verified' && it.status !== 'resolved' && !store.ban(ref)) {   // a lifted ban no longer blocks verification
        store.updateReconciliation({ patches: [{ id: it.id, status: 'verified', resolution: 'verified', resolvedAt: now() }] });
        out.verified = true;
        if (!store.lockOf(ref) && restoreCharacters(getDb(), key)) save();      // restored data back to normal processing
      }
    } catch { /* informational */ }
    const lock = store.lockOf(ref);
    if (!lock || inGuild !== true || member !== true || store.ban(ref)) return out;
    if (lock.reason === 'ban') return out;
    if (lock.reason === 'kick') {
      const rec = own(getDb().users, key) ? getDb().users[key] : null;
      if (!obj(rec) || rec.kicked) return out;                 // a kick is lifted only by an accepted application
    }
    if (!allows('personal-data-job')) return out;
    readmit(key, ref, source);
    out.readmitted = true;
    return out;
  }
  function readmit(key, ref, source) {
    store.unlock(ref);
    const db = getDb();
    if (restoreCharacters(db, key)) save();
    say('log', `account readmitted (${source})`);
    try { audit(null, 'privacy.lock.readmitted', { type: 'privacy', id: '', name: 'Privacy lock' }, 'A locked account was readmitted after verified membership; its data returned to normal processing.'); } catch { /* informational */ }
    if (officerNow(key)) emit('authorizationChanged', { key, wasOfficer: false, isOfficer: true, authoritative: true, at: now() });
  }

  // ------------------------------------------------------------------ execution of one erasure op
  async function execute(opId) {
    if (running.has(opId)) return running.get(opId);
    const p = (async () => {
      const op = findOp(opId);
      if (!op) return { opId, state: 'done' };
      const done = stepsOf(op);
      const db0 = getDb();
      let j = journal.get(opId);
      if (!j) j = { opId, key: keyForRef(db0, op.ref), trigger: op.trigger, queuedAt: now(), recovered: true };
      if (j.key && !j.names) {                           // capture identity before the first change (durable, journal)
        const info = identityOf(db0, j.key, { isOfficerKey });
        const rec0 = own(db0.users, j.key) ? db0.users[j.key] : null;
        let lockKick = false; try { const l = store.lockOf(op.ref); lockKick = !!(l && (l.kick || l.reason === 'kick')); } catch { /* best effort */ }
        // review F1: a Hotfix 5 kick on the live record (or on the lock) must survive the erasure of that record
        j = { ...j, names: info.names, memberIds: info.memberIds, wasOfficer: info.wasOfficer, wasKicked: !!(obj(rec0) && rec0.kicked) || lockKick, startedAt: now() };
        journal.put(j);
      } else if (!journal.get(opId)) journal.put(j);
      const key = j.key;
      const names = arr(j.names);
      // 1. revoke: every session of the person ends (ledger-backed, idempotent)
      if (!done.has('revoke')) {
        if (key) revokeUserSessions(key, 'privacy erasure');
        store.stepOp(opId, 'revoke'); done.add('revoke');
      }
      // 2. tombstone: durable before any scrubbing; an epoch handed to a rejoined account is rotated
      if (!done.has('tombstone')) {
        let reason = TOMBSTONE_REASON[op.trigger] || 'erasure';
        if (store.ban(op.ref)) reason = 'ban';                          // active Discord ban: enforcement classification
        if (j.wasKicked && reason !== 'ban') reason = 'kick';          // review F1: kick carried forward
        store.putTombstone({ ref: op.ref, reason, kick: j.wasKicked ? true : undefined });
        const t = store.tombstone(op.ref);
        const rec = key && own(getDb().users, key) ? getDb().users[key] : null;
        if (t && rec && rec.privacyEpoch && rec.privacyEpoch === t.epoch) {
          // rotate the epoch that was handed to the rejoined account, also for a banned ref (review F2)
          store.markRejoined(op.ref, { boundary: true });
        }
        store.stepOp(opId, 'tombstone'); done.add('tombstone');
      }
      // 3. scrub-db: memory only, so repeated until `persist` is recorded
      const scrub = () => {
        if (!key) return;
        const db = getDb();
        const fresh = identityOf(db, key, { isOfficerKey });
        const info = { names: [...new Set([...names, ...fresh.names])], memberIds: [...new Set([...arr(j.memberIds), ...fresh.memberIds])], wasOfficer: !!j.wasOfficer || fresh.wasOfficer };
        scrubIdentity(db, key, info, { removeUpload });
        save();
      };
      if (!done.has('persist')) {
        scrub();
        if (!done.has('scrub-db')) { store.stepOp(opId, 'scrub-db'); done.add('scrub-db'); }
      }
      // 4. hooks: other modules (Ticket Center) anonymize their own files; handlers are idempotent
      if (!done.has('hooks')) {
        for (const h of arr(hooks.identityErased)) await h({ key, ref: op.ref, names: [...names], trigger: op.trigger, opId });
        store.stepOp(opId, 'hooks'); done.add('hooks');
      }
      // 5. persist: db.json durably written, then the op ends (tombstone stays; a lock of this ref ends with it)
      if (!done.has('persist')) {
        scrub();      // writes that arrived while hooks awaited (other users keep working) are caught before the durable write
        auditOnce('privacy.erasure.completed', opId, `Personal data erasure completed (trigger: ${op.trigger}).`);
        await saveNow();
        store.stepOp(opId, 'persist'); done.add('persist');
      }
      journal.remove(opId);
      store.finishOp(opId, { dropLock: true });
      say('log', `erasure ${opId} done (trigger=${op.trigger})`);
      return { opId, state: 'done' };
    })();
    running.set(opId, p);
    try { return await p; } finally { running.delete(opId); }
  }
  function startErasure(key, ref, trigger) {
    const pending = store.pendingOps().filter((o) => o.ref === ref);
    const existing = pending[0];
    const opId = existing ? existing.opId : crypto.randomUUID();
    if (!existing) { journal.put({ opId, key, trigger, queuedAt: now() }); store.beginOp({ opId, ref, trigger }); }
    return opId;
  }

  // ------------------------------------------------------------------ public API
  // 'request' (legal erasure, Decision 11: never delayed) and 'reconcile'/'review' run now. 'departure'/'kick' lock
  // (Decision 11 replaces the v1 grace queue). 'ban' runs an erasure now (used by expiry; Discord bans lock first).
  async function requestErasure(accountKey, { trigger, actor } = {}) {
    void actor;   // the acting officer/admin is recorded by the route's audit entry, not here
    if (typeof accountKey !== 'string' || !accountKey || accountKey.length > 64) throw httpError(400, 'A valid account key is required.');
    if (!TRIGGERS.includes(trigger)) throw httpError(400, 'Unknown erasure trigger.');
    if (!storeOk()) {
      if (LOCK_TRIGGERS.has(trigger)) {     // remember the authoritative observation; adopted as a lock once the store is healthy
        const existing = journal.all().find((e) => e.key === accountKey && e.storeMissing);
        if (existing) return { opId: existing.opId, state: 'store-unavailable' };
        const opId = crypto.randomUUID();
        journal.put({ opId, key: accountKey, trigger, queuedAt: now(), storeMissing: true });
        say('warn', `lock ${opId} recorded while the privacy store is unavailable (trigger=${trigger})`);
        return { opId, state: 'store-unavailable' };
      }
      throw httpError(503, 'Privacy state is unavailable; erasure cannot start until it is resolved.', 'privacy_store_unavailable');
    }
    if (LOCK_TRIGGERS.has(trigger)) return lockAccount(accountKey, { reason: trigger });
    const ref = store.ref(accountKey);
    const started = store.pendingOps().find((o) => o.ref === ref && (stepsOf(o).size > 0 || running.has(o.opId)));
    if (started) return { opId: started.opId, state: 'running' };
    return execute(startErasure(accountKey, ref, trigger));
  }

  function stateOf(op) { return running.has(op.opId) || stepsOf(op).size > 0 ? 'running' : 'queued'; }

  async function resumePending() {
    const report = { resumed: 0, adopted: 0, left: 0, failed: 0, orphans: 0, skipped: false };
    if (!storeOk()) { report.skipped = true; say('error', 'resume skipped: privacy store not ok (safe mode)'); return report; }
    for (const e of journal.all().filter((x) => x.storeMissing)) {       // observations made while the store was down
      try {
        const ref = store.ref(e.key);
        if (!store.lockOf(ref)) {
          const at = Number.isFinite(e.queuedAt) && e.queuedAt <= now() ? e.queuedAt : now();
          const { lock } = store.lock({ ref, reason: e.trigger === 'kick' ? 'kick' : 'departure', lockedAt: at, eraseAfter: deadline(at) });
          applyLockEffects(e.key, lock);
          report.adopted++;
        }
      } catch (err) { report.failed++; say('error', `adoption of ${e.opId} failed (${err.code || 'error'})`); continue; }
      journal.remove(e.opId);
    }
    const ops = store.pendingOps();
    const ids = new Set(ops.map((o) => o.opId));
    for (const e of journal.all()) if (!ids.has(e.opId)) { journal.remove(e.opId); report.orphans++; }   // store is authoritative (also drops v1 queue entries)
    for (const op of ops) {
      try { await execute(op.opId); report.resumed++; } catch (e) { report.failed++; say('error', `resume of ${op.opId} failed at a step; will retry (${e.code || 'error'})`); }
    }
    report.left = store.listLocks().length;
    return report;
  }

  // Scheduled: follow-up of committed locks (revocation, hidden data), readmission of kicked people whose application
  // was accepted after the lock, expiry erasure, retry of started erasures. Maintenance gates (ARCHITECTURE-FREEZE-R 3.3).
  async function tick() {
    const report = { executed: 0, readmitted: 0, locked: 0, waiting: 0, failed: 0, skipped: false, paused: [] };
    if (!storeOk()) { report.skipped = true; return report; }
    const db = getDb();
    const eraseOk = allows('erasure-job'), personalOk = allows('personal-data-job');
    if (!eraseOk) report.paused.push('erasure-job');
    if (!personalOk) report.paused.push('personal-data-job');
    // started erasures (any trigger) that stopped at a failed step: retried here, not only at boot (review P3)
    if (eraseOk) for (const op of store.pendingOps()) {
      if (running.has(op.opId)) continue;
      try { await execute(op.opId); report.executed++; } catch (e) { report.failed++; say('error', `erasure ${op.opId} retry failed at a step; will retry (${e.code || 'error'})`); }
    }
    const locks = store.listLocks();
    const refToKey = new Map();
    if (locks.length) for (const k of keysIn(db)) { try { refToKey.set(store.ref(k), k); } catch { /* invalid key shape */ } }
    for (const lock of locks) {
      const key = refToKey.get(lock.ref) || null;
      try {
        if (key) applyLockEffects(key, lock);                           // protective: never paused
        report.locked++;
        if (key && lock.reason === 'kick' && personalOk && maybeReadmitKick(key, lock)) { report.readmitted++; continue; }
        if (now() < lock.eraseAfter) { report.waiting++; continue; }
        if (!eraseOk) continue;
        if (!key) { store.unlock(lock.ref); continue; }                  // nothing of the person is left in the db
        const trigger = EXPIRY_TRIGGER[lock.reason] || 'departure';
        await execute(startErasure(key, lock.ref, trigger));
        report.executed++;
      } catch (e) { report.failed++; say('error', `lock follow-up failed; will retry (${e.code || 'error'})`); }
    }
    return report;
  }

  // Authoritative membership observation from role-refresh.js onChange(key, before, after). Only a transition to
  // inGuild:false locks: role-refresh sets inGuild:false only on Discord 404/10007 and never calls onChange for
  // timeouts, 5xx, 429, no_access or missing records. A transition back to inGuild:true is a readmission signal.
  function observeMembership(key, before, after) {
    if (!after || !before) return null;
    if (after.inGuild === true && before.inGuild !== true) {
      let d = null; try { d = decideLive(String(key)); } catch { d = null; }
      try { liveObservation(String(key), { inGuild: true, member: !!d && d.role !== 'applicant', source: 'role-refresh' }); } catch { /* retried by the next observation */ }
      return null;
    }
    if (after.inGuild !== false || before.inGuild !== true) return null;
    // r8 item 5: the same alternative-access / established-account rule as the membership sweep (one function:
    // membership-reconcile.departureLockable). `before` is the record as it was when Discord still listed the person.
    { let ok = false;
      try { const rec = own(getDb().users, String(key)) ? getDb().users[String(key)] : null; ok = departureLockable(getDb(), String(key), obj(rec) ? { ...rec, inGuild: before.inGuild } : null, typeof hasAlternativeAccess === 'function' ? hasAlternativeAccess : () => false); } catch { ok = false; }
      if (!ok) { say('log', 'departure not locked: alternative access or not an established account'); return null; } }
    return requestErasure(String(key), { trigger: 'departure' }).catch((e) => { say('error', `departure could not be locked (${e.code || e.status || 'error'})`); return null; });
  }

  function cancel(opId) {
    if (!storeOk()) throw httpError(503, 'Privacy state is unavailable.', 'privacy_store_unavailable');
    const op = findOp(opId);
    if (!op) throw httpError(404, 'No pending erasure with that id.');
    if (stepsOf(op).size > 0 || running.has(opId)) throw httpError(409, 'This erasure has already started and cannot be cancelled.');
    store.finishOp(opId); journal.remove(opId);
    return { opId, state: 'cancelled' };
  }

  function list() {
    const sm = safeMode();
    const db = getDb();
    const items = [];
    if (!sm) {
      for (const op of store.pendingOps()) {
        const j = journal.get(op.opId) || {};
        const key = j.key || keyForRef(db, op.ref);
        const rec = key && own(db.users, key) ? db.users[key] : null;
        items.push({ kind: 'erasure', opId: op.opId, trigger: op.trigger, state: stateOf(op), steps: [...stepsOf(op)], accountKey: key, name: rec && typeof rec.name === 'string' ? rec.name : null, queuedAt: Number.isFinite(j.queuedAt) ? new Date(j.queuedAt).toISOString() : null, dueAt: null });
      }
      for (const l of store.listLocks()) {
        const key = keyForRef(db, l.ref);
        const rec = key && own(db.users, key) ? db.users[key] : null;
        items.push({ kind: 'lock', opId: null, trigger: l.reason, state: 'locked', steps: [], accountKey: key, name: rec && typeof rec.name === 'string' ? rec.name : null, queuedAt: new Date(l.lockedAt).toISOString(), dueAt: new Date(l.eraseAfter).toISOString() });
      }
    }
    for (const e of journal.all().filter((x) => x.storeMissing)) items.push({ kind: 'lock', opId: e.opId, trigger: e.trigger, state: 'store-unavailable', steps: [], accountKey: e.key, name: null, queuedAt: new Date(e.queuedAt).toISOString(), dueAt: null });
    let tombstones = null, bans = null, dueForReview = null, locks = null;
    if (!sm) { try { tombstones = store.listTombstones().length; bans = store.listBans().length; dueForReview = store.dueForReview(now()).length; locks = store.listLocks().length; } catch { /* counts are informational */ } }
    return {
      safeMode: sm, policy: { memberDataDays: memberDataDays(retention), automaticErasure: 'retention', legacyGraceVariable: 'ignored' },
      queue: items, counts: { tombstones, bans, dueForReview, locks },
    };
  }

  // Data-subject access export of one person (officer route). Not available in safe mode.
  function exportPerson(key) {
    if (safeMode()) throw httpError(503, 'Privacy state is unavailable; personal data is not served.', 'privacy_safe_mode');
    if (typeof key !== 'string' || !key || key.length > 64) throw httpError(400, 'A valid account key is required.');
    const out = collectPerson(getDb(), key, { now });
    const p = peekKey(key);
    if (p.lock) out.accountStatus = { state: p.lock.reason === 'ban' ? 'banned' : 'locked', lockedAt: new Date(p.lock.lockedAt).toISOString(), eraseAfter: new Date(p.lock.eraseAfter).toISOString() };
    return out;
  }

  // Scrub records of tombstoned identities whose epoch differs (startup, /api/import candidate). Synchronous.
  // Locked persons keep their data but the lock effects are applied to the restored copy at once.
  // opts.currentAccounts: keys the authoritative (ledger) state holds as current accounts - kept as a minimal stub.
  // opts.liveUsers: the live db.users at import time - a rejoined person's current record replaces the old one.
  function reconcile(db, { currentAccounts = null, liveUsers = null } = {}) {
    const report = { ok: true, checked: 0, scrubbed: 0, kept: 0, stubs: 0, locked: 0, details: { removed: 0, anonymized: 0 } };
    if (!storeOk()) return { ...report, ok: false, skipped: true };
    let tombs, locks;
    try { tombs = new Map(store.listTombstones().map((t) => [t.ref, t])); locks = new Map(store.listLocks().map((l) => [l.ref, l])); } catch { return { ...report, ok: false, skipped: true }; }
    if (!tombs.size && !locks.size) return report;
    const current = currentAccounts ? new Set(currentAccounts) : new Set();
    for (const key of keysIn(db)) {
      let ref; try { ref = store.ref(key); } catch { continue; }
      if (locks.has(ref)) { if (hideCharacters(db, key)) report.locked++; }
      const t = tombs.get(ref);
      if (!t) continue;
      report.checked++;
      const rec = own(db.users, key) ? db.users[key] : null;
      let banned = false; try { banned = !!store.ban(ref); } catch { banned = false; }
      if (!banned && obj(rec) && rec.privacyEpoch && rec.privacyEpoch === t.epoch) { report.kept++; continue; }   // legitimate rejoin snapshot
      if (banned && obj(rec) && rec.privacyEpoch && rec.privacyEpoch === t.epoch && locks.has(ref)) { report.kept++; continue; }   // current locked data of a banned rejoiner: kept locked until expiry
      const r = scrubIdentity(db, key, identityOf(db, key, { isOfficerKey }), {});        // no file deletion on candidates
      report.scrubbed++; report.details.removed += r.removed; report.details.anonymized += r.anonymized;
      if (banned) continue;                                                                // a banned person has no current account
      const live = obj(liveUsers) && own(liveUsers, key) ? liveUsers[key] : null;
      if (obj(live) && live.privacyEpoch === t.epoch) { db.users[key] = clone(live); report.stubs++; }
      else if (current.has(key)) {
        const stub = { id: key, name: 'Restored account', privacyEpoch: t.epoch };
        if (obj(rec)) for (const f of POLICY_FIELDS) if (rec[f] !== undefined) stub[f] = clone(rec[f]);
        db.users = db.users || Object.create(null); db.users[key] = stub; report.stubs++;
      }
    }
    if (report.scrubbed) say('log', `reconcile: ${report.scrubbed} erased identities scrubbed from restored data`);
    return report;
  }

  // ---- sign-in integration (OAuth callback)
  // Before any write for this account. live = { inGuild, role } from the live Discord sign-in (authoritative).
  function loginGate(key, live = null) {
    if (!storeOk()) return { refuse: 'Sign-in is temporarily unavailable. Please try again later.' };
    const ref = store.ref(String(key));
    if (store.pendingOps().some((o) => o.ref === ref && (stepsOf(o).size > 0 || running.has(o.opId)))) return { refuse: 'Your account data is being removed right now. Please try again in a few minutes.' };
    if (store.ban(ref)) return { refuse: 'This Discord account cannot sign in here.' };   // defensive; the Ban Ledger check refuses first
    const member = !!(live && live.inGuild === true && live.role && live.role !== 'applicant');
    if (live) liveObservation(String(key), { inGuild: live.inGuild === true, member, source: 'sign-in' });
    const lock = store.lockOf(ref);
    if (lock) {
      if (lock.reason === 'ban') return { refuse: 'This Discord account cannot sign in here.' };
      if (lock.reason === 'review' || lock.review === true) return { refuse: 'Your account is being checked after a data restore. Please try again later or contact an officer.' };
      // still locked: a new session is possible only as an applicant (application page), see sessionAllowed()
      return { locked: true, kicked: lock.reason === 'kick' || lock.kick === true };
    }
    // r8 item 6: live.emergencyAdmin (env allowlist, decided by admin-auth) is not refused for a pending reconciliation
    // alone - the restored data stays restricted (isRestoreRestricted/hiddenOwner), only the administrator gets in.
    try { const p = store.peek(ref); if (restrictedItem(p.reconcile) && !(live && live.emergencyAdmin === true)) return { refuse: 'Your account is being checked after a data restore. Please try again later or contact an officer.' }; } catch { return { refuse: 'Sign-in is temporarily unavailable. Please try again later.' }; }
    const t = store.tombstone(ref);
    if (!t) return {};
    const db = getDb();
    const rec = own(db.users, key) ? db.users[key] : null;
    if (obj(rec) && rec.privacyEpoch === t.epoch) return {};
    if (keysIn(db).has(key)) scrubIdentity(db, key, identityOf(db, key, { isOfficerKey }), { removeUpload });
    return { tombstoned: true, kicked: t.reason === 'kick' || t.reason === 'ban' || t.kick === true };   // 'removed' (lifted ban): new profile after verified readmission
  }
  // After the account record was written: a tombstoned identity that signs in again is a legitimate rejoin - new
  // epoch; only fresh sign-in fields are kept. Data restored later without this epoch is scrubbed by reconcile().
  function admitAccount(key, { kicked = false } = {}) {
    if (!storeOk()) return null;
    const ref = store.ref(String(key));
    const t = store.tombstone(ref);
    if (!t) return null;
    const db = getDb();
    const rec = own(db.users, key) ? db.users[key] : null;
    if (!obj(rec) || rec.privacyEpoch === t.epoch) return null;
    let epoch;
    try { epoch = store.markRejoined(ref); } catch (e) { if (e && e.status === 409) return null; throw e; }   // banned: no rejoin
    const next = {};
    for (const f of FRESH_ACCOUNT_FIELDS) if (rec[f] !== undefined) next[f] = rec[f];
    next.privacyEpoch = epoch;
    if (kicked) { next.kicked = true; next.kickedAt = new Date(t.createdAt).toISOString(); next.role = 'applicant'; next.applicant = true; }
    db.users[key] = next;
    save();
    return epoch;
  }

  function isErasing(key) {
    if (!storeOk()) return false;
    const ref = store.ref(String(key));
    return store.pendingOps().some((o) => o.ref === ref && (stepsOf(o).size > 0 || running.has(o.opId)));
  }

  return {
    requestErasure, resumePending, reconcile, tick, observeMembership, cancel, list, exportPerson, safeMode, loginGate, admitAccount, isErasing,
    accessState, eligibility, sessionAllowed, lockAccount, applyDiscordBan, applyDiscordUnban, liveObservation, keyForRef: (ref) => keyForRef(getDb(), ref),
    refOf: (key) => store.ref(String(key)), hasTombstone: (key) => !!store.tombstone(store.ref(String(key))),
    bannedRefs: () => store.listBans().map((b) => b.ref), isBannedRef: (ref) => !!store.ban(ref),
    memberDataDays: () => memberDataDays(retention), hideCharacters, restoreCharacters, isRestoreRestricted, lockReason, lockReasons,
  };
}

module.exports = { createPrivacyLifecycle, unavailableStore, scrubIdentity, identityOf, collectPerson, keysIn, memberDataDays, LABEL, STEPS, TRIGGERS, MEMBER_DATA };
