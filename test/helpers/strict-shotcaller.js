'use strict';
// Joint integration (INT): a fake Shotcaller control API that enforces the audit-remediation contract of
// /home/ubuntu/dev/shotcaller (CHANGES-audit-remediation.md): sessionId required on /mute, /additional-callers and
// /stop (SEC-4/SEC-1), 409 for a stale binding, the 50-ID voice-presence cap (SEC-3), the auth lockout (SEC-5:
// 20 failures -> 429 + Retry-After), resolve-party-add / resolve-pending-create, and End of a persisted cleanup via
// /stop without a live session. The real-code counterpart is test/joint/shotcaller-contract.test.js.
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const GUILD = '111111111111111111';
const KEY = 'int-shotcaller-key';
const SNOW = /^\d{15,25}$/;

function startStrictBot() {
  const calls = [];
  const fresh = () => ({
    session: { active: true, sessionId: 'S1', logicalSessionId: 'L1', sessionState: 'active', lifecycleState: 'active', muted: false,
      dedicated: [], additionalCallers: [], pendingPartyAdd: null, pendingCreate: null, parties: [{ index: 1, channelId: '200000000000000001', name: 'Main', connectedStates: [] }] },
    persisted: null,                // {logicalSessionId, lifecycleState:'stop-failed'|'degraded'} = no live session
    failures: 0, blockedUntil: 0,  // SEC-5
    override: {},                  // path -> (req, body) => [status, body, headers]
  });
  const state = fresh();
  // Shared-server test files reset the bot between cases (fewer child servers on the 2-CPU test host).
  const reset = () => { for (const k of Object.keys(state)) delete state[k]; Object.assign(state, fresh()); calls.length = 0; };
  const server = http.createServer((req, res) => {
    let data = '';
    req.on('data', (c) => { data += c; });
    req.on('end', () => {
      let body = {};
      try { body = data ? JSON.parse(data) : {}; } catch { body = {}; }
      const url = new URL(req.url, 'http://x');
      calls.push({ method: req.method, path: url.pathname, query: url.search, body, auth: req.headers.authorization });
      const send = (status, obj, headers = {}) => { const j = JSON.stringify(obj); res.writeHead(status, { 'content-type': 'application/json', ...headers }); res.end(j); };
      if (Date.now() < state.blockedUntil) return send(429, { error: 'Too many failed attempts.' }, { 'Retry-After': '60' });
      if (req.headers.authorization !== `Bearer ${KEY}`) { if (++state.failures >= 20) state.blockedUntil = Date.now() + 60000; return send(401, { error: 'Unauthorized' }); }
      const sub = url.pathname.replace(`/api/guilds/${GUILD}`, '');
      if (state.override[sub]) { const [s, b, h] = state.override[sub](req, body, url); return send(s, b, h); }
      const s = state.session;
      if (sub === '/voice-presence') {
        const ids = [...new Set((url.searchParams.get('channels') || '').split(',').filter(Boolean))];
        if (ids.length > 50) return send(400, { error: 'Request at most 50 voice channels.' });
        return send(200, { channels: ids.map((channelId) => ({ channelId, found: true, connected: 0, connectedUserIds: [], connectedStates: [] })) });
      }
      if (sub === '/voice-channels') return send(200, { channels: [{ id: '200000000000000001', name: 'Main' }, { id: '200000000000000009', name: 'Waiting' }] });
      if (sub === '/session' && req.method === 'GET') {
        if (s) return send(200, { ...s });
        if (state.persisted) return send(200, { active: false, sessionId: null, logicalSessionId: state.persisted.logicalSessionId, sessionState: state.persisted.lifecycleState === 'degraded' ? 'stopping' : 'stop-failed', lifecycleState: state.persisted.lifecycleState, pendingCreate: state.persisted.pendingCreate ?? null, pendingPartyAdd: null, pendingPartyClose: null });
        return send(200, { active: false, sessionId: null, sessionState: 'inactive', lifecycleState: 'inactive' });
      }
      if (sub === '/session/stop') {
        if (body.mode !== undefined && (!['move', 'disconnect'].includes(body.mode) || (body.mode === 'move' && !SNOW.test(String(body.destinationId || ''))))) return send(400, { error: 'Choose disconnect or provide a destination voice channel for move.' });
        if (!s && state.persisted) {
          if (body.logicalSessionId !== undefined && body.logicalSessionId !== state.persisted.logicalSessionId) return send(409, { error: 'Session changed. Refresh before stopping it.' });
          state.persisted.endOptions = body.mode ? { mode: body.mode, destinationId: body.destinationId } : state.persisted.endOptions;
          state.ended = state.persisted; state.persisted = null;
          return send(200, { ok: true, sessionState: 'stopping', sessionId: null, logicalSessionId: state.ended.logicalSessionId });
        }
        if (s && (typeof body.sessionId !== 'string' || !body.sessionId)) return send(400, { error: 'sessionId is required. Refresh the session before stopping it.' });
        if (s && body.sessionId !== s.sessionId) return send(409, { error: 'Session changed. Refresh before stopping it.' });
        state.lastEnd = { sessionId: body.sessionId, mode: body.mode, destinationId: body.destinationId };
        state.session = null;
        return send(200, { ok: true, sessionState: 'stopping', sessionId: body.sessionId || null });
      }
      if (!s) return send(409, { error: 'No active Shotcaller session for this guild.' });
      if (['/session/mute', '/session/additional-callers'].includes(sub)) {
        if (typeof body.sessionId !== 'string' || !body.sessionId) return send(400, { error: 'sessionId is required. Refresh the session and try again.' });
        if (body.sessionId !== s.sessionId) return send(409, { error: 'Session changed. Refresh and try again.' });
        if (sub === '/session/mute') { s.muted = typeof body.muted === 'boolean' ? body.muted : !s.muted; return send(200, { muted: s.muted }); }
        if (!Array.isArray(body.userIds) || body.userIds.some((id) => typeof id !== 'string' || !SNOW.test(id))) return send(400, { error: 'userIds must be an array of Discord user ids.' });
        if (new Set(body.userIds).size > 16) return send(400, { error: 'Choose at most 16 extra callers.' });
        s.additionalCallers = [...new Set(body.userIds)];
        return send(200, { additionalCallers: s.additionalCallers });
      }
      if (sub === '/session/dedicated') {
        if (body.sessionId && body.sessionId !== s.sessionId) return send(409, { error: 'Session changed.' });
        s.dedicated = body.userIds; return send(200, { dedicated: s.dedicated });
      }
      if (sub === '/session/resolve-party-add' || sub === '/session/resolve-pending-create') {
        if (body.sessionId !== s.sessionId) return send(409, { error: 'Session changed. Refresh and try again.' });
        if (body.confirmAbsent !== undefined && typeof body.confirmAbsent !== 'boolean') return send(400, { error: 'confirmAbsent must be a boolean.' });
        const field = sub.endsWith('party-add') ? 'pendingPartyAdd' : 'pendingCreate';
        if (s[field] == null) return send(409, { error: 'There is no unconfirmed party creation to resolve.' });
        if (!body.confirmAbsent) return send(409, { error: 'Discord shows no channel for this operation yet. Confirm absence to abandon it.' });
        s[field] = null;
        return send(200, { ...s, party: { channelId: null, resolution: 'abandoned' } });
      }
      send(404, { error: 'Not found' });
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, url: `http://127.0.0.1:${server.address().port}`, calls, state, reset,
    mutations: (sub) => calls.filter((c) => c.method === 'POST' && c.path === `/api/guilds/${GUILD}${sub}`) })));
}

// C08 (backward compatible): `dir` reuses an existing data directory (GuildHub process restart on the same state),
// `seed` writes db.json before the start.
async function startGuildHub(botUrl, { env = {}, key = KEY, dir: reuse = null, seed = null } = {}) {
  const dir = reuse || fs.mkdtempSync(path.join(os.tmpdir(), 'gh-int-'));
  if (seed) fs.writeFileSync(path.join(dir, 'db.json'), JSON.stringify(seed));
  // RC2.3 (port allocation): PORT=0 - the OS picks the port when the child binds it (server-start.js startOnBoundPort).
  const spawnChild = () => spawn(process.execPath, ['server.js'], {
    cwd: path.join(__dirname, '..', '..'),
    env: { ...process.env, PORT: '0', DATA_DIR: dir, MEMBER_PASSCODE: 'm1', OFFICER_PASSCODE: 'o1', DISCORD_GUILD_ID: GUILD, SHOTCALLER_URL: botUrl, SHOTCALLER_API_KEY: key, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '', proc, port;
  try { ({ proc, port } = await require('./server-start').startOnBoundPort(() => { const child = spawnChild(); child.stderr.on('data', (d) => { stderr += String(d); }); return child; }, { output: 'drain' })); }
  catch (e) { fs.rmSync(dir, { recursive: true, force: true }); throw e; }
  const base = `http://127.0.0.1:${port}`;
  const call = async (p, method = 'GET', body, token, headers = {}) => {
    const res = await fetch(base + p, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, body: await res.json().catch(() => null) };
  };
  const login = async (name, code) => (await call('/api/login', 'POST', { name, passcode: code })).body.token;
  return {
    base, call, dir, stderr: () => stderr,
    officer: await login('Boss', 'o1'), member: await login('Zed', 'm1'),
    stop: async ({ keep = false } = {}) => { if (proc.exitCode === null && proc.signalCode === null) { proc.kill(); await new Promise((r) => proc.once('exit', r)); } if (!keep) fs.rmSync(dir, { recursive: true, force: true }); },
  };
}

module.exports = { startStrictBot, startGuildHub, GUILD, KEY };
