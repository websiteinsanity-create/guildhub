'use strict';
// S4 (ARCHITECTURE-FREEZE-R §3.6): legacy-path continuity and evidence on the 4.6.0 routes.
//   GH-X03  one check = session read -> presence read -> session re-read (same sessionId + generation)
//   GH-X08  ordering by an in-process capture sequence, never by GuildHub's wall clock
//   GH-X09  an upgraded in-flight run without trustworthy persisted coverage never silently loses coverage
//   D04     one persisted automatic restart per logical track, terminal lockout, admin notice, manual resolution
//   D05     reliable same-event partial/earlier-attempt sightings kept (deduplicated); only complete checks count
// Each test was run against the seed (s2-frozen) first and failed there; see CHANGES-s4.md §5.1.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { harness, makeBot, flush, event, member, startManual, NOW, CH, U, st } = require('./va-harness');

const twoChannels = () => makeBot({ channels: [{ id: CH(1), name: 'Party A' }, { id: CH(2), name: 'Party B' }] });
async function completeRun(h, id = 1) { await h.check(id); await h.check(id); }

test('GH-X03: a session replaced between the session read and the presence read never counts or records', async () => {
  const bot = twoChannels();
  bot.set(CH(1), [U(1)]);
  const h = harness({ bot, members: [member(1), member(2)], events: [event(1)] });
  await startManual(h);                                   // check 1 complete on session-a
  assert.equal(h.db.events[0].voiceTracking.checksDone, 1);
  // During check 2: /session answers for session-a, then the bot restarts (new session id, same channel ids) and
  // a different person sits in the channel by the time /voice-presence answers.
  bot.presenceHook = (body) => { bot.sessionId = 'session-b'; bot.set(CH(1), [U(2)]); return bot.presenceBody(body.channels.map((c) => c.channelId)); };
  await h.check(1);
  const vt = h.db.events[0].voiceTracking;
  assert.equal(vt.checksDone, 1, 'the mixed check must not advance the success counter');
  assert.ok(!vt.sessionSeen.includes(2), 'occupancy from the replacement session is never credited to the old run');
  assert.equal(vt.seen[U(2)], undefined, 'nor recorded as a sighting');
  assert.ok(!(vt.partialSeen || []).includes(2), 'nor kept as partial evidence');
});

test('GH-X03: the re-read must report the same generation (channel set) as the first read', async () => {
  const bot = twoChannels();
  bot.set(CH(1), [U(1)]);
  const h = harness({ bot, members: [member(1)], events: [event(1)] });
  await startManual(h);
  bot.presenceHook = (body) => { const r = bot.presenceBody(body.channels.map((c) => c.channelId)); bot.channels.push({ id: CH(3), name: 'Party C' }); return r; };
  await h.check(1);
  assert.equal(h.db.events[0].voiceTracking.checksDone, 1, 'a topology change inside one check makes it incomplete');
  assert.match(h.db.events[0].voiceTracking.lastError, /changed during the check/);
});

test('GH-X08: a backward clock step inside one check does not let the older session row win', async () => {
  const bot = twoChannels();
  bot.set(CH(1), [U(1)]);
  const h = harness({ bot, members: [member(1)], events: [event(1)] });
  await startManual(h);
  // Check 2: /session still shows U1 in A; U1 then moves to B and GuildHub's clock steps back one hour before the
  // presence read (NTP correction). Wall-clock ordering would make the session row "newer".
  bot.sessionHook = (body) => { bot.move(U(1), CH(1), CH(2)); return body; };
  bot.presenceHook = (body) => { h.clock.now -= 3600e3; return body; };
  await h.check(1);
  const e = h.db.events[0].voiceTracking.seen[U(1)];
  assert.equal(h.db.events[0].voiceTracking.checksDone, 2);
  assert.equal(e.channelId, CH(2), 'the presence read was captured later and wins');
});

test('GH-X08: a backward clock step between checks does not freeze the last-seen channel', async () => {
  const bot = twoChannels();
  bot.set(CH(1), [U(1)]);
  const h = harness({ bot, members: [member(1)], events: [event(1)] });
  await startManual(h);
  h.clock.now += 120000; await h.check(1);                // check 2 at +120 s, still in A
  assert.equal(h.db.events[0].voiceTracking.seen[U(1)].channelId, CH(1));
  h.clock.now -= 60000;                                   // clock rollback (still after the tracking gate) before check 3
  bot.move(U(1), CH(1), CH(2));
  await h.check(1);
  assert.equal(h.db.events[0].voiceTracking.seen[U(1)].channelId, CH(2), 'the newer capture wins although its wall time is earlier');
});

// RC4-shaped run persisted before the monitored set existed: parties A and B, two accepted checks.
const rc4Run = (extra = {}) => ({ runId: 'rc4-run', sessionBinding: 'id:session-a', gateAt: NOW - 60000, startSource: 'automatic', active: true,
  partyChannels: [{ channelId: CH(1), members: [] }, { channelId: CH(2), members: [] }], seen: {}, sessionSeen: [1],
  channels: [{ channelId: CH(1), label: 'Channel 1' }, { channelId: CH(2), label: 'Channel 2' }], checksDone: 2, startedAt: NOW - 30000, finishedAt: null, ...extra });

test('GH-X09: an upgraded in-flight run keeps its persisted coverage; a third check covering only A never finalizes it complete', async () => {
  const bot = makeBot({ channels: [{ id: CH(1), name: 'Party A' }] });   // party B is gone from /session
  bot.set(CH(1), [U(1)]);
  const ev = event(1, { voiceTracking: rc4Run() });
  const h = harness({ bot, members: [member(1)], events: [ev] });
  await h.tick();                                          // watchdog resumes the run
  const vt = h.db.events[0].voiceTracking;
  assert.deepEqual([...vt.monitored.session].sort(), [CH(1), CH(2)], 'coverage recovered from the persisted party channels');
  assert.equal(vt.monitored.frozenBy, 'recovered');
  assert.equal(vt.checksDone, 2, 'a check missing B is incomplete');
  assert.notEqual(h.db.events[0].attendanceTracked, true);
});

test('GH-X09: a run with no trustworthy persisted coverage is incomplete and takes the one-restart path', async () => {
  const bot = twoChannels();
  bot.set(CH(1), [U(1)]);
  const ev = event(1, { voiceTracking: rc4Run({ partyChannels: undefined, channels: undefined }) });
  const h = harness({ bot, members: [member(1)], events: [ev] });
  await h.tick();
  const vt = h.db.events[0].voiceTracking;
  assert.equal(vt.active, false);
  assert.equal(vt.incomplete, true);
  assert.equal(vt.finishReason, 'coverage-unverifiable');
  assert.equal(vt.track.restarts, 1, 'the one automatic restart is consumed and persisted');
  assert.ok(vt.track.restartPending, 'a restart is pending');
});

test('D04: a session change restarts the logical track once, keeps attempt-1 evidence and finalizes once', async () => {
  const bot = twoChannels();
  bot.set(CH(1), [U(1)]);
  const h = harness({ bot, members: [member(1), member(2)], events: [event(1)] });
  await startManual(h);
  const trackId = h.db.events[0].voiceTracking.trackId;
  assert.ok(trackId);
  bot.sessionId = 'session-b'; bot.set(CH(1), [U(2)]);     // bot crash/cold restore: new session, U1 gone
  await h.check(1);
  let vt = h.db.events[0].voiceTracking;
  assert.equal(vt.finishReason, 'session-changed');
  assert.equal(vt.incomplete, true);
  assert.equal(vt.track.restarts, 1);
  await h.tick();                                          // the scheduler performs the persisted restart
  vt = h.db.events[0].voiceTracking;
  assert.equal(vt.active, true);
  assert.equal(vt.trackId, trackId, 'same logical track');
  assert.equal(vt.attempt, 2);
  assert.equal(vt.sessionBinding, 'id:session-b');
  await completeRun(h);
  vt = h.db.events[0].voiceTracking;
  assert.equal(vt.checksDone, 3);
  assert.equal(vt.incomplete, false);
  assert.deepEqual([...h.db.events[0].attended].sort(), [1, 2], 'attempt-1 evidence (U1) and attempt-2 sightings (U2), each once');
  assert.equal(h.db.events[0].attendanceTracked, true);
  assert.deepEqual([...vt.track.evidence], [], 'temporary evidence cleaned at the terminal commit');
});

test('D04: a second terminal failure locks the track, disables automatic starts, notifies admins once; manual start still works', async () => {
  const bot = twoChannels();
  bot.set(CH(1), [U(1)]);
  const notices = [];
  const h = harness({ bot, members: [member(1)], events: [event(1)], notifyAdmins: async (text) => { notices.push(text); return 'sent'; } });
  await startManual(h);
  bot.sessionId = 'session-b';
  await h.check(1);                                        // failure 1 -> restart pending
  await h.tick();                                          // attempt 2
  bot.sessionId = 'session-c';
  await h.check(1);                                        // failure 2 -> terminal
  await h.tick();
  const ev = h.db.events[0], vt = ev.voiceTracking;
  assert.equal(vt.active, false);
  assert.equal(vt.track.restarts, 1, 'never more than one automatic restart');
  assert.ok(vt.track.lockout, 'terminal lockout persisted');
  assert.equal(ev.voiceTrackAuto, false, 'automatic starts for this track are disabled');
  assert.equal(notices.length, 1, 'administrators notified once');
  assert.doesNotMatch(notices[0], /\d{17,}/, 'the notice carries no Discord IDs');
  assert.equal(vt.track.notice.state, 'sent');
  assert.ok(h.audits.some((a) => a[1] === 'event.voicetrack.lockout'));
  assert.equal(ev.attendanceTracked, false, 'no negative judgement: incomplete attendance is not final');
  await h.tick(); await h.tick();
  assert.equal(notices.length, 1, 'no repeated notice');
  assert.equal(h.db.events[0].voiceTracking.active, false, 'no further automatic restart');
  await startManual(h);                                     // manual resolution remains possible
  assert.equal(h.db.events[0].voiceTracking.active, true);
  assert.equal(h.db.events[0].voiceTracking.startSource, 'manual');
});

test('D04: the restart count survives a GuildHub restart (no second automatic restart after reload)', async () => {
  const bot = twoChannels();
  bot.set(CH(1), [U(1)]);
  const h = harness({ bot, members: [member(1)], events: [event(1)] });
  await startManual(h);
  bot.sessionId = 'session-b';
  await h.check(1);
  await h.tick();
  const persisted = JSON.parse(JSON.stringify(h.db));     // durable db.json at this point
  const h2 = harness({ bot, db: persisted, clock: h.clock });
  bot.sessionId = 'session-c';
  await h2.tick();                                          // watchdog resumes attempt 2 -> session changed again
  const vt = h2.db.events[0].voiceTracking;
  assert.equal(vt.active, false);
  assert.equal(vt.track.restarts, 1);
  assert.ok(vt.track.lockout, 'the persisted allowance was already used: lockout, not another restart');
});

test('D04: the admin notice waits while maintenance forbids discord-notify, then is sent once', async () => {
  const bot = twoChannels();
  let notifyAllowed = false;
  const notices = [];
  const maintenance = { allows: (kind) => kind === 'discord-notify' ? notifyAllowed : true };
  const h = harness({ bot, members: [member(1)], events: [event(1)], maintenance, notifyAdmins: async (t) => { notices.push(t); return 'sent'; } });
  await startManual(h);
  bot.sessionId = 's2'; await h.check(1); await h.tick();
  bot.sessionId = 's3'; await h.check(1); await h.tick();
  assert.equal(notices.length, 0);
  assert.equal(h.db.events[0].voiceTracking.track.notice.state, 'pending');
  notifyAllowed = true;
  await h.tick(); await h.tick();
  assert.equal(notices.length, 1);
  assert.equal(h.db.events[0].voiceTracking.track.notice.state, 'sent');
});

test('D05: a reliable sighting from a partial check is kept as evidence but never counts as a check', async () => {
  const bot = makeBot({ channels: [{ id: CH(1), name: 'Party A' }], extraChannels: [{ id: CH(9), name: 'Main' }] });
  bot.set(CH(1), [U(1)]);
  const h = harness({ bot, members: [member(1), member(2)], events: [event(1, { voiceTrackExtraChannelIds: [CH(9)] })] });
  await startManual(h);                                     // check 1 complete
  bot.set(CH(1), [U(1), U(2)]);
  bot.missingFromPresence.add(CH(9));                       // extra channel unverifiable: check 2 partial
  await h.check(1);
  let vt = h.db.events[0].voiceTracking;
  assert.equal(vt.checksDone, 1, 'a partial check never advances the counter');
  assert.deepEqual([...vt.partialSeen], [2], 'U2 was reliably seen in a verified channel of this session');
  bot.missingFromPresence.delete(CH(9));
  bot.set(CH(1), [U(1)]);                                   // U2 leaves before the next complete checks
  await completeRun(h);
  vt = h.db.events[0].voiceTracking;
  assert.equal(vt.checksDone, 3);
  assert.deepEqual([...h.db.events[0].attended].sort(), [1, 2], 'partial evidence enters the final union, once');
  assert.deepEqual([...vt.partialSeen], [], 'and is cleaned at the terminal commit');
});

test('D05: a partial check from a mismatched or stale observation contributes nothing', async () => {
  const bot = twoChannels();
  bot.set(CH(1), [U(1)]);
  bot.sampledAt = true;
  const h = harness({ bot, members: [member(1), member(3)], events: [event(1)] });
  await startManual(h);
  const frozen = bot.sessionBody(h.clock.now - 5000);       // older producer sample delivered late
  frozen.parties[0].connectedStates = [st(U(3))];
  bot.sessionHook = () => frozen;
  await h.check(1);
  assert.deepEqual([...(h.db.events[0].voiceTracking.partialSeen || [])], []);
  assert.equal(h.db.events[0].voiceTracking.seen[U(3)], undefined);
});

test('D05: duplicate evidence across attempts and partial checks is credited once (no double points path)', async () => {
  const bot = twoChannels();
  bot.set(CH(1), [U(1)]);
  const h = harness({ bot, members: [member(1)], events: [event(1)] });
  await startManual(h);
  bot.sessionId = 'session-b';
  await h.check(1);
  await h.tick();
  await completeRun(h);
  assert.deepEqual([...h.db.events[0].attended], [1]);
  assert.equal(h.db.events[0].voiceTracking.finishReason, 'completed');
});

test('legacy watchdog path: a run without runId takes the one-restart path instead of ending for good', async () => {
  const bot = twoChannels();
  bot.set(CH(1), [U(1)]);
  const ev = event(1, { voiceTracking: rc4Run({ runId: undefined }) });
  const h = harness({ bot, members: [member(1)], events: [ev] });
  await h.tick();
  assert.equal(h.db.events[0].voiceTracking.finishReason, 'legacy-run-needs-restart');
  assert.equal(h.db.events[0].voiceTracking.track.restarts, 1);
  await h.tick();
  assert.equal(h.db.events[0].voiceTracking.active, true, 'restarted once from the beginning');
  await flush();
});
