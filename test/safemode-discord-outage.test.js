'use strict';
// S1 / owner clarification Q5(b): a Discord outage during normal operation never triggers Safe Mode. Membership and ban
// reconciliation, role refresh and member lookups all fail; the store stays healthy, so nothing is paused and officers
// and members keep working. The role-path admin fails closed meanwhile (K2); the env allowlist still works.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { startGuild, poll } = require('./hf2-helpers');

const GUILD = '111111111111111111';
const ADMIN = '730000000000000001', ROLE_ADMIN = '730000000000000002', OFF = '730000000000000003', MEM = '730000000000000004';
const ADMIN_ROLE = '830000000000000001';
const old = new Date(Date.now() - 40 * 864e5).toISOString();
const user = (id, name, roles = []) => ({ id, name, username: 'u' + id.slice(-2), role: 'member', inGuild: true, accepted: true, discordRoles: roles, lastLogin: old });

test('Q5(b): Discord outage in normal operation: no Safe Mode, jobs not paused, role admin fails closed, allowlist works', { timeout: 120000 }, async () => {
  const g = await startGuild({ seed: { nextId: 100, users: { [ADMIN]: user(ADMIN, 'Lead'), [ROLE_ADMIN]: user(ROLE_ADMIN, 'Roley', [ADMIN_ROLE]), [OFF]: user(OFF, 'Second'), [MEM]: user(MEM, 'Mem') }, members: [], events: [], points: [], settings: { applications: { enabled: true }, branding: {} } },
    secret: 'do'.repeat(32), guild: GUILD,
    env: { DISCORD_ADMIN_USER_IDS: ADMIN, DISCORD_ADMIN_ROLE_ID: ADMIN_ROLE, DISCORD_OFFICER_USER_IDS: `${ADMIN},${OFF}`, SCHEDULER_INTERVAL_MS: '100', ROLE_REFRESH_INTERVAL_MS: '300',
      MEMBERSHIP_RECONCILE_HOURS: '0.0001', MEMBERSHIP_TICK_MS: '200', MEMBERSHIP_FIRST_DELAY_MS: '0', MEMBERSHIP_PAGE_DELAY_MS: '0', DISCORD_ADMIN_CHECK_TIMEOUT_MS: '200', DISCORD_ADMIN_LIVE_CACHE_MS: '0' } });
  try {
    const C = { admin: await g.login(ADMIN), off: await g.login(OFF), mem: await g.login(MEM) };
    // Discord goes down: every bot lookup, member list and ban list fails
    g.fake.state.memberList = true; g.fake.state.banList = true;
    g.fake.state.memberFail = { mode: '500' }; g.fake.state.memberListFail = { mode: '500' }; g.fake.state.banListFail = { mode: '500' }; g.fake.state.banUserFail = { mode: '500' };
    const attempted = await poll(async () => { const b = await g.api('GET', '/api/admin/bans', { cookie: C.admin }); return { ok: !!(b.json && b.json.sync && b.json.sync.lastAttemptAt && b.json.sync.last && !b.json.sync.last.skipped), b }; }, { timeoutMs: 20000, everyMs: 100 });
    assert.ok(attempted.ok, 'a reconciliation pass ran against the failing Discord: ' + JSON.stringify(attempted.b && attempted.b.json));
    const m = await g.api('GET', '/api/admin/maintenance', { cookie: C.admin });
    assert.equal(m.status, 200);
    assert.equal(m.json.safeMode, false, 'no Safe Mode');
    assert.deepEqual(m.json.paused, []);
    assert.ok(Object.values(m.json.scheduler.skipped).every((n) => n === 0), 'no job held back');
    assert.ok(!/SAFE MODE/.test(g.logs.join('')));
    for (const who of ['off', 'mem', 'admin']) assert.equal((await g.api('GET', '/api/state', { cookie: C[who] })).status, 200, who);
    // role-path admin with stale roles cannot be verified while Discord is down -> 403 (fail closed), never Safe Mode
    const roleAdmin = g.mint({ key: ROLE_ADMIN, name: 'Roley', discord: true, sid: 'x', iat: Date.now() + 1, exp: Date.now() + 3600e3 });
    assert.equal((await g.api('GET', '/api/admin/retention', { cookie: roleAdmin })).status, 403);
    assert.equal((await g.api('GET', '/api/admin/retention', { cookie: C.admin })).status, 200, 'allowlist works without Discord');
    // Discord back: the same role admin is verified live
    g.fake.state.memberFail = null;
    g.setMember(GUILD, ROLE_ADMIN, [ADMIN_ROLE]);
    const back = await poll(async () => { const r = await g.api('GET', '/api/admin/retention', { cookie: roleAdmin }); return { ok: r.status === 200, r }; }, { timeoutMs: 10000, everyMs: 100 });
    assert.equal(back.r.status, 200, 'role admin verified once Discord answers');
  } finally { await g.close(); }
});
