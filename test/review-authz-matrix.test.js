// Regression test adopted from the independent review (REVIEW.md), 2026-11-25.
'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { startGuild } = require('./hf2-helpers');
const { P, Q, O, fixtureDb } = require('./helpers/privacy-fixture');
const seed = () => { const d = fixtureDb(); for (const k of ['gearScreens', 'gearFolder', 'series']) d[k] = []; for (const u of Object.values(d.users)) u.lastLogin = '2026-01-01T00:00:00.000Z'; d.settings.applications = { enabled: true }; return d; };
const ROUTES = [
  ['GET', '/api/admin/privacy'], ['POST', '/api/admin/privacy/erase', { ownerKey: P }], ['POST', '/api/admin/privacy/cancel', { opId: 'aaaaaaaa-0000' }],
  // D11/D13 adaptation: POST /api/admin/ban and /unban no longer exist (Discord is the only ban interface; their 404 is
  // asserted in ban-ledger.test.js). The new admin-only Backup Reconciliation routes take their place in this matrix.
  ['GET', `/api/admin/privacy/export?ownerKey=${P}`], ['GET', '/api/admin/bans'],
  ['GET', '/api/admin/privacy/reconcile'], ['POST', '/api/admin/privacy/reconcile/check', {}], ['POST', '/api/admin/privacy/reconcile/resolve', { id: 'aaaaaaaa-0000', action: 'delete' }],
  ['POST', '/api/admin/privacy/reconcile/bulk-delete', { confirm: 'DELETE' }], ['POST', '/api/admin/privacy/reconcile/finish', { confirm: true }],
  ['GET', '/api/tickets/retention'], ['POST', '/api/tickets/retention/purge-unreferenced', { confirm: true, olderThanDays: 0 }], ['DELETE', '/api/tickets/TKT-1?rev=1&confirm=TKT-1'],
];
test('new routes refuse every non-officer identity and cross-site requests', { timeout: 90000 }, async () => {
  const g = await startGuild({ seed: seed(), secret: 'p'.repeat(64), guild: '111111111111111111', alliance: '222222222222222222' });
  try {
    const officer = await g.login(O, ['9']);
    const member = await g.login(Q, ['1']);
    const applicant = await g.login('300000000000000077', [], { inGuild: true });
    const alliance = g.mint({ key: '300000000000000088', name: 'ally', role: 'alliance', allianceGuildId: '222222222222222222', discord: true, exp: Date.now() + 3600e3 });
    const forgedOfficer = g.legacy(Q, 'Bystander Bob', 'officer');
    const badSig = officer.replace(/.$/, (c) => (c === 'A' ? 'B' : 'A'));
    const support = g.mint({ key: 'support', name: 'Support', support: true, supportGrant: 'x', discord: true, exp: Date.now() + 3600e3 });
    const ids = { anonymous: undefined, member, applicant, alliance, forgedOfficer, badSig, support };
    const bad = [];
    for (const [m, p, body] of ROUTES) {
      for (const [who, cookie] of Object.entries(ids)) {
        const r = await g.api(m, p, { cookie, body });
        if (r.status < 400) bad.push(`${who} ${m} ${p} -> ${r.status}`);
      }
      if (m !== 'GET') {
        const x = await g.api(m, p, { cookie: officer, body, headers: { Origin: 'https://evil.example' } });
        if (x.status !== 403) bad.push(`cross-site ${m} ${p} -> ${x.status}`);
        const t = await g.api(m, p, { cookie: officer, body: JSON.stringify(body || {}), headers: { 'Content-Type': 'text/plain' } });
        if (t.status < 400) bad.push(`text/plain ${m} ${p} -> ${t.status}`);
      }
    }
    console.log('violations:', JSON.stringify(bad));
    const ok = await g.api('GET', '/api/admin/privacy', { cookie: officer });
    console.log('officer GET /api/admin/privacy ->', ok.status);
    assert.deepEqual(bad, []);
  } finally { await g.close?.(); }
});
