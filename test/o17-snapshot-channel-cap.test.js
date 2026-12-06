'use strict';
// O17 (owner decision 2026-11-30): on the NEW Attendance path (snapshot consumer: GUILDHUB_ATTENDANCE_SNAPSHOT=1 and the
// capability advertised at start) a track whose monitored set (session channels + configured extra channels) exceeds 25
// channels is REFUSED AT START with a clear operator message: no track is created, nothing is persisted, no request is
// sent to the producer. Before O17 such a track started, could never count a check, spent its one restart and locked out.
// The legacy path keeps its own limit (50 IDs, SEC-3) and behaviour unchanged. Controlled clock, fictional IDs.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { harness, makeBot, flush, event, member, CH, U, NOW } = require('./va-harness');
const GUILD = '111111111111111111';
const ON = { GUILDHUB_ATTENDANCE_SNAPSHOT: '1' };
const XT = (n) => '3100000000000000' + String(n).padStart(2, '0');   // fictional extra channel snowflakes

function bot12({ capability = true } = {}) {
  const bot = makeBot({ channels: Array.from({ length: 12 }, (_, i) => ({ id: CH(i + 1), name: 'Party ' + (i + 1) })) });
  Object.assign(bot, { rev: 1 });
  bot.sessionHook = (body) => (capability && body.active ? { ...body, capabilities: { attendanceSnapshot: 1 } } : body);
  bot.fetchHook = (u) => {
    if (!u.pathname.endsWith('/attendance-snapshot')) return null;
    const ids = (u.searchParams.get('channels') || '').split(',').filter(Boolean);
    if (ids.length > 25) return { status: 400, body: { error: 'too many' } };
    return { body: { observationVersion: 1, guildId: GUILD, sessionId: bot.sessionId, logicalSessionId: 'l', transportSessionId: 't', sourceEpoch: 'e', revision: bot.rev++,
      sessionChannelIds: bot.channels.map((c) => c.id), channels: ids.map((id) => ({ channelId: id, complete: true, connectedStates: (bot.connected[id] || []).map((s) => ({ ...s })) })) } };
  };
  return bot;
}
const extras = (n) => Array.from({ length: n }, (_, i) => XT(i + 1));
const reads = (h, suffix) => h.bot.requests.filter((r) => r.path.endsWith(suffix)).length;
async function refused(p) { try { await p; } catch (e) { return e; } assert.fail('expected a refusal'); }

test('O17: a start with 26 channels on the new path is refused with a clear message; no track, nothing persisted, no producer request', async () => {
  for (const [label, settings, evExtra] of [['event extras', {}, extras(14)], ['guild extras', { voiceTrackExtraChannelIds: extras(10) }, extras(14).slice(10)]]) {
    const bot = bot12();
    bot.set(CH(1), [U(1)]);
    const h = harness({ bot, env: ON, settings, members: [member(1)], events: [event(1, { voiceTrackExtraChannelIds: evExtra })] });
    const before = JSON.stringify(h.db);
    const e = await refused(h.call('POST', '/api/events/:id/voice-track/start', {}, 1));
    assert.equal(e.status, 409, label);
    assert.match(e.message, /26 voice channels/, label);
    assert.match(e.message, /at most 25/, label);
    assert.match(e.message, /not started/i, label);
    assert.match(e.message, /Remove extra channels/, label);
    await flush();
    assert.equal(h.db.events[0].voiceTracking, undefined, `${label}: no track created`);
    assert.equal(JSON.stringify(h.db), before, `${label}: nothing persisted`);
    assert.equal(reads(h, '/attendance-snapshot'), 0, `${label}: no producer request`);
    assert.equal(reads(h, '/voice-presence'), 0, `${label}: refused before the extra-channel probe`);
    assert.equal(h.audits.length, 0, `${label}: no audit entry`);
    assert.equal(h.timers.size, 0, `${label}: nothing scheduled`);
  }
});

test('O17: exactly 25 channels still start and credit on the new path', async () => {
  const bot = bot12();
  bot.set(CH(12), [U(1)]); bot.set(XT(13), [U(2)]);
  const h = harness({ bot, env: ON, members: [member(1), member(2)], events: [event(1, { voiceTrackExtraChannelIds: extras(13) })] });
  await h.call('POST', '/api/events/:id/voice-track/start', {}, 1); await flush();
  await h.check(1); await h.check(1);
  const vt = h.db.events[0].voiceTracking;
  assert.equal(vt.observation.mode, 'snapshot');
  assert.equal(vt.checksDone, 3);
  assert.deepEqual([...h.db.events[0].attended].sort(), [1, 2]);
});

test('O17: "Track again" over the cap is refused and leaves the existing track untouched', async () => {
  const bot = bot12();
  bot.set(CH(1), [U(1)]);
  const h = harness({ bot, env: ON, members: [member(1)], events: [event(1, { voiceTrackExtraChannelIds: extras(13) })] });
  await h.call('POST', '/api/events/:id/voice-track/start', {}, 1); await flush();
  await h.check(1); await h.check(1);
  h.db.events[0].voiceTrackExtraChannelIds = extras(14);                     // the officer adds a 14th extra channel
  const before = JSON.stringify(h.db), audits = h.audits.length;
  const e = await refused(h.call('POST', '/api/events/:id/voice-track/restart', {}, 1));
  assert.equal(e.status, 409);
  assert.match(e.message, /26 voice channels/);
  assert.equal(JSON.stringify(h.db), before, 'the previous track and attendance are unchanged');
  assert.equal(h.audits.length, audits);
});

test('O17: an automatic start over the cap does not create a track; the operator sees the refusal reason', async () => {
  const bot = bot12();
  const h = harness({ bot, env: ON, members: [member(1)], events: [event(1, { voiceTrackExtraChannelIds: extras(14), createdAt: NOW })] });
  await h.api.checkAutomaticAttendance(); await flush();
  const ev = h.db.events[0];
  assert.equal(ev.voiceTracking, undefined, 'no track created');
  assert.equal(ev.voiceAutoStart.status, 'failed');
  assert.match(ev.voiceAutoStart.reason, /26 voice channels.*at most 25/);
  assert.equal(reads(h, '/attendance-snapshot'), 0);
});

test('O17 scope: the legacy path is unchanged (flag off, or capability absent): 26 channels start as before', async () => {
  for (const [label, env, capability] of [['flag off', {}, true], ['capability absent', ON, false]]) {
    const bot = bot12({ capability });
    bot.set(CH(1), [U(1)]);
    const h = harness({ bot, env, members: [member(1)], events: [event(1, { voiceTrackExtraChannelIds: extras(14) })] });
    await h.call('POST', '/api/events/:id/voice-track/start', {}, 1); await flush();
    const vt = h.db.events[0].voiceTracking;
    assert.ok(vt && vt.active !== undefined, `${label}: track created`);
    assert.equal(vt.observation.mode, 'legacy', label);
    assert.equal(vt.monitored.session.length + vt.monitored.extra.length, 26, label);
  }
});
