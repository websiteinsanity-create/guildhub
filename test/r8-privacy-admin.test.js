'use strict';
// Remediation r8, item 1 (review finding 1; K2 "administrative permanent deletion"): the data-subject erasure, its
// cancel and the per-person access export are ADMINISTRATOR-only (admin.needAdmin), not officer routes. A plain
// officer (env officer by ID, no admin) gets 403 and nothing changes; an allowlisted admin (DISCORD_ADMIN_USER_IDS)
// can use them. The read-only queue view (GET /api/admin/privacy) stays an officer route.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { startGuild } = require('./hf2-helpers');
const { P, Q, O, fixtureDb } = require('./helpers/privacy-fixture');
const GUILD = '111111111111111111';

test('r8 item 1: privacy erase / cancel / person export are administrator-only; plain officers get 403', { timeout: 120000 }, async () => {
  const d = fixtureDb(); for (const k of ['gearScreens', 'gearFolder', 'series']) d[k] = [];
  d.settings.coachUserIds = []; d.settings.allianceAccess.officerUserIds = []; d.guestCoaches = [];
  const g = await startGuild({ seed: d, secret: 'r8'.repeat(32), guild: GUILD, env: { DISCORD_ADMIN_USER_IDS: O, DISCORD_OFFICER_USER_IDS: Q, MEMBERSHIP_FIRST_DELAY_MS: '600000' } });
  try {
    const officer = await g.login(Q, ['1']);
    const admin = await g.login(O, ['9']);
    const st = (await g.api('GET', '/api/state', { cookie: officer })).json;
    assert.equal(st.user.role, 'officer', 'precondition: Q is an officer');
    assert.equal(st.user.isAdmin, false, 'precondition: Q is not an administrator');
    assert.equal((await g.api('GET', '/api/state', { cookie: admin })).json.user.isAdmin, true, 'precondition: O is an allowlisted admin');

    // ---- plain officer: refused, nothing erased
    const er = await g.api('POST', '/api/admin/privacy/erase', { cookie: officer, body: { ownerKey: P } });
    assert.equal(er.status, 403, 'officer erase: ' + er.text);
    assert.equal(er.json.error, 'Administrator only.');
    const ca = await g.api('POST', '/api/admin/privacy/cancel', { cookie: officer, body: { opId: 'abcdef12-0000-0000-0000-000000000000' } });
    assert.equal(ca.status, 403, 'officer cancel: ' + ca.text);
    const ex = await g.api('GET', '/api/admin/privacy/export?ownerKey=' + P, { cookie: officer });
    assert.equal(ex.status, 403, 'officer person export: ' + ex.text);
    assert.ok(!ex.text.includes('Zephyrine'), 'no personal data in the refusal');
    assert.equal((await g.api('GET', '/api/admin/privacy', { cookie: officer })).status, 200, 'the queue view stays an officer route');
    const before = (await g.api('GET', '/api/admin/privacy/export?ownerKey=' + P, { cookie: admin }));
    assert.equal(before.status, 200, 'admin person export: ' + before.text);
    assert.ok(before.text.includes('Zephyrine Quill'), 'nothing was erased by the officer attempt');

    // ---- allowlisted admin: allowed (the cancel of an unknown op passes authorization and answers 404)
    assert.equal((await g.api('POST', '/api/admin/privacy/cancel', { cookie: admin, body: { opId: 'abcdef12-0000-0000-0000-000000000000' } })).status, 404);
    const ok = await g.api('POST', '/api/admin/privacy/erase', { cookie: admin, body: { ownerKey: P } });
    assert.equal(ok.status, 200, ok.text);
    assert.equal(ok.json.state, 'done');
    const after = await g.api('GET', '/api/admin/privacy/export?ownerKey=' + P, { cookie: admin });
    assert.equal(after.status, 200);
    assert.ok(!after.text.includes('Zephyrine Quill'), 'erased by the administrator');
    const entries = (await g.api('GET', '/api/admin/audit?limit=200', { cookie: admin })).json.entries.filter((e) => /^privacy\.(erasure|access)/.test(e.action));
    assert.ok(entries.length >= 1, 'admin actions are audited');
    for (const e of entries) assert.ok(!JSON.stringify(e).includes('Zephyrine'), 'audit without personal detail');
  } finally { await g.close(); }
});
