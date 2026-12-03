'use strict';
// Remediation r9 item 4 (Decision 19, GH-X04): the Safe Mode gate verifies administrators live, but it must not query
// Discord - and so write discordRoles/inGuild and try departure locks via onChange - for every signed-in non-admin
// request. admin.check({ live: true }) asks Discord only for a key whose cached roles contain the configured admin role
// (allowlisted keys need no call at all); role-refresh.refreshOne keeps the role write (an administrator's live check
// must see a removed role) but skips onChange while allowed() (maintenance 'personal-data-job') is false.
// Admin live verification keeps working. Fictional IDs only.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createAdminAuth } = require('../admin-auth');
const { createAccess } = require('../access');
const { createRoleRefresh } = require('../role-refresh');

const GUILD = '111111111111111111';
const ADMIN_ROLE = '810000000000000001', MEMBER_ROLE = '810000000000000003';
const ALLOW = '711000000000000001', ROLE_ADMIN = '711000000000000002', MEMBER = '711000000000000005';

function setup({ allowed = () => true } = {}) {
  let t = 1_800_000_000_000;
  const now = () => t;
  const rec = (id, roles) => ({ id, name: 'n' + id.slice(-2), role: 'member', inGuild: true, accepted: true, discordRoles: roles, lastLogin: new Date(t - 40 * 864e5).toISOString() });
  const db = { settings: { officerUserIds: [], officerRoleIds: [], coachUserIds: [], coachRoleIds: [] }, guestCoaches: [],
    users: { [ALLOW]: rec(ALLOW, [MEMBER_ROLE]), [ROLE_ADMIN]: rec(ROLE_ADMIN, [ADMIN_ROLE, MEMBER_ROLE]), [MEMBER]: rec(MEMBER, [MEMBER_ROLE]) } };
  const calls = [], changes = [];
  const live = { [ROLE_ADMIN]: [ADMIN_ROLE, MEMBER_ROLE], [MEMBER]: [MEMBER_ROLE, ADMIN_ROLE] };   // MEMBER was granted the role in Discord
  const discord = { loginEnabled: true, botEnabled: true, cfg: { guildId: GUILD, officerRoleIds: [], officerUserIds: [], memberRoleId: MEMBER_ROLE },
    guildMember: async (g, id) => { calls.push(id); return live[id] ? { ok: true, kind: 'member', roles: live[id] } : { ok: false, kind: 'not_member' }; } };
  const roleRefresh = createRoleRefresh({ discord, getDb: () => db, now, maxStaleMs: 3600e3, delayMs: 0, log: { log() {}, warn() {} }, onChange: (k) => changes.push(k), allowed });
  const access = createAccess({ getDb: () => db, discord, env: {}, isFresh: (k) => roleRefresh.isFresh(k) });
  const admin = createAdminAuth({ env: { DISCORD_ADMIN_ROLE_ID: ADMIN_ROLE, DISCORD_ADMIN_USER_IDS: ALLOW }, discord, roleRefresh, access, getDb: () => db, now, privacy: { accessState: () => 'unknown' } });
  const session = (id) => ({ ...access.resolve({ key: id, discord: true, sid: 's' }) });
  return { admin, db, calls, changes, live, roleRefresh, session, advance: (ms) => { t += ms; } };
}

test('r9 item 4: Safe Mode live admin check queries Discord only for possible admins; non-admin requests cause no lookup or write', async () => {
  const x = setup({ allowed: () => false });     // Safe Mode: personal-data jobs paused
  const before = JSON.stringify(x.db.users[MEMBER]);
  for (let i = 0; i < 5; i++) { x.advance(61e3); assert.equal((await x.admin.check(x.session(MEMBER), { live: true })).admin, false); }
  assert.deepEqual(x.calls, [], 'no Discord lookup for a key whose cached roles cannot make it an admin');
  assert.equal(JSON.stringify(x.db.users[MEMBER]), before, 'no role/inGuild write for a non-admin request');
  assert.equal((await x.admin.check(x.session(ALLOW), { live: true })).via, 'allowlist');
  assert.deepEqual(x.calls, [], 'allowlist: no Discord call');
  // the role admin is still verified live
  const r = await x.admin.check(x.session(ROLE_ADMIN), { live: true });
  assert.deepEqual([r.admin, r.via], [true, 'role']);
  assert.deepEqual(x.calls, [ROLE_ADMIN]);
  // a removed role is still seen (the write stays), but onChange (departure locks) does not run in Safe Mode
  x.live[ROLE_ADMIN] = [MEMBER_ROLE];
  x.advance(61e3);
  assert.equal((await x.admin.check(x.session(ROLE_ADMIN), { live: true })).admin, false, 'role removed -> not admin');
  assert.deepEqual(x.changes, [], 'refreshOne skipped onChange while personal-data jobs are paused');
  assert.equal(x.roleRefresh.stats().pausedChanges, 1);
});

test('r9 item 4: outside Safe Mode refreshOne still runs onChange', async () => {
  const x = setup({ allowed: () => true });
  x.live[ROLE_ADMIN] = [MEMBER_ROLE];
  await x.roleRefresh.refreshOne(ROLE_ADMIN, { cooldownMs: 0 });
  assert.deepEqual(x.changes, [ROLE_ADMIN]);
});
