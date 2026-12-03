'use strict';
// S4 / owner clarification Q3 (binding, ARCHITECTURE-FREEZE-R §5): a registered mercenary may be voice-tracked and
// shown in "Who got tracked", but gets NO attendance credit, has NO influence on guild attendance statistics and
// gets NO attendance-based loot qualification. End-to-end against the real server and a fake Shotcaller 4.6.0.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { startFakeDiscord } = require('./fake-discord');
const eventAttendanceSummary = require('../event-attendance-summary');

const GUILD = '111111111111111111';
const KEY = 'test-q3-key';
const PARTIES_CHANNEL = '800000000000000001';
const VOICE_CHANNEL = '200000000000000001';
const FAKE_PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(200, 1)]);

function startFakeBot() {
  let session = null; const connected = {};
  const server = http.createServer((req, res) => {
    let data = ''; req.on('data', (c) => { data += c; });
    req.on('end', () => {
      const body = data ? JSON.parse(data) : {}; const u = new URL(req.url, 'http://x');
      const send = (status, obj) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
      if (req.headers.authorization !== `Bearer ${KEY}`) return send(401, { error: 'Unauthorized' });
      const withStates = (s) => ({ ...s, parties: s.parties.map((p) => { const st = connected[p.channelId] || []; return { ...p, connected: st.length, connectedUserIds: st.map((x) => x.id), connectedStates: st }; }) });
      if (u.pathname === `/api/guilds/${GUILD}/voice-channels`) return send(200, { channels: [{ id: VOICE_CHANNEL, name: 'Command' }] });
      if (u.pathname === `/api/guilds/${GUILD}/voice-presence`) {
        const ids = (u.searchParams.get('channels') || '').split(',').filter(Boolean);
        return send(200, { channels: ids.map((id) => { const st = connected[id] || []; return { channelId: id, found: true, connected: st.length, connectedUserIds: st.map((x) => x.id), connectedStates: st }; }) });
      }
      if (u.pathname.endsWith('/session/preflight')) return send(200, { ok: true, count: Math.min(12, body.count), operationId: body.operationId, existingSessionId: null });
      if (u.pathname === `/api/guilds/${GUILD}/session/start`) {
        session = { active: true, sessionId: 'q3-session', muted: false, dedicated: [], additionalCallers: [], callerRoleId: null, bridge: null, parties: Array.from({ length: body.count }, (_, i) => ({ index: i + 1, channelId: 'c' + i, name: `Party ${i + 1}`, voiceState: 'ready' })) };
        return send(200, withStates(session));
      }
      if (u.pathname === `/api/guilds/${GUILD}/session`) return send(200, session ? withStates(session) : { active: false });
      send(404, { error: 'Not found' });
    });
  });
  return new Promise((resolve) => server.listen(0, () => resolve({ server, url: `http://localhost:${server.address().port}`, setConnected: (ch, ids) => { connected[ch] = ids.map((id) => ({ id, mute: false, deaf: false })); } })));
}

test('Q3: mercenary tracked and shown, but no credit, no points, no statistics, no loot qualification', { timeout: 40000 }, async () => {
  const fake = await startFakeDiscord();
  const bot = await startFakeBot();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-q3-'));
  const EVENT_ID = 5000;
  // The registered mercenary for this event (exactly the shape /api/merc-signup creates: inactive, mercFor = event).
  const start = new Date(Date.now() - 10 * 60000).toISOString();
  const seededEvent = { id: EVENT_ID, title: 'Castle Siege', type: 'Castle Siege', start, createdAt: Date.now() - 864e5, rsvps: {}, attended: [], autoAttended: false, attendanceTracked: false, attendanceUndo: null, parties: [], pin: null, pinEntries: {}, remindersSent: {}, reminderLog: [], loaOverride: [], points: 10, mandatory: true, pinEnabled: false };
  fs.writeFileSync(path.join(dir, 'db.json'), JSON.stringify({ nextId: EVENT_ID + 100, events: [seededEvent], members: [{ id: 4000, name: 'Rook', role: 'DPS', owner: 'rook-merc', active: false, mercenary: true, mercFor: EVENT_ID, joinedAt: new Date(Date.now() - 864e5).toISOString() },
    { id: 4001, name: 'Alice', role: 'Tank', owner: 'alice-q3', active: true, rank: 'Member', joinedAt: new Date(Date.now() - 864e5).toISOString() }] }));
  // RC2.3 (port allocation): PORT=0 - the OS picks the port when the child binds it; the bound port is read from the
  // server's start line (helpers/server-start.js startOnBoundPort). No reserve-then-release window any more.
  const spawnChild = () => spawn(process.execPath, ['server.js'], { cwd: path.join(__dirname, '..'), stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, PORT: '0', DATA_DIR: dir, MEMBER_PASSCODE: 'm1', OFFICER_PASSCODE: 'o1', DISCORD_GUILD_ID: GUILD, DISCORD_BOT_TOKEN: 'bot-token', DISCORD_API_BASE: fake.url, SHOTCALLER_URL: bot.url, SHOTCALLER_API_KEY: KEY, VOICE_POLL_INTERVAL_MS: '150' } });
  let proc, base;
  try {
    let port; ({ proc, port } = await require('./helpers/server-start').startOnBoundPort(spawnChild));   // r8 item 13: 20 s limit, child killed on failure
    base = `http://localhost:${port}`;
    const call = async (p, method = 'GET', body, token) => { const r = await fetch(base + p, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) }, body: body ? JSON.stringify(body) : undefined }); return { status: r.status, body: await r.json().catch(() => null) }; };
    const officer = (await call('/api/login', 'POST', { name: 'Boss', passcode: 'o1' })).body.token;
    const ev = (await call('/api/state', 'GET', null, officer)).body.events.find((e) => e.id === EVENT_ID);
    assert.ok(ev, 'fixture: the seeded event (the mercenary is registered for it) is loaded');
    await call('/api/settings', 'PUT', { attendanceMode: 'voice', pointsEnabled: true }, officer);
    await call('/api/admin/compliance', 'PUT', { finalAfterMinutes: 5 }, officer);
    const alice = (await call('/api/state', 'GET', null, officer)).body.members.find((m) => m.owner === 'alice-q3');   // guild member since yesterday
    await call(`/api/events/${ev.id}/parties`, 'POST', { parties: [{ name: 'Anchor', members: [alice.id], leader: alice.id }] }, officer);
    bot.setConnected('c0', ['alice-q3', 'rook-merc']);
    const r = await call(`/api/events/${ev.id}/post-parties`, 'POST', { image: 'data:image/png;base64,' + FAKE_PNG.toString('base64'), text: 'q3', channelId: PARTIES_CHANNEL, channelName: 'parties', shotcaller: { enabled: true, channelId: VOICE_CHANNEL } }, officer);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const started = await call(`/api/events/${ev.id}/voice-track/start`, 'POST', {}, officer);   // "Start tracking now"
    assert.equal(started.status, 200, JSON.stringify(started.body));
    let state, final;
    for (let i = 0; i < 60; i++) {
      state = (await call('/api/state', 'GET', null, officer)).body;
      final = state.events.find((e) => e.id === ev.id);
      if (final.voiceTracking && final.voiceTracking.finishedAt) break;
      await new Promise((res) => setTimeout(res, 150));
    }
    assert.ok(final.voiceTracking && final.voiceTracking.finishedAt, 'the track finished');
    // 1) credit
    assert.deepEqual(final.attended, [alice.id], 'only the eligible guild member is credited');
    const seen = final.voiceTracking.seen || {};
    assert.ok(seen['rook-merc'], 'the mercenary appears in Who got tracked');
    assert.equal(seen['rook-merc'].mercenary, true);
    assert.equal(seen['rook-merc'].credited, false);
    assert.equal(seen['alice-q3'].credited, true);
    const points = state.points.filter((p) => p.eventId === ev.id);
    assert.deepEqual(points.map((p) => p.memberId), [alice.id], 'no attendance points for the mercenary');
    // 2) guild attendance statistics
    const summary = eventAttendanceSummary(final, state.members, [], final.start.slice(0, 10));
    assert.equal(summary.present, 1, 'the event summary counts only the guild member');
    const stats = (await call('/api/attendance-stats', 'GET', null, officer)).body;
    assert.ok(!stats.some((row) => row.owner === 'rook-merc'), 'mercenary absent from guild attendance statistics');
    assert.equal(stats.find((row) => row.owner === 'alice-q3').came, 1);
    // 3) attendance-based loot qualification (the loot window query of the loot panel)
    const loot = (await call(`/api/attendance-stats?from=${Date.now() - 864e5}&to=${Date.now() + 864e5}&mandatoryOnly=1`, 'GET', null, officer)).body;
    assert.ok(!loot.some((row) => row.owner === 'rook-merc'), 'no loot qualification row for the mercenary');
    const aliceLoot = loot.find((row) => row.owner === 'alice-q3');
    assert.equal(aliceLoot.came, 1);
    assert.equal(aliceLoot.pct, 100);
  } finally {
    if (proc && proc.exitCode === null && proc.signalCode === null) { proc.kill(); await new Promise((res) => proc.once('exit', res)); }   // r8 item 13
    fs.rmSync(dir, { recursive: true, force: true }); fake.close(); bot.server.close();
  }
});
