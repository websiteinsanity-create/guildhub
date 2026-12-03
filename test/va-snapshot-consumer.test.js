'use strict';
// S4: GuildHub consumer for the contract proposal v1 (GET /attendance-snapshot), DISABLED by default.
// Enabled only with GUILDHUB_ATTENDANCE_SNAPSHOT=1 AND capabilities.attendanceSnapshot>=1 on /session at attempt start.
// The fixture producer below is synthetic (no Shotcaller code); it follows the staged contract text.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { harness, makeBot, flush, event, member, startManual, CH, U } = require('./va-harness');
const GUILD = '111111111111111111';

function snapshotBot({ capability = true } = {}) {
  const bot = makeBot({ channels: [{ id: CH(1), name: 'Party A' }, { id: CH(2), name: 'Party B' }] });
  Object.assign(bot, { epoch: 'epoch-1', rev: 10, snapshotStatus: null, topology: null, extraRows: [], incompleteIds: new Set(), capability });
  bot.sessionHook = (body) => (bot.capability && body.active ? { ...body, capabilities: { attendanceSnapshot: 1 } } : body);
  bot.fetchHook = (u) => {
    if (!u.pathname.endsWith('/attendance-snapshot')) return null;
    if (bot.snapshotStatus) return { status: bot.snapshotStatus, body: { error: 'unavailable' } };
    const ids = (u.searchParams.get('channels') || '').split(',').filter(Boolean);
    return { body: { observationVersion: 1, guildId: GUILD, sessionId: bot.sessionId, logicalSessionId: 'logical-1', transportSessionId: 'transport-1', sourceEpoch: bot.epoch, revision: bot.rev++,
      sampledAt: new Date().toISOString(), sessionChannelIds: bot.topology || bot.channels.map((c) => c.id),
      channels: [...ids.map((id) => ({ channelId: id, complete: !bot.incompleteIds.has(id), connectedStates: (bot.connected[id] || []).map((s) => ({ ...s })), ...(bot.incompleteIds.has(id) ? { reason: 'identity-unresolved' } : {}) })), ...bot.extraRows] } };
  };
  return bot;
}
const snapReads = (h) => h.bot.requests.filter((r) => r.path.endsWith('/attendance-snapshot')).length;
const ON = { GUILDHUB_ATTENDANCE_SNAPSHOT: '1' };

test('default (flag off): an advertised capability is ignored; the legacy path is unchanged', async () => {
  const bot = snapshotBot();
  bot.set(CH(1), [U(1)]);
  const h = harness({ bot, members: [member(1)], events: [event(1)] });
  await startManual(h); await h.check(1); await h.check(1);
  assert.equal(snapReads(h), 0);
  assert.equal(h.db.events[0].voiceTracking.observation.mode, 'legacy');
  assert.deepEqual([...h.db.events[0].attended], [1]);
});

test('flag on, capability absent: legacy path, and the unsupported state is surfaced', async () => {
  const bot = snapshotBot({ capability: false });
  const h = harness({ bot, env: ON, members: [member(1)], events: [event(1)] });
  await startManual(h);
  assert.equal(h.db.events[0].voiceTracking.observation.mode, 'legacy');
  assert.equal(h.db.events[0].voiceTracking.observation.snapshotUnavailable, true);
  assert.equal(snapReads(h), 0);
});

test('flag on + capability: three complete distinct revisions finalize; binding is fixed per attempt', async () => {
  const bot = snapshotBot();
  bot.set(CH(1), [U(1)]); bot.set(CH(2), [U(2)]);
  const h = harness({ bot, env: ON, members: [member(1), member(2)], events: [event(1)] });
  await startManual(h); await h.check(1); await h.check(1);
  const vt = h.db.events[0].voiceTracking;
  assert.equal(vt.observation.mode, 'snapshot');
  assert.equal(snapReads(h), 3);
  assert.equal(vt.checksDone, 3);
  assert.deepEqual({ ...vt.observation.binding }, { guildId: GUILD, sessionId: 'session-a', logicalSessionId: 'logical-1', transportSessionId: 'transport-1', sourceEpoch: 'epoch-1' });
  assert.deepEqual([...h.db.events[0].attended].sort(), [1, 2]);
  assert.ok(!JSON.stringify(vt.observation).includes(U(1)), 'the persisted observation state holds no voice IDs (payload digest only)');
});

test('duplicate, stale and conflicting revisions never count', async () => {
  const bot = snapshotBot();
  bot.set(CH(1), [U(1)]);
  const h = harness({ bot, env: ON, members: [member(1), member(2)], events: [event(1)] });
  await startManual(h);                                     // revision 10 accepted
  bot.rev = 10; await h.check(1);                           // identical duplicate of 10
  assert.equal(h.db.events[0].voiceTracking.checksDone, 1);
  assert.match(h.db.events[0].voiceTracking.lastError, /stale or repeated/);
  bot.rev = 9; await h.check(1);                            // older revision
  assert.equal(h.db.events[0].voiceTracking.checksDone, 1);
  bot.rev = 10; bot.set(CH(1), [U(2)]); await h.check(1);   // same revision, different payload
  assert.equal(h.db.events[0].voiceTracking.checksDone, 1);
  assert.match(h.db.events[0].voiceTracking.lastError, /conflicting payload/);
  assert.ok(!h.db.events[0].voiceTracking.sessionSeen.includes(2));
});

// O16 (owner decision 2026-11-30): a Shotcaller 503 on the snapshot path is a wait - it no longer consumes the retry
// budget (was: checkErrors 2). It is bounded by the separate wait limit instead (test/o16-att3-wait.test.js).
test('503 during a dedicated restart is a wait (no retry budget, O16) and preserves the attempt', async () => {
  const bot = snapshotBot();
  bot.set(CH(1), [U(1)]);
  const h = harness({ bot, env: ON, members: [member(1)], events: [event(1)] });
  await startManual(h);
  const runId = h.db.events[0].voiceTracking.runId;
  bot.snapshotStatus = 503; await h.check(1); await h.check(1);
  let vt = h.db.events[0].voiceTracking;
  assert.equal(vt.active, true); assert.equal(vt.runId, runId); assert.equal(vt.checksDone, 1); assert.equal(vt.checkErrors || 0, 0); assert.equal(vt.wait.count, 2);
  bot.snapshotStatus = null; await h.check(1); await h.check(1);
  vt = h.db.events[0].voiceTracking;
  assert.equal(vt.checksDone, 3); assert.equal(vt.runId, runId);
});

test('epoch change retires the binding, persists the one restart; a delayed reply from the retired epoch is rejected', async () => {
  const bot = snapshotBot();
  bot.set(CH(1), [U(1)]);
  const h = harness({ bot, env: ON, members: [member(1), member(2)], events: [event(1)] });
  await startManual(h);
  bot.epoch = 'epoch-2'; await h.check(1);
  let vt = h.db.events[0].voiceTracking;
  assert.equal(vt.finishReason, 'epoch-changed');
  assert.deepEqual([...vt.track.retiredEpochs], ['epoch-1']);
  assert.equal(vt.track.restarts, 1);
  await h.tick();
  vt = h.db.events[0].voiceTracking;
  assert.equal(vt.attempt, 2); assert.equal(vt.observation.binding.sourceEpoch, 'epoch-2');
  bot.epoch = 'epoch-1'; bot.set(CH(1), [U(2)]); await h.check(1);   // late reply carrying the retired epoch
  vt = h.db.events[0].voiceTracking;
  assert.equal(vt.checksDone, 1);
  assert.match(vt.lastError, /retired epoch/);
  assert.ok(!vt.sessionSeen.includes(2));
});

test('topology mismatch never counts; complete rows of that response are kept as partial evidence', async () => {
  const bot = snapshotBot();
  bot.set(CH(1), [U(1)]);
  const h = harness({ bot, env: ON, members: [member(1), member(2)], events: [event(1)] });
  await startManual(h);
  bot.topology = [CH(1)]; bot.set(CH(1), [U(1), U(2)]);    // party B closed: coverage cannot be verified
  await h.check(1);
  const vt = h.db.events[0].voiceTracking;
  assert.equal(vt.checksDone, 1);
  assert.deepEqual([...vt.partialSeen], [2]);
});

test('requested-only occupancy: rows for unrequested channels are ignored', async () => {
  const bot = snapshotBot();
  bot.set(CH(1), [U(1)]);
  bot.extraRows = [{ channelId: CH(7), complete: true, connectedStates: [{ id: U(2), mute: false, deaf: false }] }];
  const h = harness({ bot, env: ON, members: [member(1), member(2)], events: [event(1)] });
  await startManual(h); await h.check(1); await h.check(1);
  assert.deepEqual([...h.db.events[0].attended], [1]);
  assert.equal(h.db.events[0].voiceTracking.seen[U(2)], undefined);
});

test('capability loss after binding never substitutes legacy evidence: restart refused, then lockout', async () => {
  const bot = snapshotBot();
  bot.set(CH(1), [U(1)]);
  const h = harness({ bot, env: ON, members: [member(1)], events: [event(1)], notifyAdmins: async () => 'sent' });
  await startManual(h);
  bot.snapshotStatus = 404; bot.capability = false;          // producer rolled back
  await h.check(1);
  assert.equal(h.db.events[0].voiceTracking.finishReason, 'capability-lost');
  for (let i = 0; i < 5; i++) await h.tick();
  const vt = h.db.events[0].voiceTracking;
  assert.equal(vt.attempt || 1, 1, 'no legacy attempt was opened');
  assert.ok(vt.track.lockout);
  assert.equal(vt.track.lockout.reason, 'restart-unavailable');
  assert.equal(h.bot.requests.filter((r) => r.path.endsWith('/voice-presence')).length, 0, 'no legacy presence evidence was read');
  await flush();
});
