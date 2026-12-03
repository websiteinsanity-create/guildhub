'use strict';
// Remediation r8, item 5 (review; Decision 12 "valid alternate access"): an authoritative "not a member" (404/10007)
// seen by the role refresh used to call privacy.requestErasure(key, {trigger:'departure'}) directly, bypassing the
// alternative-access and "established account" rules the membership sweep applies (membership-reconcile.js). Both
// paths now use the same rule (membership-reconcile.departureLockable): an env officer by ID who leaves the Discord
// server is not locked; an ordinary established member who leaves still is.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { startGuild, poll } = require('./hf2-helpers');
const { departureLockable } = require('../membership-reconcile');

const GUILD = '111111111111111111';
const ADMIN = '750000000000000101', ENVOFF = '750000000000000102', MEM = '750000000000000103';

test('r8 item 5 (unit): departureLockable = established and no alternative access', () => {
  const db = { members: [{ owner: MEM, mercenary: false }] };
  const none = () => false, all = () => true;
  assert.equal(departureLockable(db, MEM, { accepted: true }, none), true);
  assert.equal(departureLockable(db, MEM, { accepted: true }, all), false, 'alternative access is respected');
  assert.equal(departureLockable({ members: [] }, ENVOFF, { inGuild: false }, none), false, 'never-established applicant is not locked');
  assert.equal(departureLockable({ members: [] }, ENVOFF, { inGuild: true }, none), true);
});

test('r8 item 5 (e2e): role refresh "not a member" does not lock an env officer by ID; an ordinary member is still locked', { timeout: 120000 }, async () => {
  const user = (id, name, extra = {}) => ({ id, name, username: 'u' + id.slice(-2), role: 'member', inGuild: true, accepted: true, discordRoles: ['1'], lastLogin: new Date().toISOString(), ...extra });
  const g = await startGuild({ seed: { nextId: 100, users: { [ADMIN]: user(ADMIN, 'Lead'), [ENVOFF]: user(ENVOFF, 'Envofficer', { accepted: false, role: 'officer' }), [MEM]: user(MEM, 'Memy') },
    members: [{ id: 10, owner: MEM, name: 'Memchar', role: 'DPS', active: true, builds: [], rank: 'Member' }, { id: 11, owner: ENVOFF, name: 'Offchar', role: 'Tank', active: true, builds: [], rank: 'Officer' }],
    events: [], points: [], settings: { applications: { enabled: true }, branding: {} } },
  secret: 'rd'.repeat(32), guild: GUILD, env: { DISCORD_ADMIN_USER_IDS: ADMIN, DISCORD_OFFICER_USER_IDS: `${ADMIN},${ENVOFF}`, ROLE_REFRESH_INTERVAL_MS: '250', MEMBERSHIP_FIRST_DELAY_MS: '600000' } });
  try {
    const C = { admin: await g.login(ADMIN, ['1']), off: await g.login(ENVOFF, ['1']), mem: await g.login(MEM, ['1']) };
    assert.equal((await g.api('GET', '/api/state', { cookie: C.off })).json.user.role, 'officer', 'precondition: env officer by ID');
    // both leave the Discord server: the role refresh sees an authoritative 404/10007 for each
    g.setMember(GUILD, ENVOFF, null); g.setMember(GUILD, MEM, null);
    const locked = await poll(async () => { const q = await g.api('GET', '/api/admin/privacy', { cookie: C.admin }); return { ok: q.json.queue.some((x) => x.accountKey === MEM && x.kind === 'lock'), q }; }, { timeoutMs: 15000, everyMs: 100 });
    assert.ok(locked.ok, 'the ordinary member who left is locked (departure), as before');
    // the role refresh has observed the env officer's departure too: it stores inGuild:false in the same synchronous step
    // that calls onChange -> privacy.observeMembership (whose lock commit is synchronous as well)
    const seen = await poll(async () => { const x = await g.api('GET', '/api/export', { cookie: C.admin }); return { ok: x.json.users[ENVOFF].inGuild === false }; }, { timeoutMs: 15000, everyMs: 100 });
    assert.ok(seen.ok, 'the role refresh observed the env officer leaving');
    const q = (await g.api('GET', '/api/admin/privacy', { cookie: C.admin })).json.queue;
    assert.ok(!q.some((x) => x.accountKey === ENVOFF), 'the env officer by ID is not locked: ' + JSON.stringify(q.map((x) => [x.kind, x.trigger, x.accountKey])));
    const st = await g.api('GET', '/api/state', { cookie: C.off });
    assert.equal(st.status, 200, 'the env officer keeps access');
    assert.equal(st.json.user.role, 'officer');
    assert.equal((await g.api('GET', '/api/state', { cookie: C.mem })).status, 401, 'the departed member\'s session is refused');
  } finally { await g.close(); }
});
