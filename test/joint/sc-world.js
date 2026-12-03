'use strict';
// C08 joint fixture: the REAL Shotcaller control API (src/api.js handleApi) with the REAL attendance producer
// (src/attendance-snapshot.js), served over local HTTP inside the test process. Only Discord is simulated: a fake
// gateway client (EventEmitter, so the producer's real bindGateway() epoch handling runs), a fake guild with voice
// channels, member cache and voice-state cache, and Shotcaller's own session harness (the real src/session.js in a vm).
//
// The preview producer is installed ONLY when a test asks for it (preview:true), exactly the way Shotcaller's own
// preview tests do (sessions.attendancePreview). Shotcaller's startup (src/index.js) installs none; the capability
// advertisement is a test shim, because no Shotcaller build advertises capabilities.attendanceSnapshot.
//
// Transport shims (test-only, they never invent payloads): `replay` re-delivers a previously RECORDED real producer
// response (duplicate / stale / conflicting delivery on the wire), `hold503` answers 503 + Retry-After like the real
// producer does while the session is recovering. Both are off unless a case turns them on.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { EventEmitter } = require('node:events');

const SC = process.env.SHOTCALLER_TREE || '/home/ubuntu/dev/shotcaller';
const present = fs.existsSync(path.join(SC, 'src', 'api.js')) && fs.existsSync(path.join(SC, 'src', 'attendance-snapshot.js')) && fs.existsSync(path.join(SC, 'test', 'helpers', 'session-harness.cjs')) && fs.existsSync(path.join(SC, 'node_modules', 'discord.js'));
const SKIP = present ? false : `Shotcaller tree not found at ${SC} (set SHOTCALLER_TREE); the C08 joint test needs the real Shotcaller source and its node_modules.`;
const GUILD = '111111111111111111';
const snow = (n) => String(600000000000000000n + BigInt(n));

let sc = null;
function loadShotcaller(key) {
  if (sc) return sc;
  const cwd = process.cwd(), tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-c08-'));
  process.env.CONTROL_API_KEY = key;
  process.env.DATA_DIR = tmp;
  process.chdir(tmp);
  try {
    const realLog = console.log; console.log = () => {};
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

// parties: number of session channels; extras: number of extra (non-session) voice channels; preview: install the
// real producer; capability: advertise capabilities.attendanceSnapshot:1 on GET /session (shim).
async function world({ key, parties = 1, extras = 0, spare = 2, preview = false, capability = false } = {}) {
  const { api, snapshots, harness, ChannelType } = loadShotcaller(key);
  const h = harness();
  const client = Object.assign(new EventEmitter(), { isReady: () => w.ready, user: { id: 'main' }, guilds: { cache: new Map() }, ws: { ping: 10 } });
  const guild = { id: GUILD, shardId: 0, available: true, client, channels: { cache: new Map(), fetch: async () => null }, members: { cache: new Map() }, voiceStates: { cache: new Map() } };
  client.guilds.cache.set(GUILD, guild);
  const channel = (id, name) => { const c = { id, name, type: ChannelType.GuildVoice, viewable: true, guild, members: new Map(), send: async () => {} }; guild.channels.cache.set(id, c); return c; };
  const partyChannels = Array.from({ length: parties }, (_, i) => channel(snow(100 + i), `Party ${i + 1}`));
  const extraChannels = Array.from({ length: extras }, (_, i) => channel(snow(300 + i), `Extra ${i + 1}`));
  const spareChannels = Array.from({ length: spare }, (_, i) => channel(snow(500 + i), `Spare ${i + 1}`));
  const s = h.session;
  s.channels = [...partyChannels];
  h.firstRelay.connection = { state: { status: 'ready' } };
  h.firstRelay.client = { isReady: () => true };
  s.muted = false;
  const sessions = new Map([[GUILD, s]]);
  let unbind = null;
  const shim = { capability, replay: null, recorded: [] };
  const log = [];   // every attendance-snapshot request: { channels:[...], status, revision, epoch }
  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://x'), p = u.pathname;
    const isSnap = p === `/api/guilds/${GUILD}/attendance-snapshot`;
    const entry = isSnap ? { channels: (u.searchParams.get('channels') || '').split(',').filter(Boolean), at: Date.now() } : null;
    if (entry) log.push(entry);
    // Transport shim: re-deliver an earlier RECORDED real producer body (never invented).
    if (isSnap && shim.replay && shim.recorded.length) {
      const mode = shim.replay; shim.replay = null;
      let body = JSON.parse(JSON.stringify(mode === 'stale' ? shim.recorded[Math.max(0, shim.recorded.length - 2)] : shim.recorded[shim.recorded.length - 1]));
      if (mode === 'conflict') { const row = body.channels.find((c) => c.complete); row.connectedStates = [...row.connectedStates, { id: 'conflict-injected-user', mute: false, deaf: false }]; }
      Object.assign(entry, { status: 200, revision: body.revision, epoch: body.sourceEpoch, replay: mode });
      const j = JSON.stringify(body); res.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(j) }); return res.end(j);
    }
    const writeHead = res.writeHead.bind(res), end = res.end.bind(res); let status = 200, headers = {};
    res.writeHead = (st, hd) => { status = st; headers = hd || {}; return res; };
    res.end = (json) => {
      let b = null; try { b = JSON.parse(json); } catch {}
      if (b && status === 200 && shim.capability && req.method === 'GET' && p === `/api/guilds/${GUILD}/session`) b.capabilities = { attendanceSnapshot: 1 };
      if (entry) { Object.assign(entry, { status, revision: b?.revision, epoch: b?.sourceEpoch, retryAfter: res.getHeader('retry-after') ?? headers['Retry-After'] ?? null }); if (status === 200 && b) shim.recorded.push(b); }
      const j = b ? JSON.stringify(b) : json; writeHead(status, { ...headers, 'content-length': Buffer.byteLength(j) }); return end(j);
    };
    const handled = await api.handleApi(req, res, sessions, client);
    if (!handled) { res.writeHead(404, { 'content-type': 'application/json' }); res.end('{"error":"Not found"}'); }
  });
  const direct = async (sub, { method = 'GET', body, auth = key } = {}) => {
    const r = await fetch(`${w.url}/api/guilds/${GUILD}${sub}`, { method, headers: { 'content-type': 'application/json', authorization: 'Bearer ' + auth }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, body: await r.json().catch(() => null), retryAfter: r.headers.get('retry-after') };
  };
  const w = {
    h, s, sessions, client, guild, server, shim, log, direct, url: null, ready: true,
    partyChannels, extraChannels, spareChannels, channel,
    get extraIds() { return extraChannels.map((c) => c.id); },
    enablePreview() { const prod = snapshots.createAttendanceSnapshots(); sessions.attendancePreview = prod; unbind = prod.bindGateway(client); return prod; },
    disablePreview() { delete sessions.attendancePreview; if (unbind) unbind(); unbind = null; },
    // Voice: a Gateway voice state (and, unless unresolved, a cached member) for a human (or bot) user.
    join(c, userId, { mute = false, deaf = false, bot = false, unresolved = false } = {}) {
      w.leave(userId);
      const member = unresolved ? undefined : { id: userId, user: { id: userId, bot }, voice: { mute, deaf } };
      if (member) { c.members.set(userId, member); guild.members.cache.set(userId, member); }
      guild.voiceStates.cache.set(userId, { id: userId, channelId: c.id, mute, deaf, member });
    },
    leave(userId) { const vs = guild.voiceStates.cache.get(userId); if (vs) { const c = guild.channels.cache.get(vs.channelId); if (c) c.members.delete(userId); guild.voiceStates.cache.delete(userId); } guild.members.cache.delete(userId); },
    // Gateway continuity loss + recovery (the producer's own listeners rotate the epoch).
    reconnect() { client.emit('shardReconnecting', 0); client.emit('shardReady', 0); },
    snapshotsFor: (pred = () => true) => log.filter(pred),
    close() { if (unbind) unbind(); server.close(); },
  };
  if (preview) w.enablePreview();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  w.url = `http://127.0.0.1:${server.address().port}`;
  return w;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, { tries = 150, gap = 100 } = {}) => { for (let i = 0; i < tries; i++) { const v = await fn(); if (v) return v; await sleep(gap); } return fn(); };

module.exports = { world, loadShotcaller, SKIP, SC, GUILD, snow, sleep, until };
