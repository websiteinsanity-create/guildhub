'use strict';
// Deterministic reproductions of the GuildHub attendance defects VA-02, VA-03 and VA-04
// (docs: GuildHub Voice Attendance Investigation 2026-11-19; vault note "Attendance-Defekte VA-01 bis VA-05").
// Every test asserts the CORRECT behavior, so on unfixed RC4 code each one fails (see CHANGES-c2gh.md for the
// before/after run). Fictional IDs only; fake Shotcaller 4.6.0 transport from test/va-harness.js.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { harness, makeBot, event, member, startManual, NOW, CH, U, st } = require('./va-harness');

const V3 = CH(3), V5 = CH(5), V7 = CH(7);

// ------------------------------------------------------------------------------------------------ VA-02
test('VA-02a: an older session read cannot overwrite a newer extra-channel observation', async () => {
  const bot = makeBot({ channels: [{ id: V3, name: 'Voice 3' }] });
  bot.step = 100;
  bot.set(V3, [U(1)]);
  const h = harness({ bot, members: [member(1)], events: [event(1)], settings: { voiceTrackExtraChannelIds: [V5] } });
  await startManual(h);
  const ev = h.db.events[0];
  assert.equal(ev.voiceTracking.checksDone, 1);
  // Next check: the session read serializes U1 in Voice 3, then U1 moves to the extra Voice 5 before the
  // extra-channel read. The newer observation (Voice 5) must win the channel attribution.
  bot.sessionHook = (body) => { bot.sessionHook = null; bot.move(U(1), V3, V5); return body; };
  h.clock.now += 10000;
  await h.check(1);
  const seen = ev.voiceTracking.seen[U(1)];
  assert.equal(ev.voiceTracking.checksDone, 2);
  assert.equal(seen.channelId, V5, 'newer extra-channel observation must not be overwritten by the older session read');
  const sessionRead = bot.requests.filter((r) => r.path.endsWith('/session')).at(-1);
  assert.ok(seen.lastSeenAt > sessionRead.at, 'lastSeenAt comes from the newer observation');
  assert.deepEqual(ev.attended, [], 'still running');
  assert.ok(ev.voiceTracking.sessionSeen.includes(1), 'credit is the unchanged union');
});

test('VA-02b: attendance checks pull a fresh session read instead of the 3-second UI status cache', async () => {
  const bot = makeBot({ channels: [{ id: V3, name: 'Voice 3' }, { id: V5, name: 'Voice 5' }] });
  bot.set(V3, [U(1)]);
  const h = harness({ bot, members: [member(1)], events: [event(1)] });
  await startManual(h);
  const ev = h.db.events[0];
  h.clock.now += 9000;
  await h.call('GET', '/api/shotcaller/status');            // an officer's dashboard read fills the UI cache
  const readsBefore = h.sessionReads();
  bot.move(U(1), V3, V5);
  h.clock.now += 1000;
  await h.check(1);
  // S4/GH-X03: + the check's own /session re-read after /voice-presence (both fresh, never the UI cache).
  assert.equal(h.sessionReads(), readsBefore + 2, 'attendance made its own /session read (and its GH-X03 re-read)');
  assert.equal(ev.voiceTracking.seen[U(1)].channelId, V5, 'no pre-move cached snapshot');
  assert.equal(ev.voiceTracking.seen[U(1)].lastSeenAt, h.clock.now);
});

test('VA-02c: a delayed older producer sample neither regresses attribution nor moves lastSeenAt to now', async () => {
  const bot = makeBot({ channels: [{ id: V3, name: 'Voice 3' }, { id: V5, name: 'Voice 5' }] });
  bot.sampledAt = true;
  bot.set(V3, [U(1)]);
  const stale = bot.sessionBody(NOW - 1000);                 // captured before the move
  bot.move(U(1), V3, V5);
  const h = harness({ bot, members: [member(1)], events: [event(1)] });
  await startManual(h);
  const ev = h.db.events[0];
  const before = { ...ev.voiceTracking.seen[U(1)] };
  assert.equal(before.channelId, V5);
  h.clock.now += 10000;
  await h.check(1, stale);                                   // older sample delivered late
  const seen = ev.voiceTracking.seen[U(1)];
  assert.equal(seen.channelId, V5);
  assert.equal(seen.lastSeenAt, before.lastSeenAt);
  assert.equal(ev.voiceTracking.checksDone, 1, 'an out-of-order sample is not a successful check');
  assert.equal(ev.voiceTracking.checkErrors, 1);
});

test('VA-02d: duplicate delivery of an already accepted snapshot is idempotent', async () => {
  const bot = makeBot({ channels: [{ id: V3, name: 'Voice 3' }] });
  bot.sampledAt = true;
  bot.set(V3, [U(1)]);
  const h = harness({ bot, members: [member(1)], events: [event(1)] });
  const snapshot = bot.sessionBody(NOW);
  h.api.beginVoiceTracking(h.db.events[0], snapshot, [], { manual: true });
  for (let i = 0; i < 20; i++) await Promise.resolve();
  const ev = h.db.events[0];
  assert.equal(ev.voiceTracking.checksDone, 1);
  h.clock.now += 10000;
  await h.check(1, snapshot);                                // same observation delivered again
  await h.check(1, structuredClone(snapshot));
  assert.equal(ev.voiceTracking.checksDone, 1, 'a repeated observation never counts as another check');
  assert.equal(ev.voiceTracking.active, true);
  assert.equal(Object.keys(ev.voiceTracking.seen).length, 1);
});

test('VA-02e: one user in two session channels of one snapshot is rejected, not resolved by array order', async () => {
  const bot = makeBot({ channels: [{ id: V5, name: 'Voice 5' }, { id: V3, name: 'Voice 3' }] });
  bot.set(V5, [U(1)]);
  const h = harness({ bot, members: [member(1)], events: [event(1)] });
  await startManual(h);
  const ev = h.db.events[0];
  bot.set(V3, [U(1)]);                                       // malformed: U1 now listed in both channels
  h.clock.now += 10000;
  await h.check(1);
  assert.equal(ev.voiceTracking.checksDone, 1, 'conflicting snapshot does not consume a check');
  assert.equal(ev.voiceTracking.checkErrors, 1);
  assert.equal(ev.voiceTracking.seen[U(1)].channelId, V5, 'previous accepted attribution kept');
});

// ------------------------------------------------------------------------------------------------ VA-03
test('VA-03a: session channel label is the real Discord name, not the session ordinal; ID stays the key', async () => {
  const bot = makeBot({ channels: [{ id: CH(1), name: 'Command' }, { id: CH(2), name: 'Voice 2' }, { id: V5, name: 'Voice 5' }] });
  bot.set(V5, [U(1)]);
  const h = harness({ bot, members: [member(1)], events: [event(1)] });
  await startManual(h);
  const vt = h.db.events[0].voiceTracking;
  assert.equal(vt.seen[U(1)].channelId, V5);
  assert.equal(vt.seen[U(1)].channelLabel, 'Voice 5');
  assert.equal(vt.seen[U(1)].channelName, 'Voice 5', 'name captured at observation time');
  const row = vt.channels.find((c) => c.channelId === V5);
  assert.equal(row.label, 'Voice 5');
  assert.equal(row.sessionIndex, 3, 'session position kept separately, never as the label');
});

test('VA-03b: an extra channel without a reported name gets a neutral ID-based label', async () => {
  const bot = makeBot({ channels: [{ id: V3, name: 'Voice 3' }] });
  bot.set(V7, [U(1)]);
  const h = harness({ bot, members: [member(1)], events: [event(1)], settings: { voiceTrackExtraChannelIds: [V7] } });
  await startManual(h);
  const vt = h.db.events[0].voiceTracking;
  assert.equal(vt.seen[U(1)].channelLabel, 'Voice channel …000007');
  assert.equal(vt.seen[U(1)].channelName, null);
  assert.equal(vt.channels.find((c) => c.channelId === V7).label, 'Voice channel …000007');
});

test('VA-03c: two monitored channels with the same name stay distinguishable', async () => {
  const bot = makeBot({ channels: [{ id: V3, name: 'Raid' }, { id: V5, name: 'Raid' }] });
  bot.set(V3, [U(1)]); bot.set(V5, [U(2)]);
  const h = harness({ bot, members: [member(1), member(2)], events: [event(1)] });
  await startManual(h);
  const vt = h.db.events[0].voiceTracking;
  const a = vt.seen[U(1)].channelLabel, b = vt.seen[U(2)].channelLabel;
  assert.notEqual(a, b);
  assert.match(a, /^Raid/); assert.match(b, /^Raid/);
});

test('VA-03d: a rename mid-run never reinterprets an earlier sighting', async () => {
  const bot = makeBot({ channels: [{ id: V3, name: 'Voice 3' }, { id: V5, name: 'Voice 5' }] });
  bot.set(V5, [U(1)]);
  const h = harness({ bot, members: [member(1)], events: [event(1)] });
  await startManual(h);
  const vt = h.db.events[0].voiceTracking;
  bot.move(U(1), V5, null);                                  // U1 leaves, then Voice 5 is renamed
  bot.channels[1].name = 'Renamed';
  h.clock.now += 10000;
  await h.check(1);
  assert.equal(vt.seen[U(1)].channelLabel, 'Voice 5', 'historic sighting keeps the name it was seen under');
  assert.equal(vt.channels.find((c) => c.channelId === V5).label, 'Renamed');
});

// ------------------------------------------------------------------------------------------------ VA-04
test('VA-04a: a monitored channel without a presence array after startup does not consume a check', async () => {
  const bot = makeBot({ channels: [{ id: V3, name: 'Voice 3' }, { id: V5, name: 'Voice 5' }] });
  const h = harness({ bot, members: [member(1)], events: [event(1)] });
  await startManual(h);
  const ev = h.db.events[0];
  bot.sessionHook = (body) => { body.parties.forEach((p) => { if (p.channelId === V5) { delete p.connectedStates; delete p.connectedUserIds; } }); return body; };
  h.clock.now += 10000;
  await h.check(1);
  assert.equal(ev.voiceTracking.checksDone, 1);
  assert.equal(ev.voiceTracking.checkErrors, 1);
  assert.match(ev.voiceTracking.lastError, new RegExp(V5));
});

test('VA-04b: a monitored channel omitted from later reads never completes the run', async () => {
  const bot = makeBot({ channels: [{ id: V3, name: 'Voice 3' }, { id: V5, name: 'Voice 5' }] });
  bot.set(V3, [U(1)]);
  const h = harness({ bot, members: [member(1)], events: [event(1)] });
  await startManual(h);
  const ev = h.db.events[0];
  bot.sessionHook = (body) => ({ ...body, parties: body.parties.filter((p) => p.channelId !== V5) });
  for (let i = 0; i < 5; i++) { h.clock.now += 10000; await h.check(1); }
  assert.equal(ev.voiceTracking.active, false);
  assert.equal(ev.voiceTracking.incomplete, true, 'unverified channel => incomplete, never successful');
  assert.equal(ev.voiceTracking.finishReason, 'presence-unavailable');
  assert.equal(ev.attendanceTracked, false);
  assert.deepEqual(ev.attended, [1], 'sightings accepted before the gap are kept');
  assert.ok(ev.voiceTracking.channels.some((c) => c.channelId === V5), 'the monitored channel stays listed');
});

test('VA-04c: a deleted/inaccessible session channel is unknown, not empty', async () => {
  const bot = makeBot({ channels: [{ id: V3, name: 'Voice 3' }, { id: V5, name: 'Voice 5' }] });
  const h = harness({ bot, members: [member(1)], events: [event(1)] });
  await startManual(h);
  const ev = h.db.events[0];
  bot.missingFromPresence.add(V5);                           // session payload still lists V5 with [] (stale channel object)
  h.clock.now += 10000;
  await h.check(1);
  assert.equal(ev.voiceTracking.checksDone, 1);
  assert.equal(ev.voiceTracking.checkErrors, 1);
});

test('VA-04d: the monitored set is fixed per run (extra removed from settings mid-run is still required)', async () => {
  const bot = makeBot({ channels: [{ id: V3, name: 'Voice 3' }] });
  const h = harness({ bot, members: [member(1)], events: [event(1)], settings: { voiceTrackExtraChannelIds: [V7] } });
  await startManual(h);
  const ev = h.db.events[0];
  h.db.settings.voiceTrackExtraChannelIds = [];
  bot.missingFromPresence.add(V7);
  h.clock.now += 10000;
  await h.check(1);
  assert.equal(ev.voiceTracking.checksDone, 1, 'removing the pick mid-run must not make the gap invisible');
  assert.deepEqual([...ev.voiceTracking.monitored.extra], [V7]);   // spread: array comes from the VM realm
});
