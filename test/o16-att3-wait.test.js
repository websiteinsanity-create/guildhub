'use strict';
// O16 (owner decision 2026-11-30, ATT-3): on the NEW Attendance path (snapshot consumer, GUILDHUB_ATTENDANCE_SNAPSHOT=1 +
// capability) a Shotcaller 503 (degraded session, recovery, pending party add/create - all answered 503 + Retry-After by
// the producer) is a WAIT, not a failure: it never consumes the existing 5-try retry budget (D04). Waiting runs against a
// separate, bounded wait limit (default 10 minutes, GUILDHUB_ATTENDANCE_WAIT_LIMIT_MS). Only when that limit has expired
// does the attempt end ('wait-expired'), followed by the single automatic restart and then the terminal lockout (D04).
// Every other failure class keeps consuming the budget exactly as before; the legacy path is unchanged.
// Controlled clock (va-harness): the 9- and 10-minute waits take no real time. Fictional IDs only.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { harness, makeBot, event, member, startManual, CH, U } = require('./va-harness');
const GUILD = '111111111111111111';
const MIN = 60000;

function snapshotBot() {
  const bot = makeBot({ channels: [{ id: CH(1), name: 'Party A' }] });
  Object.assign(bot, { epoch: 'epoch-1', rev: 10, snapshotStatus: null, invalid: false });
  bot.sessionHook = (body) => (body.active ? { ...body, capabilities: { attendanceSnapshot: 1 } } : body);
  bot.fetchHook = (u) => {
    if (!u.pathname.endsWith('/attendance-snapshot')) return null;
    if (bot.snapshotStatus) return { status: bot.snapshotStatus, body: { error: 'Voice continuity unavailable.' } };
    const ids = (u.searchParams.get('channels') || '').split(',').filter(Boolean);
    return { body: { observationVersion: bot.invalid ? 99 : 1, guildId: GUILD, sessionId: bot.sessionId, logicalSessionId: 'logical-1', transportSessionId: 'transport-1', sourceEpoch: bot.epoch, revision: bot.rev++,
      sampledAt: new Date().toISOString(), sessionChannelIds: bot.channels.map((c) => c.id),
      channels: ids.map((id) => ({ channelId: id, complete: true, connectedStates: (bot.connected[id] || []).map((s) => ({ ...s })) })) } };
  };
  return bot;
}
const ON = { GUILDHUB_ATTENDANCE_SNAPSHOT: '1' };
const snapReads = (h) => h.bot.requests.filter((r) => r.path.endsWith('/attendance-snapshot')).length;
const vtOf = (h) => h.db.events[0].voiceTracking;
// One scheduled re-check: advance the controlled clock, then run the check the timer would run.
async function after(h, ms) { h.clock.now += ms; await h.check(1); }

test('O16: a degraded/pending 503 for 9 minutes consumes no retry budget; after recovery the track credits normally', async () => {
  const bot = snapshotBot();
  bot.set(CH(1), [U(1)]);
  const h = harness({ bot, env: ON, members: [member(1), member(2)], events: [event(1)] });
  await startManual(h);
  const runId = vtOf(h).runId;
  assert.equal(vtOf(h).observation.mode, 'snapshot');
  assert.equal(vtOf(h).checksDone, 1);
  bot.snapshotStatus = 503;
  let waits = 0;
  for (let t = 0; t < 9 * MIN; t += 30000) { await after(h, 30000); waits++; }   // 18 x 503 over 9 minutes (> 5 = the old budget)
  let vt = vtOf(h);
  assert.equal(vt.active, true, 'the attempt stays open');
  assert.equal(vt.runId, runId, 'no restart');
  assert.equal(vt.checksDone, 1, 'a 503 never counts');
  assert.equal(vt.checkErrors || 0, 0, 'no retry-budget unit was consumed by waiting');
  assert.equal(vt.wait.count, waits);
  assert.ok(vt.wait.ms + (h.clock.now - vt.wait.since) < 10 * MIN);
  assert.equal(vt.checkPhase, 'waiting-for-shotcaller');
  assert.match(vt.lastError, /not ready/i);
  assert.equal(vt.track.restarts, 0);
  // Recovery: the next two complete observations finish the track as usual and credit the member.
  bot.snapshotStatus = null; bot.set(CH(1), [U(1), U(2)]);
  await after(h, 30000); await after(h, 10000);
  vt = vtOf(h);
  assert.equal(vt.checksDone, 3);
  assert.equal(vt.finishReason, 'completed');
  assert.equal(vt.incomplete, false);
  assert.equal(vt.track.restarts, 0, 'no restart after a wait within the limit');
  assert.equal(vt.track.lockout, null);
  assert.equal(vt.wait.since, null, 'the wait closed on recovery');
  assert.deepEqual([...h.db.events[0].attended].sort(), [1, 2]);
});

test('O16: waiting longer than 10 minutes ends the attempt (wait-expired) -> exactly one restart -> terminal lockout; Retry-After never shortened', async () => {
  const bot = snapshotBot();
  bot.set(CH(1), [U(1)]);
  const notices = [];
  const h = harness({ bot, env: ON, members: [member(1)], events: [event(1, { voiceTrackAuto: true })], notifyAdmins: async (t) => { notices.push(t); return 'sent'; } });
  await startManual(h);
  bot.snapshotStatus = 503;
  for (let t = 0; t < 9.5 * MIN; t += 30000) await after(h, 30000);              // waited 9 min 30 s
  let vt = vtOf(h);
  assert.equal(vt.active, true, 'still waiting just before the limit');
  assert.equal(vt.attempt, 1);
  assert.equal(vt.checkErrors || 0, 0);
  // The limit expires between two re-checks: the re-check at/after the deadline ends the attempt WITHOUT another
  // request (Retry-After is never shortened).
  const reads = snapReads(h);
  await after(h, 60000);
  vt = vtOf(h);
  assert.equal(vt.active, false);
  assert.equal(vt.finishReason, 'wait-expired');
  assert.equal(vt.checkErrors || 0, 0, 'expired on the wait limit, not on the retry budget');
  assert.equal(snapReads(h), reads, 'no request at the expiry');
  assert.equal(vt.track.restarts, 1, 'the single automatic restart is allowed');
  assert.ok(vt.track.restartPending);
  assert.equal(vt.track.lockout, null);
  // Scheduler: the persisted restart opens attempt 2 (the /session read itself is fine; the snapshot route still waits).
  await h.tick();
  vt = vtOf(h);
  assert.equal(vt.attempt, 2);
  assert.equal(vt.active, true);
  assert.equal(vt.wait.count, 1, 'the new attempt has its own wait');
  for (let t = 0; t < 9.5 * MIN; t += 30000) await after(h, 30000);
  assert.equal(vtOf(h).active, true, 'attempt 2 waits up to its own limit too');
  await after(h, 60000);
  vt = vtOf(h);
  assert.equal(vt.finishReason, 'wait-expired');
  assert.equal(vt.track.restarts, 1, 'no second restart');
  assert.equal(vt.track.lockout.reason, 'wait-expired', 'terminal lockout (D04)');
  assert.equal(h.db.events[0].voiceTrackAuto, false, 'automatic tracking locked');
  assert.equal(vt.incomplete, true, 'provisional');
  assert.deepEqual([...h.db.events[0].attended], [1], 'the reliable sighting of the first attempt is kept');
  assert.ok(h.audits.some((a) => a[1] === 'event.voicetrack.auto-restart'));
  assert.ok(h.audits.some((a) => a[1] === 'event.voicetrack.lockout'));
  await h.tick(); await h.tick();
  assert.equal(vtOf(h).attempt, 2, 'no third attempt');
});

test('O16: mixed failures - only non-503 failures consume the budget; wait time accumulates per attempt across interruptions', async () => {
  const bot = snapshotBot();
  bot.set(CH(1), [U(1)]);
  const h = harness({ bot, env: ON, members: [member(1)], events: [event(1)] });
  await startManual(h);
  // 4 invalid answers interleaved with many 503s: the budget (5) is not exhausted by the 503s.
  for (let i = 0; i < 4; i++) {
    bot.snapshotStatus = 503; for (let k = 0; k < 3; k++) await after(h, 60000);   // 503 at +0, +60, +120 s of this stretch
    bot.snapshotStatus = null; bot.invalid = true; await after(h, 10000); bot.invalid = false;
  }
  let vt = vtOf(h);
  assert.equal(vt.active, true);
  assert.equal(vt.checkErrors, 4, 'exactly the 4 invalid answers used budget');
  assert.equal(vt.wait.count, 12);
  assert.equal(vt.wait.since, null, 'a non-503 answer closes the open wait');
  assert.equal(vt.wait.ms, 4 * 130000, 'accumulated wait: from each first 503 until the next non-503 answer (4 x 130 s)');
  // Accumulated: another 503 stretch pushes the attempt's total wait over 10 minutes -> wait-expired (not the budget).
  bot.snapshotStatus = 503;
  for (let k = 0; k < 40 && vtOf(h).active; k++) await after(h, 30000);
  vt = vtOf(h);
  assert.equal(vt.finishReason, 'wait-expired');
  assert.equal(vt.checkErrors, 4);
  assert.equal(vt.track.restarts, 1);
  // Attempt 2: a fifth non-503 failure class still ends it on the budget, exactly as before.
  bot.snapshotStatus = null; bot.invalid = true;
  await h.tick();
  for (let k = 0; k < 10 && vtOf(h).active; k++) await after(h, 10000);
  vt = vtOf(h);
  assert.equal(vt.attempt, 2);
  assert.equal(vt.checkErrors, 5);
  assert.equal(vt.finishReason, 'presence-unavailable');
  assert.equal(vt.track.lockout.reason, 'presence-unavailable');
});

test('O16: the wait state survives a GuildHub restart; the limit is not reset', async () => {
  const bot = snapshotBot();
  bot.set(CH(1), [U(1)]);
  const clock = { now: Date.parse('2026-11-25T19:00:00Z') };
  const h = harness({ bot, env: ON, members: [member(1)], events: [event(1)], clock });
  await startManual(h);
  bot.snapshotStatus = 503;
  for (let t = 0; t < 8 * MIN; t += 30000) await after(h, 30000);
  const persisted = JSON.parse(JSON.stringify(h.db));                        // what db.json holds
  assert.ok(Number.isFinite(persisted.events[0].voiceTracking.wait.since));
  const h2 = harness({ bot, env: ON, db: persisted, clock });
  // R11: the unobserved gap since the last 503 (GuildHub not running) is not counted and the first check after the
  // restart is a fresh one; the accumulated 7.5 min still count, so the limit expires ~2.5 min of observed waiting later,
  // far before a reset 10-minute limit would.
  for (let t = 0; t < 3.5 * MIN && h2.db.events[0].voiceTracking.active; t += 30000) { clock.now += 30000; await h2.check(1); }
  assert.equal(h2.db.events[0].voiceTracking.finishReason, 'wait-expired', 'the persisted wait counts after the restart');
});

test('O16: the wait limit is a bounded, configurable constant (default 10 minutes)', async () => {
  for (const [value, expectExpiredAfter] of [[undefined, 10 * MIN], ['abc', 10 * MIN], ['120000', 2 * MIN], ['10', 1000], ['999999999', 30 * MIN]]) {
    const bot = snapshotBot();
    bot.set(CH(1), [U(1)]);
    const env = value === undefined ? ON : { ...ON, GUILDHUB_ATTENDANCE_WAIT_LIMIT_MS: value };
    const h = harness({ bot, env, members: [member(1)], events: [event(1)] });
    await startManual(h);
    bot.snapshotStatus = 503;
    await after(h, 1);
    await after(h, expectExpiredAfter - 2);
    assert.equal(vtOf(h).active, true, `${value}: still waiting just before ${expectExpiredAfter} ms`);
    await after(h, 2);
    assert.equal(vtOf(h).finishReason, 'wait-expired', `${value}: expired at ${expectExpiredAfter} ms`);
  }
});

test('O16 scope: the legacy path and GuildHub\'s own auth hold keep consuming the retry budget', async () => {
  // Legacy (flag off): a 503 from /voice-presence is a failure as before.
  const legacy = makeBot({ channels: [{ id: CH(1), name: 'Party A' }] });
  legacy.set(CH(1), [U(1)]);
  const h = harness({ bot: legacy, members: [member(1)], events: [event(1)] });
  await startManual(h);
  legacy.failPresence = { status: 503, error: 'not ready' };
  for (let i = 0; i < 5; i++) await after(h, 10000);
  assert.equal(vtOf(h).observation.mode, 'legacy');
  assert.equal(vtOf(h).checkErrors, 5);
  assert.equal(vtOf(h).finishReason, 'presence-unavailable');
  assert.equal(vtOf(h).wait, undefined, 'no wait state on the legacy path');
  // Snapshot path, GuildHub-side auth hold (bot 429 -> local 503 hold): budget, not a wait. Last test in this file: the
  // process-wide guard hold (real clock, 60 s) would otherwise leak into later tests.
  const bot = snapshotBot();
  bot.set(CH(1), [U(1)]);
  const s = harness({ bot, env: ON, members: [member(1)], events: [event(1)] });
  await startManual(s);
  bot.snapshotStatus = 429;
  for (let i = 0; i < 5 && vtOf(s).active; i++) await after(s, 10000);
  assert.equal(vtOf(s).checkErrors, 5, 'the 429 and the following local holds used the budget');
  assert.equal(vtOf(s).finishReason, 'presence-unavailable');
  assert.equal((vtOf(s).wait || { count: 0 }).count, 0);
});
