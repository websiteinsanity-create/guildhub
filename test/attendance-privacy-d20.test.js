'use strict';
// S4: Decision 20 / GH-X05 (post-track membership and privacy reconciliation) and owner clarification Q3
// (registered mercenaries: tracked and shown, never credited). VM harness with a controlled fake 4.6.0 bot.
// privacy = the frozen §3.4 API (stub here, S2's real lifecycle in the last tests); maintenance = §3.3.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { harness, makeBot, flush, event, member, startManual, CH, U } = require('./va-harness');

function privacyStub(states = {}, elig = {}) {
  return {
    states, elig,
    accessState: (k) => states[k] || 'active',
    eligibility: (k) => elig[k] || ((states[k] || 'active') === 'active' ? 'eligible' : (states[k] === 'unknown' ? 'unknown' : 'ineligible')),
  };
}
const oneChannel = () => makeBot({ channels: [{ id: CH(1), name: 'Party A' }] });
async function run3(h) { await startManual(h); await h.check(1); await h.check(1); }
const dbText = (h) => JSON.stringify(h.db);

test('GH-X05: an erased identity sitting in a tracked channel for the whole run is never persisted', async () => {
  const bot = oneChannel();
  bot.set(CH(1), [U(1), U(5)]);                            // U5: erased person, character already scrubbed
  const privacy = privacyStub({ [U(5)]: 'erased' });
  const h = harness({ bot, privacy, members: [member(1)], events: [event(1)] });
  await run3(h);
  assert.deepEqual(h.db.events[0].attended, [1]);
  assert.ok(!dbText(h).includes(U(5)), 'the erased Discord ID appears nowhere in the persisted db');
  assert.equal(h.api._test.rawStoreSize(), 0, 'temporary evidence cleaned after success');
});

test('GH-X05: an erased identity whose character still exists (erasure in progress) is neither credited nor recorded', async () => {
  const bot = oneChannel();
  bot.set(CH(1), [U(1), U(2)]);
  const privacy = privacyStub({ [U(2)]: 'erased' });
  const h = harness({ bot, privacy, members: [member(1), member(2)], events: [event(1)] });
  await run3(h);
  assert.deepEqual([...h.db.events[0].attended], [1]);
  assert.ok(!JSON.stringify(h.db.events).includes(U(2)), 'no sighting/evidence record for the erased ID (the character record itself is the lifecycle\'s to scrub)');
});

test('GH-X05: a late observation after erasure is not persisted and earlier sightings are purged', async () => {
  const bot = oneChannel();
  bot.set(CH(1), [U(1), U(2)]);
  const privacy = privacyStub();
  const hooks = { identityErased: [] };
  const h = harness({ bot, privacy, hooks, members: [member(1), member(2)], events: [event(1)] });
  await startManual(h);
  assert.ok(h.db.events[0].voiceTracking.seen[U(2)], 'seen while still active');
  // Erasure of U2 commits: S2 scrubs the character and emits identityErased; the person is still in voice.
  privacy.states[U(2)] = 'erased';
  h.db.members = h.db.members.filter((m) => m.owner !== U(2));
  for (const fn of hooks.identityErased) await fn({ key: U(2), ref: 'ref-u2', names: ['Player 2'], trigger: 'request', opId: 'op1' });
  await h.check(1); await h.check(1);                      // late observations of U2
  assert.deepEqual(h.db.events[0].attended, [1]);
  assert.ok(!dbText(h).includes(U(2)), 'no trace of the erased ID after the late observations');
  assert.ok(!h.db.events[0].attended.includes(2));
});

test('D20: commit-time recheck excludes a member locked between the last check and the final commit', async () => {
  const bot = oneChannel();
  bot.set(CH(1), [U(1), U(2)]);
  const privacy = privacyStub();
  const h = harness({ bot, privacy, members: [member(1), member(2)], events: [event(1)] });
  await startManual(h); await h.check(1);
  privacy.states[U(2)] = 'locked';                         // departure lock commits before check 3 finalizes
  bot.set(CH(1), [U(1)]);
  await h.check(1);
  assert.deepEqual(h.db.events[0].attended, [1]);
  assert.equal(h.db.events[0].voiceTracking.seen[U(2)], undefined, 'locked identity removed from the tracked view');
  assert.equal(h.db.events[0].voiceTracking.reconciliation.state, 'committed');
  assert.equal(h.db.events[0].voiceTracking.reconciliation.excluded.privacy, 1);
});

test('D20: eligibility unknown defers the final commit; nothing is persisted until it is known', async () => {
  const bot = oneChannel();
  bot.set(CH(1), [U(1)]);
  const privacy = privacyStub({}, { [U(1)]: 'unknown' });
  const h = harness({ bot, privacy, members: [member(1)], events: [event(1)] });
  await run3(h);
  let ev = h.db.events[0];
  assert.deepEqual(ev.attended, [], 'no credit while eligibility is unknown');
  assert.notEqual(ev.attendanceTracked, true, 'and no negative result either');
  assert.equal(ev.voiceTracking.reconciliation.state, 'deferred');
  assert.equal(ev.voiceTracking.active, false);
  await h.tick();
  assert.deepEqual(h.db.events[0].attended, [], 'still deferred');
  delete privacy.elig[U(1)];
  await h.tick();
  ev = h.db.events[0];
  assert.deepEqual(ev.attended, [1]);
  assert.equal(ev.attendanceTracked, true);
  assert.equal(ev.voiceTracking.reconciliation.state, 'committed');
});

test('D20: unknown participants create no profile, no sighting record and no persisted ID', async () => {
  const bot = oneChannel();
  bot.set(CH(1), [U(1), U(7), U(8)]);                       // U7/U8: guests / Alliance, no character here
  const h = harness({ bot, privacy: privacyStub(), members: [member(1)], events: [event(1)] });
  const membersBefore = JSON.stringify(h.db.members), usersBefore = JSON.stringify(h.db.users);
  await run3(h);
  assert.equal(JSON.stringify(h.db.members), membersBefore);
  assert.equal(JSON.stringify(h.db.users), usersBefore);
  assert.ok(!dbText(h).includes(U(7)) && !dbText(h).includes(U(8)));
  assert.equal(h.db.events[0].voiceTracking.unrecognizedCount, 2, 'only a count is kept for the tracked view');
});

test('D20/D19: maintenance attendance-write=false pauses persistence; checks resume afterwards', async () => {
  const bot = oneChannel();
  bot.set(CH(1), [U(1)]);
  let allowed = true;
  const maintenance = { allows: (kind) => kind === 'attendance-write' ? allowed : true };
  const h = harness({ bot, privacy: privacyStub(), maintenance, members: [member(1)], events: [event(1)] });
  await startManual(h);
  allowed = false;
  const before = JSON.stringify(h.db.events[0].voiceTracking.seen);
  await h.check(1); await h.check(1); await h.check(1); await h.check(1); await h.check(1); await h.check(1);
  const vt = h.db.events[0].voiceTracking;
  assert.equal(vt.checksDone, 1, 'nothing counted or written during Safe Mode');
  assert.equal(vt.active, true, 'the run is paused, not failed (no retry budget consumed)');
  assert.equal(JSON.stringify(vt.seen), before);
  assert.equal(h.writes(), 0);
  allowed = true;
  await h.check(1); await h.check(1);
  assert.deepEqual(h.db.events[0].attended, [1]);
});

test('D20: temporary evidence is cleaned on every terminal path (failure, cancel/Track again, restart, interruption)', async () => {
  const bot = oneChannel();
  bot.set(CH(1), [U(1), U(7)]);
  const h = harness({ bot, privacy: privacyStub(), members: [member(1)], events: [event(1)] });
  await startManual(h);
  assert.ok(h.api._test.rawStoreSize() > 0, 'raw sightings held only in memory while running');
  // restart path: session change -> attempt 1 retired
  bot.sessionId = 'session-b'; await h.check(1);
  assert.equal(h.api._test.rawStoreSize(), 0, 'attempt-1 raw store dropped at its terminal finalization');
  await h.tick();
  assert.ok(h.api._test.rawStoreSize() > 0);
  // failure path: presence unavailable five times -> lockout (second terminal failure)
  bot.failPresence = { status: 500, error: 'down' };
  for (let i = 0; i < 5; i++) await h.check(1);
  assert.equal(h.db.events[0].voiceTracking.active, false);
  assert.equal(h.api._test.rawStoreSize(), 0);
  // cancel path: Track again
  bot.failPresence = null;
  await startManual(h);
  assert.ok(h.api._test.rawStoreSize() > 0);
  await h.call('POST', '/api/events/:id/voice-track/restart', {}, 1); await flush();
  assert.equal(h.api._test.rawStoreAttempts(), 1, 'only the new attempt holds temporary data');
  // interruption: the attempt object is replaced behind the module's back (e.g. import) -> sweep drops orphans
  h.db.events[0].voiceTracking = null;
  await h.tick();
  assert.equal(h.api._test.rawStoreSize(), 0);
});

test('Q3: a registered mercenary is tracked and shown but never credited', async () => {
  const bot = oneChannel();
  bot.set(CH(1), [U(1), U(4)]);
  const merc = { id: 4, name: 'Rook', owner: U(4), active: false, mercenary: true, mercFor: 1 };
  const h = harness({ bot, privacy: privacyStub(), members: [member(1), merc], events: [event(1)] });
  await run3(h);
  const vt = h.db.events[0].voiceTracking;
  assert.deepEqual(h.db.events[0].attended, [1], 'only the eligible guild member is credited');
  assert.ok(vt.seen[U(4)], 'the mercenary appears in Who got tracked');
  assert.equal(vt.seen[U(4)].mercenary, true);
  assert.equal(vt.seen[U(4)].credited, false);
  assert.ok(!vt.sessionSeen.includes(4));
  assert.equal(vt.reconciliation.excluded.mercenary, 1);
});

test('Q3: an active mercenary character never shadows the owner\'s guild character, and is not credited itself', async () => {
  const bot = oneChannel();
  bot.set(CH(1), [U(1)]);
  const merc = { id: 9, name: 'Alt', owner: U(1), active: true, mercenary: true, mercFor: 1 };
  const h = harness({ bot, privacy: privacyStub(), members: [merc, member(1)], events: [event(1)] });
  await run3(h);
  assert.deepEqual(h.db.events[0].attended, [1]);
});

// ---- S2's real privacy lifecycle (stub store) instead of the stub API ----
const fx = require('./helpers/privacy-fixture');
test('D20 with the real S2 lifecycle: an erased identity in voice and an eligible member in the same run', async () => {
  const P = fx.P, Q = fx.Q;
  const pc = fx.harness();
  const db = pc.state.db;
  db.settings.voiceTrackExtraChannelIds = [];
  db.events.push(event(1));
  await pc.lc.requestErasure(P, { trigger: 'request', actor: { key: fx.O } });
  for (let i = 0; i < 20 && pc.lc.accessState(P) !== 'erased'; i++) await flush();
  assert.equal(pc.lc.accessState(P), 'erased');
  assert.equal(pc.lc.eligibility(Q), 'eligible');
  const bot = makeBot({ channels: [{ id: CH(50), name: 'Party A' }] });   // CH(1) would equal fixture P's ID
  bot.set(CH(50), [P, Q]);
  const h = harness({ bot, db, privacy: pc.lc, clock: { now: Date.now() } });
  db.events.find((e) => e.id === 1).start = new Date(h.clock.now - 60000).toISOString();
  await run3(h);
  const ev = db.events.find((e) => e.id === 1);
  assert.deepEqual(ev.attended, [20], 'Bystander Bob (eligible) credited');
  assert.ok(!JSON.stringify(ev).includes(P), 'the erased ID is not written back into the event');
});

test('D20 with the real S2 lifecycle: a store in recovery (unknown) defers the commit', async () => {
  const pc = fx.harness();
  const db = pc.state.db;
  db.settings.voiceTrackExtraChannelIds = [];
  db.events.push(event(1));
  const bot = makeBot({ channels: [{ id: CH(50), name: 'Party A' }] });   // CH(1) would equal fixture P's ID
  bot.set(CH(50), [fx.Q]);
  const h = harness({ bot, db, privacy: pc.lc, clock: { now: Date.now() } });
  db.events.find((e) => e.id === 1).start = new Date(h.clock.now - 60000).toISOString();
  await startManual(h); await h.check(1);
  pc.store.__setStatus(false);                              // privacy store becomes unreadable before the commit
  await h.check(1);
  const ev = db.events.find((e) => e.id === 1);
  assert.deepEqual(ev.attended, []);
  assert.equal(ev.voiceTracking.reconciliation.state, 'deferred');
  pc.store.__setStatus(true);
  await h.tick();
  assert.deepEqual(db.events.find((e) => e.id === 1).attended, [20]);
});
