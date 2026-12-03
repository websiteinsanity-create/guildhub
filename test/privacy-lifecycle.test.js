'use strict';
// A1 privacy lifecycle: scrub rules, step/crash model, idempotence, reconcile, rejoin epochs, policy, exports.
// Uses the test-only privacy-store stub (test/helpers/privacy-store-stub.js) with exactly the frozen 4.1 API.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { P, Q, O, P_NAMES, T0, DAY, fixtureDb, leftovers, harness } = require('./helpers/privacy-fixture');
const { policyFromEnv, LABEL, STEPS } = require('../privacy-lifecycle');

const HOUR = 3600e3;

test('manual erasure removes every trace of the person; nothing about them is left anywhere in the db JSON', async () => {
  const h = harness();
  const r = await h.lc.requestErasure(P, { trigger: 'request', actor: { key: O } });
  assert.equal(r.state, 'done');
  assert.deepEqual(leftovers(h.state.db), [], 'no key, name, character name or personal text survives');
  assert.deepEqual(leftovers(JSON.parse(h.state.disk)), [], 'and the durable copy is clean too');
  // sessions revoked, tombstone present, op finished
  assert.deepEqual(h.state.revoked, [[P, 'privacy erasure']]);
  const t = h.store.tombstone(h.store.ref(P));
  assert.equal(t.reason, 'erasure');
  assert.deepEqual(h.store.pendingOps(), []);
  // bystanders untouched
  const db = h.state.db;
  assert.ok(db.users[Q] && db.users[O]);
  assert.deepEqual(db.members.map((m) => m.id).sort(), [20, 30]);
  assert.deepEqual(db.events[0].rsvps, { 20: 'no' });
  assert.deepEqual(db.events[0].attended, [20]);
  assert.deepEqual(db.events[0].parties[0].members, [20]);
  assert.equal(db.events[0].parties[0].leader, null);
  assert.deepEqual(Object.keys(db.events[0].voiceTracking.seen), [Q]);
  assert.deepEqual(db.events[0].voiceTracking.sessionSeen, [20]);
  assert.deepEqual(db.events[0].loaOverride, [Q]);
  assert.deepEqual(db.events[0].attendanceUndo.attended, []);
  assert.deepEqual(db.events[0].reminderLog[0].failed, []);
  assert.equal(db.events[0].createdBy, '', 'shared event stays, creator reference removed');
  assert.deepEqual(db.presets[0].parties[0].members, [20]);
  assert.deepEqual(Object.keys(db.playerTags), [Q]);
  assert.deepEqual(Object.keys(db.noticeAcks[84]), [Q]);
  assert.deepEqual(db.settings.coachUserIds, []);
  assert.deepEqual(db.settings.shotcaller, { candidateUserIds: [O], defaultCallerId: '' });
  assert.deepEqual(db.settings.officerUserIds, [O]);
  assert.deepEqual(db.settings.allianceAccess.officerUserIds, [O]);
  // uploads only P owned are deleted
  assert.deepEqual(h.state.removedUploads.sort(), ['gearfolder-cccccccccccc.png', 'gearshot-aaaaaaaaaaaa.png', 'gearthumb-bbbbbbbbbbbb.png']);
});

test('loot history is anonymized, not deleted (L5); personal points are removed', async () => {
  const h = harness();
  await h.lc.requestErasure(P, { trigger: 'request' });
  const loot = h.state.db.loot;
  assert.equal(loot.length, 2, 'both loot rows still exist');
  const mine = loot.find((l) => l.id === 60);
  assert.equal(mine.memberId, null);
  assert.equal(mine.memberName, LABEL.member);
  assert.equal(mine.item, 'Sword of Dawn', 'the item history stays');
  assert.equal(loot.find((l) => l.id === 61).by, LABEL.officer, 'recorded-by name of the erased person is replaced');
  assert.deepEqual(h.state.db.points.map((p) => p.id), [51], "P's points removed, Q's kept");
});

test('audit entries stay but names, keys and targets are replaced with the right label', async () => {
  const h = harness();
  await h.lc.requestErasure(P, { trigger: 'request' });
  const log = Object.fromEntries(h.state.db.auditLog.map((e) => [e.id, e]));
  assert.equal(log[90].targetName, LABEL.member);
  assert.equal(log[90].targetId, '');
  assert.equal(log[90].description, `Officer Olga removed the character "${LABEL.member}" (owner: ${LABEL.member}).`);
  assert.equal(log[91].byKey, '');
  assert.equal(log[91].byName, LABEL.member);
  assert.equal(log[91].targetName, 'Bobsword', 'other people stay attributed');
  assert.equal(log[92].targetName, LABEL.member);
  assert.deepEqual(log[92].before, { name: LABEL.member });
  assert.equal(log[93].targetName, LABEL.coach, 'coach actions use Former coach');
  assert.match(log[93].description, /made Former coach a coach/);
  assert.equal(log[94].description, 'Bystander Bob answered Going for Siege.');
  // coach-authored records on someone else's content keep the content without attribution
  const vod = h.state.db.vods.find((v) => v.id === 97);
  assert.equal(vod.postedBy, '');
  assert.equal(vod.reviews[0].by, '');
  assert.equal(vod.reviews[0].byLabel, LABEL.coach);
  assert.equal(vod.reviews[0].note, 'Rotate earlier');
  assert.equal(h.state.db.vodMarkers.length, 1);
  assert.equal(h.state.db.vodMarkers[0].createdByLabel, LABEL.coach);
  assert.equal(h.state.db.guestCoachInvites[0].redeemedByName, LABEL.coach);
  assert.equal(h.state.db.gearChat.length, 1);
  assert.equal(h.state.db.gearChat[0].byName, LABEL.member);
  assert.equal(h.state.db.warnings[0].endedBy, LABEL.officer);
  assert.equal(h.state.db.requests[0].decidedBy, LABEL.officer);
  // the erasure itself is audited without personal detail
  const done = h.state.db.auditLog.find((e) => e.action === 'privacy.erasure.completed');
  assert.ok(done);
  assert.doesNotMatch(JSON.stringify(done), new RegExp([P, ...P_NAMES].join('|')));
});

test('an erased officer is labelled Not Available Officer where they acted', async () => {
  const h = harness();
  await h.lc.requestErasure(O, { trigger: 'request' });
  const db = h.state.db;
  assert.equal(db.loot.find((l) => l.id === 60).by, LABEL.officer);
  assert.equal(db.points.find((p) => p.id === 51).by, LABEL.officer);
  assert.equal(db.notices[0].createdBy, LABEL.officer);
  assert.equal(db.guestCoaches[0].invitedByName, LABEL.officer);
  assert.equal(db.guestCoachInvites[0].createdByName, LABEL.officer);
  const e90 = db.auditLog.find((e) => e.id === 90);
  assert.equal(e90.byName, LABEL.officer);
  assert.match(e90.description, /^Not Available Officer removed/);
  assert.ok(!JSON.stringify(db).includes('Olga'));
  assert.deepEqual(db.settings.officerUserIds, []);
});

test('hooks.identityErased receives { key, ref, names, trigger, opId } once, names taken before scrubbing', async () => {
  const h = harness();
  const r = await h.lc.requestErasure(P, { trigger: 'request' });
  assert.equal(h.state.hookCalls.length, 1);
  const c = h.state.hookCalls[0];
  assert.deepEqual(Object.keys(c).sort(), ['key', 'names', 'opId', 'ref', 'trigger']);
  assert.equal(c.key, P); assert.equal(c.ref, h.store.ref(P)); assert.equal(c.trigger, 'request'); assert.equal(c.opId, r.opId);
  assert.equal(c.names[0], 'Zephyrine Quill', 'display name first');
  for (const n of P_NAMES) assert.ok(c.names.includes(n), n);
});

test('repeated requests: the second request after completion is a no-op re-run; concurrent duplicates join the running op', async () => {
  const h = harness();
  let release; const gate = new Promise((r) => { release = r; });
  h.hooks.identityErased = [async () => { await gate; }];
  const a = h.lc.requestErasure(P, { trigger: 'request' });
  const b = await h.lc.requestErasure(P, { trigger: 'request' });
  assert.equal(b.state, 'running');
  release();
  const ra = await a;
  assert.equal(ra.opId, b.opId);
  const again = await h.lc.requestErasure(P, { trigger: 'request' });
  assert.equal(again.state, 'done');
  assert.deepEqual(leftovers(h.state.db), []);
  assert.equal(h.store.listTombstones().length, 1);
});

// --------------------------------------------------------------------------------------------- crash / resume
// Each crash point: a fault thrown inside a step (before its record) or right after its action (stepOp fails).
// "Restart" loses the in-memory db and reloads the last durable copy. resumePending must finish the job.
const crashPoints = [
  ['revoke-action', (h) => { h.revokeThrows = true; }],
  ['revoke-record', (h) => { h.store.__faults['stepOp:revoke'] = true; }],
  ['tombstone-action', (h) => { h.store.__faults.putTombstone = true; }],
  ['tombstone-record', (h) => { h.store.__faults['stepOp:tombstone'] = true; }],
  ['scrub-record', (h) => { h.store.__faults['stepOp:scrub-db'] = true; }],
  ['hooks-action', (h) => { h.hookThrows = true; }],
  ['hooks-record', (h) => { h.store.__faults['stepOp:hooks'] = true; }],
  ['persist-action', (h) => { h.saveNowThrows = true; }],
  ['persist-record', (h) => { h.store.__faults['stepOp:persist'] = true; }],
  ['finish', (h) => { h.store.__faults.finishOp = true; }],
];
for (const [name, arm] of crashPoints) {
  test(`crash at ${name}: tombstone before scrub, resume completes, no personal data left`, async () => {
    const h = harness();
    let hookRuns = 0;
    const hook = async (p) => { hookRuns++; if (h.hookThrows) throw new Error('crash in hook'); h.state.hookCalls.push(p); };
    h.hooks.identityErased = [hook];
    arm(h);
    // wrap dependencies that can crash
    const realRestart = h.restart;
    if (h.revokeThrows || h.saveNowThrows) {
      const { createPrivacyLifecycle } = require('../privacy-lifecycle');
      h.lc = createPrivacyLifecycle({
        getDb: () => h.state.db, save() {}, saveNow: async () => { if (h.saveNowThrows) throw new Error('disk full'); h.state.disk = JSON.stringify(h.state.db); },
        store: h.store, hooks: h.hooks, revokeUserSessions: () => { if (h.revokeThrows) throw new Error('ledger busy'); }, audit() {}, now: h.now, log: { log() {}, warn() {}, error() {} },
        journalFile: require('node:path').join(h.dir, 'privacy-journal.json'),
      });
    }
    await assert.rejects(h.lc.requestErasure(P, { trigger: 'request' }));
    const op = h.store.pendingOps()[0];
    assert.ok(op, 'the op stays pending after a crash');
    if (op.steps.includes('scrub-db') || name === 'scrub-record') assert.ok(h.store.tombstone(h.store.ref(P)), 'tombstone exists before any scrub was recorded');
    // restart: memory lost, durable db back, faults cleared
    for (const k of Object.keys(h.store.__faults)) delete h.store.__faults[k];
    h.hookThrows = false; h.revokeThrows = false; h.saveNowThrows = false;
    const lc = realRestart();
    if (name !== 'finish' && name !== 'persist-record') assert.ok(leftovers(h.state.db).length > 0, 'durable copy still had the data (memory-only scrub was lost)');
    const rep = await lc.resumePending();
    assert.equal(rep.resumed, 1);
    assert.deepEqual(h.store.pendingOps(), []);
    assert.ok(h.store.tombstone(h.store.ref(P)));
    assert.deepEqual(leftovers(h.state.db), []);
    assert.deepEqual(leftovers(JSON.parse(h.state.disk)), []);
    assert.ok(hookRuns >= 1 && h.state.hookCalls.length >= 1, 'hooks ran (and may run again: handlers are idempotent)');
    assert.equal(h.state.hookCalls.at(-1).key, P);
    // a second resume is a no-op
    assert.deepEqual(await lc.resumePending(), { resumed: 0, adopted: 0, left: 0, failed: 0, orphans: 0, skipped: false });
  });
}

test('crash in the middle of scrubbing (a collection throws) and journal lost: key and names are recovered from refs', async () => {
  const h = harness();
  let armed = true;
  const db = h.state.db;
  const loot = db.loot;
  Object.defineProperty(db, 'loot', { configurable: true, enumerable: true, get() { if (armed) throw new Error('crash mid-scrub'); return loot; }, set(v) { Object.defineProperty(db, 'loot', { value: v, writable: true, enumerable: true, configurable: true }); } });
  await assert.rejects(h.lc.requestErasure(P, { trigger: 'request' }), /crash mid-scrub/);
  armed = false;
  require('node:fs').rmSync(require('node:path').join(h.dir, 'privacy-journal.json'), { force: true });   // e.g. DATA_DIR restored
  const lc = h.restart();
  await lc.resumePending();
  assert.deepEqual(leftovers(h.state.db), []);
  assert.equal(h.state.hookCalls.at(-1).key, P);
  assert.ok(h.state.hookCalls.at(-1).names.includes('Moonvale'));
});

test('concurrent user activity during erasure: others keep working, the person cannot sign in until it is done', async () => {
  const h = harness();
  let release; const gate = new Promise((r) => { release = r; });
  h.hooks.identityErased = [async () => { await gate; }];
  const pending = h.lc.requestErasure(P, { trigger: 'request' });
  // while the hook step waits: a bystander answers an event, an officer adds loot for P's old character id
  h.state.db.events[0].rsvps[20] = 'yes';
  h.state.db.loot.push({ id: 700, memberId: 10, item: 'Late drop', type: 'Item', date: '2026-11-20', by: 'Officer Olga' });
  assert.ok(h.lc.isErasing(P));
  assert.match(h.lc.loginGate(P).refuse, /being removed/);
  assert.equal(h.lc.loginGate(Q).refuse, undefined);
  release();
  await pending;
  assert.equal(h.state.db.events[0].rsvps[20], 'yes');
  const late = h.state.db.loot.find((l) => l.id === 700);
  assert.equal(late.memberId, null, 'a record added mid-erasure is caught by the scrub repeated inside the persist step');
  assert.deepEqual(leftovers(JSON.parse(h.state.disk)), []);
});

// --------------------------------------------------------------------------------------------- reconcile / restore
test('old backup import: erased identity is scrubbed from the candidate, bystanders intact', async () => {
  const h = harness();
  const oldBackup = fixtureDb();
  await h.lc.requestErasure(P, { trigger: 'request' });
  const cand = JSON.parse(JSON.stringify(oldBackup));
  const rep = h.lc.reconcile(cand, { currentAccounts: Object.keys(h.state.db.users), liveUsers: h.state.db.users });
  assert.equal(rep.scrubbed, 1);
  assert.deepEqual(leftovers(cand), []);
  assert.equal(cand.loot.length, 2, 'loot rows survive as anonymized history');
  assert.ok(cand.users[Q]);
  // idempotent
  assert.equal(h.lc.reconcile(cand).scrubbed, 0);
});

test('legitimate rejoin after cleanup: new data carries the epoch and survives; data from before the rejoin is scrubbed', async () => {
  const h = harness();
  const preErasure = fixtureDb();
  await h.lc.requestErasure(P, { trigger: 'request' });
  // P signs in again (OAuth callback order: gate, record written, admit)
  const gate = h.lc.loginGate(P);
  assert.deepEqual(gate, { tombstoned: true, kicked: false });
  h.state.db.users[P] = { id: P, name: 'Zephyrine Quill', username: 'zephy_q', role: 'applicant', inGuild: true, lastLogin: new Date(T0).toISOString() };
  const epoch = h.lc.admitAccount(P, { kicked: false });
  assert.ok(epoch);
  assert.equal(h.state.db.users[P].privacyEpoch, epoch);
  h.state.db.members.push({ id: 900, owner: P, name: 'Newvale', active: true, builds: [], questlogs: [] });
  // startup reconcile keeps the legitimate new account and character
  assert.equal(h.lc.reconcile(h.state.db).scrubbed, 0);
  assert.ok(h.state.db.members.some((m) => m.id === 900));
  // a backup from before the erasure is scrubbed, and the current account replaces the old record
  const cand = JSON.parse(JSON.stringify(preErasure));
  h.lc.reconcile(cand, { currentAccounts: Object.keys(h.state.db.users), liveUsers: h.state.db.users });
  assert.ok(!cand.members.some((m) => m.owner === P), 'old characters gone');
  assert.equal(cand.users[P].privacyEpoch, epoch, 'current account kept');
  assert.ok(!JSON.stringify(cand).includes('Moonvale'));
  // a backup taken after the rejoin is legitimate
  const after = JSON.parse(JSON.stringify(h.state.db));
  assert.equal(h.lc.reconcile(after).scrubbed, 0);
  assert.ok(after.members.some((m) => m.id === 900));
});

test('second erasure after a rejoin rotates the epoch: a backup from between rejoin and second erasure is scrubbed', async () => {
  const h = harness();
  await h.lc.requestErasure(P, { trigger: 'request' });
  h.lc.loginGate(P);
  h.state.db.users[P] = { id: P, name: 'Zephyrine Quill', role: 'member', inGuild: true };
  h.lc.admitAccount(P);
  h.state.db.members.push({ id: 900, owner: P, name: 'Newvale', active: true, builds: [], questlogs: [] });
  const between = JSON.parse(JSON.stringify(h.state.db));
  await h.lc.requestErasure(P, { trigger: 'request' });
  const cand = JSON.parse(JSON.stringify(between));
  assert.equal(h.lc.reconcile(cand).scrubbed, 1);
  assert.ok(!JSON.stringify(cand).includes('Newvale'));
  assert.ok(!cand.users[P]);
});

test('folder restore at startup: a person the ledger still holds as a current account keeps a minimal stub with the epoch', async () => {
  const h = harness();
  await h.lc.requestErasure(P, { trigger: 'request' });
  h.lc.loginGate(P); h.state.db.users[P] = { id: P, name: 'Zephyrine Quill', role: 'member', inGuild: true }; h.lc.admitAccount(P);
  const restored = fixtureDb();   // old db.json put back; the ledger reconcile already restored policy fields
  const rep = h.lc.reconcile(restored, { currentAccounts: [P, Q, O] });
  assert.equal(rep.stubs, 1);
  assert.equal(restored.users[P].name, 'Restored account');
  assert.equal(restored.users[P].privacyEpoch, h.store.tombstone(h.store.ref(P)).epoch);
  assert.ok(!JSON.stringify(restored).includes('Zephyrine'));
});

// D11 adaptation: a kick LOCKS (no v1 grace queue); the erasure runs when the memberData window ends.
test('a kicked person who was erased must re-apply: the kick tombstone is carried forward as a kick flag', async () => {
  const h = harness();
  h.state.db.users[P].kicked = true;                 // what POST /api/admin/kick sets before locking
  const l = await h.lc.requestErasure(P, { trigger: 'kick' });
  assert.equal(l.state, 'locked');
  h.advance(14 * DAY + 1);
  await h.lc.tick();
  assert.equal(h.store.tombstone(h.store.ref(P)).reason, 'kick');
  const gate = h.lc.loginGate(P);
  assert.equal(gate.kicked, true);
  h.state.db.users[P] = { id: P, name: 'New Name', role: 'member', inGuild: true };
  h.lc.admitAccount(P, { kicked: true });
  assert.equal(h.state.db.users[P].kicked, true);
  assert.equal(h.state.db.users[P].role, 'applicant');
  assert.equal(h.state.db.users[P].kickReason, undefined, 'no reason or kicking officer is carried over');
});

// --------------------------------------------------------------------------------------------- policy
// D11/D18 adaptation: PRIVACY_DEPARTURE_GRACE_HOURS is superseded by retention.get('memberData') (K3: 1..30, default 14).
test('retention: the lock window comes from retention.get(memberData) within K3 bounds; the legacy grace variable is gone', () => {
  const { memberDataDays } = require('../privacy-lifecycle');
  assert.equal(memberDataDays(null), 14);
  assert.equal(memberDataDays({ get: () => 7 }), 7);
  for (const bad of [0, 31, 1.5, '7', null, undefined, -1]) assert.equal(memberDataDays({ get: () => bad }), 14, String(bad));
  assert.equal(memberDataDays({ get: () => { throw new Error('corrupt'); } }), 14);
  assert.equal(require('../privacy-lifecycle').policyFromEnv, undefined, 'v1 policyFromEnv removed');
});

// D11 adaptation (was: "policy unset: queued as awaiting-policy, never executed"): departure and kick lock at once,
// sessions are revoked, characters leave normal processing, and nothing is erased before the window ends.
test('departure and kick lock immediately with a fixed 14-day deadline; data stays (hidden) until the window ends', async () => {
  const h = harness();
  h.state.db.users[P].inGuild = false;
  const d = await h.lc.requestErasure(P, { trigger: 'departure' });
  assert.equal(d.state, 'locked');
  assert.equal(d.lock.eraseAfter - d.lock.lockedAt, 14 * DAY);
  const k = await h.lc.requestErasure(Q, { trigger: 'kick' });
  h.state.db.users[Q].kicked = true;
  assert.equal(k.state, 'locked');
  assert.deepEqual(h.state.revoked.map((x) => x[0]).sort(), [P, Q].sort(), 'sessions revoked');
  assert.ok(h.state.db.members.filter((m) => m.owner === P).every((m) => !m.active), 'characters hidden from normal processing');
  h.advance(14 * DAY - 1);
  const rep = await h.lc.tick();
  assert.equal(rep.executed, 0); assert.equal(rep.waiting, 2);
  assert.ok(h.state.db.users[P] && h.state.db.users[Q]);
  assert.equal(h.state.db.loot.find((l) => l.id === 60).memberId, 10, 'loot qualification data preserved');
  assert.deepEqual(h.state.db.events[0].attended.sort(), [10, 20], 'attendance data preserved');
  assert.equal(h.store.listTombstones().length, 0, 'no tombstone before the window ends');
  const list = h.lc.list();
  assert.deepEqual(list.queue.map((x) => x.state).sort(), ['locked', 'locked']);
  assert.equal(list.policy.memberDataDays, 14);
  // repeated observation does not create a second lock and never moves the deadline
  h.advance(1000);
  const again = await h.lc.requestErasure(P, { trigger: 'departure' });
  assert.equal(again.lock.eraseAfter, d.lock.eraseAfter);
  assert.equal(h.store.listLocks().length, 2);
  assert.deepEqual(h.store.pendingOps(), []);
});

// D11/D13 adaptation (was: grace-hours policy; ban erased at once): expiry erases at eraseAfter; a later retention change
// does not move an already fixed deadline; a legal request runs at once; a Discord ban locks and keeps the ban entry.
test('expiry: departure is erased exactly at the fixed deadline; manual erasure runs now; a Discord ban locks and erases at expiry', async () => {
  let days = 14;
  const h = harness({ retention: { get: () => days } });
  h.state.db.users[P].inGuild = false;
  const d = await h.lc.requestErasure(P, { trigger: 'departure' });
  assert.equal(d.state, 'locked');
  assert.ok(h.lc.list().queue[0].dueAt);
  days = 30;                                                      // admin raises the setting after the lock
  h.advance(14 * DAY - 60e3);
  assert.equal((await h.lc.tick()).executed, 0);
  assert.ok(h.state.db.users[P]);
  h.advance(2 * 60e3);
  assert.equal((await h.lc.tick()).executed, 1, 'the deadline fixed at lock time applies, not the new setting');
  assert.deepEqual(leftovers(h.state.db), []);
  assert.equal(h.store.tombstone(h.store.ref(P)).reason, 'departure');
  assert.deepEqual(h.store.listLocks(), [], 'the erasure ends the lock in the same commit');
  // ban: Discord ban locks (no immediate erasure, Decision 13); the enforcement entry stays; expiry erases
  const h2 = harness();
  const b = h2.lc.applyDiscordBan(P);
  assert.equal(b.state, 'locked');
  assert.ok(h2.store.ban(h2.store.ref(P)), 'ban marker kept');
  assert.ok(h2.state.db.users[P], 'data locked, not erased');
  assert.equal(h2.lc.accessState(P), 'banned');
  h2.advance(14 * DAY + 1);
  await h2.lc.tick();
  assert.deepEqual(leftovers(h2.state.db), []);
  assert.ok(h2.store.ban(h2.store.ref(P)), 'ban kept after erasure while the Discord ban is active');
  assert.equal(h2.store.tombstone(h2.store.ref(P)).reason, 'ban');
  // legal erasure request: immediate under any setting
  const h3 = harness();
  const r = await h3.lc.requestErasure(P, { trigger: 'request' });
  assert.equal(r.state, 'done');
  assert.deepEqual(leftovers(h3.state.db), []);
});

// D11 adaptation (was: rejoin cancels a queued case): verified readmission inside the window unlocks and restores.
test('readmission inside the window: verified membership unlocks a departure; an application accepted after the lock unlocks a kick', async () => {
  const h = harness();
  h.state.db.users[P].inGuild = false;
  await h.lc.requestErasure(P, { trigger: 'departure' });
  h.state.db.users[Q].kicked = true;
  await h.lc.requestErasure(Q, { trigger: 'kick' });
  assert.equal(h.lc.accessState(P), 'locked');
  h.advance(2 * DAY);
  h.state.db.users[P].inGuild = true;                      // authoritative observation of membership again
  assert.equal(h.lc.liveObservation(P, { inGuild: true, member: true }).readmitted, true);
  Object.assign(h.state.db.users[Q], { kicked: false, accepted: true, acceptedAt: new Date(h.now()).toISOString() });   // a fresh application was accepted
  h.advance(3 * DAY);
  const rep = await h.lc.tick();
  assert.equal(rep.readmitted, 1); assert.equal(rep.executed, 0);
  assert.deepEqual(h.store.listLocks(), []);
  assert.deepEqual(h.store.pendingOps(), []);
  assert.equal(h.store.listTombstones().length, 0);
  assert.ok(h.state.db.users[P] && h.state.db.members.some((m) => m.owner === P));
  assert.ok(h.state.db.members.find((m) => m.id === 10).active, 'hidden character restored');
  assert.equal(h.lc.accessState(P), 'active');
  h.advance(30 * DAY);
  assert.equal((await h.lc.tick()).executed, 0, 'nothing is erased later');
  const readmitted = h.state.db.auditLog.filter((e) => e.action === 'privacy.lock.readmitted');
  assert.equal(readmitted.length, 2);
  assert.ok(!JSON.stringify(readmitted).includes(P));
});

// D11 adaptation: an application accepted BEFORE the lock never readmits; one accepted after it does (kick). A
// departure is readmitted only by verified membership, never by stale stored data.
test('readmission needs fresh authorization: an old acceptance or a stale stored inGuild:true never unlocks', async () => {
  const h = harness();
  h.state.db.users[Q].kicked = true;                // Q was accepted 5 days before T0 (fixture: acceptedAt missing -> NaN)
  h.state.db.users[Q].accepted = true; h.state.db.users[Q].acceptedAt = new Date(T0 - 5 * DAY).toISOString();
  await h.lc.requestErasure(Q, { trigger: 'kick' });
  h.state.db.users[Q].kicked = false;               // flag cleared without a new acceptance
  h.advance(DAY);
  assert.equal((await h.lc.tick()).readmitted, 0);
  h.state.db.users[Q].acceptedAt = new Date(h.now()).toISOString();
  h.advance(1000);
  assert.equal((await h.lc.tick()).readmitted, 1);
  const h2 = harness();
  h2.state.db.users[P].inGuild = false;
  await h2.lc.requestErasure(P, { trigger: 'departure' });
  h2.state.db.users[P].inGuild = true;              // e.g. a restored backup; no authoritative observation
  h2.advance(DAY);
  assert.equal((await h2.lc.tick()).readmitted, 0);
  assert.equal(h2.lc.accessState(P), 'locked');
  assert.equal(h2.lc.liveObservation(P, { inGuild: true, member: false }).readmitted, false, 'in the guild without member role/authorization: still locked');
});

test('a manual request replaces a queued automatic case for the same person', async () => {
  const h = harness();
  h.state.db.users[P].inGuild = false;
  const d = await h.lc.requestErasure(P, { trigger: 'departure' });
  const r = await h.lc.requestErasure(P, { trigger: 'request' });
  assert.notEqual(r.opId, d.opId);
  assert.equal(r.state, 'done');
  assert.deepEqual(h.store.pendingOps(), []);
});

// D11 adaptation: there is no queued case any more (locks replace it). cancel() only applies to an erasure that has
// not started; a lock is not cancellable by an officer (readmission must be verified).
test('cancel: a lock is not an op (404); a started erasure cannot be cancelled (409)', async () => {
  const h = harness();
  await h.lc.requestErasure(P, { trigger: 'kick' });
  assert.throws(() => h.lc.cancel('no-such-op'), (e) => e.status === 404);
  let release; const gate = new Promise((r) => { release = r; });
  h.hooks.identityErased = [async () => { await gate; }];
  const run = h.lc.requestErasure(Q, { trigger: 'request' });
  const op = h.store.pendingOps()[0];
  assert.throws(() => h.lc.cancel(op.opId), (e) => e.status === 409);
  release(); await run;
});

// D11 adaptation: departures observed while the store is down are remembered and adopted as LOCKS (not queued cases).
test('store in recovery: manual/ban erasure refused with 503, departures are remembered and adopted as locks once healthy', async () => {
  const h = harness();
  h.store.__setStatus(false);
  assert.ok(h.lc.safeMode());
  await assert.rejects(h.lc.requestErasure(P, { trigger: 'request' }), (e) => e.status === 503);
  await assert.rejects(h.lc.requestErasure(P, { trigger: 'ban' }), (e) => e.status === 503);
  assert.throws(() => h.lc.applyDiscordBan(P), (e) => e.status === 503);
  const d = await h.lc.requestErasure(P, { trigger: 'departure' });
  assert.equal(d.state, 'store-unavailable');
  assert.equal(h.lc.reconcile(fixtureDb()).skipped, true);
  assert.throws(() => h.lc.exportPerson(P), (e) => e.status === 503);
  assert.match(h.lc.loginGate(P).refuse, /temporarily unavailable/);
  assert.deepEqual((await h.lc.tick()).skipped, true);
  assert.equal(h.lc.accessState(P), 'unknown');
  assert.equal(h.lc.eligibility(P), 'unknown');
  assert.equal(h.lc.list().queue[0].state, 'store-unavailable');
  h.store.__setStatus(true);
  const lc = h.restart();
  const rep = await lc.resumePending();
  assert.equal(rep.adopted, 1); assert.equal(rep.left, 1);
  assert.equal(lc.list().queue[0].state, 'locked');
  assert.equal(lc.accessState(P), 'locked');
});

test('access export contains the person\'s data and nothing about bystanders\' private records', () => {
  const h = harness();
  const x = h.lc.exportPerson(P);
  assert.equal(x.accountKey, P);
  assert.equal(x.account.name, 'Zephyrine Quill');
  assert.deepEqual(x.characters.map((m) => m.id).sort(), [10, 12]);
  assert.equal(x.loot.length, 1); assert.equal(x.points.length, 1);
  assert.equal(x.leaves[0].reason, 'medical');
  assert.equal(x.events[0].rsvps[10], 'yes');
  assert.ok(x.events[0].voiceSighting);
  assert.equal(x.profile.bio, 'Raider from Moonvale');
  assert.equal(x.gear.screens.length, 1);
  assert.ok(x.auditEntries.length >= 3);
  const s = JSON.stringify(x);
  assert.ok(!s.includes('"bob"'), 'no bystander account record');
  assert.ok(!s.includes('Staff'), 'no bystander requests');
});

test('every frozen step name is recorded in order for a full run', async () => {
  const h = harness();
  const seen = [];
  const orig = h.store.stepOp;
  h.store.stepOp = (opId, step) => { seen.push(step); return orig(opId, step); };
  await h.lc.requestErasure(P, { trigger: 'request' });
  assert.deepEqual(seen, STEPS);
});

test('ban after a rejoin: a plain rejoin of the banned ref is refused (409), the erasure still rotates the epoch boundary and scrubs every restore', async () => {
  const h = harness();
  await h.lc.requestErasure(P, { trigger: 'request' });
  h.lc.loginGate(P); h.state.db.users[P] = { id: P, name: 'Zephyrine Quill', role: 'member', inGuild: true }; h.lc.admitAccount(P);
  h.state.db.members.push({ id: 900, owner: P, name: 'Newvale', active: true, builds: [], questlogs: [] });
  const between = JSON.parse(JSON.stringify(h.state.db));                      // carries the current epoch
  h.store.putBan({ ref: h.store.ref(P), reason: 'cheating', actor: O });
  assert.throws(() => h.store.markRejoined(h.store.ref(P)), (e) => e.status === 409, 'store refuses a rejoin of a banned ref');
  const r = await h.lc.requestErasure(P, { trigger: 'ban' });
  assert.equal(r.state, 'done');
  assert.ok(!JSON.stringify(h.state.db).includes('Newvale'));
  const cand = JSON.parse(JSON.stringify(between));
  assert.equal(h.lc.reconcile(cand, { currentAccounts: [P, Q, O], liveUsers: between.users }).scrubbed, 1);
  assert.ok(!cand.users[P], 'no stub, no live-record restore for a banned person');
  assert.ok(!JSON.stringify(cand).includes('Newvale'));
  assert.match(h.lc.loginGate(P).refuse, /cannot sign in/);
  h.state.db.users[P] = { id: P, name: 'x' };
  assert.equal(h.lc.admitAccount(P), null, 'a banned ref is never admitted as a rejoin');
  assert.throws(() => h.store.releaseTombstone(h.store.ref(P), { actor: O }), (e) => e.status === 409);
});

test('missing or unopenable store: the stand-in reports recovery, every lifecycle path stays closed', async () => {
  const { createPrivacyLifecycle, unavailableStore } = require('../privacy-lifecycle');
  const db = fixtureDb();
  const lc = createPrivacyLifecycle({ getDb: () => db, store: unavailableStore('privacy-store-unavailable', 'module missing'), log: { log() {}, warn() {}, error() {} } });
  assert.equal(lc.safeMode().code, 'privacy-store-unavailable');
  await assert.rejects(lc.requestErasure(P, { trigger: 'request' }), (e) => e.status === 503);
  assert.equal(lc.reconcile(db).skipped, true);
  assert.ok(lc.loginGate(P).refuse);
  assert.equal((await lc.tick()).skipped, true);
  assert.equal((await lc.resumePending()).skipped, true);
  assert.deepEqual(lc.list().queue, []);
});
