'use strict';
// Decision 14 end to end: real server.js, real privacy store/ledger, fake Discord. /api/import and a detected
// application-data restore (DATA_DIR binding older than the ledger head) start the reconciliation-pending state; restored
// unknown accounts are restricted until Discord verifies them; admin-only routes (admin.needAdmin) resolve conflicts.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { startGuild, poll } = require('./hf2-helpers');
const { P, Q, O, fixtureDb } = require('./helpers/privacy-fixture');

const GUILD = '111111111111111111';
const R = '300000000000000021';
const seed = () => {
  const d = fixtureDb();
  for (const k of ['gearScreens', 'gearFolder', 'series']) d[k] = [];
  for (const u of Object.values(d.users)) u.lastLogin = '2026-01-01T00:00:00.000Z';
  d.settings.coachUserIds = []; d.settings.allianceAccess.officerUserIds = []; d.guestCoaches = [];
  return d;
};

test('import -> reconciliation pending: unknown restored account restricted, Discord check, admin-only resolution, restore detection', { timeout: 120000 }, async () => {
  const g = await startGuild({ seed: seed(), secret: 'rc'.repeat(32), guild: GUILD, env: { DISCORD_ADMIN_USER_IDS: O, DISCORD_OFFICER_USER_IDS: Q, MEMBERSHIP_FIRST_DELAY_MS: '600000', MEMBERSHIP_PAGE_DELAY_MS: '0' } });
  try {
    g.fake.state.memberList = true; g.fake.state.banList = true; g.fake.state.bans = { [GUILD]: [] };
    const admin = await g.login(O, ['9']);
    const officer = await g.login(Q, ['1']);                 // officer by id, NOT an admin
    // ---- route protection: admin only (an officer is not automatically an admin), never anonymous
    assert.equal((await g.api('GET', '/api/admin/privacy/reconcile')).status, 401);
    assert.equal((await g.api('GET', '/api/admin/privacy/reconcile', { cookie: officer })).status, 403);
    assert.deepEqual((await g.api('GET', '/api/admin/privacy/reconcile', { cookie: admin })).json, { pending: false });

    // ---- the backup contains R, who is unknown to the live db and is not in the Discord server
    const backup = (await g.api('GET', '/api/export', { cookie: admin })).json;
    backup.users[R] = { id: R, name: 'Restored Rhea', role: 'member', inGuild: true, accepted: true, discordRoles: ['1'] };
    backup.members.push({ id: 942, owner: R, name: 'Rheachar', active: true, builds: [], questlogs: [] });
    const rToken = g.legacy(R, 'Restored Rhea', 'member', { sid: 'old', iat: Date.now() - 1000 });   // a session R held on the old system
    const imp = await g.api('POST', '/api/import', { cookie: admin, body: backup });
    assert.equal(imp.status, 200, imp.text);
    assert.equal(imp.json.reconciliation, true, 'reconciliation pending after the import');
    assert.equal((await g.api('GET', '/api/state', { cookie: rToken })).status, 401, 'restored data is not available to the restored account');
    assert.equal(await g.login(R, ['1'], { expectCookie: false, inGuild: false }), null, 'R cannot sign in (not a member) while pending');
    const st = await poll(async () => { const r = await g.api('GET', '/api/admin/privacy/reconcile', { cookie: admin }); return { ok: r.json && r.json.discord === 'complete', r }; }, { timeoutMs: 15000, everyMs: 100 });
    assert.equal(st.r.json.discord, 'complete');
    const rhea = st.r.json.items.find((i) => i.name === 'Restored Rhea');
    assert.ok(rhea, JSON.stringify(st.r.json));
    assert.equal(rhea.status, 'conflict');
    assert.deepEqual(rhea.reasons.map((x) => x.code).sort(), ['not-member', 'unverified']);
    assert.ok(st.r.json.counts.verified >= 2, 'current members verified automatically');
    const ofc = (await g.api('GET', '/api/state', { cookie: officer }));
    assert.equal(ofc.status, 200, 'current accounts keep working');
    assert.ok(!JSON.stringify(ofc.json).includes('Rheachar'), 'restored personal data is restricted (not shown to others)');
    // ---- resolution: only admins; 'retain' needs a trustworthy lock time; delete works
    assert.equal((await g.api('POST', '/api/admin/privacy/reconcile/resolve', { cookie: officer, body: { id: rhea.id, action: 'delete' } })).status, 403);
    assert.equal((await g.api('POST', '/api/admin/privacy/reconcile/resolve', { cookie: admin, body: { id: rhea.id, action: 'retain' } })).status, 409);
    assert.equal((await g.api('POST', '/api/admin/privacy/reconcile/bulk-delete', { cookie: admin, body: { confirm: 'yes' } })).status, 400, 'bulk delete needs the typed confirmation');
    const del = await g.api('POST', '/api/admin/privacy/reconcile/resolve', { cookie: admin, body: { id: rhea.id, action: 'delete' } });
    assert.equal(del.status, 200, del.text);
    assert.equal(del.json.resolution, 'delete');
    assert.equal((await g.api('POST', '/api/admin/privacy/reconcile/finish', { cookie: admin, body: {} })).status, 400, 'finish needs confirmation');
    const fin = await g.api('POST', '/api/admin/privacy/reconcile/finish', { cookie: admin, body: { confirm: true } });
    assert.equal(fin.status, 200, fin.text);
    assert.deepEqual((await g.api('GET', '/api/admin/privacy/reconcile', { cookie: admin })).json, { pending: false });
    const audit = (await g.api('GET', '/api/admin/audit', { cookie: admin })).json.entries.filter((e) => /^privacy\.reconcile\./.test(e.action));
    assert.deepEqual(audit.map((e) => e.action).sort(), ['privacy.reconcile.delete', 'privacy.reconcile.finish']);
    assert.ok(!JSON.stringify(audit).includes(R) && !JSON.stringify(audit).includes('Rhea'));

    // ---- detected application-data restore: old db.json + old DATA_DIR binding put back while stopped
    const oldDb = fs.readFileSync(path.join(g.dir, 'db.json'));
    const oldBinding = fs.readFileSync(path.join(g.dir, 'security-ledger-binding.json'));
    await g.api('POST', '/api/admin/kick', { cookie: admin, body: { basis: 'other', reviewed: true, ownerKey: P, reason: 'x' } });   // ledger moves on
    // wait for the debounced db flush (SAVE_DEBOUNCE_MS) deterministically instead of a fixed sleep
    assert.ok((await poll(async () => ({ ok: !fs.readFileSync(path.join(g.dir, 'db.json')).equals(oldDb) }), { timeoutMs: 10000, everyMs: 50 })).ok, 'db flushed after the kick');
    await g.stop();
    fs.writeFileSync(path.join(g.dir, 'db.json'), oldDb);
    fs.writeFileSync(path.join(g.dir, 'security-ledger-binding.json'), oldBinding);
    await g.start();
    // the warning is written to stderr and can arrive after the 'running' line on stdout
    assert.ok((await poll(async () => ({ ok: /application-data restore detected/.test(g.logs.join('')) }), { timeoutMs: 10000, everyMs: 50 })).ok, 'restore warning logged');
    const admin2 = await g.login(O, ['9']);
    const st2 = await g.api('GET', '/api/admin/privacy/reconcile', { cookie: admin2 });
    assert.equal(st2.json.pending, true); assert.equal(st2.json.trigger, 'restore');
    assert.equal(st2.json.counts.pending + st2.json.counts.checked > 0, true);
  } finally { await g.close(); }
});
