'use strict';
// Remediation r9 item 5: Ticket Center administrator routes (registerAdmin) were registered with { applicant: true }, so
// the dispatcher read the request body (up to 9 MB for review uploads) before admin.needAdmin refused a non-admin. They
// are now { admin: true } routes: needAdmin runs before the body is read. A request that announces a large body but
// never sends it is answered 403 at once for an officer who is not an administrator. The non-member allowlisted admin
// keeps reaching these routes (r8 item 9, test r8-ticket-admin-applicant). Fictional IDs only.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { startGuild } = require('./hf2-helpers');

const GUILD = '111111111111111111';
const ADMIN = '793000000000000001', OFF = '793000000000000002';

function headersOnly(g, cookie, pathname, length) {
  return new Promise((resolve) => {
    const u = new URL(g.base + pathname);
    const req = http.request({ host: u.hostname, port: u.port, path: u.pathname, method: 'POST', headers: { Cookie: cookie, Origin: g.base, 'Content-Type': 'application/json', 'Content-Length': String(length) } });
    const t = setTimeout(() => { req.destroy(); resolve({ status: 'no answer before the body' }); }, 3000);
    req.on('response', (res) => { clearTimeout(t); res.resume(); req.destroy(); resolve({ status: res.statusCode }); });
    req.on('error', () => {});
    req.flushHeaders();
  });
}

test('r9 item 5: ticket admin routes refuse a non-admin before the request body is read; the non-member admin still gets in', { timeout: 90000 }, async () => {
  const g = await startGuild({ seed: { nextId: 100, users: {}, members: [], events: [], points: [], settings: { applications: { enabled: true }, branding: {} } },
    secret: 'te'.repeat(32), guild: GUILD, env: { DISCORD_ADMIN_USER_IDS: ADMIN, DISCORD_OFFICER_USER_IDS: OFF, MEMBERSHIP_FIRST_DELAY_MS: '600000' } });
  try {
    const C = { admin: await g.login(ADMIN, [], { inGuild: false }), off: await g.login(OFF) };
    for (const p of ['/api/tickets/review/TKT-0001/0123456789abcdef', '/api/tickets/review/TKT-0001/text', '/api/tickets/retention/purge-unreferenced']) {
      const r = await headersOnly(g, C.off, p, 8e6);
      assert.equal(r.status, 403, `officer ${p}: refused before the 8 MB body`);
    }
    assert.equal((await g.api('GET', '/api/tickets/review', { cookie: C.admin })).status, 200, 'non-member allowlisted admin keeps access');
    assert.equal((await g.api('GET', '/api/tickets/review', { cookie: C.off })).status, 403);
  } finally { await g.close(); }
});
