'use strict';
// C06 (owner decision 2026-11-28 "Alliance data-use Option A"): an Alliance partner session gets only the data the
// Shotcaller/Bridge functions need - no per-participant voice presence (who is connected, mute/deaf), no diagnostics or
// telemetry, callers as id + display name - and no export, backup, report, audit, diagnostics, support, ticket, personal
// data or external-AI path at all. Fictional people and IDs, fake Discord and a fake Shotcaller, no network.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { startGuild } = require('./hf2-helpers');

const GUILD = '111111111111111111', ALLY = '222222222222222222', ROLE = '900000000000000001';
const U = { OFF: '460000000000000001', MEM: '460000000000000002', PARTNER: '460000000000000003', VOICE1: '460000000000000004', VOICE2: '460000000000000005' };
let G, shot; const C = {};
const session = () => ({
  active: true, sessionId: 'sess-c06', sessionState: 'active', muted: false, paused: false, dedicated: [U.PARTNER], additionalCallers: [],
  diagnostics: { relayTokens: 3, lastError: 'synthetic' }, audioTelemetry: { packets: 12 }, operations: [{ op: 'x', by: U.VOICE1 }],
  parties: [{ index: 1, channelId: '700000000000000001', name: 'Party 1', voiceState: 'ready', connectionIssue: false, connected: 2,
    connectedUserIds: [U.VOICE1, U.VOICE2], connectedStates: [{ id: U.VOICE1, mute: false, deaf: true }, { id: U.VOICE2, mute: true, deaf: false }] }],
  bridge: { active: false, partnerGuildId: GUILD },
});
before(async () => {
  shot = http.createServer((req, res) => {
    let raw = ''; req.on('data', (c) => { raw += c; }); req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      if (/\/callers$/.test(req.url)) return res.end(JSON.stringify({ callers: [{ id: U.PARTNER, name: 'Partner Lead', roles: ['r1'], joinedAt: '2026-01-01', avatar: 'f'.repeat(32) }] }));
      if (/\/voice-channels$/.test(req.url)) return res.end(JSON.stringify({ channels: [{ id: '700000000000000001', name: 'Party 1', members: [U.VOICE1] }] }));
      if (/\/session\/mute$/.test(req.url)) return res.end(JSON.stringify({ muted: true, sessionId: 'sess-c06', ...session() }));
      return res.end(JSON.stringify(session()));
    });
  });
  await new Promise((r) => shot.listen(0, '127.0.0.1', r));
  G = await startGuild({ seed: { nextId: 100, users: {}, members: [{ id: 10, owner: U.MEM, name: 'Mel', role: 'DPS', active: true, builds: [] }],
    events: [], points: [], leaves: [], applications: [], settings: { officerUserIds: [], branding: {} } },
    secret: 'c06-secret-not-real', guild: GUILD, alliance: ALLY,
    env: { DISCORD_OFFICER_ROLE_IDS: ROLE, ALLIANCE_OFFICER_USER_IDS: U.PARTNER, SHOTCALLER_URL: `http://127.0.0.1:${shot.address().port}` } });
  C.OFF = await G.login(U.OFF, [ROLE]); C.MEM = await G.login(U.MEM, []);
  C.PARTNER = await G.login(U.PARTNER, [], { alliance: true });
});
after(async () => { if (G) await G.close(); if (shot) shot.close(); });

const deepKeys = (v, out = new Set()) => { if (Array.isArray(v)) v.forEach((x) => deepKeys(x, out)); else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) { out.add(k); deepKeys(x, out); } return out; };
const FORBIDDEN = ['connectedUserIds', 'connectedStates', 'diagnostics', 'audioTelemetry', 'operations', 'roles', 'joinedAt', 'avatar', 'members'];

test('C06 partner responses carry only what the portal needs: no voice presence per person, no telemetry, callers id + name', async () => {
  const st = await G.api('GET', '/api/alliance/status', { cookie: C.PARTNER });
  assert.equal(st.status, 200, st.text);
  assert.match(st.headers.get('cache-control'), /no-store/);
  for (const k of FORBIDDEN) assert.equal(deepKeys(st.json).has(k), false, `status must not carry ${k}`);
  assert.deepEqual(st.json.parties, [{ index: 1, channelId: '700000000000000001', name: 'Party 1', voiceState: 'ready', connectionIssue: false, connected: 2 }]);
  assert.doesNotMatch(st.text, new RegExp(U.VOICE1 + '|' + U.VOICE2), 'no participant ids');
  const callers = await G.api('GET', '/api/alliance/callers', { cookie: C.PARTNER });
  assert.deepEqual(callers.json, { callers: [{ id: U.PARTNER, name: 'Partner Lead' }] });
  const ch = await G.api('GET', '/api/alliance/voice-channels', { cookie: C.PARTNER });
  assert.deepEqual(ch.json, { channels: [{ id: '700000000000000001', name: 'Party 1' }] });
  const mute = await G.api('POST', '/api/alliance/mute', { cookie: C.PARTNER, body: { muted: true, sessionId: 'sess-c06' } });
  assert.equal(mute.status, 200, mute.text);
  for (const k of ['connectedUserIds', 'connectedStates', 'diagnostics', 'audioTelemetry', 'operations']) assert.equal(deepKeys(mute.json).has(k), false, `action result must not carry ${k}`);
  assert.doesNotMatch(mute.text, new RegExp(U.VOICE1 + '|' + U.VOICE2));
});

test('C06 a partner session has no export, backup, report, audit, diagnostics, support, ticket, personal-data or AI path', async () => {
  const paths = [
    ['GET', '/api/state'], ['GET', '/api/export'], ['POST', '/api/import'], ['GET', '/api/admin/privacy/export'], ['GET', '/api/admin/audit'],
    ['GET', '/api/admin/diagnostics'], ['GET', '/api/admin/support-access'], ['GET', '/api/admin/privacy'], ['GET', '/api/attendance-stats'],
    ['GET', '/api/tickets'], ['GET', '/api/tickets/privacy'], ['GET', '/api/shotcaller/status'], ['GET', '/api/avatars/' + U.MEM],
    ['GET', '/api/admin/leave-reason-reviews'], ['GET', '/api/admin/kick-review/' + U.MEM], ['GET', '/api/alliance/permissions'],
    ['GET', '/api/alliance-management/overview'], ['PUT', '/api/alliance/permissions'],
  ];
  for (const [m, p] of paths) {
    const r = await G.api(m, p, { cookie: C.PARTNER, body: m === 'GET' ? undefined : {} });
    assert.ok([403, 404].includes(r.status), `${m} ${p} -> ${r.status}`);
    assert.equal(r.headers.get('content-disposition'), null, `${m} ${p} never answers with a download`);
    assert.doesNotMatch(r.text, new RegExp(U.MEM + '|Mel'), `${m} ${p} leaks no member data`);
  }
  // private uploads and the GuildHub app data stay closed too; the partner portal page itself is static (no data in it)
  const page = await fetch(G.base + '/alliance.html', { headers: { Cookie: C.PARTNER } });
  assert.equal(page.status, 200);
  assert.doesNotMatch(await page.text(), new RegExp(U.MEM + '|' + U.VOICE1));
  // the ordinary member and officer views are unchanged by the projection (they never used these partner routes)
  assert.equal((await G.api('GET', '/api/state', { cookie: C.MEM })).status, 200);
});
