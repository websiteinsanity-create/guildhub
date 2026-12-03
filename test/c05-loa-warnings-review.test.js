'use strict';
// C05 (owner decisions 2026-11-28: "LOA sensitive-data Option A", "Automated compliance Option C", "Automatic loot
// eligibility clarification Option A", "Historical warning/LOA retention Option A"):
//  - LOA: dates required, reason optional on every path; a leave without reason follows the normal approval workflow;
//    an inadvertently sensitive reason can be restricted (hidden from officers) and removed reason-only - dates, status and
//    attendance unchanged, the text never reaches audit, DMs or another member; administrators release/review it;
//  - warnings: expired/removed/corrected warnings do not count; an approved (past) LOA and corrections withdraw automatic
//    warnings even while the rules are paused; a member can request a human review, officers keep or remove;
//  - sanctions: no automatic exclusion; officers get the review evidence before a kick and the decision basis is recorded.
// Fictional people and IDs, fake Discord, no network.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startGuild } = require('./hf2-helpers');

const GUILD = '111111111111111111', ROLE = '900000000000000001';
const U = { ADM: '450000000000000001', OFF: '450000000000000002', MEM: '450000000000000003', PEER: '450000000000000004', NOSHOW: '450000000000000005' };
const SECRET_REASON = 'Zq-synthetic-medical-marker-77';   // stands for an inadvertently sensitive reason (fictional)
let G; const C = {};
const day = (n) => new Date(Date.now() + n * 864e5).toISOString().slice(0, 10);
const ok = async (method, p, cookie, body) => { const r = await G.api(method, p, { cookie, body }); assert.equal(r.status, 200, `${method} ${p} -> ${r.status} ${r.text}`); return r.json; };
const state = (cookie) => ok('GET', '/api/state', cookie);

before(async () => {
  const joinedAt = new Date(Date.now() - 365 * 864e5).toISOString();
  G = await startGuild({ seed: { nextId: 100, users: {}, members: [
      { id: 10, owner: U.MEM, name: 'Mave', role: 'DPS', rank: 'Member', active: true, joinedAt, builds: [] },
      { id: 11, owner: U.PEER, name: 'Pera', role: 'Tank', rank: 'Member', active: true, joinedAt, builds: [] },
      { id: 12, owner: U.NOSHOW, name: 'Nolo', role: 'Healer', rank: 'Member', active: true, joinedAt, builds: [] }],
    events: [], points: [], leaves: [], applications: [], settings: { officerUserIds: [], branding: {} } },
    secret: 'c05-secret-not-real', guild: GUILD,
    env: { DISCORD_OFFICER_ROLE_IDS: ROLE, DISCORD_ADMIN_USER_IDS: U.ADM, DISCORD_OFFICER_USER_IDS: U.ADM } });
  C.ADM = await G.login(U.ADM, []); C.OFF = await G.login(U.OFF, [ROLE]);
  C.MEM = await G.login(U.MEM, []); C.PEER = await G.login(U.PEER, []); C.NOSHOW = await G.login(U.NOSHOW, []);
});
after(async () => { if (G) await G.close(); });

test('C05 LOA: dates required, reason optional on member and leadership paths; no reason follows the normal approval', async () => {
  assert.equal((await G.api('POST', '/api/leaves', { cookie: C.MEM, body: { to: day(5) } })).status, 400, 'first day required');
  assert.equal((await G.api('POST', '/api/leaves', { cookie: C.MEM, body: { from: day(3) } })).status, 400, 'last day required');
  const l = await ok('POST', '/api/leaves', C.MEM, { from: day(3), to: day(5) });
  assert.equal(l.reason, ''); assert.equal(l.status, 'pending');
  const a = await ok('PUT', `/api/leaves/${l.id}`, C.OFF, { status: 'approved' });
  assert.equal(a.status, 'approved', 'approved without any reason');
  const lead = await ok('POST', '/api/leaves', C.OFF, { ownerKey: U.PEER, from: day(-2), to: day(-1) });
  assert.equal(lead.status, 'approved'); assert.equal(lead.reason, '');
  assert.ok((await ok('POST', '/api/leaves', C.MEM, { from: day(20), to: day(21), reason: 'x'.repeat(500) })).reason.length <= 200, 'reason stays bounded');
});

test('C05 LOA: a sensitive reason is restricted from officers at once, then removed reason-only; dates, status and attendance unchanged', async () => {
  const l = await ok('POST', '/api/leaves', C.MEM, { from: day(8), to: day(10), reason: SECRET_REASON });
  await ok('PUT', `/api/leaves/${l.id}`, C.OFF, { status: 'approved' });
  const statsBefore = await ok('GET', '/api/attendance-stats', C.OFF);
  assert.equal((await G.api('POST', `/api/leaves/${l.id}/reason/restrict`, { cookie: C.PEER, body: {} })).status, 404, 'another member cannot even see it');
  await ok('POST', `/api/leaves/${l.id}/reason/restrict`, C.MEM, {});
  const offView = (await state(C.OFF)).leaves.find((x) => x.id === l.id);
  assert.equal(offView.reason, '', 'officers no longer receive the text');
  assert.equal(offView.reasonRestricted, true);
  assert.equal((await state(C.MEM)).leaves.find((x) => x.id === l.id).reason, SECRET_REASON, 'the person still sees what they wrote');
  // administrators review restricted reasons; officers cannot use the admin review
  assert.equal((await G.api('GET', '/api/admin/leave-reason-reviews', { cookie: C.OFF })).status, 403);
  assert.ok((await ok('GET', '/api/admin/leave-reason-reviews', C.ADM)).some((x) => x.id === l.id && x.reason === SECRET_REASON));
  // removal by leadership without reading it
  const r = await ok('DELETE', `/api/leaves/${l.id}/reason`, C.OFF);
  assert.equal(r.reasonRemoved.by, 'leadership');
  const after = (await state(C.MEM)).leaves.find((x) => x.id === l.id);
  assert.deepEqual([after.from, after.to, after.status, after.reason, after.reasonRestricted], [l.from, l.to, 'approved', '', undefined], 'only the text is gone');
  assert.deepEqual(await ok('GET', '/api/attendance-stats', C.OFF), statsBefore, 'attendance results unchanged');
  assert.equal((await ok('GET', '/api/admin/leave-reason-reviews', C.ADM)).some((x) => x.id === l.id), false);
  // nowhere else: audit log, Discord messages, the leadership's state
  const audit = await G.api('GET', '/api/admin/audit', { cookie: C.ADM });
  assert.equal(audit.status, 200, audit.text);
  assert.doesNotMatch(audit.text, new RegExp(SECRET_REASON));
  assert.doesNotMatch(JSON.stringify(G.fake.state.dms || []), new RegExp(SECRET_REASON));
  assert.doesNotMatch(JSON.stringify(await state(C.OFF)), new RegExp(SECRET_REASON));
  // owner removal and admin release
  const l2 = await ok('POST', '/api/leaves', C.MEM, { from: day(30), to: day(31), reason: 'Family trip' });
  await ok('POST', `/api/leaves/${l2.id}/reason/restrict`, C.OFF, {});
  assert.equal((await G.api('POST', `/api/leaves/${l2.id}/reason/release`, { cookie: C.OFF, body: {} })).status, 403, 'release is administrators only');
  await ok('POST', `/api/leaves/${l2.id}/reason/release`, C.ADM, {});
  assert.equal((await state(C.OFF)).leaves.find((x) => x.id === l2.id).reason, 'Family trip', 'not sensitive: visible again');
  assert.equal((await ok('DELETE', `/api/leaves/${l2.id}/reason`, C.MEM)).reasonRemoved.by, 'owner');
  assert.equal((await G.api('DELETE', `/api/leaves/${l2.id}/reason`, { cookie: C.MEM })).status, 409, 'nothing left to remove');
});

async function pastNoShow(daysAgo, memberId) {
  const ev = await ok('POST', '/api/events', C.OFF, { type: 'Archboss', title: 'Synthetic boss ' + daysAgo, start: new Date(Date.now() - daysAgo * 864e5).toISOString(), mandatory: true });
  await ok('POST', `/api/events/${ev.id}/rsvp`, C.OFF, { memberId, status: 'yes' });
  await ok('POST', `/api/events/${ev.id}/attendance`, C.OFF, { memberIds: [] });
  return ev;
}

test('C05 warnings: an approved leave covering the no-shows withdraws the automatic warning even while the rules are paused; ended warnings never count', async () => {
  for (const d of [5, 4, 3]) await pastNoShow(d, 12);
  const run = await ok('POST', '/api/admin/compliance/run', C.OFF, {});
  assert.ok(run.issued >= 1, 'an automatic no-show warning was issued');
  assert.equal((await state(C.NOSHOW)).warnings.filter((x) => x.status === 'active').length, 1);
  await ok('POST', '/api/admin/compliance/pause', C.OFF, { hours: 5 });
  await ok('POST', '/api/leaves', C.OFF, { ownerKey: U.NOSHOW, from: day(-6), to: day(-2) });   // leadership enters the approved past leave
  const w = (await state(C.NOSHOW)).warnings;
  assert.equal(w.filter((x) => x.status === 'active').length, 0, 'withdrawn automatically');
  assert.match(w[0].note, /no longer counts for loot eligibility/);
  let ev = await ok('GET', `/api/admin/kick-review/${U.NOSHOW}`, C.OFF);
  assert.equal(ev.warnings.counting.length, 0);
  assert.equal(ev.warnings.corrected, 1, 'the correction stays in the history, distinguishable');
  assert.equal(ev.warnings.disqualified, false);
  await ok('POST', '/api/admin/compliance/resume', C.OFF, {});
  // an active-status warning past its expiry does not count even before the timer records it
  await G.editDb((d) => { d.warnings.push({ id: 900, ownerKey: U.PEER, name: 'Pera', kind: 'manual', reason: 'Synthetic old warning', auto: false, by: 'x', at: new Date(Date.now() - 90 * 864e5).toISOString(), status: 'active', expiresAt: new Date(Date.now() - 864e5).toISOString() }); });
  ev = await ok('GET', `/api/admin/kick-review/${U.PEER}`, C.OFF);
  assert.deepEqual([ev.warnings.counting.length, ev.warnings.ended.length, ev.warnings.ended[0].status], [0, 1, 'expired']);
});

test('C05 warnings: a member requests a human review of their own counting warning; officers keep or remove it', async () => {
  const w1 = await ok('POST', '/api/warnings', C.OFF, { ownerKey: U.MEM, reason: 'Synthetic manual warning one' });
  const w2 = await ok('POST', '/api/warnings', C.OFF, { ownerKey: U.MEM, reason: 'Synthetic manual warning two' });
  assert.equal((await G.api('POST', `/api/warnings/${w1.id}/review-request`, { cookie: C.PEER, body: {} })).status, 404, 'only the affected person');
  const r = await ok('POST', `/api/warnings/${w1.id}/review-request`, C.MEM, {});
  assert.ok(r.reviewRequestedAt);
  assert.equal((await G.api('POST', `/api/warnings/${w1.id}/review-request`, { cookie: C.MEM, body: {} })).status, 409, 'once per review');
  assert.equal((await G.api('PUT', `/api/warnings/${w1.id}/review`, { cookie: C.MEM, body: { decision: 'upheld' } })).status, 403, 'members do not decide');
  assert.equal((await G.api('PUT', `/api/warnings/${w1.id}/review`, { cookie: C.OFF, body: { decision: 'maybe' } })).status, 400);
  const kept = await ok('PUT', `/api/warnings/${w1.id}/review`, C.OFF, { decision: 'upheld' });
  assert.deepEqual([kept.reviewDecision, kept.status], ['upheld', 'active']);
  await ok('POST', `/api/warnings/${w2.id}/review-request`, C.MEM, {});
  const removed = await ok('PUT', `/api/warnings/${w2.id}`, C.OFF, { note: 'Corrected after review' });
  assert.deepEqual([removed.status, removed.reviewDecision], ['removed', 'removed'], 'removal answers the review; it stops counting at once');
  assert.equal((await ok('GET', `/api/admin/kick-review/${U.MEM}`, C.OFF)).warnings.counting.length, 1);
});

test('C05 sanctions: nothing excludes automatically; the kick review shows the evidence and the decision basis is recorded', async () => {
  for (const d of [9, 8, 7, 6]) await pastNoShow(d, 11);
  for (let i = 0; i < 3; i++) await ok('POST', '/api/warnings', C.OFF, { ownerKey: U.PEER, reason: 'Synthetic warning ' + i });
  await ok('POST', '/api/admin/compliance/run', C.OFF, {});
  const s = await state(C.PEER);
  assert.ok(s.warnings.filter((w) => w.status === 'active').length >= 3, 'over the loot threshold');
  assert.ok(s.members.some((m) => m.owner === U.PEER && m.active), 'still an active member: no automatic exclusion');
  assert.equal((await G.api('GET', `/api/admin/kick-review/${U.PEER}`, { cookie: C.MEM })).status, 403, 'members never see the review');
  const ev = await ok('GET', `/api/admin/kick-review/${U.PEER}`, C.OFF);
  assert.equal(ev.warnings.disqualified, true);
  assert.ok(ev.attendance && ev.attendance.counted >= 4 && Number.isInteger(ev.attendance.notYetFinal));
  assert.ok(Array.isArray(ev.leaves) && ev.leaves.every((l) => Object.keys(l).sort().join() === 'from,status,to'), 'leave dates/status only, never reasons');
  assert.deepEqual(ev.bases, ['conduct', 'attendance', 'rules', 'security', 'other']);
  assert.equal((await G.api('POST', '/api/admin/kick', { cookie: C.OFF, body: { ownerKey: U.PEER, basis: 'whim', reviewed: true } })).status, 400, 'basis is validated');
  await ok('POST', '/api/admin/kick', C.OFF, { ownerKey: U.PEER, basis: 'attendance', reviewed: true });
  const users = (await ok('GET', '/api/export', C.ADM)).users || {};
  assert.deepEqual(users[U.PEER] && users[U.PEER].kickDecision, { reviewed: true, basis: 'attendance' });
});

test('C05 erasure: the officer name on a warning review is anonymized like every other officer attribution', () => {
  const { scrubIdentity, identityOf, LABEL } = require('../privacy-lifecycle');
  const db = { users: { [U.OFF]: { id: U.OFF, name: 'Officer Ode', role: 'officer' } }, members: [], leaves: [], explanations: [],
    warnings: [{ id: 1, ownerKey: U.MEM, name: 'Mave', reason: 'x', status: 'active', reviewRequestedAt: 'a', reviewedAt: 'b', reviewedBy: 'Officer Ode', reviewDecision: 'upheld' }] };
  scrubIdentity(db, U.OFF, identityOf(db, U.OFF, { isOfficerKey: () => true }), {});
  assert.equal(db.warnings[0].reviewedBy, LABEL.officer);
  assert.doesNotMatch(JSON.stringify(db), /Officer Ode/);
});
