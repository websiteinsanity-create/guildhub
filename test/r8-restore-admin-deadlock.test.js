'use strict';
// Remediation r8, item 6 (review; Decision 14, K2, Q5 "authenticated admin access stays available"): after a detected
// application-data restore every restored account is reconciliation-pending ('unverified' -> accessState 'locked').
// That used to log out the env-allowlisted emergency administrator (session refused), refuse their sign-in (loginGate)
// and refuse them as admin (admin-auth) - a deadlock, because only an administrator can resolve the reconciliation.
// Now a reconciliation-pending restriction (not a real lock, ban or erasure) does not refuse an allowlisted admin key
// (DISCORD_ADMIN_USER_IDS) in the session check, admin-auth or loginGate. Their restored personal data stays restricted
// for everyone else; role-based admins and everyone else still need live verification by Discord.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { startGuild, poll } = require('./hf2-helpers');

const GUILD = '111111111111111111';
const ADMIN = '770000000000000001', RADM = '770000000000000002', OFF = '770000000000000003', MEM = '770000000000000004', SPARE = '770000000000000005', ROLE = '770000000000000099';
const user = (id, name, extra = {}) => ({ id, name, username: 'u' + id.slice(-2), role: 'member', inGuild: true, accepted: true, discordRoles: [], lastLogin: '2026-01-01T00:00:00.000Z', ...extra });
const seed = () => ({
  nextId: 500,
  users: { [ADMIN]: user(ADMIN, 'Emergency', { role: 'applicant', applicant: true, accepted: false, inGuild: false }), [RADM]: user(RADM, 'Roleadmin', { discordRoles: [ROLE] }),
    [OFF]: user(OFF, 'Officer'), [MEM]: user(MEM, 'Memy'), [SPARE]: user(SPARE, 'Spare') },
  members: [{ id: 10, owner: ADMIN, name: 'Emergchar', role: 'DPS', active: true, builds: [], rank: 'Member' }, { id: 20, owner: MEM, name: 'Memchar', role: 'Tank', active: true, builds: [], rank: 'Member' }],
  events: [], points: [], settings: { applications: { enabled: true }, branding: {} },
});

test('r8 item 6: after a detected restore the allowlisted emergency admin keeps/regains access; others stay restricted until verified', { timeout: 150000 }, async () => {
  const g = await startGuild({ seed: seed(), secret: 'rd'.repeat(32), guild: GUILD, env: { DISCORD_ADMIN_USER_IDS: ADMIN, DISCORD_ADMIN_ROLE_ID: ROLE, DISCORD_OFFICER_USER_IDS: OFF,
    MEMBERSHIP_FIRST_DELAY_MS: '600000', MEMBERSHIP_PAGE_DELAY_MS: '0', ROLE_REFRESH_INTERVAL_MS: '600000' } });
  try {
    const C = { admin: await g.login(ADMIN, [], { inGuild: false }), radm: await g.login(RADM, [ROLE]), off: await g.login(OFF), mem: await g.login(MEM) };
    assert.equal((await g.api('GET', '/api/state', { cookie: C.admin })).json.user.isAdmin, true, 'precondition: allowlisted admin (not a guild member)');
    // ---- application-data restore: old db.json + old DATA_DIR binding back while stopped (the ledger moved on meanwhile)
    const oldDb = fs.readFileSync(path.join(g.dir, 'db.json'));
    const oldBinding = fs.readFileSync(path.join(g.dir, 'security-ledger-binding.json'));
    assert.equal((await g.api('POST', '/api/admin/kick', { cookie: C.off, body: { basis: 'other', reviewed: true, ownerKey: SPARE } })).status, 200);
    assert.ok((await poll(async () => ({ ok: !fs.readFileSync(path.join(g.dir, 'db.json')).equals(oldDb) }), { timeoutMs: 10000, everyMs: 50 })).ok);
    await g.stop();
    fs.writeFileSync(path.join(g.dir, 'db.json'), oldDb);
    fs.writeFileSync(path.join(g.dir, 'security-ledger-binding.json'), oldBinding);
    await g.start();
    assert.ok((await poll(async () => ({ ok: /application-data restore detected/.test(g.logs.join('')) }), { timeoutMs: 10000, everyMs: 50 })).ok, 'restore detected');

    // ---- the emergency admin's existing session keeps working, as administrator
    const st = await g.api('GET', '/api/state', { cookie: C.admin });
    assert.equal(st.status, 200, 'allowlisted admin session not refused by the reconciliation-pending restriction');
    assert.equal(st.json.user.isAdmin, true, 'admin-auth: still an administrator');
    const rc = await g.api('GET', '/api/admin/privacy/reconcile', { cookie: C.admin });
    assert.equal(rc.status, 200, rc.text);
    assert.equal(rc.json.pending, true);
    assert.equal(rc.json.trigger, 'restore');
    // ---- ... and can sign in again (loginGate), still not a guild member
    const again = await g.login(ADMIN, [], { inGuild: false, expectCookie: false });
    assert.ok(again, 'allowlisted admin can sign in during reconciliation');
    assert.equal((await g.api('GET', '/api/state', { cookie: again })).json.user.isAdmin, true);
    // ---- their restored personal data stays restricted for others
    const offState = await g.login(OFF);                                       // the officer is verified by this live sign-in
    const os = await g.api('GET', '/api/state', { cookie: offState });
    assert.equal(os.status, 200);
    assert.ok(!os.text.includes('Emergchar'), 'the admin\'s restored character stays hidden from officers');
    // ---- everyone else (also a role-based admin) needs live verification: existing sessions are refused
    assert.equal((await g.api('GET', '/api/state', { cookie: C.radm })).status, 401, 'role-based admin: restored session refused until verified');
    assert.equal((await g.api('GET', '/api/state', { cookie: C.mem })).status, 401, 'member: restored session refused until verified');
    const radm2 = await g.login(RADM, [ROLE]);                                 // verified by Discord in this sign-in
    assert.equal((await g.api('GET', '/api/state', { cookie: radm2 })).json.user.isAdmin, true, 'role admin after live verification');
  } finally { await g.close(); }
});
