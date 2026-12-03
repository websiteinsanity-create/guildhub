'use strict';
// Remediation r9 item 12 (owner clarification O7 of 2026-11-27): an env-allowlisted administrator (DISCORD_ADMIN_USER_IDS)
// who was an established member and leaves the Discord server KEEPS admin authorization (K2: the allowlist is independent
// of the db and the privacy store). Their member data still gets the normal Decision 12 departure lock (locked, hidden,
// 14-day lifecycle, pre-lock sessions revoked); a ban, a kick, an erasure or a review lock still refuse. Only the admin
// authorization path changed (admin-auth baseRefusal). Fictional IDs only.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createAdminAuth } = require('../admin-auth');
const { startGuild, poll } = require('./hf2-helpers');

const GUILD = '111111111111111111';
const ADM = '798000000000000001', OFF = '798000000000000002', ADM2 = '798000000000000003', ROLEADM = '798000000000000004';

test('r9 item 12 (unit): only an allowlisted key whose sole restriction is a departure lock passes; ban/kick/erasure/review refuse', async () => {
  const lock = {}, state = {};
  const db = { users: {} };
  for (const k of [ADM, ROLEADM]) db.users[k] = { id: k, name: 'n', inGuild: false, discordRoles: ['900000000000000001'], role: 'member' };
  // r10 item 6: admin-auth now needs EVERY recorded lock reason (privacy.lockReasons) and a live ban answer for a
  // departure-locked allowlisted admin (discord.guildBan); the stub provides both (not banned). Assertions unchanged.
  const admin = createAdminAuth({ env: { DISCORD_ADMIN_USER_IDS: ADM, DISCORD_ADMIN_ROLE_ID: '900000000000000001' },
    discord: { loginEnabled: true, botEnabled: true, cfg: { guildId: '111111111111111111' }, guildBan: async () => ({ ok: true, banned: false }) },
    access: { decide: (k) => ({ role: 'applicant', kicked: !!db.users[k].kicked }) }, getDb: () => db,
    privacy: { accessState: (k) => state[k] || 'active', lockReason: (k) => lock[k] || null, lockReasons: (k) => (lock[k] ? [lock[k]] : null), isRestoreRestricted: () => false } });
  const s = (k) => ({ key: k, discord: true });
  state[ADM] = 'locked'; lock[ADM] = 'departure';
  assert.deepEqual(await admin.check(s(ADM)), { admin: true, via: 'allowlist', reason: 'allowlist' }, 'departure lock alone: still admin');
  for (const [st, why] of [['locked', 'kick'], ['locked', 'review'], ['banned', 'ban'], ['erased', null]]) {
    state[ADM] = st; lock[ADM] = why;
    assert.equal((await admin.check(s(ADM))).admin, false, `${st}/${why} refuses`);
  }
  state[ADM] = 'locked'; lock[ADM] = 'departure'; db.users[ADM].kicked = true;
  assert.equal((await admin.check(s(ADM))).reason, 'kicked');
  state[ROLEADM] = 'locked'; lock[ROLEADM] = 'departure';
  assert.equal((await admin.check(s(ROLEADM))).admin, false, 'a role admin (not allowlisted) who left is not admin');
});

test('r9 item 12 (e2e): an allowlisted admin who leaves Discord is departure-locked as a member but keeps admin authorization', { timeout: 120000 }, async () => {
  const user = (id, name, extra = {}) => ({ id, name, username: 'u' + id.slice(-2), role: 'member', inGuild: true, accepted: true, discordRoles: ['1'], lastLogin: new Date().toISOString(), ...extra });
  const g = await startGuild({ seed: { nextId: 100, users: { [ADM]: user(ADM, 'Ada'), [OFF]: user(OFF, 'Offi'), [ADM2]: user(ADM2, 'Second') },
    members: [{ id: 20, owner: ADM, name: 'Adachar', role: 'DPS', active: true, builds: [], rank: 'Member' }], events: [], points: [], settings: { applications: { enabled: true }, branding: {} } },
  secret: 'o7'.repeat(32), guild: GUILD, env: { DISCORD_ADMIN_USER_IDS: `${ADM},${ADM2}`, DISCORD_OFFICER_USER_IDS: OFF, ROLE_REFRESH_INTERVAL_MS: '250', MEMBERSHIP_FIRST_DELAY_MS: '600000' } });
  try {
    const C = { adm: await g.login(ADM, ['1']), off: await g.login(OFF, ['1']), adm2: await g.login(ADM2, ['1']) };
    assert.equal((await g.api('GET', '/api/admin/retention', { cookie: C.adm })).status, 200, 'precondition: admin');
    g.setMember(GUILD, ADM, null);
    const locked = await poll(async () => { const q = await g.api('GET', '/api/admin/privacy', { cookie: C.off }); return { ok: q.json.queue.some((x) => x.accountKey === ADM && x.kind === 'lock'), q }; }, { timeoutMs: 15000, everyMs: 100 });
    assert.ok(locked.ok, 'normal D12 departure lock of the member data');
    assert.equal((await g.api('GET', '/api/state', { cookie: C.adm })).status, 401, 'the pre-lock session is revoked by the lock (unchanged)');
    const again = await g.login(ADM, [], { inGuild: false });
    assert.ok(again, 'sign-in still possible');
    const st = await g.api('GET', '/api/state', { cookie: again });
    assert.equal(st.status, 200);
    assert.equal(st.json.user.isAdmin, true, 'O7: admin authorization kept');
    assert.notEqual(st.json.user.role, 'officer');
    assert.equal((await g.api('GET', '/api/admin/retention', { cookie: again })).status, 200, 'admin routes work');
    // the member data stays locked and hidden from others
    const off = await g.api('GET', '/api/state', { cookie: C.off });
    const ch = (off.json.members || []).find((m) => m.id === 20);
    assert.ok(!ch || ch.active === false, 'character stays hidden/inactive');
    const q = (await g.api('GET', '/api/admin/privacy', { cookie: C.off })).json.queue;
    assert.ok(q.some((x) => x.accountKey === ADM && x.kind === 'lock'), 'the 14-day lifecycle keeps running');
  } finally { await g.close(); }
});
