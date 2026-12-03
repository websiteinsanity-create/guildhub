'use strict';
// S1 / K2 Option C: admin-auth.js unit matrix (fictional IDs only). Real access.js and real role-refresh.js on a fake
// Discord client; no network.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createAdminAuth, parseIds } = require('../admin-auth');
const { createAccess } = require('../access');
const { createRoleRefresh } = require('../role-refresh');

const GUILD = '111111111111111111';
const ADMIN_ROLE = '800000000000000001', OFFICER_ROLE = '800000000000000002', MEMBER_ROLE = '800000000000000003';
const ID = {
  allow: '700000000000000001', roleAdmin: '700000000000000002', officerRole: '700000000000000003', envOfficer: '700000000000000004',
  member: '700000000000000005', applicant: '700000000000000006', kicked: '700000000000000007', allowKicked: '700000000000000008',
  locked: '700000000000000009', banned: '700000000000000010', erased: '700000000000000011', noRecord: '700000000000000012',
};

function setup({ env = {}, now: t0 = 1_800_000_000_000, discordAnswer, loginEnabled = true, botEnabled = true, privacyStates = {}, bans = [] } = {}) {
  let t = t0;
  const now = () => t;
  const old = new Date(t0 - 40 * 864e5).toISOString();   // stale: older than ROLE_MAX_STALE and the 30-day refresh window
  const rec = (id, roles, extra = {}) => ({ id, name: 'n' + id.slice(-2), role: 'member', inGuild: true, accepted: true, discordRoles: roles, lastLogin: old, ...extra });
  const db = {
    settings: { officerUserIds: [], officerRoleIds: [], coachUserIds: [], coachRoleIds: [] }, guestCoaches: [],
    users: {
      [ID.allow]: rec(ID.allow, [MEMBER_ROLE]), [ID.roleAdmin]: rec(ID.roleAdmin, [ADMIN_ROLE, MEMBER_ROLE]), [ID.officerRole]: rec(ID.officerRole, [OFFICER_ROLE]),
      [ID.envOfficer]: rec(ID.envOfficer, [MEMBER_ROLE]), [ID.member]: rec(ID.member, [MEMBER_ROLE]),
      [ID.applicant]: rec(ID.applicant, [], { accepted: false, inGuild: false, role: 'applicant' }),
      [ID.kicked]: rec(ID.kicked, [ADMIN_ROLE], { kicked: true }), [ID.allowKicked]: rec(ID.allowKicked, [], { kicked: true }),
      [ID.locked]: rec(ID.locked, [ADMIN_ROLE]), [ID.banned]: rec(ID.banned, [ADMIN_ROLE]), [ID.erased]: rec(ID.erased, [ADMIN_ROLE]),
    },
  };
  const calls = [];
  const answer = discordAnswer || ((id) => ({ ok: true, kind: 'member', roles: db.users[id] ? db.users[id].discordRoles : [] }));
  const discord = {
    loginEnabled, botEnabled, cfg: { guildId: GUILD, officerRoleIds: [OFFICER_ROLE], officerUserIds: [ID.envOfficer], memberRoleId: MEMBER_ROLE },
    guildMember: async (g, id, opts) => { calls.push({ id, opts }); return answer(id, opts); },
  };
  const roleRefresh = createRoleRefresh({ discord, getDb: () => db, now, maxStaleMs: 3600e3, delayMs: 0, log: { log() {}, warn() {} } });
  const access = createAccess({ getDb: () => db, discord, env: {}, isFresh: (k) => roleRefresh.isFresh(k) });
  const privacy = { accessState: (k) => privacyStates[k] || 'active' };
  const admin = createAdminAuth({ env: { DISCORD_ADMIN_ROLE_ID: ADMIN_ROLE, DISCORD_ADMIN_USER_IDS: `${ID.allow},${ID.allowKicked}`, ...env }, discord, roleRefresh, access, getDb: () => db, now,
    privacy, isBanned: (k) => bans.includes(k) });
  const session = (id, extra = {}) => ({ ...access.resolve({ key: id, discord: true, sid: 's', ...extra }), ...extra });
  return { admin, db, calls, session, access, roleRefresh, advance: (ms) => { t += ms; }, now };
}

test('parseIds: snowflakes only, duplicates and malformed entries ignored', () => {
  assert.deepEqual(parseIds(' 700000000000000001, x ,700000000000000001,,12,-1'), { ids: ['700000000000000001'], invalid: 3 });
  assert.deepEqual(parseIds(undefined), { ids: [], invalid: 0 });
});

test('allowlist admin: env only, no Discord call; kicked allowlist entry is not admin', async () => {
  const s = setup();
  assert.deepEqual(await s.admin.check(s.session(ID.allow)), { admin: true, via: 'allowlist', reason: 'allowlist' });
  assert.deepEqual(await s.admin.check(s.session(ID.allow), { live: true }), { admin: true, via: 'allowlist', reason: 'allowlist' });
  assert.equal(s.calls.length, 0, 'the allowlist path needs no Discord call');
  assert.equal((await s.admin.check(s.session(ID.allowKicked))).reason, 'kicked');
});

test('role admin: fresh roles -> admin without a call; stale -> live check ok / fail / timeout', async () => {
  const s = setup();
  s.db.users[ID.roleAdmin].lastLogin = new Date(s.now() - 60e3).toISOString();      // fresh (signed in a minute ago)
  assert.equal((await s.admin.check(s.session(ID.roleAdmin))).via, 'role');
  assert.equal(s.calls.length, 0);
  // stale -> one live lookup, which confirms the role
  s.db.users[ID.roleAdmin].lastLogin = new Date(s.now() - 40 * 864e5).toISOString();
  const r = await s.admin.check(s.session(ID.roleAdmin));
  assert.deepEqual(r, { admin: true, via: 'role', reason: 'role' });
  assert.equal(s.calls.length, 1);

  const f = setup({ discordAnswer: () => ({ ok: false, kind: 'error' }) });
  assert.deepEqual(await f.admin.check(f.session(ID.roleAdmin)), { admin: false, via: null, reason: 'role-unverified' }, 'Discord error: fail closed');

  const h = setup({ env: { DISCORD_ADMIN_CHECK_TIMEOUT_MS: '30' }, discordAnswer: () => new Promise(() => {}) });
  const t0 = Date.now();
  assert.equal((await h.admin.check(h.session(ID.roleAdmin))).reason, 'role-unverified', 'timeout: fail closed');
  assert.ok(Date.now() - t0 < 2000, 'bounded by the timeout');
  // allowlist still works while Discord is down
  assert.equal((await h.admin.check(h.session(ID.allow))).admin, true);
});

test('role removed in Discord -> not admin at the next live check (unless allowlisted)', async () => {
  let roles = [ADMIN_ROLE, MEMBER_ROLE];
  const s = setup({ env: { DISCORD_ADMIN_LIVE_CACHE_MS: '0' }, discordAnswer: () => ({ ok: true, kind: 'member', roles }) });
  assert.equal((await s.admin.check(s.session(ID.roleAdmin), { live: true })).admin, true);
  roles = [MEMBER_ROLE];
  s.advance(1);
  assert.deepEqual(await s.admin.check(s.session(ID.roleAdmin), { live: true }), { admin: false, via: null, reason: 'role-missing' });
  assert.equal((await s.admin.check(s.session(ID.roleAdmin))).reason, 'role-missing', 'the stored roles were updated by the live check');
});

test('Safe Mode (live): role path needs a Discord answer from the last 60 s; cached inside 60 s, live after', async () => {
  const s = setup();
  s.db.users[ID.roleAdmin].lastLogin = new Date(s.now() - 10 * 60e3).toISOString();  // fresh for normal operation, not for Safe Mode
  assert.equal((await s.admin.check(s.session(ID.roleAdmin))).admin, true);
  assert.equal(s.calls.length, 0);
  assert.equal((await s.admin.check(s.session(ID.roleAdmin), { live: true })).admin, true);
  assert.equal(s.calls.length, 1, 'Safe Mode forces a live check');
  s.advance(30e3);
  assert.equal((await s.admin.check(s.session(ID.roleAdmin), { live: true })).admin, true);
  assert.equal(s.calls.length, 1, 'cached for up to 60 s');
  s.advance(31e3);
  assert.equal((await s.admin.check(s.session(ID.roleAdmin), { live: true })).admin, true);
  assert.equal(s.calls.length, 2, 'live again after 60 s');
  assert.equal(createAdminAuth({ env: { DISCORD_ADMIN_LIVE_CACHE_MS: '600000' }, discord: { loginEnabled: true }, access: {}, getDb: () => ({}) }).liveCacheMs, 60000, 'cache is capped at 60 s');
});

test('never admin: officers (role, env id, Admin list), members, applicants, kicked, locked/banned/erased, unknown record', async () => {
  const s = setup({ privacyStates: { [ID.locked]: 'locked', [ID.erased]: 'erased' }, bans: [ID.banned] });
  s.db.settings.officerUserIds = [ID.member];                                     // officer via Admin > Officers
  const expect = {
    [ID.officerRole]: 'role-missing', [ID.envOfficer]: 'role-missing', [ID.member]: 'role-missing', [ID.applicant]: 'role-missing',
    [ID.kicked]: 'kicked', [ID.locked]: 'locked', [ID.banned]: 'banned', [ID.erased]: 'erased',
  };
  for (const [id, reason] of Object.entries(expect)) {
    const u = s.session(id);
    for (const live of [false, true]) { const r = await s.admin.check(u, { live }); assert.equal(r.admin, false, id); assert.equal(r.reason, reason, id + ' live=' + live); }
    await assert.rejects(s.admin.needAdmin(u), (e) => e.status === 403 && e.message === 'Administrator only.');
  }
  assert.equal(s.access.isOfficerKey(ID.envOfficer), true, 'DISCORD_OFFICER_USER_IDS still makes an officer ...');
  assert.equal((await s.admin.check({ key: ID.noRecord, discord: true })).reason, 'no-account');
});

test('never admin: support, Alliance, passcode/demo, non-Discord, forged/malformed sessions', async () => {
  const s = setup();
  const base = s.session(ID.allow);
  assert.equal((await s.admin.check({ ...base, support: true, readOnly: true })).reason, 'support-session');
  assert.equal((await s.admin.check({ ...base, supportGrant: 'g' })).reason, 'support-session');
  assert.equal((await s.admin.check({ key: ID.allow, role: 'alliance', discord: true, allianceGuildId: GUILD })).reason, 'alliance-session');
  assert.equal((await s.admin.check({ ...base, discord: false })).reason, 'not-discord-session');
  for (const bad of [null, undefined, 'x', 42, {}, { key: '__proto__', discord: true }, { key: 'constructor', discord: true }, { key: ID.allow + '0'.repeat(20), discord: true }, { key: 7, discord: true }])
    assert.equal((await s.admin.check(bad)).admin, false, JSON.stringify(bad));
  const demo = setup({ loginEnabled: false });
  assert.equal((await demo.admin.check({ key: ID.allow, name: 'Lead', role: 'officer' })).reason, 'not-discord-mode');
});

test('missing / malformed configuration: nobody is admin; no bot -> role path fails closed', async () => {
  const none = setup({ env: { DISCORD_ADMIN_ROLE_ID: '', DISCORD_ADMIN_USER_IDS: '' } });
  for (const id of Object.values(ID)) assert.equal((await none.admin.check(none.session(id))).admin, false, id);
  assert.deepEqual(none.admin.config(), { roleIds: [], allowlistCount: 0, invalidEntries: 0 });
  const bad = setup({ env: { DISCORD_ADMIN_ROLE_ID: 'admins', DISCORD_ADMIN_USER_IDS: 'lead, 12345, ' + ID.allow + 'x' } });
  assert.equal((await bad.admin.check(bad.session(ID.roleAdmin))).reason, 'not-configured');
  assert.equal((await bad.admin.check(bad.session(ID.allow))).admin, false);
  assert.equal(bad.admin.publicConfig().invalidEntries, 4);
  assert.ok(!JSON.stringify(bad.admin.publicConfig()).match(/\d{15,}/), 'no IDs in the client view');
  const noBot = setup({ botEnabled: false });
  assert.equal((await noBot.admin.check(noBot.session(ID.roleAdmin))).reason, 'role-unverified');
  const noRefresh = createAdminAuth({ env: { DISCORD_ADMIN_ROLE_ID: ADMIN_ROLE }, discord: { loginEnabled: true }, roleRefresh: null, access: setup().access, getDb: () => setup().db });
  assert.equal((await noRefresh.check(setup().session(ID.roleAdmin))).reason, 'role-unverifiable');
});

test('Safe Mode independence: privacy accessState "unknown" and an unreadable ban list do not block an administrator', async () => {
  const s = setup({ privacyStates: { [ID.allow]: 'unknown', [ID.roleAdmin]: 'unknown' } });
  const admin = createAdminAuth({ env: { DISCORD_ADMIN_ROLE_ID: ADMIN_ROLE, DISCORD_ADMIN_USER_IDS: ID.allow }, discord: { loginEnabled: true, botEnabled: true, cfg: { guildId: GUILD } },
    roleRefresh: s.roleRefresh, access: s.access, getDb: () => s.db, now: s.now, privacy: { accessState: () => 'unknown' }, isBanned: () => { throw Object.assign(new Error('recovery'), { status: 503 }); } });
  assert.equal((await admin.check(s.session(ID.allow), { live: true })).admin, true);
  s.db.users[ID.roleAdmin].lastLogin = new Date(s.now()).toISOString();
  assert.equal((await admin.check(s.session(ID.roleAdmin), { live: true })).admin, true);
});

test('loginCandidate: live OAuth roles or allowlist only', () => {
  const s = setup();
  assert.equal(s.admin.loginCandidate(ID.allow, [], false), 'allowlist');
  assert.equal(s.admin.loginCandidate(ID.member, [ADMIN_ROLE], true), 'role');
  assert.equal(s.admin.loginCandidate(ID.member, [ADMIN_ROLE], false), null, 'role path needs current guild membership');
  assert.equal(s.admin.loginCandidate(ID.member, [OFFICER_ROLE], true), null, 'officer role is not admin');
  assert.equal(s.admin.loginCandidate('nope', [ADMIN_ROLE], true), null);
});
