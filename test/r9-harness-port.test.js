'use strict';
// Remediation r9 item 11: test/hf2-helpers.js picked a free port (probe socket closed again) and let the server bind it
// later, so under parallel load another process could take it first and the server died with EADDRINUSE. The helper now
// retries the start on a fresh port (PORT, PUBLIC_URL, g.port and g.base follow). The race is forced here: the port
// probe is made to report a port that is already taken. No assertion of any other suite changed.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const { startGuild } = require('./hf2-helpers');

test('r9 item 11: a start that loses its port to another process is retried on a fresh port', { timeout: 90000 }, async () => {
  const blocker = net.createServer();
  await new Promise((r) => blocker.listen(0, '127.0.0.1', r));
  const taken = blocker.address().port;
  const orig = net.createServer;
  let forced = 0;
  net.createServer = (...a) => {
    const s = orig.apply(net, a);
    if (!forced++) { const addr = s.address.bind(s); s.address = () => ({ ...addr(), port: taken }); }   // the first probe "finds" the taken port
    return s;
  };
  let g;
  try {
    g = await startGuild({ seed: { nextId: 1, users: {}, members: [], events: [], points: [], settings: {} }, secret: 'pt'.repeat(32), guild: '111111111111111111', env: { MEMBERSHIP_FIRST_DELAY_MS: '600000' } });
    net.createServer = orig;
    assert.ok(forced >= 2, 'the port was probed again');
    assert.notEqual(g.port, taken);
    assert.ok(g.base.endsWith(':' + g.port));
    assert.equal((await g.api('GET', '/health')).status, 200);
    assert.equal((await g.api('GET', '/api/state')).status, 401, 'normal authentication on the new port');
    await g.restart();
    assert.equal((await g.api('GET', '/health')).status, 200, 'restart keeps the new port');
  } finally { net.createServer = orig; if (g) await g.close(); blocker.close(); }
});
