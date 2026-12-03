'use strict';
// Shared fixture for the VA-02/03/04 attendance tests (test/va-*.test.js). Not a test file itself.
// Loads server-shotcaller.js in a VM with a controlled clock, timers and a fake Shotcaller 4.6.0 bot that
// answers the two existing attendance routes with the 4.6.0 response shapes:
//   GET /api/guilds/:g/session         -> {active, sessionId, sessionState, diagnostics, parties:[{index, channelId, name, voiceState, connectionIssue, connected, connectedUserIds, connectedStates}]}
//   GET /api/guilds/:g/voice-presence  -> {channels:[{channelId, found:true, connected, connectedUserIds, connectedStates} | {channelId, found:false, error}]}
// (shapes taken from the 4.6.0 sources src/api.js:66-78 and src/presence.js:5-26; /voice-presence carries no name).
// Internals are exposed with the same single return-line replacement test/attendance-lifecycle.test.js uses.
const fs = require('node:fs'), vm = require('node:vm'), path = require('node:path'), assert = require('node:assert/strict');
const sourcePath = path.join(__dirname, '../server-shotcaller.js');
const RETURN_LINE = 'return { configured, checkCandidates, startSession, beginVoiceTracking, snapshotVoiceSession, cancelVoiceTracking, preflightSession, capturePartyPlan, checkAutomaticAttendance };';
const NOW = Date.parse('2026-11-25T19:00:00Z');
const CH = (n) => '3000000000000000' + String(n).padStart(2, '0');   // 18-digit fictional channel snowflakes
const U = (n) => '1000000000000000' + String(n).padStart(2, '0');    // 18-digit fictional user snowflakes
const st = (id, mute = false, deaf = false) => ({ id, mute, deaf });

function makeBot({ sessionId = 'session-a', channels = [], extraChannels = [] } = {}) {
  const bot = {
    active: true, sessionId, sessionState: 'active', gatewayReady: true,
    channels: channels.map((c) => ({ ...c })),            // session channels: {id, name, relayDown?}
    extraChannels: extraChannels.map((c) => ({ ...c })),  // standing channels outside the session: {id, name}
    connected: {},                                       // channelId -> [{id,mute,deaf}]
    missingFromPresence: new Set(),                      // ids the bot cannot find/see (found:false)
    sessionHook: null, presenceHook: null,               // (body) => body | {status, body} | throws
    failSession: null, failPresence: null,               // {status, error} or 'timeout'
    requests: [], step: 0,                               // per-request clock advance in ms (models request latency)
    sampledAt: false,                                    // include a top-level sampledAt (producer time)
    set(channelId, states) { bot.connected[channelId] = states.map((x) => (typeof x === 'string' ? st(x) : x)); },
    move(user, from, to) { bot.connected[from] = (bot.connected[from] || []).filter((s) => s.id !== user); if (to) (bot.connected[to] = bot.connected[to] || []).push(st(user)); },
    presenceOf(id) { const states = (bot.connected[id] || []).map((s) => ({ ...s })); return { connected: states.length, connectedUserIds: states.map((s) => s.id), connectedStates: states }; },
    sessionBody(now) {
      if (!bot.active) return { active: false, sessionState: 'inactive' };
      const body = { active: true, sessionId: bot.sessionId, sessionState: bot.sessionState, diagnostics: { mainBot: { gatewayReady: bot.gatewayReady } },
        parties: bot.channels.map((c, i) => ({ index: i + 1, channelId: c.id, name: c.name, voiceState: c.relayDown ? 'disconnected' : 'ready', connectionIssue: !!c.relayDown, ...bot.presenceOf(c.id) })) };
      if (bot.sampledAt) body.sampledAt = new Date(now).toISOString();
      return body;
    },
    presenceBody(ids) {
      return { channels: ids.map((id) => bot.missingFromPresence.has(id) ? { channelId: id, found: false, error: 'Voice channel unavailable' } : { channelId: id, found: true, ...bot.presenceOf(id) }) };
    },
  };
  return bot;
}

// S4 additions (all optional, absent = the previous fixture): privacy/maintenance/notifyAdmins/hooks/retention are the
// frozen ARCHITECTURE-FREEZE-R §3.3/§3.4 APIs (stub or S2's real lifecycle); db lets a test reuse one db across a
// simulated GuildHub restart; env is passed to the module's process.env.
function harness({ bot = makeBot(), members = [], settings = {}, events = [], now = NOW, db: givenDb = null, privacy, maintenance, notifyAdmins, hooks, retention, env = {}, clock: givenClock = null } = {}) {
  const clock = givenClock || { now };
  const db = givenDb || { events, members, users: {}, settings: { shotcaller: { candidateUserIds: [] }, voiceTrackExtraChannelIds: [], ...settings } };
  const raw = fs.readFileSync(sourcePath, 'utf8');
  const source = raw.replace(RETURN_LINE, 'return { configured, checkCandidates, startSession, beginVoiceTracking, snapshotVoiceSession, cancelVoiceTracking, preflightSession, capturePartyPlan, checkAutomaticAttendance, _test:{runCheckSafe,checkTimers,...(typeof attendanceInternals===\'object\'?attendanceInternals:{})} };');
  assert.notEqual(source, raw, 'test hook: return line must still match');
  const routes = new Map(), timers = new Map(), tickHooks = [], audits = [];
  let timerId = 0, writes = 0;
  class Clock extends Date { constructor(...a) { super(...(a.length ? a : [clock.now])); } static now() { return clock.now; } }
  const respond = (status, body) => ({ ok: status < 400, status, json: async () => body });
  const fetch = async (url, opts = {}) => {
    const u = new URL(url);
    bot.requests.push({ path: u.pathname, query: u.searchParams.get('channels'), at: clock.now });
    clock.now += bot.step;
    if (bot.fetchHook) { const r = await bot.fetchHook(u); if (r) return respond(r.status || 200, r.body); }
    if (u.pathname.endsWith('/voice-presence')) {
      if (bot.failPresence === 'timeout') throw Object.assign(Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
      if (bot.failPresence) return respond(bot.failPresence.status, { error: bot.failPresence.error });
      const ids = (u.searchParams.get('channels') || '').split(',').filter(Boolean);
      let body = bot.presenceBody(ids);
      if (bot.presenceHook) body = bot.presenceHook(body, ids);
      return respond(200, body);
    }
    if (u.pathname.endsWith('/session')) {
      if (bot.failSession === 'timeout') throw Object.assign(Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
      if (bot.failSession) return respond(bot.failSession.status, { error: bot.failSession.error });
      let body = bot.sessionBody(clock.now);
      if (bot.sessionHook) body = bot.sessionHook(body);
      return respond(200, body);
    }
    return respond(404, { error: 'Not found' });
  };
  const ctx = {
    db, shotcaller: { url: 'http://fake-bot', apiKey: 'test-key', guildId: '111111111111111111' },
    route: (m, u, fn) => routes.set(m + ' ' + u, fn),
    need: (ok, code, message) => { if (!ok) { const e = Error(message); e.status = code; throw e; } },
    HttpError: class extends Error { constructor(status, message) { super(message); this.status = status; } },
    save() {}, audit: (...a) => audits.push(a),
    findMember: (id) => db.members.find((m) => m.id === id), findEvent: (id) => db.events.find((e) => String(e.id) === String(id)),
    eventFor: (e) => structuredClone(e),
    setAttended: (ev, ids, opts = {}) => { writes++; ev.attended = [...ids]; ev.attendanceTracked = true; ev.lastSetAttendedOpts = opts; },
    partyIsPlaceholder: (p) => !(p.members || []).length, effectiveAttendanceMode: (ev) => ev.attendanceMode || 'voice', tickHooks,
  };
  if (privacy) ctx.privacy = privacy;
  if (maintenance) ctx.maintenance = maintenance;
  if (notifyAdmins) ctx.notifyAdmins = notifyAdmins;
  if (hooks) ctx.hooks = hooks;
  if (retention) ctx.retention = retention;
  const quiet = { info() {}, error() {}, warn() {}, log() {} };
  const context = { module: { exports: {} }, require: require('node:module').createRequire(sourcePath), Date: Clock, URL, AbortSignal, console: quiet,
    setTimeout: (fn, ms) => { const id = ++timerId; timers.set(id, { fn, ms }); return id; }, clearTimeout: (id) => timers.delete(id), setInterval: () => 0,
    fetch, process: { env } };
  context.exports = context.module.exports;
  vm.runInNewContext(source, context, { filename: sourcePath });
  const api = context.module.exports(ctx);
  const user = { key: 'officer', name: 'Officer' };
  return {
    api, db, bot, clock, routes, timers, tickHooks, audits, writes: () => writes,
    call: (method, url, body = {}, id = '1') => routes.get(method + ' ' + url)({ body, user, params: { id } }),
    check: (id = 1, known = null) => api._test.runCheckSafe(id, known),
    sessionReads: () => bot.requests.filter((r) => r.path.endsWith('/session')).length,
    presenceReads: () => bot.requests.filter((r) => r.path.endsWith('/voice-presence')).length,
    tick: async () => { for (const h of tickHooks) await h(); for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r)); },
    // Fires every pending timer due by now (the module's check timers), oldest first.
    runTimers: async () => { for (const [id, t] of [...timers]) { timers.delete(id); t.fn(); } await flush(); },
  };
}
const flush = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); };
const event = (id = 1, extra = {}) => ({ id, title: 'Siege ' + id, start: new Date(NOW - 60000).toISOString(), parties: [{ members: [1] }], rsvps: {}, attended: [], attendanceTracked: false, autoAttended: false, voiceTrackStartOffsetMinutes: 0, ...extra });
const member = (n, extra = {}) => ({ id: n, name: 'Player ' + n, owner: U(n), active: true, ...extra });

// Starts a run the way the manual "Start tracking now" route does: fresh /session read, then beginVoiceTracking.
async function startManual(h, id = 1) { const r = await h.call('POST', '/api/events/:id/voice-track/start', {}, id); await flush(); return r; }

module.exports = { harness, makeBot, flush, event, member, startManual, NOW, CH, U, st };
