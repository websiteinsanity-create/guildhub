'use strict';
// Lifecycle v2 (ARCHITECTURE-FREEZE-R 3.4): access/eligibility API for S3/S4, session refusal at commit, maintenance
// gates (3.3), authorizationChanged, expiry classification, legal erasure of a locked person, export notices.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { P, Q, O, DAY, leftovers, harness } = require('./helpers/privacy-fixture');

test('accessState / eligibility for every lifecycle state (S3/S4 API)', async () => {
  const h = harness();
  assert.equal(h.lc.accessState(P), 'active'); assert.equal(h.lc.eligibility(P), 'eligible');
  assert.equal(h.lc.accessState('Demo Name'), 'active', 'passcode/demo keys have no Discord lifecycle');
  assert.equal(h.lc.eligibility('300000000000000099'), 'ineligible', 'no profile for an unknown id');
  h.state.db.users[Q].inGuild = false;
  assert.equal(h.lc.eligibility(Q), 'ineligible', 'not a member (applicant)');
  h.lc.lockAccount(P, { reason: 'departure' });
  assert.equal(h.lc.accessState(P), 'locked'); assert.equal(h.lc.eligibility(P), 'ineligible');
  h.lc.applyDiscordBan(O);
  assert.equal(h.lc.accessState(O), 'banned'); assert.equal(h.lc.eligibility(O), 'ineligible');
  await h.lc.requestErasure(Q, { trigger: 'request' });
  assert.equal(h.lc.accessState(Q), 'erased'); assert.equal(h.lc.eligibility(Q), 'ineligible');
  h.store.__setStatus(false);
  assert.equal(h.lc.accessState(P), 'unknown'); assert.equal(h.lc.eligibility(P), 'unknown', 'unknown => S4 defers');
});

test('sessions: every session issued up to the lock commit is refused; after a kick only an applicant session may exist; ban/review refuse all', async () => {
  const h = harness();
  const before = h.now() - 1;
  h.state.db.users[P].kicked = true;
  h.lc.lockAccount(P, { reason: 'kick' });
  assert.equal(h.lc.sessionAllowed(P, before), false, 'old session refused at commit');
  assert.equal(h.lc.sessionAllowed(P, h.now() + 1), true, 'new applicant session (re-application path, Hotfix 5)');
  h.state.db.users[Q].inGuild = true;
  h.lc.lockAccount(Q, { reason: 'review' });
  assert.equal(h.lc.sessionAllowed(Q, h.now() + 1), false, 'review lock: no session');
  h.lc.applyDiscordBan(O);
  assert.equal(h.lc.sessionAllowed(O, h.now() + 1), false);
  assert.equal(h.lc.sessionAllowed('300000000000000098', before), true, 'unrelated account unaffected');
});

test('departure lock: a live sign-in that proves membership readmits; without membership only an applicant session is possible', () => {
  const h = harness();
  h.state.db.users[P].inGuild = false;
  h.lc.lockAccount(P, { reason: 'departure' });
  const g1 = h.lc.loginGate(P, { inGuild: false, role: 'applicant' });
  assert.deepEqual(g1, { locked: true, kicked: false });
  assert.equal(h.lc.accessState(P), 'locked');
  const g2 = h.lc.loginGate(P, { inGuild: true, role: 'member' });
  assert.equal(g2.refuse, undefined);
  assert.equal(h.lc.accessState(P), 'active', 'verified readmission at sign-in');
  assert.ok(h.state.db.members.find((m) => m.id === 10).active);
});

test('maintenance gates: erasure-job paused -> no expiry erasure; personal-data-job paused -> no readmission; protective steps still run', async () => {
  const allowed = new Set(['personal-data-job', 'discord-notify']);
  const h = harness({ maintenance: { allows: (k) => allowed.has(k) } });
  h.lc.lockAccount(P, { reason: 'departure' });
  h.advance(15 * DAY);
  let rep = await h.lc.tick();
  assert.deepEqual(rep.paused, ['erasure-job']);
  assert.ok(h.state.db.users[P], 'no erasure while erasure-job is paused');
  assert.equal(h.store.lockOf(h.store.ref(P)).eraseAfter, h.now() - DAY, 'deadline unchanged (preserved)');
  allowed.delete('personal-data-job');
  h.state.db.users[Q].kicked = true;
  h.lc.lockAccount(Q, { reason: 'kick' });
  Object.assign(h.state.db.users[Q], { kicked: false, accepted: true, acceptedAt: new Date(h.now() + 1000).toISOString() });
  h.advance(2000);
  rep = await h.lc.tick();
  assert.equal(rep.readmitted, 0, 'no readmission while personal-data-job is paused');
  assert.equal(h.lc.liveObservation(Q, { inGuild: true, member: true }).readmitted, false);
  assert.ok(h.store.lockOf(h.store.ref(Q)).revokedAt !== null, 'revocation (protective) is never paused');
  allowed.add('erasure-job'); allowed.add('personal-data-job');
  rep = await h.lc.tick();
  assert.equal(rep.executed, 1); assert.equal(rep.readmitted, 1);
  assert.ok(!h.state.db.users[P]);
});

test('authorizationChanged: emitted once on an officer lock (loss) and on readmission (regain), never for members', () => {
  const h = harness();
  h.lc.lockAccount(O, { reason: 'departure' });
  h.lc.lockAccount(Q, { reason: 'departure' });
  assert.deepEqual(h.state.authChanges.map((x) => [x.key, x.wasOfficer, x.isOfficer, x.authoritative]), [[O, true, false, true]]);
  h.lc.lockAccount(O, { reason: 'departure' });
  assert.equal(h.state.authChanges.length, 1, 'repeated lock: no second event');
  h.lc.liveObservation(O, { inGuild: true, member: true });
  assert.deepEqual(h.state.authChanges.at(-1), { key: O, wasOfficer: false, isOfficer: true, authoritative: true, at: h.now() });
});

test('expiry classification: kick carries the kick flag; an unbanned lock erases as "removed"; a legal request on a locked person runs now', async () => {
  const h = harness();
  h.state.db.users[P].kicked = true;
  h.lc.lockAccount(P, { reason: 'kick' });
  h.lc.applyDiscordBan(Q); h.lc.applyDiscordUnban(Q);
  assert.equal(h.store.lockOf(h.store.ref(Q)).reason, 'unbanned');
  assert.equal(h.lc.accessState(Q), 'locked');
  h.advance(14 * DAY + 1);
  await h.lc.tick();
  const tp = h.store.tombstone(h.store.ref(P)), tq = h.store.tombstone(h.store.ref(Q));
  assert.equal(tp.reason, 'kick'); assert.equal(tp.kick, true);
  assert.equal(tq.reason, 'removed', 'no ban classification after an unban');
  assert.equal(h.lc.loginGate(Q).kicked, false, 'new profile possible after verified readmission');
  assert.equal(h.lc.loginGate(P).kicked, true, 'kick carried forward');
  const h2 = harness();
  h2.lc.applyDiscordBan(P);
  const r = await h2.lc.requestErasure(P, { trigger: 'request' });
  assert.equal(r.state, 'done');
  assert.deepEqual(leftovers(h2.state.db), []);
  assert.equal(h2.store.lockOf(h2.store.ref(P)), null, 'lock ends with the erasure');
  assert.ok(h2.store.ban(h2.store.ref(P)), 'active ban enforcement kept');
});

test('restored data of a locked person (import/startup reconcile) is hidden again at once', () => {
  const h = harness();
  h.lc.lockAccount(P, { reason: 'departure' });
  const restored = JSON.parse(JSON.stringify(h.state.db));
  for (const m of restored.members) if (m.owner === P) { m.active = true; delete m.privacyLocked; }
  const rep = h.lc.reconcile(restored);
  assert.equal(rep.locked, 1);
  assert.ok(restored.members.filter((m) => m.owner === P && m.privacyLocked).length >= 1);
  assert.ok(restored.members.filter((m) => m.owner === P).every((m) => !m.active));
});

test('data-subject access export includes directed notices addressed to the person (cross-audit F3 note), not other recipients', () => {
  const h = harness();
  h.state.db.notices.push({ id: 85, title: 'For you two', active: true, recipients: [P, Q], at: '2026-11-19T00:00:00.000Z' });
  h.state.db.notices.push({ id: 86, title: 'Only Bob', active: true, recipients: [Q] });
  const x = h.lc.exportPerson(P);
  assert.deepEqual(x.directedNotices, [{ noticeId: 85, title: 'For you two', createdAt: '2026-11-19T00:00:00.000Z', active: true }]);
  assert.ok(!JSON.stringify(x.directedNotices).includes(Q), 'other recipients are not disclosed');
  h.lc.lockAccount(P, { reason: 'departure' });
  assert.equal(h.lc.exportPerson(P).accountStatus.state, 'locked');
});

test('review F1 on the v2 path: earlier erasure + rejoin, then a kick lock that EXPIRES still carries the kick forward', async () => {
  const h = harness();
  await h.lc.requestErasure(P, { trigger: 'request' });
  assert.ok(h.lc.loginGate(P).tombstoned);
  h.state.db.users[P] = { id: P, name: 'Zephyrine Quill', role: 'member', inGuild: true, accepted: true, discordRoles: ['1'] };
  h.lc.admitAccount(P, {});
  Object.assign(h.state.db.users[P], { kicked: true, kickedAt: new Date(h.now()).toISOString() });
  h.lc.lockAccount(P, { reason: 'kick' });
  h.advance(14 * DAY + 1);
  await h.lc.tick();
  assert.ok(!h.state.db.users[P], 'erased at expiry');
  const t = h.store.tombstone(h.store.ref(P));
  assert.equal(t.reason, 'kick'); assert.equal(t.kick, true);
  assert.equal(h.lc.loginGate(P).kicked, true);
});
