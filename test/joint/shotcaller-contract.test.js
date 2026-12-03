'use strict';
// Joint GuildHub <-> Shotcaller contract test (INSANITY Combined Release, joint integration item 4).
//
// Real code on both sides:
//  - Shotcaller: the REAL src/api.js handleApi (with its real lifecycle.js, presence.js, diagnostics.js, operations.js,
//    attendance-snapshot.js and config.js) served over a local HTTP server in this test process. The Discord side
//    is Shotcaller's own fake from test/helpers/session-harness.cjs (the real src/session.js in a vm with fake relay,
//    janitor and guild), plus a fake gateway guild/channel cache built here.
//  - GuildHub: the real server.js as a child process, pointed at that server (SHOTCALLER_URL), driven through its
//    HTTP API exactly as the browser does.
// What is NOT real: Discord itself (no gateway, no voice, no REST), the Shotcaller Runtime (runtime.js persistence is
// not started; its endPersisted path is covered by Shotcaller's own tests and by test/int3-operator-routes.test.js),
// and - only in the "503 during party pending" case - a test shim that adds capabilities.attendanceSnapshot:1 to
// GET /session and installs the preview producer, because no Shotcaller build advertises that capability (the new
// attendance path stays disabled by default on both sides, which the last cases assert).
//
// Needs the Shotcaller tree (default /home/ubuntu/dev/shotcaller, override SHOTCALLER_TREE). Without it every case is
// SKIPPED with a message, never passed. Not part of `npm test`; run with `npm run test:joint`.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

const SC = process.env.SHOTCALLER_TREE || '/home/ubuntu/dev/shotcaller';
const present = fs.existsSync(path.join(SC, 'src', 'api.js')) && fs.existsSync(path.join(SC, 'test', 'helpers', 'session-harness.cjs')) && fs.existsSync(path.join(SC, 'node_modules', 'discord.js'));
const SKIP = present ? false : `Shotcaller tree not found at ${SC} (set SHOTCALLER_TREE); the joint contract test needs the real Shotcaller source and its node_modules.`;

const { startGuildHub, KEY, GUILD } = require('../helpers/strict-shotcaller');
const snow = (n) => String(600000000000000000n + BigInt(n));
const ANCHOR = snow(1), EXTRA = snow(2), DEST = snow(3);
// Passcode-mode GuildHub (no Discord login) only credits demo owners; a snowflake owner without a GuildHub account is
// correctly excluded by the D20 eligibility check (reconciliation.excluded.privacy), so the player uses a demo owner key.
const PLAYER = 'joint-player-1', CALLER_A = snow(901), CALLER_B = snow(902);

let sc = null;   // the in-process Shotcaller
function loadShotcaller() {
  if (sc) return sc;
  // Shotcaller's config.js calls dotenv on the CWD and reads its env once; keep GuildHub's tree out of it.
  const cwd = process.cwd(), tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-joint-'));
  process.env.CONTROL_API_KEY = KEY;
  process.env.DATA_DIR = tmp;
  process.chdir(tmp);
  try {
    const realLog = console.log; console.log = () => {};   // dotenv's banner
    try {
      sc = {
        api: require(path.join(SC, 'src', 'api.js')),
        snapshots: require(path.join(SC, 'src', 'attendance-snapshot.js')),
        harness: require(path.join(SC, 'test', 'helpers', 'session-harness.cjs')).harness,
        ChannelType: require(path.join(SC, 'node_modules', 'discord.js')).ChannelType,
        tmp,
      };
    } finally { console.log = realLog; }
  } finally { process.chdir(cwd); delete process.env.DATA_DIR; }
  return sc;
}

// A fake Discord guild/gateway around the harness session, with real-shaped voice channels (snowflake IDs).
function world() {
  const { api, harness, ChannelType } = loadShotcaller();
  const h = harness();
  const client = { isReady: () => true, user: { id: 'main' }, guilds: { cache: new Map() }, ws: { ping: 10 } };
  const guild = { id: GUILD, shardId: 0, available: true, client, channels: { cache: new Map(), fetch: async () => null }, members: { cache: new Map() }, voiceStates: { cache: new Map() } };
  client.guilds.cache.set(GUILD, guild);
  const channel = (id, name) => { const c = { id, name, type: ChannelType.GuildVoice, viewable: true, guild, members: new Map(), send: async () => {} }; guild.channels.cache.set(id, c); return c; };
  const anchor = channel(ANCHOR, 'Command'); channel(EXTRA, 'Main hall'); channel(DEST, 'Waiting room');
  h.channel(DEST, 'Waiting room');   // the harness janitor validates Move destinations against its own channel map
  const join = (c, userId, { mute = false, deaf = false } = {}) => {
    const member = { id: userId, user: { id: userId, bot: false }, voice: { mute, deaf } };
    c.members.set(userId, member); guild.members.cache.set(userId, member);
    guild.voiceStates.cache.set(userId, { id: userId, channelId: c.id, mute, deaf, member });
  };
  const s = h.session;
  s.channels = [anchor];
  h.firstRelay.connection = { state: { status: 'ready' } };
  h.firstRelay.client = { isReady: () => true };
  s.muted = false;
  const sessions = new Map([[GUILD, s]]);
  const stats = { requests: 0, byPath: new Map() };
  const shim = { capability: false };
  const server = http.createServer(async (req, res) => {
    const p = new URL(req.url, 'http://x').pathname;
    stats.requests++; stats.byPath.set(p, (stats.byPath.get(p) || 0) + 1);
    if (shim.capability && req.method === 'GET' && p === `/api/guilds/${GUILD}/session`) {
      const writeHead = res.writeHead.bind(res), end = res.end.bind(res); let status = 200, headers = {};
      res.writeHead = (st, hd) => { status = st; headers = hd || {}; return res; };
      res.end = (json) => { let b; try { b = JSON.parse(json); } catch { return end(json); } if (status === 200) b.capabilities = { attendanceSnapshot: 1 }; const j = JSON.stringify(b); writeHead(status, { ...headers, 'content-length': Buffer.byteLength(j) }); return end(j); };
    }
    const handled = await api.handleApi(req, res, sessions, client);
    if (!handled) { res.writeHead(404, { 'content-type': 'application/json' }); res.end('{"error":"Not found"}'); }
  });
  const direct = async (sub, { method = 'GET', body, key = KEY } = {}) => {
    const r = await fetch(`${w.url}/api/guilds/${GUILD}${sub}`, { method, headers: { 'content-type': 'application/json', authorization: 'Bearer ' + key }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, body: await r.json().catch(() => null), retryAfter: r.headers.get('retry-after') };
  };
  const w = { h, s, sessions, client, guild, anchor, join, server, stats, shim, direct, url: null };
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => { w.url = `http://127.0.0.1:${server.address().port}`; resolve(w); }));
}

const joint = (name, fn, { env = {}, key } = {}) => test(name, { skip: SKIP, timeout: 60000 }, async () => {
  const w = await world();
  const gh = await startGuildHub(w.url, { key, env: { SHOTCALLER_SESSION_CACHE_MS: '0', VOICE_POLL_INTERVAL_MS: '250', ...env } });
  try { await fn(gh, w); } finally { await gh.stop(); w.server.close(); }
});
const until = async (fn, tries = 80, gap = 100) => { for (let i = 0; i < tries; i++) { const v = await fn(); if (v) return v; await new Promise((r) => setTimeout(r, gap)); } return fn(); };
const eventOf = async (gh, id) => (await gh.call('/api/state', 'GET', null, gh.officer)).body.events.find((e) => e.id === id);
async function voiceEvent(gh, extras = []) {
  assert.equal((await gh.call('/api/settings', 'PUT', { attendanceMode: 'voice' }, gh.officer)).status, 200);
  const member = (await gh.call('/api/members', 'POST', { name: 'Player One', role: 'DPS', owner: PLAYER }, gh.officer)).body;
  const ev = (await gh.call('/api/events', 'POST', { type: 'Castle Siege', start: new Date(Date.now() - 5 * 60000).toISOString(), points: 10, voiceTrackAuto: false, voiceTrackExtraChannelIds: extras }, gh.officer)).body;
  return { ev, member };
}

joint('status -> mute: GuildHub binds the real session id; a stale id is rejected 409 by the real bot', async (gh, w) => {
  const st = await gh.call('/api/shotcaller/status', 'GET', null, gh.officer);
  assert.equal(st.status, 200, JSON.stringify(st.body));
  assert.equal(st.body.sessionId, 'session');
  assert.equal(st.body.active, true);
  const ok = await gh.call('/api/shotcaller/mute', 'POST', { muted: true }, gh.officer);
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(w.s.muted, true, 'the real /mute handler changed the session');
  const stale = await gh.call('/api/shotcaller/mute', 'POST', { muted: false, sessionId: 'previous-session' }, gh.officer);
  assert.equal(stale.status, 409);
  assert.match(stale.body.error, /refresh/i);
  assert.equal(w.s.muted, true);
  assert.equal((await w.direct('/session/mute', { method: 'POST', body: { muted: false } })).status, 400, 'the bot itself requires sessionId (SEC-4)');
});

joint('additional-callers: GuildHub validation + the real bot validation and binding', async (gh, w) => {
  const many = Array.from({ length: 17 }, (_, i) => snow(1000 + i));
  assert.equal((await gh.call('/api/admin/shotcaller', 'PUT', { candidateUserIds: [CALLER_A, CALLER_B, ...many] }, gh.officer)).status, 200);
  const ok = await gh.call('/api/shotcaller/additional-callers', 'POST', { userIds: [CALLER_A, CALLER_B] }, gh.officer);
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.deepEqual([...w.s.additionalCallers].sort(), [CALLER_A, CALLER_B].sort());
  const before = w.stats.byPath.get(`/api/guilds/${GUILD}/session/additional-callers`);
  assert.equal((await gh.call('/api/shotcaller/additional-callers', 'POST', { userIds: many }, gh.officer)).status, 400);
  assert.equal(w.stats.byPath.get(`/api/guilds/${GUILD}/session/additional-callers`), before, 'over-limit list never reaches the bot');
  const stale = await gh.call('/api/shotcaller/additional-callers', 'POST', { userIds: [CALLER_A], sessionId: 'previous-session' }, gh.officer);
  assert.equal(stale.status, 409);
  assert.equal(w.s.additionalCallers.size, 2);
  assert.equal((await w.direct('/session/additional-callers', { method: 'POST', body: { sessionId: 'session', userIds: many } })).status, 400, 'the bot caps at 16 (SEC-1)');
});

joint('stop with sessionId and End options ends the real session; GuildHub waits until inactive', async (gh, w) => {
  assert.equal((await w.direct('/session/stop', { method: 'POST', body: {} })).status, 400, 'the bot requires sessionId while a session exists');
  const r = await gh.call('/api/shotcaller/stop', 'POST', { sessionId: 'session', mode: 'move', destinationId: DEST }, gh.officer);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.sessionState, 'inactive');
  assert.equal(w.sessions.has(GUILD), false, 'the real lifecycle removed the session');
  const st = await gh.call('/api/shotcaller/status', 'GET', null, gh.officer);
  assert.equal(st.body.active, false);
  assert.equal((await gh.call('/api/shotcaller/mute', 'POST', { muted: true }, gh.officer)).status, 409, 'no session: mutation refused before reaching the bot');
});

joint('legacy attendance path unchanged: three real checks via /session + /voice-presence credit the player', async (gh, w) => {
  w.join(w.anchor, PLAYER);
  const { ev, member } = await voiceEvent(gh, [EXTRA]);
  const start = await gh.call(`/api/events/${ev.id}/voice-track/start`, 'POST', {}, gh.officer);
  assert.equal(start.status, 200, JSON.stringify(start.body));
  const done = await until(async () => { const e = await eventOf(gh, ev.id); return e.voiceTracking && !e.voiceTracking.active ? e : null; });
  assert.ok(done, 'the track finished');
  assert.equal(done.voiceTracking.observation.mode, 'legacy');
  assert.equal(done.voiceTracking.checksDone, 3);
  assert.equal(done.voiceTracking.incomplete, false);
  assert.ok(done.attended.includes(member.id), 'the player seen by the real presence code was credited');
  assert.equal(done.voiceTracking.reconciliation.credited, 1);
  assert.ok((w.stats.byPath.get(`/api/guilds/${GUILD}/voice-presence`) || 0) >= 3);
  assert.equal(w.stats.byPath.get(`/api/guilds/${GUILD}/attendance-snapshot`) || 0, 0, 'the snapshot route is never called by default');
});

joint('voice-presence cap: the real bot refuses 51 IDs; GuildHub refuses an over-cap start and never sends one', async (gh, w) => {
  assert.equal((await w.direct('/voice-presence?channels=' + Array.from({ length: 51 }, (_, i) => snow(2000 + i)).join(','))).status, 400);
  const fifty = await w.direct('/voice-presence?channels=' + Array.from({ length: 50 }, (_, i) => snow(2000 + i)).join(','));
  assert.equal(fifty.status, 200);
  const before = w.stats.byPath.get(`/api/guilds/${GUILD}/voice-presence`) || 0;
  const { ev } = await voiceEvent(gh, Array.from({ length: 55 }, (_, i) => snow(3000 + i)));
  const r = await gh.call(`/api/events/${ev.id}/voice-track/start`, 'POST', {}, gh.officer);
  assert.equal(r.status, 409);
  assert.match(r.body.error, /at most 50/);
  assert.equal(w.stats.byPath.get(`/api/guilds/${GUILD}/voice-presence`) || 0, before, 'no over-cap request was sent');
});

joint('new snapshot path disabled on both sides: real bot 404, GuildHub with the flag on stays legacy', async (gh, w) => {
  assert.equal((await w.direct('/attendance-snapshot?channels=' + ANCHOR)).status, 404, 'no producer is installed at startup');
  assert.equal((await gh.call('/api/shotcaller/status', 'GET', null, gh.officer)).body.capabilities, undefined, 'the bot advertises no snapshot capability');
  assert.equal((await gh.call(`/api/guilds/${GUILD}/attendance-snapshot?channels=${ANCHOR}`, 'GET', null, gh.officer)).status, 404, 'GuildHub exposes no snapshot producer');
  w.join(w.anchor, PLAYER);
  const { ev } = await voiceEvent(gh);
  assert.equal((await gh.call(`/api/events/${ev.id}/voice-track/start`, 'POST', {}, gh.officer)).status, 200);
  const e = await until(async () => { const x = await eventOf(gh, ev.id); return x.voiceTracking?.checksDone >= 1 ? x : null; });
  assert.equal(e.voiceTracking.observation.mode, 'legacy');
  assert.equal(e.voiceTracking.observation.snapshotUnavailable, true, 'flag on + no capability: legacy, surfaced as unavailable');
  assert.equal(w.stats.byPath.get(`/api/guilds/${GUILD}/attendance-snapshot`) || 0, 1, 'only this test\'s own direct probe');
}, { env: { GUILDHUB_ATTENDANCE_SNAPSHOT: '1' } });

joint('503 during party pending (ATT-2, test shim enables the preview): retried, never counted, then completes', async (gh, w) => {
  w.shim.capability = true;
  w.sessions.attendancePreview = loadShotcaller().snapshots.createAttendanceSnapshots();
  w.join(w.anchor, PLAYER);
  w.s.pendingPartyAdd = { index: 2, slot: 1, name: 'Party 2', channelId: null, requestedAt: Date.now(), operationId: 'op' };
  const probe = await w.direct('/attendance-snapshot?channels=' + ANCHOR);
  assert.equal(probe.status, 503);
  assert.equal(probe.retryAfter, '2');
  const { ev, member } = await voiceEvent(gh);
  assert.equal((await gh.call(`/api/events/${ev.id}/voice-track/start`, 'POST', {}, gh.officer)).status, 200);
  // O16 (owner decision 2026-11-30): the pending-add 503 is a wait on the snapshot path, recorded in voiceTracking.wait and
  // never charged to the retry budget (was: checkErrors >= 1).
  const failing = await until(async () => { const x = await eventOf(gh, ev.id); return x.voiceTracking?.wait?.count >= 1 ? x : null; });
  assert.equal(failing.voiceTracking.checkErrors || 0, 0, 'O16: no retry-budget unit for the 503');
  assert.equal(failing.voiceTracking.observation.mode, 'snapshot');
  assert.equal(failing.voiceTracking.checksDone, 0, 'a 503 check never counts');
  assert.match(failing.voiceTracking.lastError, /503/);
  assert.equal(failing.voiceTracking.active, true, 'the attempt stays open');
  w.s.pendingPartyAdd = null;   // the operator resolved the add
  const done = await until(async () => { const x = await eventOf(gh, ev.id); return x.voiceTracking && !x.voiceTracking.active ? x : null; }, 150);
  assert.ok(done, 'the track finished after the pending add was resolved');
  assert.equal(done.voiceTracking.checksDone, 3);
  assert.ok(done.attended.includes(member.id));
}, { env: { GUILDHUB_ATTENDANCE_SNAPSHOT: '1' } });

joint('wrong API key: GuildHub backs off; the real bot never locks the address out', async (gh, w) => {
  const first = await gh.call('/api/shotcaller/status', 'GET', null, gh.officer);
  assert.equal(first.status, 502);
  for (let i = 0; i < 30; i++) assert.equal((await gh.call('/api/shotcaller/status', 'GET', null, gh.officer)).status, 503);
  assert.ok(w.stats.requests <= 2, `${w.stats.requests} requests reached the bot`);
  assert.equal((await w.direct('/session')).status, 200, 'the shared loopback address is not locked out');
}, { key: 'wrong-key' });

// Must stay LAST: the real SEC-5 lockout is module-global in api.js and blocks 127.0.0.1 for 60 s.
joint('real SEC-5 lockout (20 failures -> 429): GuildHub reports 503 with Retry-After and stops calling', async (gh, w) => {
  // Earlier cases (and the wrong-key case's at most 2 failures) share 127.0.0.1 inside the same 60 s window.
  let failures = 0, status = 401;
  while (status === 401 && failures < 25) { status = (await w.direct('/session', { key: 'attacker' })).status; if (status === 401) failures++; }
  assert.ok(failures >= 17 && failures <= 20, `${failures} failures before the lockout`);
  assert.equal((await w.direct('/session')).status, 429, 'the address is locked, even with the right key');
  const r = await gh.call('/api/shotcaller/status', 'GET', null, gh.officer);
  assert.equal(r.status, 503);
  assert.equal(r.body.retryAfter, 60);
  assert.match(r.body.error, /locked GuildHub out/);
  const seen = w.stats.requests;
  for (let i = 0; i < 10; i++) assert.equal((await gh.call('/api/shotcaller/status', 'GET', null, gh.officer)).status, 503);
  assert.equal((await gh.call('/api/shotcaller/mute', 'POST', { muted: true, sessionId: 'session' }, gh.officer)).status, 503);
  assert.equal(w.stats.requests, seen, 'GuildHub sends nothing during the lockout window');
});
