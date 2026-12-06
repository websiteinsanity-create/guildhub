'use strict';
// Remediation r8, item 4 (review; Decision 19, GH-X04): the periodic Discord role refresh (role-refresh.js) runs on its
// own interval, outside the gated scheduler. It writes stored roles/membership and can lock accounts (departure via
// onChange), so in Safe Mode every tick is skipped unless maintenance.allows('personal-data-job'). The bounded live
// check refreshOne - used for an administrator's live role verification - keeps working.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createRoleRefresh } = require('../role-refresh');
const { startGuild, poll } = require('./hf2-helpers');

const GUILD = '111111111111111111';
const A = '200000000000000001';

test('r8 item 4 (unit): a tick is skipped while allowed() is false; refreshOne still works; ticks resume when allowed', async () => {
  let allowed = false;
  const calls = [];
  const db = { users: { [A]: { id: A, inGuild: true, discordRoles: ['1'], lastLogin: new Date().toISOString() } } };
  const discord = { botEnabled: true, cfg: { guildId: GUILD }, async guildMember(g, u) { calls.push(u); return { ok: true, roles: ['2'] }; } };
  const changes = [];
  const rr = createRoleRefresh({ discord, getDb: () => db, delayMs: 0, log: { log() {}, warn() {} }, onChange: (k) => changes.push(k), allowed: () => allowed });
  const s = await rr.tick();
  assert.deepEqual([s.skipped, s.paused, calls.length, changes.length], [1, 1, 0, 0], 'paused tick reads and changes nothing');
  assert.deepEqual(db.users[A].discordRoles, ['1']);
  assert.equal(rr.stats().pausedTicks, 1);
  const one = await rr.refreshOne(A, { cooldownMs: 0 });
  assert.equal(one.changed, true, 'refreshOne is not gated');
  assert.deepEqual([calls.length, db.users[A].discordRoles], [1, ['2']]);
  const throwing = createRoleRefresh({ discord, getDb: () => db, delayMs: 0, log: { log() {}, warn() {} }, allowed: () => { throw new Error('x'); } });
  assert.equal((await throwing.tick()).paused, 1, 'a failing gate fails closed');
  allowed = true;
  const s2 = await rr.tick();
  assert.equal(s2.paused, undefined);
  assert.equal(calls.length, 2, 'ticks run again once allowed');
});

test('r8 item 4 (e2e): Safe Mode pauses the role-refresh sweep; an admin role live check (refreshOne) still verifies', { timeout: 120000 }, async () => {
  const ADMIN = '740000000000000001', RADM = '740000000000000002', MEM = '740000000000000003', SPARE = '740000000000000004', ROLE = '740000000000000099';
  const user = (id, name) => ({ id, name, username: 'u' + id.slice(-2), role: 'member', inGuild: true, accepted: true, discordRoles: [], lastLogin: new Date().toISOString() });
  const g = await startGuild({ seed: { nextId: 100, users: { [ADMIN]: user(ADMIN, 'Lead'), [RADM]: user(RADM, 'Roleadmin'), [MEM]: user(MEM, 'Memy'), [SPARE]: user(SPARE, 'Spare') }, members: [], events: [], points: [], settings: { applications: { enabled: true }, branding: {} } },
    secret: 'rr'.repeat(32), guild: GUILD, env: { DISCORD_ADMIN_USER_IDS: ADMIN, DISCORD_ADMIN_ROLE_ID: ROLE, DISCORD_OFFICER_USER_IDS: ADMIN, ROLE_REFRESH_INTERVAL_MS: '250', DISCORD_ADMIN_LIVE_CACHE_MS: '0', MEMBERSHIP_FIRST_DELAY_MS: '600000' } });
  try {
    const C = { admin: await g.login(ADMIN), radm: await g.login(RADM, [ROLE]), mem: await g.login(MEM, ['1']) };
    assert.equal((await g.api('POST', '/api/admin/kick', { cookie: C.admin, body: { basis: 'other', reviewed: true, ownerKey: SPARE } })).status, 200);   // a first privacy-store commit
    const file = path.join(g.dir, 'security-ledger', 'privacy-state.json');
    await poll(async () => ({ ok: fs.existsSync(file) }));
    await g.stop();
    fs.rmSync(file);                                                             // anchored state gone -> Safe Mode (state-missing)
    await g.start();
    assert.match(g.logs.join(''), /SAFE MODE \(state-missing\)/);
    g.setMember(GUILD, MEM, ['5']);                                              // a role change a sweep would pick up and store
    const lookups0 = g.fake.state.memberLookups || 0;
    const r = await poll(async () => { const x = await g.api('GET', '/api/admin/discord-check', { cookie: C.admin }); return { ok: x.status === 200 && x.json.roleRefresh && x.json.roleRefresh.pausedTicks >= 3, x }; }, { timeoutMs: 6000, everyMs: 100 });
    assert.equal((g.fake.state.memberLookups || 0) - lookups0, 0, 'no role-refresh lookups in Safe Mode');
    assert.ok(r.ok, 'sweep ticks happened and were paused: ' + JSON.stringify(r.x.json && r.x.json.roleRefresh));
    const stored = JSON.parse(fs.readFileSync(path.join(g.dir, 'db.json'), 'utf8')).users[MEM].discordRoles;
    assert.ok(!stored.includes('5'), 'stored roles were not touched by a paused sweep');
    // ---- the role admin's live verification (refreshOne) still runs in Safe Mode
    const st = await g.api('GET', '/api/state', { cookie: C.radm });
    assert.equal(st.status, 200, 'role admin passes the Safe Mode gate with a live check: ' + st.text.slice(0, 100));
    assert.equal(st.json.user.isAdmin, true);
    assert.ok((g.fake.state.memberLookups || 0) - lookups0 >= 1, 'the live check asked Discord');
    assert.equal((await g.api('GET', '/api/state', { cookie: C.mem })).status, 503, 'members stay behind the Safe Mode gate');
  } finally { await g.close(); }
});
