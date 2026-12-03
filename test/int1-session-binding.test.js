'use strict';
// Joint integration item 1: every session mutation GuildHub sends to Shotcaller carries the session binding
// (sessionId from GET /session when the browser did not send one), 400/409 from Shotcaller become clear operator
// messages, and a rejected mutation is never retried.
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { startStrictBot, startGuildHub } = require('./helpers/strict-shotcaller');

const C1 = '300000000000000001', C2 = '300000000000000002';
// One bot + one GuildHub for the whole file (reset between cases): fewer child servers on the 2-CPU test host.
let bot, gh;
before(async () => { bot = await startStrictBot(); gh = await startGuildHub(bot.url, { env: { SHOTCALLER_SESSION_CACHE_MS: '0' } }); });
after(async () => { await gh?.stop(); bot?.server.close(); });
beforeEach(async () => { bot.reset(); await gh.call('/api/admin/shotcaller', 'PUT', { candidateUserIds: [] }, gh.officer); bot.calls.length = 0; });
const withBoth = (name, fn) => test(name, () => fn(gh, bot));
const candidates = (gh, ids) => gh.call('/api/admin/shotcaller', 'PUT', { candidateUserIds: ids }, gh.officer);

withBoth('mute sends the sessionId from GET /session when the browser did not send one', async (gh, bot) => {
  const r = await gh.call('/api/shotcaller/mute', 'POST', { muted: true }, gh.officer);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.muted, true);
  const sent = bot.mutations('/session/mute');
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].body, { muted: true, sessionId: 'S1' });
});

withBoth('mute with a stale browser sessionId: 409 with a refresh message, exactly one mutation, no retry', async (gh, bot) => {
  const r = await gh.call('/api/shotcaller/mute', 'POST', { muted: true, sessionId: 'OLD' }, gh.officer);
  assert.equal(r.status, 409);
  assert.match(r.body.error, /refresh/i);
  assert.equal(bot.mutations('/session/mute').length, 1, 'a rejected mutation is never retried');
  assert.equal(bot.state.session.muted, false);
});

withBoth('mute without an active session: 409 before any mutation reaches Shotcaller', async (gh, bot) => {
  bot.state.session = null;
  const r = await gh.call('/api/shotcaller/mute', 'POST', { muted: true }, gh.officer);
  assert.equal(r.status, 409);
  assert.match(r.body.error, /no active shotcaller session/i);
  assert.equal(bot.mutations('/session/mute').length, 0);
});

withBoth('additional-callers sends sessionId and validated ids; invalid ids never reach Shotcaller', async (gh, bot) => {
  const many = Array.from({ length: 17 }, (_, i) => String(400000000000000000n + BigInt(i)));
  assert.equal((await candidates(gh, [C1, C2, 'not-a-snowflake', ...many])).status, 200);
  const ok = await gh.call('/api/shotcaller/additional-callers', 'POST', { userIds: [C1, C2, C1] }, gh.officer);
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  const sent = bot.mutations('/session/additional-callers');
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].body, { userIds: [C1, C2], sessionId: 'S1' });
  const bad = await gh.call('/api/shotcaller/additional-callers', 'POST', { userIds: ['not-a-snowflake'] }, gh.officer);
  assert.equal(bad.status, 400);
  const tooMany = await gh.call('/api/shotcaller/additional-callers', 'POST', { userIds: many }, gh.officer);
  assert.equal(tooMany.status, 400);
  assert.match(tooMany.body.error, /16/);
  assert.equal(bot.mutations('/session/additional-callers').length, 1, 'validation failures are not forwarded');
  const notArray = await gh.call('/api/shotcaller/additional-callers', 'POST', { userIds: 'x' }, gh.officer);
  assert.equal(notArray.status, 400);
});

withBoth('additional-callers with a stale sessionId: 409, no retry', async (gh, bot) => {
  await candidates(gh, [C1]);
  const r = await gh.call('/api/shotcaller/additional-callers', 'POST', { userIds: [C1], sessionId: 'OLD' }, gh.officer);
  assert.equal(r.status, 409);
  assert.match(r.body.error, /refresh/i);
  assert.equal(bot.mutations('/session/additional-callers').length, 1);
});

withBoth('dedicated sends the status sessionId when the browser did not send one', async (gh, bot) => {
  await candidates(gh, [C1]);
  const r = await gh.call('/api/shotcaller/dedicated', 'POST', { userIds: [C1] }, gh.officer);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(bot.mutations('/session/dedicated')[0].body.sessionId, 'S1');
});

withBoth('stop sends the sessionId; a 400 from Shotcaller is relayed as 400 with its reason', async (gh, bot) => {
  bot.state.override['/session/stop'] = () => [400, { error: 'Choose disconnect or provide a destination voice channel for move.' }];
  const bad = await gh.call('/api/shotcaller/stop', 'POST', { sessionId: 'S1' }, gh.officer);
  assert.equal(bad.status, 400);
  assert.match(bad.body.error, /destination/);
  assert.equal(bot.mutations('/session/stop').length, 1, 'no blind retry after a 400');
  assert.equal(bot.mutations('/session/stop')[0].body.sessionId, 'S1');
});

withBoth('members cannot reach the session mutations', async (gh, bot) => {
  for (const p of ['/api/shotcaller/mute', '/api/shotcaller/additional-callers', '/api/shotcaller/stop'])
    assert.equal((await gh.call(p, 'POST', { muted: true, userIds: [] }, gh.member)).status, 403, p);
  assert.equal(bot.calls.filter((c) => c.method === 'POST').length, 0);
});
