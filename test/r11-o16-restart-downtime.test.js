'use strict';
// R11 item 4 (post-C09 review, LOW O16): the O16 wait limit (default 10 min, max 30 min - owner-approved O16, unchanged)
// counts time Shotcaller answered "not ready" (503). It must not count GuildHub's OWN downtime: a wait persisted by a
// previous GuildHub process is closed at its last observation and one fresh check is made before wait-expired is decided.
// The wait already accumulated before the restart still counts (the limit is not reset). Controlled clock, fictional IDs.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { harness, makeBot, event, member, startManual, CH, U } = require('./va-harness');
const GUILD = '111111111111111111';
const MIN = 60000;

function snapshotBot() {
  const bot = makeBot({ channels: [{ id: CH(1), name: 'Party A' }] });
  Object.assign(bot, { epoch: 'epoch-1', rev: 10, snapshotStatus: null });
  bot.sessionHook = (body) => (body.active ? { ...body, capabilities: { attendanceSnapshot: 1 } } : body);
  bot.fetchHook = (u) => {
    if (!u.pathname.endsWith('/attendance-snapshot')) return null;
    if (bot.snapshotStatus) return { status: bot.snapshotStatus, body: { error: 'Voice continuity unavailable.' } };
    const ids = (u.searchParams.get('channels') || '').split(',').filter(Boolean);
    return { body: { observationVersion: 1, guildId: GUILD, sessionId: bot.sessionId, logicalSessionId: 'logical-1', transportSessionId: 'transport-1', sourceEpoch: bot.epoch, revision: bot.rev++,
      sampledAt: new Date().toISOString(), sessionChannelIds: bot.channels.map((c) => c.id),
      channels: ids.map((id) => ({ channelId: id, complete: true, connectedStates: (bot.connected[id] || []).map((s) => ({ ...s })) })) } };
  };
  return bot;
}
const ON = { GUILDHUB_ATTENDANCE_SNAPSHOT: '1' };
const snapReads = (h) => h.bot.requests.filter((r) => r.path.endsWith('/attendance-snapshot')).length;
const vtOf = (h) => h.db.events[0].voiceTracking;

async function waitThenRestart(waitMs, downtimeMs) {
  const bot = snapshotBot();
  bot.set(CH(1), [U(1)]);
  const clock = { now: Date.parse('2026-11-25T19:00:00Z') };
  const h = harness({ bot, env: ON, members: [member(1)], events: [event(1)], clock });
  await startManual(h);
  bot.snapshotStatus = 503;
  for (let t = 0; t < waitMs; t += 30000) { clock.now += 30000; await h.check(1); }
  assert.equal(vtOf(h).active, true);
  const persisted = JSON.parse(JSON.stringify(h.db));                        // what db.json holds at shutdown
  assert.ok(Number.isFinite(persisted.events[0].voiceTracking.wait.since), 'a wait is pending at shutdown');
  clock.now += downtimeMs;                                                    // GuildHub is down
  const h2 = harness({ bot, env: ON, db: persisted, clock });                // GuildHub restarts
  return { bot, clock, h2 };
}

test('R11 O16: GuildHub down for 15 min during a 3-min wait -> no wait-expired; one fresh check is made (still 503 -> keeps waiting)', async () => {
  const { clock, h2 } = await waitThenRestart(3 * MIN, 15 * MIN);
  const before = snapReads(h2);
  await h2.tick();                                                            // startup watchdog picks the timer-less track up
  const vt = vtOf(h2);
  assert.equal(vt.active, true, 'GuildHub downtime does not count as Shotcaller waiting');
  assert.notEqual(vt.finishReason, 'wait-expired');
  assert.equal(snapReads(h2), before + 1, 'exactly one fresh check before any wait decision');
  assert.ok(vt.wait.ms >= 3 * MIN - 30000 && vt.wait.ms <= 3 * MIN, `pre-restart wait kept, downtime excluded (ms=${vt.wait.ms})`);
  assert.ok(Number.isFinite(vt.wait.since) && vt.wait.since <= clock.now && vt.wait.since > clock.now - MIN, 'a new wait interval starts at the fresh 503 (not at the stored pre-restart time)');
  // The limit is not reset: the remaining ~7 min of waiting still expire the attempt.
  for (let t = 0; t < 8 * MIN && vtOf(h2).active; t += 30000) { clock.now += 30000; await h2.check(1); }
  assert.equal(vtOf(h2).finishReason, 'wait-expired', 'accumulated wait before + after the restart still hits the 10-min limit');
});

test('R11 O16: GuildHub down for 15 min during a wait, Shotcaller ready again on restart -> the fresh check succeeds and the track completes', async () => {
  const { bot, clock, h2 } = await waitThenRestart(3 * MIN, 15 * MIN);
  bot.snapshotStatus = null;
  await h2.tick();
  let vt = vtOf(h2);
  assert.equal(vt.active, true); assert.equal(vt.wait.since, null); assert.equal(vt.checksDone, 2, 'the fresh check counted');
  clock.now += 10000; await h2.check(1);
  vt = vtOf(h2);
  assert.equal(vt.finishReason, 'completed'); assert.equal(vt.incomplete, false);
  assert.deepEqual([...h2.db.events[0].attended], [1]);
});
