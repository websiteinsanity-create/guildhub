'use strict';
// Remediation r8, item 11: owner-approved Administration permissions P1-P6 (2026-11-26), enforced on the server.
//   P1 officer grant management                      -> administrators only
//   P2 coach grants and class assignments           -> officers AND administrators
//   P3 SupportAI access generation / revocation      -> administrators only (the status view stays an officer route)
//   P4 full backup export / import / restore         -> administrators only (item 2, test/r8-backup-admin.test.js)
//   P5 system-wide destructive repairs               -> officers inspect/analyze, administrators execute
//   P6 other officer general settings                -> unchanged
// Category visibility never grants authority: every boundary below is asserted on the HTTP routes.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { startGuild } = require('./hf2-helpers');

const GUILD = '111111111111111111';
const ADMIN = '793000000000000001', OFF = '793000000000000002', MEM = '793000000000000003', COACH = '793000000000000004', GUEST = '793000000000000005';
const user = (id, name, extra = {}) => ({ id, name, username: 'u' + id.slice(-2), role: 'member', inGuild: true, accepted: true, discordRoles: [], lastLogin: new Date().toISOString(), ...extra });
const seed = () => ({
  nextId: 600,
  users: { [ADMIN]: user(ADMIN, 'Adminonly'), [OFF]: user(OFF, 'Officer'), [MEM]: user(MEM, 'Memy'), [COACH]: user(COACH, 'Coachy') },
  members: [{ id: 10, owner: MEM, name: 'Memchar', role: 'DPS', active: true, builds: [], rank: 'Member', primaryWeapon: 'Staff', secondaryWeapon: 'Crossbow' },
    { id: 11, owner: COACH, name: 'Coachchar', role: 'Tank', active: true, builds: [], rank: 'Member', primaryWeapon: 'Staff', secondaryWeapon: 'Crossbow' }],
  guestCoaches: [{ id: 700, discordId: GUEST, name: 'Guesty', avatar: '', addedAt: new Date().toISOString(), via: 'invite' }],
  coachLinks: [{ id: 701, coach: GUEST, class: 'Battleweaver', linkedAt: new Date().toISOString() }],
  events: [], points: [], settings: { applications: { enabled: true }, branding: {}, coachUserIds: [] },
});

test('r8 item 11: P1-P6 route boundaries (officer 403 / admin 200 where changed; unchanged routes stay)', { timeout: 120000 }, async () => {
  const g = await startGuild({ seed: seed(), secret: 'pp'.repeat(32), guild: GUILD, env: { DISCORD_ADMIN_USER_IDS: ADMIN, DISCORD_OFFICER_USER_IDS: OFF, MEMBERSHIP_FIRST_DELAY_MS: '600000' } });
  try {
    const C = { admin: await g.login(ADMIN), off: await g.login(OFF), mem: await g.login(MEM) };
    const s = (who, m, p, body) => g.api(m, p, { cookie: C[who], body }).then((r) => r.status);
    assert.equal((await g.api('GET', '/api/state', { cookie: C.admin })).json.user.role, 'member', 'precondition: the administrator is not an officer');
    assert.equal((await g.api('GET', '/api/state', { cookie: C.off })).json.user.isAdmin, false, 'precondition: the officer is not an administrator');

    // ---- P1: officer grant management -> administrators only
    assert.equal(await s('off', 'PUT', '/api/admin/officers', { roleIds: [], userIds: [MEM] }), 403, 'P1 officer');
    assert.equal(await s('mem', 'PUT', '/api/admin/officers', { roleIds: [], userIds: [MEM] }), 403, 'P1 member');
    assert.equal((await g.api('GET', '/api/state', { cookie: C.mem })).json.user.role, 'member', 'P1: the refused change did nothing');
    assert.equal(await s('admin', 'PUT', '/api/admin/officers', { roleIds: [], userIds: [] }), 200, 'P1 admin');

    // ---- P2: coach grants and class assignments -> officers and administrators
    for (const who of ['off', 'admin']) {
      assert.equal(await s(who, 'PUT', '/api/admin/coaches', { roleIds: [], userIds: [COACH] }), 200, `P2 coaches ${who}`);
      const link = await g.api('POST', '/api/admin/coach-links', { cookie: C[who], body: { coach: COACH, class: 'Battleweaver' } });
      assert.equal(link.status, 200, `P2 coach-link ${who}: ${link.text.slice(0, 100)}`);
      assert.equal(await s(who, 'DELETE', '/api/admin/coach-links/' + link.json.id), 200, `P2 coach-unlink ${who}`);
      assert.equal(await s(who, 'GET', '/api/admin/guest-invites'), 200, `P2 guest invites list ${who}`);
      const inv = await g.api('POST', '/api/admin/guest-invites', { cookie: C[who], body: { class: 'Battleweaver' } });
      assert.equal(inv.status, 200, `P2 guest invite ${who}: ${inv.text.slice(0, 100)}`);
      assert.equal(await s(who, 'DELETE', '/api/admin/guest-invites/' + inv.json.invite.id), 200, `P2 revoke invite ${who}`);
      assert.equal(await s(who, 'PUT', `/api/guest-coaches/${GUEST}/class`, { class: who === 'off' ? 'Berserker' : 'Battleweaver' }), 200, `P2 guest class ${who}`);
    }
    for (const [m, p, b] of [['PUT', '/api/admin/coaches', { userIds: [] }], ['POST', '/api/admin/coach-links', { coach: COACH, class: 'Battleweaver' }], ['GET', '/api/admin/guest-invites'], ['POST', '/api/admin/guest-invites', { class: 'Battleweaver' }], ['PUT', `/api/guest-coaches/${GUEST}/class`, { class: 'Berserker' }], ['DELETE', `/api/guest-coaches/${GUEST}`]])
      assert.equal(await s('mem', m, p, b), 403, `P2 member ${m} ${p}`);

    // ---- P3: SupportAI access generation/revocation -> administrators only; the status view stays with officers
    assert.equal(await s('off', 'POST', '/api/admin/support-access/generate'), 403, 'P3 officer generate');
    assert.equal(await s('off', 'POST', '/api/admin/support-access/revoke'), 403, 'P3 officer revoke');
    assert.equal(await s('off', 'GET', '/api/admin/support-access'), 200, 'P3 status view unchanged (officer)');
    const gen = await g.api('POST', '/api/admin/support-access/generate', { cookie: C.admin });
    assert.equal(gen.status, 200, 'P3 admin generate: ' + gen.text.slice(0, 80));
    assert.equal(await s('admin', 'POST', '/api/admin/support-access/revoke'), 200, 'P3 admin revoke');

    // ---- P5: officers inspect system-wide destructive repairs, administrators execute them
    assert.equal(await s('off', 'GET', '/api/admin/duplicate-characters'), 200, 'P5 officer inspects');
    assert.equal(await s('off', 'POST', '/api/admin/enforce-one-character'), 403, 'P5 officer cannot execute');
    assert.equal(await s('admin', 'POST', '/api/admin/enforce-one-character'), 200, 'P5 admin executes');

    // ---- P4 (item 2) and P6: unchanged officer general settings
    assert.equal(await s('off', 'GET', '/api/export'), 403, 'P4 officer');
    assert.equal(await s('off', 'PUT', '/api/settings', { lootThreshold: 55 }), 200, 'P6 general settings stay with officers');
    assert.equal(await s('off', 'PUT', '/api/admin/mercenaries', { enabled: true }), 200, 'P6 mercenary settings stay with officers');
    assert.equal(await s('off', 'GET', '/api/admin/diagnostics'), 200, 'P6 diagnostics view stays with officers');
    assert.equal(await s('admin', 'PUT', '/api/settings', { lootThreshold: 50 }), 403, 'P6: an administrator is not an officer for general settings');
  } finally { await g.close(); }
});
