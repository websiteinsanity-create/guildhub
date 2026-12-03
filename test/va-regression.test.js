'use strict';
// Scenario coverage around the VA-02/03/04 fix: duplicate delivery, empty vs incomplete, multiple sessions,
// reconnect with a new session id, event start without a session, manual fallback, partial integration
// failures, mute/deaf settings, start offset, upgrade of an RC4-persisted run, historic labels and the
// 12-channel/100-user load case. Fake Shotcaller 4.6.0 transport from test/va-harness.js; fictional IDs.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const attendanceFinal = require(path.join(__dirname, '..', 'attendance-finality.js'));
const { harness, makeBot, flush, event, member, startManual, NOW, CH, U, st } = require('./va-harness');

const V3 = CH(3), V5 = CH(5), V7 = CH(7), V8 = CH(8);
const run3 = async (h, id = 1) => { for (let i = 0; i < 2; i++) { h.clock.now += 10000; await h.check(id); } };

// ------------------------------------------------------------------------------------- duplicates
test('identical duplicate channel entries and repeated users in one response are collapsed, not double-counted', async () => {
  const bot = makeBot({ channels: [{ id: V3, name: 'Voice 3' }] });
  bot.set(V3, [U(1)]);
  bot.sessionHook = (b) => ({ ...b, parties: [...b.parties, structuredClone(b.parties[0])] });
  bot.presenceHook = (b) => ({ channels: [...b.channels, ...structuredClone(b.channels)].map((c) => ({ ...c, connectedStates: [...c.connectedStates, ...c.connectedStates] })) });
  const h = harness({ bot, members: [member(1)], events: [event(1)] });
  await startManual(h);
  await run3(h);
  const ev = h.db.events[0];
  assert.equal(ev.voiceTracking.checksDone, 3);
  assert.deepEqual(ev.attended, [1]);
  assert.equal(Object.keys(ev.voiceTracking.seen).length, 1);
});

test('conflicting duplicate entries for one channel make the check incomplete', async () => {
  const bot = makeBot({ channels: [{ id: V3, name: 'Voice 3' }] });
  const h = harness({ bot, members: [member(1)], events: [event(1)] });
  await startManual(h);
  bot.presenceHook = (b) => ({ channels: [...b.channels, { channelId: V3, found: true, connectedStates: [st(U(1))] }] });
  h.clock.now += 10000; await h.check(1);
  const vt = h.db.events[0].voiceTracking;
  assert.equal(vt.checksDone, 1);
  assert.equal(vt.checkErrors, 1);
});

test('the same user in two channels of one presence response is rejected; previous attribution kept', async () => {
  const bot = makeBot({ channels: [{ id: V3, name: 'Voice 3' }] });
  bot.set(V3, [U(1)]);
  const h = harness({ bot, members: [member(1)], events: [event(1)], settings: { voiceTrackExtraChannelIds: [V7] } });
  await startManual(h);
  bot.presenceHook = (b) => ({ channels: b.channels.map((c) => c.channelId === V7 ? { ...c, connectedStates: [st(U(1))] } : c) });
  h.clock.now += 10000; await h.check(1);
  const vt = h.db.events[0].voiceTracking;
  assert.equal(vt.checksDone, 1);
  assert.equal(vt.seen[U(1)].channelId, V3);
});

test('a duplicate timer/watchdog delivery while a check is in flight is ignored', async () => {
  const bot = makeBot({ channels: [{ id: V3, name: 'Voice 3' }] });
  bot.set(V3, [U(1)]);
  const h = harness({ bot, members: [member(1)], events: [event(1)] });
  await startManual(h);
  h.clock.now += 10000;
  await Promise.all([h.check(1), h.check(1), ...h.tickHooks.map((fn) => fn())]);
  await flush();
  assert.equal(h.db.events[0].voiceTracking.checksDone, 2, 'one more check, not three');
});

test('exactly three complete distinct observations finalize once; later deliveries change nothing', async () => {
  const bot = makeBot({ channels: [{ id: V3, name: 'Voice 3' }] });
  bot.set(V3, [U(1)]);
  const h = harness({ bot, members: [member(1), member(2)], events: [event(1)] });
  await startManual(h);
  await run3(h);
  const ev = h.db.events[0];
  assert.equal(ev.voiceTracking.checksDone, 3);
  assert.equal(h.writes(), 1);
  const snapshot = JSON.stringify(ev);
  bot.set(V3, [U(1), U(2)]);
  h.clock.now += 10000; await h.check(1); await h.check(1, bot.sessionBody(h.clock.now));
  assert.equal(JSON.stringify(ev), snapshot);
  assert.equal(h.writes(), 1);
});

// ------------------------------------------------------------------------------------- empty vs incomplete
test('verified empty channels are complete: three empty checks finalize tracked with zero attendees', async () => {
  const bot = makeBot({ channels: [{ id: V3, name: 'Voice 3' }, { id: V5, name: 'Voice 5' }] });
  const h = harness({ bot, members: [member(1)], events: [event(1)], settings: { voiceTrackExtraChannelIds: [V7] } });
  await startManual(h);
  await run3(h);
  const ev = h.db.events[0];
  assert.equal(ev.attendanceTracked, true);
  assert.deepEqual(ev.attended, []);
  assert.equal(ev.voiceTracking.incomplete, false);
  assert.deepEqual([...ev.voiceTracking.channels.map((c) => c.empty)], [true, true, true]);
});

test('unknown is not empty: found:false, missing arrays or missing entries never count, and never mark absent', async () => {
  for (const breakIt of [
    (bot) => bot.missingFromPresence.add(V5),
    (bot) => { bot.presenceHook = (b) => ({ channels: b.channels.filter((c) => c.channelId !== V5) }); },
    (bot) => { bot.presenceHook = (b) => ({ channels: b.channels.map((c) => c.channelId === V5 ? { channelId: V5, found: true } : c) }); },
    (bot) => { bot.presenceHook = () => ({}); },
  ]) {
    const bot = makeBot({ channels: [{ id: V3, name: 'Voice 3' }, { id: V5, name: 'Voice 5' }] });
    bot.set(V3, [U(1)]);
    const h = harness({ bot, members: [member(1), member(2)], events: [event(1, { attended: [2] })] });
    await startManual(h);
    breakIt(bot);
    for (let i = 0; i < 5; i++) { h.clock.now += 10000; await h.check(1); }
    const ev = h.db.events[0];
    assert.equal(ev.voiceTracking.incomplete, true);
    assert.equal(ev.attendanceTracked, false, 'incomplete tracking is never marked successful');
    assert.deepEqual([...ev.attended].sort(), [1, 2], 'accepted sightings and earlier attendance kept; nobody removed');
    assert.equal(ev.lastSetAttendedOpts.skipReevaluate, true);
    assert.equal(attendanceFinal(ev, NOW + 864e5), false);
  }
});

// ------------------------------------------------------------------------------------- sessions
test('multiple events on one session use their own frozen channel sets independently', async () => {
  const bot = makeBot({ channels: [{ id: V3, name: 'Voice 3' }] });
  bot.set(V3, [U(1)]); bot.set(V7, [U(2)]); bot.set(V8, [U(3)]);
  const h = harness({ bot, members: [member(1), member(2), member(3)], events: [event(1, { voiceTrackExtraChannelIds: [V7] }), event(2, { voiceTrackExtraChannelIds: [V8] })] });
  await startManual(h, 1); await startManual(h, 2);
  const [a, b] = h.db.events;
  assert.deepEqual([...a.voiceTracking.monitored.extra], [V7]);
  assert.deepEqual([...b.voiceTracking.monitored.extra], [V8]);
  bot.missingFromPresence.add(V8);                           // only event 2's extra breaks
  for (let i = 0; i < 2; i++) { h.clock.now += 10000; await h.check(1); await h.check(2); }
  assert.equal(a.voiceTracking.checksDone, 3); assert.deepEqual([...a.attended].sort(), [1, 2]);
  assert.equal(b.voiceTracking.checksDone, 1); assert.equal(b.voiceTracking.checkErrors, 2); assert.equal(b.voiceTracking.active, true);
  assert.ok(!a.attended.includes(3), "event 2's extra never leaks into event 1");
});

test('reconnect/recovery with a new session id stays incomplete and new occupants do not leak in', async () => {
  const bot = makeBot({ channels: [{ id: V3, name: 'Voice 3' }] });
  bot.set(V3, [U(1)]);
  const h = harness({ bot, members: [member(1), member(2)], events: [event(1)] });
  await startManual(h);
  bot.sessionId = 'session-restored';                        // 4.6.0 restores sessions with a NEW id after a bot restart
  bot.set(V3, [U(1), U(2)]);
  h.clock.now += 10000; await h.check(1);
  const ev = h.db.events[0];
  assert.equal(ev.voiceTracking.finishReason, 'session-changed');
  assert.equal(ev.voiceTracking.incomplete, true);
  assert.equal(ev.attendanceTracked, false);
  assert.deepEqual(ev.attended, [1]);
  assert.equal(ev.voiceTracking.seen[U(2)], undefined);
});

test('legacy sessions without an id: a changed channel set is a different session (incomplete)', async () => {
  const bot = makeBot({ sessionId: null, channels: [{ id: V3, name: 'Voice 3' }] });
  const h = harness({ bot, members: [member(1)], events: [event(1)] });
  await startManual(h);
  bot.channels.push({ id: V5, name: 'Voice 5' });
  h.clock.now += 10000; await h.check(1);
  assert.equal(h.db.events[0].voiceTracking.finishReason, 'session-changed');
});

test('main gateway not ready and transitioning states retry without consuming checks (unchanged)', async () => {
  const bot = makeBot({ channels: [{ id: V3, name: 'Voice 3' }] });
  const h = harness({ bot, members: [member(1)], events: [event(1)] });
  await startManual(h);
  bot.gatewayReady = false; h.clock.now += 10000; await h.check(1);
  bot.gatewayReady = true; bot.sessionState = 'starting'; h.clock.now += 10000; await h.check(1);
  const vt = h.db.events[0].voiceTracking;
  assert.equal(vt.checksDone, 1); assert.equal(vt.checkErrors, 2); assert.equal(vt.active, true);
});

test('relay audio trouble alone does not invalidate main-bot occupancy; it is recorded for diagnostics', async () => {
  const bot = makeBot({ channels: [{ id: V3, name: 'Voice 3' }, { id: V5, name: 'Voice 5' }] });
  bot.set(V5, [U(1)]);
  const h = harness({ bot, members: [member(1)], events: [event(1)] });
  await startManual(h);
  bot.channels[1].relayDown = true;
  h.clock.now += 10000; await h.check(1);
  const vt = h.db.events[0].voiceTracking;
  assert.equal(vt.checksDone, 2);
  assert.deepEqual([...vt.relayIssueChannelIds], [V5]);
});

// ------------------------------------------------------------------------------------- no session / manual fallback
test('scheduled start without an active session fails safely and leaves attendance untouched (unchanged)', async () => {
  const bot = makeBot({ channels: [{ id: V3, name: 'Voice 3' }] });
  bot.active = false;
  const ev = event(1, { start: new Date(NOW + 1000).toISOString(), createdAt: NOW, voiceTrackAuto: true, attended: [7] });
  const h = harness({ bot, members: [member(1)], events: [ev] });
  h.clock.now += 1000;
  for (const fn of h.tickHooks) await fn();
  assert.equal(ev.voiceTracking, undefined);
  assert.equal(ev.voiceTrackAuto, false);
  assert.equal(ev.voiceAutoStart.status, 'failed');
  assert.match(ev.voiceAutoStart.reason, /No active Shotcaller session/);
  assert.deepEqual(ev.attended, [7]);
});

test('manual fallback: an incomplete run stays provisional and Track again / finish still work', async () => {
  const bot = makeBot({ channels: [{ id: V3, name: 'Voice 3' }] });
  bot.set(V3, [U(1)]);
  const h = harness({ bot, members: [member(1), member(2)], events: [event(1)] });
  await startManual(h);
  bot.failPresence = { status: 500, error: 'boom' };
  for (let i = 0; i < 5; i++) { h.clock.now += 10000; await h.check(1); }
  const ev = h.db.events[0];
  assert.equal(ev.voiceTracking.finishReason, 'presence-unavailable');
  assert.equal(attendanceFinal(ev, NOW + 864e5), false, 'incomplete tracking is not final');
  bot.failPresence = null; bot.set(V3, [U(2)]);
  const restarted = await h.call('POST', '/api/events/:id/voice-track/restart');
  await flush();
  assert.equal(restarted.voiceTracking.startSource, 'manual');
  await run3(h);
  assert.deepEqual(ev.attended, [2], 'Track again rebuilds from the undo snapshot and a fresh complete run');
  assert.equal(ev.voiceTracking.incomplete, false);
  // An officer can still finish a run by hand at any point; the officer's choice is not a tracking failure.
  ev.voiceTracking = null; ev.attendanceTracked = false;
  await startManual(h);
  h.call('POST', '/api/events/:id/voice-track/finish');
  assert.equal(ev.voiceTracking.active, false);
  assert.equal(ev.voiceTracking.finishReason, 'completed');
});

// ------------------------------------------------------------------------------------- partial integration failure
test('5xx, 503 and timeouts on either route retry without consuming checks, then recover', async () => {
  const bot = makeBot({ channels: [{ id: V3, name: 'Voice 3' }] });
  bot.set(V3, [U(1)]);
  const h = harness({ bot, members: [member(1)], events: [event(1)], settings: { voiceTrackExtraChannelIds: [V7] } });
  await startManual(h);
  const vt = h.db.events[0].voiceTracking;
  for (const [route, failure] of [['failPresence', { status: 500, error: 'x' }], ['failPresence', 'timeout'], ['failSession', { status: 503, error: 'Discord gateway is not ready' }], ['failSession', 'timeout']]) {
    bot[route] = failure; h.clock.now += 10000; await h.check(1); bot[route] = null;
  }
  assert.equal(vt.checksDone, 1);
  assert.equal(vt.checkErrors, 4);
  assert.equal(vt.active, true);
  await run3(h);
  assert.equal(vt.checksDone, 3);
  assert.equal(vt.incomplete, false);
  assert.deepEqual(h.db.events[0].attended, [1]);
});

// ------------------------------------------------------------------------------------- unchanged settings
test('mute/deaf interpretation is unchanged: muted sightings are logged but not credited until eligible', async () => {
  const bot = makeBot({ channels: [{ id: V3, name: 'Voice 3' }] });
  bot.set(V3, [st(U(1), true, false), st(U(2), false, true)]);
  const h = harness({ bot, members: [member(1), member(2)], events: [event(1)], settings: { voiceAttendanceIgnoreMuted: true, voiceAttendanceIgnoreDeafened: true } });
  await startManual(h);
  const vt = h.db.events[0].voiceTracking;
  assert.equal(vt.seen[U(1)].credited, false); assert.equal(vt.seen[U(1)].muted, true);
  bot.set(V3, [st(U(1)), st(U(2), false, true)]);
  await run3(h);
  assert.deepEqual(h.db.events[0].attended, [1]);
  assert.equal(vt.seen[U(1)].credited, true); assert.equal(vt.seen[U(1)].mutedAtCredit, false);
  assert.equal(vt.seen[U(2)].credited, false); assert.equal(vt.seen[U(2)].deafened, true);
});

test('union semantics unchanged: one sighting in any complete check is enough', async () => {
  const bot = makeBot({ channels: [{ id: V3, name: 'Voice 3' }] });
  bot.set(V3, [U(1)]);
  const h = harness({ bot, members: [member(1)], events: [event(1)] });
  await startManual(h);
  bot.set(V3, []);
  await run3(h);
  const ev = h.db.events[0];
  assert.deepEqual(ev.attended, [1]);
  assert.equal(ev.voiceTracking.seen[U(1)].lastSeenAt, NOW, 'last seen stays at the real sighting time');
});

test('voiceTrackStartOffsetMinutes gate is unchanged: no reads before the gate', async () => {
  const bot = makeBot({ channels: [{ id: V3, name: 'Voice 3' }] });
  const ev = event(1, { start: new Date(NOW).toISOString(), voiceTrackStartOffsetMinutes: 10 });
  const h = harness({ bot, members: [member(1)], events: [ev] });
  h.api.beginVoiceTracking(ev, bot.sessionBody(NOW), []);
  await flush();
  assert.equal(ev.voiceTracking.gateAt, NOW + 600000);
  assert.equal(ev.voiceTracking.checksDone, 0);
  assert.equal(h.presenceReads(), 0);
  assert.equal([...h.timers.values()][0].ms, 600000);
});

// ------------------------------------------------------------------------------------- upgrade / history
test('an RC4-persisted active run without a frozen set freezes it at the next verified check', async () => {
  const bot = makeBot({ channels: [{ id: V3, name: 'Voice 3' }] });
  bot.set(V3, [U(1)]);
  const ev = event(1, { voiceTracking: { runId: 'rc4-run', sessionBinding: 'id:session-a', legacyIdentity: false, gateAt: NOW - 1000, startSource: 'automatic', active: true, partyChannels: [], seen: {}, sessionSeen: [], channels: [], checksDone: 1, startedAt: NOW - 11000, finishedAt: null } });
  const h = harness({ bot, members: [member(1)], events: [ev] });
  for (const fn of h.tickHooks) await fn();                  // watchdog resumes the persisted run
  await flush();
  // S4 / GH-X09 (changed assertion): this run persisted NO coverage (partyChannels/channels empty). Freezing it from
  // the current parties ('upgrade') is exactly the silent coverage reduction GH-X09 reports. It is now incomplete
  // and takes the Decision 04 one-restart path; the restarted attempt freezes its set at its own start.
  assert.equal(ev.voiceTracking.finishReason, 'coverage-unverifiable');
  assert.equal(ev.voiceTracking.checksDone, 1, 'no check counted on unverifiable coverage');
  assert.equal(ev.voiceTracking.track.restarts, 1);
  for (const fn of h.tickHooks) await fn();
  for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
  const vt = h.db.events[0].voiceTracking;
  assert.equal(vt.monitored.frozenBy, 'start');
  assert.deepEqual([...vt.monitored.session], [V3]);
  assert.equal(vt.attempt, 2);
  assert.equal(vt.checksDone, 1);
});

test('historic sightings are never relabelled from current channel names', async () => {
  const old = { id: 9, title: 'Old', start: new Date(NOW - 864e5).toISOString(), attended: [1], attendanceTracked: true,
    voiceTracking: { active: false, finishedAt: NOW - 864e5, checksDone: 3, channels: [{ channelId: V5, label: 'Channel 3', empty: false }], seen: { [U(1)]: { credited: true, channelId: V5, channelLabel: 'Channel 3', lastSeenAt: NOW - 864e5 } } } };
  const before = JSON.stringify(old);
  const bot = makeBot({ channels: [{ id: V5, name: 'Voice 5' }] });
  bot.set(V5, [U(1)]);
  const h = harness({ bot, members: [member(1)], events: [event(1), old] });
  await startManual(h);
  await run3(h);
  assert.equal(JSON.stringify(old), before);
  assert.equal(h.db.events[0].voiceTracking.seen[U(1)].channelLabel, 'Voice 5');
});

// ------------------------------------------------------------------------------------- load
test('12 session channels + 2 extras x 100 users with moves: one coherent read per check, correct attribution', async () => {
  const channels = Array.from({ length: 12 }, (_, i) => ({ id: CH(10 + i), name: 'Party ' + (i + 1) }));
  const extras = [CH(40), CH(41)];
  const members = Array.from({ length: 100 }, (_, i) => member(i + 1));
  const bot = makeBot({ channels });
  bot.step = 5;
  const place = (shift) => { for (const id of [...channels.map((c) => c.id), ...extras]) bot.set(id, []); members.forEach((m, i) => { const ids = [...channels.map((c) => c.id), ...extras]; bot.connected[ids[(i + shift) % 14]].push(st(m.owner, i % 10 === 0, (i + shift) % 25 === 0)); }); };
  place(0);
  const h = harness({ bot, members, events: [event(1)], settings: { voiceTrackExtraChannelIds: extras, voiceAttendanceIgnoreDeafened: true } });
  const t0 = process.hrtime.bigint();
  await startManual(h);
  place(1); h.clock.now += 10000; await h.check(1);
  place(2); bot.sessionHook = (b) => { bot.sessionHook = null; place(3); return b; };   // a mass move between the two reads
  h.clock.now += 10000; await h.check(1);
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  const ev = h.db.events[0], vt = ev.voiceTracking;
  assert.equal(vt.checksDone, 3);
  assert.equal(vt.incomplete, false);
  assert.equal(Object.keys(vt.seen).length, 100);
  assert.equal(ev.attended.length, 100, 'deafened in one check but eligible in another still counts (union)');
  const ids = [...channels.map((c) => c.id), ...extras];
  members.forEach((m, i) => assert.equal(vt.seen[m.owner].channelId, ids[(i + 3) % 14], 'newest observation wins'));
  const presence = bot.requests.filter((r) => r.path.endsWith('/voice-presence'));
  assert.equal(presence.length, 4, 'startup validation of the extras (unchanged) + one presence read per check');
  assert.deepEqual(presence[0].query.split(','), extras);
  for (const p of presence.slice(1)) assert.deepEqual(p.query.split(',').sort(), [...ids].sort());
  assert.equal(vt.channels.length, 14);
  assert.equal(vt.channels[0].label, 'Party 1');
  assert.equal(vt.channels[13].label, 'Voice channel …000041');
  assert.ok(ms < 2000, 'load case completes quickly (' + ms.toFixed(1) + ' ms)');
});

// ------------------------------------------------------------------------------------- popup (proposed public/app.js hunk)
test('popup groups by channel ID, keeps stored labels for older entries and shows the last-seen time', () => {
  const fs = require('node:fs'), vm = require('node:vm');
  const app = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
  const code = app.slice(app.indexOf('function voiceSeenShortReason('), app.indexOf('function voiceSeenDialog('));
  const box = { S: { settings: {} }, esc: (s) => String(s).replaceAll('<', '&lt;'), fmtTime: (t) => new Date(t).toISOString().slice(11, 16) };
  vm.createContext(box); vm.runInContext(code, box);
  const ev = { voiceTracking: { channels: [{ channelId: V5, label: 'Voice 5' }] } };
  const seen = [{ ownerId: U(1), memberName: 'A', credited: true, channelId: V5, channelLabel: 'Voice 5', lastSeenAt: NOW },
    { ownerId: U(2), memberName: 'B', credited: true, channelId: V3, channelLabel: 'Channel 3', lastSeenAt: NOW }];
  const groups = box.voiceSeenByChannel(ev, seen);
  assert.deepEqual(groups.map((g) => g.label), ['Voice 5', 'Channel 3'], 'stored historic label, not "Other" and not a current name');
  assert.match(box.voiceSeenEntryLabel(seen[0]), /last seen 19:00/);
});
