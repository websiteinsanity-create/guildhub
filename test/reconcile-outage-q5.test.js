'use strict';
// Owner clarification Q5 (2026-11-25): during an application-level restore, "Confirm & Continue" stays blocked until the
// membership reconciliation has completed successfully. A Discord outage keeps restored data restricted, allows manual
// retries, never deletes data, and never lets the restore return to normal operation unverified.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { startGuild, poll } = require('./hf2-helpers');
const { Q, O, fixtureDb } = require('./helpers/privacy-fixture');

const GUILD = '111111111111111111';
const R = '300000000000000031';
const seed = () => {
  const d = fixtureDb();
  for (const k of ['gearScreens', 'gearFolder', 'series']) d[k] = [];
  for (const u of Object.values(d.users)) u.lastLogin = '2026-01-01T00:00:00.000Z';
  d.settings.coachUserIds = []; d.settings.allianceAccess.officerUserIds = []; d.guestCoaches = [];
  return d;
};

test('Q5: Discord outage during backup reconciliation blocks Confirm & Continue, keeps data restricted, deletes nothing; retry then finish', { timeout: 120000 }, async () => {
  const g = await startGuild({ seed: seed(), secret: 'q5'.repeat(32), guild: GUILD, env: { DISCORD_ADMIN_USER_IDS: O, DISCORD_OFFICER_USER_IDS: Q, MEMBERSHIP_FIRST_DELAY_MS: '600000', MEMBERSHIP_PAGE_DELAY_MS: '0' } });
  try {
    g.fake.state.banList = true; g.fake.state.bans = { [GUILD]: [] };
    const admin = await g.login(O, ['9']);
    const officer = await g.login(Q, ['1']);
    const backup = (await g.api('GET', '/api/export', { cookie: admin })).json;
    backup.users[R] = { id: R, name: 'Restored Rune', role: 'member', inGuild: true, accepted: true, discordRoles: ['1'] };
    backup.members.push({ id: 951, owner: R, name: 'Runechar', active: true, builds: [], questlogs: [] });
    // Discord outage: member list and per-user lookups fail
    g.fake.state.memberList = true; g.fake.state.memberListFail = { mode: '500' }; g.fake.state.memberFail = { mode: '500' };
    const imp = await g.api('POST', '/api/import', { cookie: admin, body: backup });
    assert.equal(imp.status, 200, imp.text);
    await g.api('POST', '/api/admin/privacy/reconcile/check', { cookie: admin, body: {} });
    const st = (await g.api('GET', '/api/admin/privacy/reconcile', { cookie: admin })).json;
    assert.equal(st.pending, true);
    assert.notEqual(st.discord, 'complete', 'outage: reconciliation is not complete');
    const rune = st.items.find((i) => i.name === 'Restored Rune');
    assert.ok(rune && rune.status !== 'conflict', 'an outage is not a membership conflict: ' + JSON.stringify(rune));
    // blocked, restricted, nothing deleted
    const fin = await g.api('POST', '/api/admin/privacy/reconcile/finish', { cookie: admin, body: { confirm: true } });
    assert.equal(fin.status, 409, fin.text);
    assert.ok(!JSON.stringify((await g.api('GET', '/api/state', { cookie: officer })).json).includes('Runechar'), 'restored data stays restricted');
    const exp = (await g.api('GET', '/api/export', { cookie: admin })).json;
    assert.ok(exp.members.some((m) => m.owner === R), 'nothing deleted because Discord is unavailable');
    // Discord back: manual retry completes, then finish is allowed
    g.fake.state.memberListFail = null; g.fake.state.memberFail = null;
    g.setMember(GUILD, R, ['1']);
    await g.api('POST', '/api/admin/privacy/reconcile/check', { cookie: admin, body: {} });
    await poll(async () => { const r = await g.api('GET', '/api/admin/privacy/reconcile', { cookie: admin }); return { ok: r.json && r.json.discord === 'complete' }; }, { timeoutMs: 15000, everyMs: 100 });
    const fin2 = await g.api('POST', '/api/admin/privacy/reconcile/finish', { cookie: admin, body: { confirm: true } });
    assert.equal(fin2.status, 200, fin2.text);
  } finally { await g.close(); }
});
