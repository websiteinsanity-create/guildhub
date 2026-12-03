'use strict';
// R11 item 3 (post-C09 review, LOW C04): GET /api/avatars/:key calls purge(key) for any key, including malformed ones.
// purge() must not let request-driven keys flush the generation map (which would let an in-flight fetch for a purged id
// be stored again = resurrection after a lock/erasure). Only a valid id with a cache entry or an in-flight fetch is
// tracked. Synthetic PNGs, no network.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createAvatarCache } = require('../avatar-cache');

const ID = (n) => '43000000000000' + String(n).padStart(4, '0');
const H = (c) => c.repeat(32);
function png() { const b = Buffer.alloc(200); Buffer.from('89504e470d0a1a0a', 'hex').copy(b); b.writeUInt32BE(13, 8); b.write('IHDR', 12, 'latin1'); b.writeUInt32BE(64, 16); b.writeUInt32BE(64, 20); return b; }

function gatedCache() {
  let release; const gate = new Promise((r) => { release = r; });
  const fetchImpl = async () => { await gate; return new Response(png(), { status: 200, headers: { 'content-type': 'image/png' } }); };
  return { c: createAvatarCache({ cdnBase: 'https://cdn.discordapp.com', fetchImpl, log: { error() {} } }), release };
}

for (const [label, flood] of [
  ['malformed keys', (i) => 'x' + i],
  ['valid but unknown snowflakes (no entry, no fetch)', (i) => '5' + String(i).padStart(17, '0')],
]) {
  test(`R11 C04: a purge flood of ${label} cannot resurrect an avatar purged while its fetch was in flight`, async () => {
    const { c, release } = gatedCache();
    const pending = c.get(ID(1), H('a'));        // fetch in flight
    await new Promise((r) => setImmediate(r));
    c.purge(ID(1));                               // e.g. lock / erasure while fetching
    for (let i = 0; i < 10050; i++) c.purge(flood(i));
    release();
    assert.equal(await pending, null, 'purged while in flight: not served');
    assert.equal(c.has(ID(1)), false, 'purged while in flight: never stored');
    assert.equal(c.stats().entries, 0);
  });
}

test('R11 C04: purge still removes a cached entry and still drops an in-flight fetch for a valid id', async () => {
  const { c, release } = gatedCache();
  release();
  assert.ok(Buffer.isBuffer(await c.get(ID(2), H('b'))));
  assert.equal(c.purge(ID(2)), true); assert.equal(c.has(ID(2)), false);
  assert.equal(c.purge('not-an-id'), false); assert.equal(c.purge(ID(3)), false);
});
