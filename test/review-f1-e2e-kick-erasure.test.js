// Regression test adopted from the independent review (REVIEW.md), 2026-11-25.
'use strict';
// REVIEW scratch (real server.js, A2 store, fake Discord): kicked player + officer erasure on request -> the person
// signs in again with the Discord member role and is a full member (Hotfix 5 kick no longer forces re-application).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { startGuild } = require('./hf2-helpers');
const { P, Q, O, fixtureDb } = require('./helpers/privacy-fixture');
const seed = () => { const d = fixtureDb(); for (const k of ['gearScreens', 'gearFolder', 'series']) d[k] = []; for (const u of Object.values(d.users)) u.lastLogin = '2026-01-01T00:00:00.000Z'; return d; };
test('kick then erasure-on-request: the kicked player is NOT a member again (review F1 fixed)', { timeout: 60000 }, async () => {
  // r8 item 1: the erasure on request is administrator-only; the acting officer is also the allowlisted admin.
  const g = await startGuild({ seed: seed(), secret: 'p'.repeat(64), guild: '111111111111111111', env: { DISCORD_ADMIN_USER_IDS: O } });
  try {
    const officer = await g.login(O, ['9']);
    await g.login(P, ['1']);
    const k = await g.api('POST', '/api/admin/kick', { cookie: officer, body: { basis: 'other', reviewed: true, ownerKey: P, reason: 'griefing' } });
    assert.equal(k.status, 200, k.text);
    const again1 = await g.login(P, ['1'], { expectCookie: false });
    console.log('after kick, sign-in cookie issued:', !!again1, '(applications disabled -> refused, as designed)');
    const er = await g.api('POST', '/api/admin/privacy/erase', { cookie: officer, body: { ownerKey: P } });
    assert.equal(er.status, 200, er.text);
    const again2 = await g.login(P, ['1'], { expectCookie: false });
    console.log('after kick + erasure, sign-in cookie issued:', !!again2);
    if (again2) { const st = await g.api('GET', '/api/state', { cookie: again2 }); console.log('  /api/state', st.status, 'role', st.json && st.json.user && st.json.user.role); }
    const s2 = await g.api('GET', '/api/state', { cookie: again2 });
    const role = s2.json && s2.json.user && s2.json.user.role;
    console.log('after kick + erasure, sign-in -> /api/state', s2.status, 'role', role);
    assert.ok(!again2 || role === 'applicant', 'kicked player must not be a member again after erasure (role ' + role + ')');
  } finally { await g.stop?.(); await g.close?.(); }
});
