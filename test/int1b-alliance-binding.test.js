'use strict';
// Joint integration item 1 (Alliance proxy): the Alliance portal's mute / additional-callers / dedicated / stop reach the
// same remediated Shotcaller and must carry the Alliance session's sessionId (SEC-4/SEC-1); a bot 401 is never relayed
// as 401 (the portal would sign the partner out) and the shared auth hold applies.
const { test } = require('node:test'), assert = require('node:assert/strict'), http = require('node:http'), fs = require('node:fs'), os = require('node:os'), path = require('node:path'), { spawn } = require('node:child_process');
const { startFakeDiscord } = require('./fake-discord');
const A = '111111111111111111', B = '222222222222222222', U = '333333333333333333', ROLE = '999999999999999999';

async function setup({ botKey = 'fake' } = {}) {
  const discord = await startFakeDiscord(), calls = []; discord.state.guildMembers[U] = { roles: [ROLE] };
  const state = { muted: false };
  const bot = http.createServer((req, res) => {
    let raw = ''; req.on('data', (c) => raw += c); req.on('end', () => {
      const body = raw ? JSON.parse(raw) : {}; const p = req.url.split('?')[0];
      calls.push({ path: p, body, method: req.method });
      const send = (s, o) => { res.writeHead(s, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
      if (req.headers.authorization !== 'Bearer ' + botKey) return send(401, { error: 'Unauthorized' });
      if (p.endsWith('/callers')) return send(200, { callers: [{ id: U, name: 'Caller' }] });
      if (p === `/api/guilds/${B}/session` && req.method === 'GET') return send(200, { active: true, sessionId: 'AS1', sessionState: 'active', muted: state.muted, parties: [], bridge: null });
      if (['/session/mute', '/session/additional-callers'].some((x) => p === `/api/guilds/${B}${x}`)) {
        if (typeof body.sessionId !== 'string' || !body.sessionId) return send(400, { error: 'sessionId is required. Refresh the session and try again.' });
        if (body.sessionId !== 'AS1') return send(409, { error: 'Session changed. Refresh and try again.' });
        return send(200, p.endsWith('mute') ? { muted: (state.muted = body.muted) } : { additionalCallers: body.userIds });
      }
      send(200, { active: false, sessionState: 'inactive' });
    });
  });
  await new Promise((r) => bot.listen(0, '127.0.0.1', r));
  /* RC2.3 (port allocation): PUBLIC_URL must name the port before the start - bounded R9 approach, helpers/server-start.js startOnReservedPort (only EADDRINUSE is repeated on a fresh port) */
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-int-alliance-'));
  let port, base, proc;
  const spawnChild = (p) => { port = p; base = 'http://127.0.0.1:' + port; return spawn(process.execPath, ['server.js'], { cwd: path.join(__dirname, '..'), env: { ...process.env, PORT: String(port), DATA_DIR: dir, DISCORD_CLIENT_ID: '555', DISCORD_CLIENT_SECRET: 'shh', PUBLIC_URL: base, DISCORD_GUILD_ID: A, DISCORD_API_BASE: discord.url, DISCORD_BOT_TOKEN: 'bot-token', ALLIANCE_GUILD_ID: B, ALLIANCE_OFFICER_ROLE_IDS: ROLE, SHOTCALLER_URL: 'http://127.0.0.1:' + bot.address().port, SHOTCALLER_API_KEY: 'fake' }, stdio: ['ignore', 'pipe', 'pipe'] }); };
  const stop = async () => { if (proc) { proc.kill(); if (proc.exitCode === null) await new Promise((r) => proc.once('exit', r)); } bot.close(); discord.close(); fs.rmSync(dir, { recursive: true, force: true }); };
  try {
    ({ proc } = await require('./helpers/server-start').startOnReservedPort(spawnChild, { output: 'drain' }));
    const start = await fetch(base + '/auth/discord?alliance=1', { redirect: 'manual' }); const cookie = start.headers.getSetCookie().map((s) => s.split(';')[0]).join('; '); const st = new URL(start.headers.get('location')).searchParams.get('state');
    const login = await fetch(base + '/auth/discord/callback?code=' + U + '&state=' + st, { redirect: 'manual', headers: { cookie } });
    assert.equal(login.headers.get('location'), '/alliance.html');
    const session = login.headers.getSetCookie().find((s) => s.startsWith('gh_session=')).split(';')[0];
    const request = async (p, body) => { const r = await fetch(base + p, { headers: { cookie: session, 'content-type': 'application/json', origin: base }, ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}) }); return { status: r.status, body: await r.json().catch(() => null) }; };
    return { request, calls, state, stop };
  } catch (e) { await stop(); throw e; }
}

test('Alliance mute / additional-callers carry the Alliance sessionId; a stale one is a 409, not retried', async () => {
  const s = await setup();
  try {
    const m = await s.request('/api/alliance/mute', { muted: true });
    assert.equal(m.status, 200, JSON.stringify(m.body));
    const sent = s.calls.filter((c) => c.path === `/api/guilds/${B}/session/mute`);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].body.sessionId, 'AS1');
    const c = await s.request('/api/alliance/additional-callers', { userIds: [U] });
    assert.equal(c.status, 200, JSON.stringify(c.body));
    assert.equal(s.calls.filter((x) => x.path === `/api/guilds/${B}/session/additional-callers`)[0].body.sessionId, 'AS1');
    const stale = await s.request('/api/alliance/mute', { muted: false, sessionId: 'OLD' });
    assert.equal(stale.status, 409);
    assert.match(stale.body.error, /refresh/i);
    assert.equal(s.calls.filter((x) => x.path === `/api/guilds/${B}/session/mute`).length, 2);
  } finally { await s.stop(); }
});

test('Alliance: a bot 401 (key mismatch) is 502 for the partner, then requests are held', async () => {
  const s = await setup({ botKey: 'other' });
  try {
    const first = await s.request('/api/alliance/status');
    assert.equal(first.status, 502, JSON.stringify(first.body));
    const before = s.calls.length;
    for (let i = 0; i < 5; i++) assert.equal((await s.request('/api/alliance/status')).status, 503);
    assert.equal(s.calls.length, before, 'held: nothing reaches the bot');
  } finally { await s.stop(); }
});
