'use strict';
// Release 1.47.1 / 4.7.1 checks through GuildHub's real routes into the REAL Shotcaller code (api.js, lifecycle.js,
// session.js, janitor.js, optional-playback.js + music-library.js with a real FFmpeg); Discord simulated.
//  - GET /api/shotcaller/status returns the session status (LIVE reported "ReferenceError: botAdmin is not defined"
//    from a manually mixed server-shotcaller.js; the released file must not have it).
//  - Scoped music permissions: member / officer / administrator in GuildHub, administrator approval for library
//    changes, session binding for playback, Shotcaller's guild scope, persistence across a restart, disabled state.
// Fictional IDs and synthetic audio only. Run with `npm run test:joint` (SHOTCALLER_TREE=<shotcaller with node_modules>).
process.env.SHOTCALLER_MUSIC_ENABLED = '1';                  // read once when Shotcaller's config is first loaded
process.env.INSANITY_GUILD_ID = '111111111111111111';        // = the simulated guild (GUILD) of sc-live-world
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { liveWorld, SKIP, GUILD, ALLY } = require('./sc-live-world');
const { startGuild } = require('../hf2-helpers');

const KEY = 'release-1471-control-key-not-real';
const U = { off: '480000000000000001', adm: '480000000000000002', mem: '480000000000000003' };
const S = 'live-session-1';
const HAS_FFMPEG = ['/usr/bin/ffmpeg', '/usr/local/bin/ffmpeg'].some((f) => fs.existsSync(f));

// 1 s of a 440 Hz tone, 48 kHz stereo 16-bit PCM WAV (synthetic test media).
function wav() {
  const rate = 48000, n = rate, data = Buffer.alloc(n * 4);
  for (let i = 0; i < n; i++) { const v = Math.round(Math.sin(2 * Math.PI * 440 * i / rate) * 8000); data.writeInt16LE(v, i * 4); data.writeInt16LE(v, i * 4 + 2); }
  const h = Buffer.alloc(44);
  h.write('RIFF', 0); h.writeUInt32LE(36 + data.length, 4); h.write('WAVE', 8); h.write('fmt ', 12); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(2, 22);
  h.writeUInt32LE(rate, 24); h.writeUInt32LE(rate * 4, 28); h.writeUInt16LE(4, 32); h.writeUInt16LE(16, 34); h.write('data', 36); h.writeUInt32LE(data.length, 40);
  return Buffer.concat([h, data]).toString('base64');
}

async function setup(opts = {}) {
  const w = await liveWorld({ key: KEY, ...opts });
  const G = await startGuild({ seed: { nextId: 100, users: {}, members: [], events: [], points: [], leaves: [], applications: [], settings: { officerUserIds: [], branding: {} } },
    secret: 'release-1471-secret-not-real', guild: GUILD,
    env: { SHOTCALLER_URL: w.url, SHOTCALLER_API_KEY: KEY, SHOTCALLER_SESSION_CACHE_MS: '0', DISCORD_OFFICER_USER_IDS: U.off, DISCORD_ADMIN_USER_IDS: U.adm } });
  const c = { off: await G.login(U.off, []), adm: await G.login(U.adm, []), mem: await G.login(U.mem, []) };
  const call = (who, method, p, body) => G.api(method, p, { cookie: c[who], body });
  const bot = async (guildId, method, sub, body) => { const r = await fetch(`${w.url}/api/guilds/${guildId}/session${sub}`, { method, headers: { 'content-type': 'application/json', authorization: 'Bearer ' + KEY }, body: body ? JSON.stringify(body) : undefined }); return { status: r.status, json: await r.json() }; };
  const logs = () => G.logs.join('');
  return { w, G, call, bot, logs, close: async () => { await G.close(); await w.close(); } };
}
const joint = (name, fn, skip = SKIP) => test(name, { skip, timeout: 120000 }, fn);

joint('status endpoint returns the session status with and without a session (no ReferenceError)', async () => {
  const t = await setup();
  try {
    const st = await t.call('off', 'GET', '/api/shotcaller/status');
    assert.equal(st.status, 200, st.text);
    assert.equal(st.json.active, true); assert.equal(st.json.sessionId, S);
    assert.deepEqual(st.json.parties.map((p) => p.name), ['Raid Lead', 'Party 2', 'Party 3']);
    assert.equal((await t.call('mem', 'GET', '/api/shotcaller/status')).status, 403, 'members do not get the officer status');
    assert.equal((await t.call('off', 'POST', '/api/shotcaller/stop', { sessionId: S, mode: 'disconnect' })).status, 200);
    const after = await t.call('off', 'GET', '/api/shotcaller/status');
    assert.equal(after.status, 200, after.text); assert.equal(after.json.active, false);
    assert.doesNotMatch(t.logs(), /ReferenceError|botAdmin is not defined/);
  } finally { await t.close(); }
});

joint('music: scoped permissions, administrator approval for the library, session-bound playback, guild scope, persistence', async () => {
  const t = await setup({ music: true });
  try {
    // Roles in GuildHub.
    assert.equal((await t.call('mem', 'GET', '/api/shotcaller/music')).status, 403, 'member: no music');
    const offState = await t.call('off', 'GET', '/api/shotcaller/music');
    assert.equal(offState.status, 200, offState.text); assert.equal(offState.json.enabled, true);
    assert.equal((await t.call('off', 'GET', '/api/shotcaller/music/library')).status, 403, 'officer: no library management');
    assert.equal((await t.call('off', 'POST', '/api/shotcaller/music/library', { action: 'upload', name: 'x', format: 'wav', base64: wav() })).status, 403);
    assert.equal((await t.call('mem', 'POST', '/api/shotcaller/music', { action: 'stop', sessionId: S })).status, 403);
    // Administrator adds a track (real FFmpeg decode), sees it in the library; a bad file gives an actionable error.
    const up = await t.call('adm', 'POST', '/api/shotcaller/music/library', { action: 'upload', name: 'Test tone', format: 'wav', base64: wav() });
    assert.equal(up.status, 200, up.text);
    const lib = await t.call('adm', 'GET', '/api/shotcaller/music/library');
    assert.equal(lib.status, 200);
    const track = lib.json.tracks.find((x) => x.name === 'Test tone');
    assert.ok(track, JSON.stringify(lib.json));
    const bad = await t.call('adm', 'POST', '/api/shotcaller/music/library', { action: 'upload', name: 'Not audio', format: 'mp3', base64: Buffer.from('plain text, not audio').toString('base64') });
    assert.ok(bad.status >= 400 && bad.status < 500, bad.text); assert.ok(bad.json.error && bad.json.error.length > 10, 'actionable error message');
    // Playback is bound to the current session and its channels.
    assert.equal((await t.call('off', 'POST', '/api/shotcaller/music', { action: 'play', sessionId: 'old-session', channelId: t.w.channels.parties[0].id, trackId: track.id })).status, 409);
    assert.equal((await t.call('off', 'POST', '/api/shotcaller/music', { action: 'play', sessionId: S, channelId: t.w.channels.lounge.id, trackId: track.id })).status, 400);
    // Shotcaller: the Alliance guild has no music; library changes need GuildHub's administrator approval.
    const ally = await t.bot(ALLY, 'GET', '/music');
    assert.equal(ally.status, 403); assert.match(ally.json.error, /only for the configured guild/);
    const noApproval = await t.bot(GUILD, 'POST', '/music', { action: 'delete', trackId: track.id });
    assert.equal(noApproval.status, 403); assert.match(noApproval.json.error, /administrator approval/);
    // Persistence: a new music control on the same data directory (a Shotcaller restart) still has the track.
    const { createMusicControl } = require(require('node:path').join(require('./sc-world').SC, 'src', 'optional-playback.js'));
    const restarted = createMusicControl(t.w.sessions, new Map(), () => {}, { dataDir: t.w.sessions.musicDir, enabled: true, decoderPath: '/usr/bin/ffmpeg', guildScope: GUILD, manualOnly: true });
    const state = await restarted.command(GUILD, 'state');
    assert.ok(state.tracks.some((x) => x.id === track.id && x.name === 'Test tone'), JSON.stringify(state));
    assert.doesNotMatch(t.logs(), /ReferenceError|botAdmin is not defined/);
  } finally { await t.close(); }
}, SKIP || (HAS_FFMPEG ? false : 'FFmpeg not available'));

joint('music disabled: the controls report unavailable, the session and its status are unaffected', async () => {
  const t = await setup({ music: false });
  try {
    const r = await t.call('off', 'GET', '/api/shotcaller/music');
    assert.ok(r.status === 404 || r.status === 503, r.text); assert.match(r.json.error, /unavailable/i);
    const st = await t.call('off', 'GET', '/api/shotcaller/status');
    assert.equal(st.status, 200); assert.equal(st.json.active, true);
  } finally { await t.close(); }
});
