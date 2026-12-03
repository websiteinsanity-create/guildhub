'use strict';
// C04 (owner decision 2026-11-29 "Discord avatar cache approved"): avatar-cache.js in isolation - fixed CDN path only,
// strict validation, size/type/dimension limits, no redirects or credentials, bounded count/bytes/age, bounded
// concurrency, refresh on avatar change, purge without resurrection, sweep. Synthetic PNGs, no network.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createAvatarCache, cdnOrigin, LIMITS } = require('../avatar-cache');

const ID = (n) => '43000000000000' + String(n).padStart(4, '0');
const H = (c) => c.repeat(32);
function png(w = 64, h = 64, size = 200) {
  const b = Buffer.alloc(Math.max(size, 33));
  Buffer.from('89504e470d0a1a0a', 'hex').copy(b); b.writeUInt32BE(13, 8); b.write('IHDR', 12, 'latin1'); b.writeUInt32BE(w, 16); b.writeUInt32BE(h, 20);
  return b;
}
function fakeFetch(reply = () => ({ body: png() })) {
  const calls = [];
  const fn = async (url, opts) => {
    calls.push({ url, opts });
    const r = await reply(url, calls.length);
    const body = r.body === undefined ? null : r.body;
    return new Response(body, { status: r.status || 200, headers: { 'content-type': r.type || 'image/png', ...(r.headers || {}) } });
  };
  return { fn, calls };
}
const mk = (f, extra = {}) => createAvatarCache({ cdnBase: 'https://cdn.discordapp.com', fetchImpl: f.fn, log: { error() {} }, ...extra });

test('C04 cache: only the fixed Discord CDN avatar path for a validated id + hash; no credentials, no redirects', async () => {
  const f = fakeFetch(); const c = mk(f);
  for (const [id, hash] of [['not-an-id', H('a')], [ID(1), 'abc123'], [ID(1), '../../x'], [ID(1), H('g')], ['1'.repeat(26), H('a')], [ID(1), 'https://evil.example/x.png'], [null, null]]) {
    assert.equal(await c.get(id, hash), null, `${id} ${hash}`);
  }
  assert.equal(f.calls.length, 0, 'invalid input never reaches the network');
  const img = await c.get(ID(1), 'a_' + H('b'));
  assert.ok(Buffer.isBuffer(img));
  assert.equal(f.calls[0].url, `https://cdn.discordapp.com/avatars/${ID(1)}/a_${H('b')}.png?size=64`);
  assert.equal(f.calls[0].opts.redirect, 'manual');
  assert.equal(f.calls[0].opts.credentials, 'omit');
  assert.deepEqual(Object.keys(f.calls[0].opts.headers), ['Accept'], 'no Authorization, Cookie or other forwarded header');
  for (const bad of ['http://cdn.discordapp.com', 'https://cdn.discordapp.com/avatars', 'https://u:p@cdn.discordapp.com', 'https://cdn.discordapp.com/?x=1', 'ftp://x', 'http://10.0.0.1:8080']) assert.throws(() => cdnOrigin(bad), bad);
  assert.equal(cdnOrigin('http://127.0.0.1:9999'), 'http://127.0.0.1:9999', 'local test doubles only');
});

test('C04 cache: anything but a small PNG with status 200 is no image (local fallback) and is retried only after the back-off', async () => {
  let t = 1e12; const now = () => t;
  const cases = [
    { status: 302, headers: { location: 'https://evil.example/' } }, { status: 404 }, { status: 500 }, { type: 'image/svg+xml', body: '<svg/>' },
    { type: 'text/html', body: '<html>' }, { body: Buffer.from('GIF89a........................................') },
    { body: png(64, 64, LIMITS.maxEntryBytes + 1) }, { body: png(64, 64), headers: { 'content-length': String(LIMITS.maxEntryBytes + 1) } },
    { body: png(5000, 64) }, { body: png(0, 64) },
  ];
  for (const [i, r] of cases.entries()) {
    const f = fakeFetch(() => r); const c = mk(f, { now });
    assert.equal(await c.get(ID(i), H('c')), null, `case ${i}`);
    assert.equal(await c.get(ID(i), H('c')), null);
    assert.equal(f.calls.length, 1, `case ${i}: failure is remembered (no hammering)`);
    t += LIMITS.failAgeMs + 1;
    await c.get(ID(i), H('c'));
    assert.equal(f.calls.length, 2, `case ${i}: retried after the back-off`);
  }
  const thrower = mk({ fn: async () => { throw new Error('ECONNRESET'); } });
  assert.equal(await thrower.get(ID(1), H('d')), null);
});

test('C04 cache: hit, refresh on avatar change, refresh after the maximum age', async () => {
  let t = 1e12; const f = fakeFetch(); const c = mk(f, { now: () => t });
  await c.get(ID(1), H('a')); await c.get(ID(1), H('a'));
  assert.equal(f.calls.length, 1, 'served from the cache');
  await c.get(ID(1), H('b'));
  assert.equal(f.calls.length, 2, 'a new avatar hash is fetched');
  assert.match(f.calls[1].url, new RegExp(H('b')));
  await c.get(ID(1), H('b'));
  assert.equal(f.calls.length, 2);
  t += LIMITS.maxAgeMs + 1;
  await c.get(ID(1), H('b'));
  assert.equal(f.calls.length, 3, 'expired entries are refetched');
});

test('C04 cache: bounded entries and bytes (LRU eviction), bounded concurrency and queue', async () => {
  const f = fakeFetch(() => ({ body: png(64, 64, 1000) })); const c = mk(f, { limits: { maxEntries: 5, maxBytes: 3500 } });
  for (let i = 0; i < 12; i++) await c.get(ID(i), H('a'));
  const st = c.stats();
  assert.ok(st.entries <= 5 && st.bytes <= 3500, JSON.stringify(st));
  assert.ok(st.evicted >= 9);
  // concurrency 3, queue 2: of 8 parallel cold requests 3 run, 2 wait, 3 are refused (fallback, nothing cached)
  let running = 0, peak = 0; const gates = [];
  const slow = { fn: async () => { running++; peak = Math.max(peak, running); await new Promise((r) => gates.push(r)); running--; return new Response(png(), { status: 200, headers: { 'content-type': 'image/png' } }); } };
  const c2 = createAvatarCache({ cdnBase: 'https://cdn.discordapp.com', fetchImpl: slow.fn, limits: { concurrency: 3, maxQueue: 2 }, log: { error() {} } });
  const all = Array.from({ length: 8 }, (_, i) => c2.get(ID(100 + i), H('e')));
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(peak, 3);
  while (gates.length || running) { gates.splice(0).forEach((g) => g()); await new Promise((r) => setTimeout(r, 5)); }
  const res = await Promise.all(all);
  assert.equal(res.filter(Boolean).length, 5);
  assert.equal(c2.stats().refused, 3);
  assert.equal(peak, 3, 'never more than 3 fetches at once');
});

test('C04 cache: purge removes at once and an in-flight fetch for a purged id is never stored; sweep follows metadata', async () => {
  let release; const f = { fn: async () => { await new Promise((r) => { release = r; }); return new Response(png(), { status: 200, headers: { 'content-type': 'image/png' } }); } };
  const c = createAvatarCache({ cdnBase: 'https://cdn.discordapp.com', fetchImpl: f.fn, log: { error() {} } });
  const p = c.get(ID(1), H('a'));
  await new Promise((r) => setTimeout(r, 5));
  c.purge(ID(1));                          // e.g. locked/erased while the image was being fetched
  release();
  assert.equal(await p, null, 'the purged in-flight result is not served');
  assert.equal(c.has(ID(1)), false, 'and not stored');
  const g = fakeFetch(); const d = mk(g);
  await d.get(ID(1), H('a')); await d.get(ID(2), H('b')); await d.get(ID(3), H('c'));
  assert.equal(d.purge(ID(2)), true);
  assert.equal(d.has(ID(2)), false);
  const removed = d.sweep((id, hash) => id === ID(1) && hash === H('a'));   // ID(3) changed/lost its metadata
  assert.equal(removed, 1);
  assert.equal(d.has(ID(1)), true); assert.equal(d.has(ID(3)), false);
});
