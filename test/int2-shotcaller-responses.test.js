'use strict';
// Joint integration item 2: GuildHub handles the audit-remediated Shotcaller responses.
//  - 503 (restart / pending party or channel creation / ATT-2 / gateway not ready) is relayed as retryable with Retry-After
//  - the SEC-5 auth lockout (401 -> 20 failures -> 429 Retry-After) is never hammered: GuildHub holds its requests
//  - voice-presence requests stay within the SEC-3 cap of 50 unique IDs; a truncated observation never counts
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { startStrictBot, startGuildHub, GUILD } = require('./helpers/strict-shotcaller');

const snow = (n) => String(500000000000000000n + BigInt(n));
const presence = (bot) => bot.calls.filter((c) => c.path === `/api/guilds/${GUILD}/voice-presence`);
const idsOf = (call) => new URLSearchParams(call.query).get('channels').split(',');


// Cases sharing one bot + GuildHub (fewer child servers on the 2-CPU test host). The lockout case holds GuildHub's
// requests for 60 s, so it runs last among them.
const { before, after } = require('node:test');
const shared = {};
before(async () => { shared.bot = await startStrictBot(); shared.gh = await startGuildHub(shared.bot.url, { env: { SHOTCALLER_SESSION_CACHE_MS: '0' } }); });
after(async () => { await shared.gh?.stop(); shared.bot?.server.close(); });

test('503 from Shotcaller is relayed as retryable with Retry-After; mutations are not retried', async () => {
  const { bot, gh } = shared; bot.reset();
  {
    bot.state.override['/session'] = () => [503, { error: 'Session recovery is in progress.' }, { 'Retry-After': '2' }];
    const r = await gh.call('/api/shotcaller/status', 'GET', null, gh.officer);
    assert.equal(r.status, 503);
    assert.equal(r.body.retryable, true);
    assert.equal(r.body.retryAfter, 2);
    assert.match(r.body.error, /retry shortly/i);
    delete bot.state.override['/session'];
    bot.state.override['/session/mute'] = () => [503, { error: 'Not ready.' }, { 'Retry-After': '3' }];
    const m = await gh.call('/api/shotcaller/mute', 'POST', { muted: true, sessionId: 'S1' }, gh.officer);
    assert.equal(m.status, 503);
    assert.equal(m.body.retryAfter, 3);
    assert.equal(bot.mutations('/session/mute').length, 1, 'a 503 mutation is reported, never retried by GuildHub');
  }
});

test('voice-presence cap: a start whose channel set exceeds 50 is refused and no over-cap request is sent', async () => {
  const { bot, gh } = shared; bot.reset();
  {
    const extras = Array.from({ length: 60 }, (_, i) => snow(i));
    const ev = await voiceEvent(gh, extras);
    assert.equal(ev.voiceTrackExtraChannelIds.length, 60);
    const r = await gh.call(`/api/events/${ev.id}/voice-track/start`, 'POST', {}, gh.officer);
    assert.equal(r.status, 409);
    assert.match(r.body.error, /50/);
    for (const c of presence(bot)) assert.ok(idsOf(c).length <= 50, 'every voice-presence request stays within the cap');
  }
});

test('Shotcaller lockout (429 Retry-After): GuildHub pauses its requests for the whole window', async () => {
  const { bot, gh } = shared; bot.reset();
  {
    bot.state.blockedUntil = Date.now() + 60000;
    const r = await gh.call('/api/shotcaller/status', 'GET', null, gh.officer);
    assert.equal(r.status, 503);
    assert.equal(r.body.retryAfter, 60);
    assert.match(r.body.error, /locked GuildHub out/);
    const before = bot.calls.length;
    for (let i = 0; i < 10; i++) assert.equal((await gh.call('/api/shotcaller/status', 'GET', null, gh.officer)).status, 503);
    const mute = await gh.call('/api/shotcaller/mute', 'POST', { muted: true, sessionId: 'S1' }, gh.officer);
    assert.equal(mute.status, 503);
    assert.equal(bot.calls.length, before, 'nothing reaches Shotcaller while the lockout lasts');
  }
});

test('wrong API key: GuildHub backs off after the first 401 and never drives Shotcaller into its lockout', async () => {
  const bot = await startStrictBot();
  const gh = await startGuildHub(bot.url, { key: 'wrong-key', env: { SHOTCALLER_SESSION_CACHE_MS: '0' } });
  try {
    const first = await gh.call('/api/shotcaller/status', 'GET', null, gh.officer);
    assert.equal(first.status, 502, 'a key mismatch is a GuildHub configuration error, never a 401 to the signed-in officer');
    assert.match(first.body.error, /API key/);
    for (let i = 0; i < 30; i++) {
      const r = await gh.call('/api/shotcaller/status', 'GET', null, gh.officer);
      assert.equal(r.status, 503);
      assert.equal(r.body.retryable, true);
      assert.ok(r.body.retryAfter >= 1);
    }
    const toBot = bot.calls.filter((c) => c.auth === 'Bearer wrong-key').length;
    assert.ok(toBot <= 2, `${toBot} unauthenticated requests reached Shotcaller`);
    assert.equal(bot.state.blockedUntil, 0, 'the Shotcaller lockout was never triggered');
  } finally { await gh.stop(); bot.server.close(); }
});


async function voiceEvent(gh, extras) {
  assert.equal((await gh.call('/api/settings', 'PUT', { attendanceMode: 'voice' }, gh.officer)).status, 200);
  const ev = (await gh.call('/api/events', 'POST', { type: 'Castle Siege', start: new Date(Date.now() - 5 * 60000).toISOString(), points: 10, voiceTrackAuto: false, voiceTrackExtraChannelIds: extras }, gh.officer)).body;
  return ev;
}


test('voice-presence cap: an in-flight attempt monitoring more than 50 channels sends 50, logs the truncation and never counts the check', async () => {
  const bot = await startStrictBot();
  const env = { SHOTCALLER_SESSION_CACHE_MS: '0', VOICE_POLL_INTERVAL_MS: '600000', SCHEDULER_INTERVAL_MS: '300' };
  let gh = await startGuildHub(bot.url, { env });
  const dir = gh.dir;
  try {
    const ev = await voiceEvent(gh, [snow(1)]);
    const start = await gh.call(`/api/events/${ev.id}/voice-track/start`, 'POST', {}, gh.officer);
    assert.equal(start.status, 200, JSON.stringify(start.body));
    let st;
    for (let i = 0; i < 50; i++) { st = (await gh.call('/api/state', 'GET', null, gh.officer)).body.events.find((e) => e.id === ev.id); if (st.voiceTracking?.checksDone === 1) break; await new Promise((r) => setTimeout(r, 100)); }
    assert.equal(st.voiceTracking.checksDone, 1, 'the first check (2 channels) counts');
    // Simulate an attempt persisted by an older GuildHub that froze an over-cap set (no start validation back then).
    await gh.stop({ keep: true });   // final save on shutdown
    const keep = dir;
    const dbFile = path.join(keep, 'db.json');
    const db = JSON.parse(fs.readFileSync(dbFile, 'utf8'));
    const vt = db.events.find((e) => e.id === ev.id).voiceTracking;
    vt.monitored.extra = Array.from({ length: 60 }, (_, i) => snow(100 + i));
    fs.writeFileSync(dbFile, JSON.stringify(db));
    const callsBefore = presence(bot).length;
    gh = await startGuildHub(bot.url, { env: { ...env, DATA_DIR: keep } });
    let after;
    for (let i = 0; i < 80; i++) { after = (await gh.call('/api/state', 'GET', null, gh.officer)).body.events.find((e) => e.id === ev.id); if (after.voiceTracking?.checkErrors >= 1) break; await new Promise((r) => setTimeout(r, 100)); }
    assert.ok(after.voiceTracking.checkErrors >= 1, 'the truncated check failed');
    assert.equal(after.voiceTracking.checksDone, 1, 'a truncated observation never advances the check counter');
    assert.match(after.voiceTracking.lastError, /limit of 50/);
    const sent = presence(bot).slice(callsBefore);
    assert.ok(sent.length >= 1);
    for (const c of sent) assert.equal(idsOf(c).length, 50);
    assert.match(gh.stderr(), /truncated to 50 of 61/);
  } finally {
    await gh.stop(); bot.server.close();
    // teardown only after the server stopped writing into the data dir (was a load-dependent ENOTEMPTY race)
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
