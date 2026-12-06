'use strict';
// C04 (owner decision 2026-11-29 "Discord avatar cache approved"): GET /api/avatars/:key on a real server with a fake
// Discord and a local fake CDN (DISCORD_CDN_BASE, test doubles only). Authorization (self, roster, applicants for officers
// only, never Alliance/unauthenticated), private no-store responses, caching, refresh on avatar change, lifecycle purge
// (kick -> lock/erasure), CDN failure fallback, no credentials towards the CDN, regeneration after a restart and no
// resurrection of a removed account. Fictional people and IDs, no network.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { startGuild } = require('./hf2-helpers');

const GUILD = '111111111111111111', ALLY = '222222222222222222', ROLE = '900000000000000001';
const U = { OFF: '440000000000000001', MEM: '440000000000000002', PEER: '440000000000000003', APP: '440000000000000004', KICK: '440000000000000005', ALLY: '440000000000000006' };
const H = (c) => c.repeat(32);
const AV = { [U.OFF]: H('a'), [U.MEM]: H('b'), [U.PEER]: H('c'), [U.APP]: H('d'), [U.KICK]: H('e'), [U.ALLY]: H('f') };
function png(seed) { const b = Buffer.alloc(120, seed); Buffer.from('89504e470d0a1a0a', 'hex').copy(b); b.writeUInt32BE(13, 8); b.write('IHDR', 12, 'latin1'); b.writeUInt32BE(64, 16); b.writeUInt32BE(64, 20); return b; }

let G, cdn; const hits = []; let cdnMode = 'ok';
const C = {};
before(async () => {
  cdn = http.createServer((req, res) => {
    hits.push({ url: req.url, headers: { ...req.headers } });
    const m = /^\/avatars\/(\d+)\/([a-f0-9_]+)\.png\?size=64$/.exec(req.url);
    if (cdnMode === 'fail' || !m) { res.writeHead(503); return res.end(); }
    res.writeHead(200, { 'Content-Type': 'image/png' }); res.end(png(m[2].charCodeAt(0)));
  });
  await new Promise((r) => cdn.listen(0, '127.0.0.1', r));
  G = await startGuild({ seed: { nextId: 100, users: {}, members: [
      { id: 10, owner: U.MEM, name: 'Mara', role: 'DPS', active: true, builds: [] }, { id: 11, owner: U.PEER, name: 'Pim', role: 'Tank', active: true, builds: [] },
      { id: 12, owner: U.OFF, name: 'Odo', role: 'Healer', active: true, builds: [] }, { id: 13, owner: U.KICK, name: 'Kip', role: 'DPS', active: true, builds: [] }],
    events: [], points: [], leaves: [], applications: [], settings: { officerUserIds: [], applications: { enabled: true }, branding: {} } },
    secret: 'c04-route-secret-not-real', guild: GUILD, alliance: ALLY,
    env: { DISCORD_OFFICER_ROLE_IDS: ROLE, DISCORD_CDN_BASE: `http://127.0.0.1:${cdn.address().port}`, ALLIANCE_OFFICER_USER_IDS: U.ALLY } });
  G.fake.state.avatars = { ...AV };
  C.OFF = await G.login(U.OFF, [ROLE]); C.MEM = await G.login(U.MEM, []); C.PEER = await G.login(U.PEER, []); C.KICK = await G.login(U.KICK, []);
  C.APP = await G.login(U.APP, [], { inGuild: false });
});
after(async () => { if (G) await G.close(); if (cdn) cdn.close(); });

const av = (key, cookie, q = '') => G.api('GET', `/api/avatars/${key}${q}`, { cookie });
const cdnHitsFor = (key) => hits.filter((h) => h.url.includes(`/avatars/${key}/`)).length;

test('C04 route: own and roster avatars are served same-origin, privately, from the cache; applicants only to officers', async () => {
  const r = await av(U.MEM, C.MEM);
  assert.equal(r.status, 200, r.text);
  assert.equal(r.headers.get('content-type'), 'image/png');
  assert.match(r.headers.get('cache-control'), /private/); assert.match(r.headers.get('cache-control'), /no-store/);
  assert.match(r.headers.get('vary'), /Cookie/);
  assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(r.headers.get('cross-origin-resource-policy'), 'same-origin');
  assert.equal((await av(U.MEM, C.MEM, '?v=' + H('9'))).status, 200, 'the cache-busting query is ignored');
  assert.equal(cdnHitsFor(U.MEM), 1, 'fetched once, then cached');
  assert.equal((await av(U.PEER, C.MEM)).status, 200, 'a member sees roster avatars (same as /api/state users)');
  assert.equal((await av(U.APP, C.MEM)).status, 404, 'a member never gets an applicant avatar');
  assert.equal((await av(U.APP, C.OFF)).status, 200, 'officers review applications');
  assert.equal((await av(U.APP, C.APP)).status, 200, 'an applicant sees their own');
  assert.equal((await av(U.MEM, C.APP)).status, 404, 'an applicant sees nobody else');
  // what reached the CDN: only the fixed avatar path, never a cookie, session or authorization header
  for (const h of hits) {
    assert.match(h.url, /^\/avatars\/\d{15,25}\/(a_)?[0-9a-f]{32}\.png\?size=64$/);
    assert.equal(h.headers.cookie, undefined); assert.equal(h.headers.authorization, undefined);
  }
});

test('C04 route: unknown, malformed, unauthenticated and Alliance requests get nothing and cause no CDN request', async () => {
  const before = hits.length;
  assert.equal((await av('440000000000009999', C.MEM)).status, 404);
  assert.equal((await av('not-a-snowflake', C.MEM)).status, 404);
  assert.equal((await av('..%2F..%2Fetc', C.MEM)).status, 404);
  assert.equal((await av(U.PEER, undefined)).status, 401);
  const ally = await G.login(U.ALLY, [], { alliance: true });
  assert.equal((await av(U.PEER, ally)).status, 403, 'Alliance sessions are limited to Alliance voice routes');
  assert.equal(hits.length, before, 'no CDN request for any of these');
  const r = await G.api('GET', '/api/avatars', { cookie: C.MEM });
  assert.equal(r.status, 404, 'no listing');
});

test('C04 route: a changed avatar is refetched and the old image is not served; removal drops it', async () => {
  G.fake.state.avatars[U.PEER] = H('7');
  C.PEER = await G.login(U.PEER, []);                 // sign-in refreshes the Discord metadata
  const n = cdnHitsFor(U.PEER);
  assert.equal((await av(U.PEER, C.MEM)).status, 200);
  assert.equal(cdnHitsFor(U.PEER), n + 1);
  assert.match(hits.at(-1).url, new RegExp(H('7')));
  G.fake.state.avatars[U.PEER] = '';
  C.PEER = await G.login(U.PEER, []);
  const m = hits.length;
  assert.equal((await av(U.PEER, C.MEM)).status, 404, 'no avatar any more: local fallback');
  assert.equal(hits.length, m, 'and nothing is fetched');
});

test('C04 route: provider failure gives the local fallback without hammering the CDN', async () => {
  cdnMode = 'fail';
  try {
    assert.equal((await av(U.OFF, C.MEM)).status, 404);
    const n = cdnHitsFor(U.OFF);
    assert.equal((await av(U.OFF, C.MEM)).status, 404);
    assert.equal(cdnHitsFor(U.OFF), n, 'failure back-off');
  } finally { cdnMode = 'ok'; }
});

test('C04 route: kick (lock + erasure) removes the cached avatar at once; a restart regenerates only what is still allowed', async () => {
  assert.equal((await av(U.KICK, C.MEM)).status, 200);
  const n = cdnHitsFor(U.KICK);
  assert.equal((await G.api('POST', '/api/admin/kick', { cookie: C.OFF, body: { basis: 'other', reviewed: true, ownerKey: U.KICK, reason: 'test' } })).status, 200);
  for (const c of [C.MEM, C.OFF]) assert.equal((await av(U.KICK, c)).status, 404, 'never served after the lock, not even to officers');
  assert.equal(cdnHitsFor(U.KICK), n, 'and never fetched again');
  // in-memory cache: a restart (or a restored backup) cannot bring a cached copy back; allowed avatars are regenerated
  await G.restart();
  const m = cdnHitsFor(U.MEM);
  assert.equal((await av(U.MEM, C.MEM)).status, 200);
  assert.equal(cdnHitsFor(U.MEM), m + 1, 'regenerated from the provider after the restart');
  assert.equal((await av(U.KICK, C.OFF)).status, 404);
  assert.equal(cdnHitsFor(U.KICK), n);
});
