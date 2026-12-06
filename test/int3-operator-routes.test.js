'use strict';
// Joint integration item 3: backend proxy routes for the new Shotcaller operator actions (no UI here; the
// Administration UI team consumes them): resolve-party-add, resolve-pending-create (O12: confirm absence only after
// 60 s, enforced by Shotcaller), End with new options after a restart (persisted cleanup / pendingCreate, SES-6b),
// and End options on the existing stop. Officer-or-admin, CSRF for cookie sessions, audit, no blind retry.
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { startStrictBot, startGuildHub } = require('./helpers/strict-shotcaller');

const DEST = '200000000000000009';
// One bot + one GuildHub for the whole file (reset between cases): fewer child servers on the 2-CPU test host.
let bot, gh;
before(async () => { bot = await startStrictBot(); gh = await startGuildHub(bot.url, { env: { SHOTCALLER_SESSION_CACHE_MS: '0' } }); });
after(async () => { await gh?.stop(); bot?.server.close(); });
beforeEach(async () => { bot.reset(); await gh.call('/api/admin/shotcaller', 'PUT', { candidateUserIds: [] }, gh.officer); bot.calls.length = 0; });
const withBoth = (name, fn) => test(name, () => fn(gh, bot));
const auditActions = async (gh) => ((await gh.call('/api/admin/audit?limit=200', 'GET', null, gh.officer)).body?.entries || (await gh.call('/api/admin/audit', 'GET', null, gh.officer)).body || []).map((e) => e.action);
const NEW = ['/api/shotcaller/resolve-party-add', '/api/shotcaller/resolve-pending-create', '/api/shotcaller/end-persisted'];

withBoth('new operator routes: members are refused, cookie sessions need same-origin JSON (CSRF)', async (gh, bot) => {
  for (const p of NEW) assert.equal((await gh.call(p, 'POST', {}, gh.member)).status, 403, p);
  for (const p of NEW) {
    const r = await gh.call(p, 'POST', {}, null, { Cookie: 'gh_session=' + gh.officer, Origin: 'https://evil.example' });
    assert.equal(r.status, 403, p);
    assert.match(r.body.error, /cross-site/i);
  }
  assert.equal(bot.calls.filter((c) => c.method === 'POST').length, 0, 'nothing reached Shotcaller');
});

withBoth('resolve-party-add: requires a pending add, forwards sessionId + confirmAbsent once, audits', async (gh, bot) => {
  const none = await gh.call('/api/shotcaller/resolve-party-add', 'POST', {}, gh.officer);
  assert.equal(none.status, 409);
  assert.match(none.body.error, /no unconfirmed party/i);
  bot.state.session.pendingPartyAdd = { index: 2, slot: 1, name: 'Party 2', channelId: null, requestedAt: Date.now() };
  assert.equal((await gh.call('/api/shotcaller/resolve-party-add', 'POST', { confirmAbsent: 'yes' }, gh.officer)).status, 400);
  assert.equal((await gh.call('/api/shotcaller/resolve-party-add', 'POST', { sessionId: 'OLD', confirmAbsent: true }, gh.officer)).status, 409);
  assert.equal(bot.mutations('/session/resolve-party-add').length, 0, 'invalid or stale requests are not forwarded');
  const unconfirmed = await gh.call('/api/shotcaller/resolve-party-add', 'POST', {}, gh.officer);
  assert.equal(unconfirmed.status, 409);
  assert.match(unconfirmed.body.error, /confirm absence/i);
  assert.equal(bot.mutations('/session/resolve-party-add').length, 1, 'the bot rejection is reported, not retried');
  const ok = await gh.call('/api/shotcaller/resolve-party-add', 'POST', { sessionId: 'S1', confirmAbsent: true }, gh.officer);
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(ok.body.party.resolution, 'abandoned');
  assert.deepEqual(bot.mutations('/session/resolve-party-add')[1].body, { sessionId: 'S1', confirmAbsent: true });
  const actions = await auditActions(gh);
  assert.ok(actions.includes('shotcaller.resolve-party-add'), JSON.stringify(actions));
  assert.ok(actions.includes('shotcaller.resolve-party-add-failed'));
});

withBoth('resolve-pending-create: slot 0 is a valid pending create; sessionId comes from the fresh status', async (gh, bot) => {
  bot.state.session.pendingCreate = 0;
  const ok = await gh.call('/api/shotcaller/resolve-pending-create', 'POST', { confirmAbsent: true }, gh.officer);
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.deepEqual(bot.mutations('/session/resolve-pending-create')[0].body, { sessionId: 'S1', confirmAbsent: true });
  assert.ok((await auditActions(gh)).includes('shotcaller.resolve-pending-create'));
});

withBoth('end-persisted: after a restart, End re-runs the saved cleanup with new, validated options', async (gh, bot) => {
  const live = await gh.call('/api/shotcaller/end-persisted', 'POST', { mode: 'disconnect' }, gh.officer);
  assert.equal(live.status, 409, 'a live session is ended through the normal stop');
  bot.state.session = null;
  bot.state.persisted = { logicalSessionId: 'L1', lifecycleState: 'stop-failed' };
  assert.equal((await gh.call('/api/shotcaller/end-persisted', 'POST', { mode: 'move' }, gh.officer)).status, 400);
  assert.equal((await gh.call('/api/shotcaller/end-persisted', 'POST', { mode: 'teleport' }, gh.officer)).status, 400);
  assert.equal((await gh.call('/api/shotcaller/end-persisted', 'POST', { mode: 'disconnect', logicalSessionId: 'OTHER' }, gh.officer)).status, 409);
  assert.equal(bot.mutations('/session/stop').length, 0);
  const r = await gh.call('/api/shotcaller/end-persisted', 'POST', { mode: 'move', destinationId: DEST, logicalSessionId: 'L1' }, gh.officer);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.sessionState, 'stopping');
  assert.deepEqual(bot.mutations('/session/stop')[0].body, { mode: 'move', destinationId: DEST, logicalSessionId: 'L1' });
  assert.equal(bot.state.ended.endOptions.destinationId, DEST);
  assert.ok((await auditActions(gh)).includes('shotcaller.end-persisted'));
});

withBoth('end-persisted: a quarantined saved session is refused with a repair message', async (gh, bot) => {
  bot.state.session = null;
  bot.state.override['/session'] = () => [200, { active: false, sessionId: null, sessionState: 'stop-failed', lifecycleState: 'stop-failed', quarantined: true }];
  const r = await gh.call('/api/shotcaller/end-persisted', 'POST', {}, gh.officer);
  assert.equal(r.status, 409);
  assert.match(r.body.error, /quarantined/i);
  assert.equal(bot.mutations('/session/stop').length, 0);
});

withBoth('stop: a saved session after restart is ended through the persisted path (no false "cleanup failed")', async (gh, bot) => {
  bot.state.session = null;
  bot.state.persisted = { logicalSessionId: 'L1', lifecycleState: 'degraded', pendingCreate: 1 };
  const r = await gh.call('/api/shotcaller/stop', 'POST', { mode: 'disconnect' }, gh.officer);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.sessionState, 'stopping');
  assert.deepEqual(bot.mutations('/session/stop')[0].body, { mode: 'disconnect', logicalSessionId: 'L1' });
});

withBoth('stop: End options are validated and forwarded with the sessionId', async (gh, bot) => {
  assert.equal((await gh.call('/api/shotcaller/stop', 'POST', { sessionId: 'S1', mode: 'move' }, gh.officer)).status, 400);
  assert.equal(bot.mutations('/session/stop').length, 0);
  const r = await gh.call('/api/shotcaller/stop', 'POST', { sessionId: 'S1', mode: 'move', destinationId: DEST }, gh.officer);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const sent = bot.mutations('/session/stop')[0].body;
  assert.equal(sent.sessionId, 'S1');
  assert.equal(sent.mode, 'move');
  assert.equal(sent.destinationId, DEST);
});
