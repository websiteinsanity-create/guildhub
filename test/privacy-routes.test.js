'use strict';
// A1 server-privacy.js: officer-only, support refused, audited without personal detail; safe-mode path matrix.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { installPrivacyRoutes, safeModeBlocks, safeModeBody } = require('../server-privacy');
const { P, O, harness } = require('./helpers/privacy-fixture');

function mount(privacy) {
  const routes = {}, audits = [];
  const need = (c, status, msg) => { if (!c) { const e = new Error(msg); e.status = status; throw e; } };
  installPrivacyRoutes({ route: (m, p, h, o) => { routes[`${m} ${p}`] = { h, o }; }, need, audit: (u, action, target, text) => audits.push({ action, target, text }), getPrivacy: () => privacy, loginEnabled: () => true });
  return { routes, audits };
}

// Remediation r8 item 1: erase, cancel and the per-person export are administrator-only ({admin:true}, decided by
// admin.needAdmin in server.js authorize); the queue view stays officer-only. Support sessions are refused by all four.
test('privacy queue view is officer-only, erase/cancel/person export are administrator-only; all refuse support sessions', async () => {
  const h = harness();
  const { routes } = mount(h.lc);
  assert.deepEqual(Object.keys(routes).sort(), ['GET /api/admin/privacy', 'GET /api/admin/privacy/export', 'POST /api/admin/privacy/cancel', 'POST /api/admin/privacy/erase']);
  for (const [name, { h: handler, o }] of Object.entries(routes)) {
    if (name === 'GET /api/admin/privacy') { assert.equal(o.officer, true, name); assert.notEqual(o.admin, true, name); }
    else { assert.equal(o.admin, true, name); assert.notEqual(o.officer, true, name); }
    assert.notEqual(o.auth, false);
    await assert.rejects(async () => handler({ user: { key: O, role: 'officer', support: true }, body: { ownerKey: P, opId: 'abcdefgh' }, query: { ownerKey: P } }), (e) => e.status === 403);
  }
});

// D11 adaptation: a kick now locks instead of queueing a cancellable case, so cancel has nothing to cancel (404, no
// audit entry); export and erase are audited without personal detail as before.
test('erase/export/cancel audit entries carry no account key or name', async () => {
  const h = harness();
  const { routes, audits } = mount(h.lc);
  const officer = { key: O, name: 'Officer Olga', role: 'officer' };
  await routes['GET /api/admin/privacy/export'].h({ user: officer, query: { ownerKey: P } });
  const q = await h.lc.requestErasure(P, { trigger: 'kick' });
  assert.equal(q.state, 'locked');
  await assert.rejects(async () => routes['POST /api/admin/privacy/cancel'].h({ user: officer, body: { opId: 'abcdefgh-0000' } }), (e) => e.status === 404);
  await routes['POST /api/admin/privacy/erase'].h({ user: officer, body: { ownerKey: P } });
  assert.deepEqual(audits.map((a) => a.action), ['privacy.access.export', 'privacy.erasure.request']);
  const s = JSON.stringify(audits);
  for (const x of [P, 'Zephyrine', 'Moonvale']) assert.ok(!s.includes(x), x);
});

test('no lifecycle (store module missing): status says unavailable, actions answer 503', async () => {
  const { routes } = mount(null);
  const officer = { key: O, role: 'officer' };
  assert.equal((await routes['GET /api/admin/privacy'].h({ user: officer })).available, false);
  await assert.rejects(async () => routes['POST /api/admin/privacy/erase'].h({ user: officer, body: { ownerKey: P } }), (e) => e.status === 503);
});

test('safe mode blocks every personal-data surface and leaves diagnostics reachable', () => {
  for (const [m, p] of [['GET', '/api/state'], ['GET', '/api/admin/audit'], ['POST', '/api/import'], ['GET', '/api/export'], ['GET', '/api/admin/privacy/export'], ['POST', '/api/admin/privacy/erase'], ['GET', '/api/tickets'], ['GET', '/auth/discord/callback'], ['POST', '/discord/interactions'], ['GET', '/uploads/gearshot-aaaaaaaaaaaa.png'], ['GET', '/uploads/gearfolder-aaaaaaaaaaaa.png']])
    assert.equal(safeModeBlocks(m, p), true, `${m} ${p}`);
  for (const [m, p] of [['GET', '/api/config'], ['GET', '/api/admin/privacy'], ['GET', '/api/admin/security-ledger'], ['GET', '/api/admin/diagnostics'], ['GET', '/health'], ['GET', '/'], ['GET', '/app.js'], ['GET', '/uploads/event-aaaaaaaaaaaa.png']])
    assert.equal(safeModeBlocks(m, p), false, `${m} ${p}`);
  assert.deepEqual(safeModeBody({ code: 'x' }).safeMode, true);
});
