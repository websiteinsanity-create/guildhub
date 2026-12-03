'use strict';
// Remediation r9 item 8 (owner clarification O6 of 2026-11-27): until Backup Reconciliation has verified them, audit-log
// entries that reference unverified restored (restricted) accounts are visible only to authorized administrators. The
// officer view GET /api/admin/audit leaves them out (by key, by character, and by names in the entry text); admins see
// every entry. Fictional IDs only.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { startGuild } = require('./hf2-helpers');

const GUILD = '111111111111111111';
const ADMIN = '796000000000000001', OFF = '796000000000000002', MEM = '796000000000000003', R = '796000000000000021';
const user = (id, name) => ({ id, name, username: 'u' + id.slice(-2), role: 'member', inGuild: true, accepted: true, discordRoles: [], lastLogin: '2026-01-01T00:00:00.000Z' });
const seed = () => ({
  nextId: 500, users: { [ADMIN]: user(ADMIN, 'Lead'), [OFF]: user(OFF, 'Offi'), [MEM]: user(MEM, 'Member Mo') },
  members: [{ id: 10, owner: MEM, name: 'Mochar', active: true, builds: [], rank: 'Member' }],
  events: [], points: [], settings: { applications: { enabled: true }, branding: {} },
});
const at = new Date().toISOString();
const entry = (id, x) => ({ id, at, byKey: '', byName: 'System', action: 'test.entry', targetType: '', targetId: '', targetName: '', description: 'neutral', before: null, after: null, ...x });

test('r9 item 8 (O6): audit entries about unverified restored accounts are admin-only until reconciled', { timeout: 120000 }, async () => {
  const g = await startGuild({ seed: seed(), secret: 'au'.repeat(32), guild: GUILD, env: { DISCORD_ADMIN_USER_IDS: ADMIN, DISCORD_OFFICER_USER_IDS: `${ADMIN},${OFF}`, MEMBERSHIP_FIRST_DELAY_MS: '600000' } });
  try {
    const C = { admin: await g.login(ADMIN), off: await g.login(OFF) };
    const backup = (await g.api('GET', '/api/export', { cookie: C.admin })).json;
    backup.users[R] = { id: R, name: 'Restored Rhea', username: 'rhea_rr', role: 'member', inGuild: true, accepted: true, discordRoles: [] };
    backup.members.push({ id: 942, owner: R, name: 'Rheachar', active: false, builds: [], questlogs: [] });
    backup.auditLog.push(
      entry(9001, { byKey: R, byName: 'Restored Rhea', action: 'member.update', description: 'Restored Rhea edited a build.' }),
      entry(9002, { targetType: 'player', targetId: R, targetName: 'Restored Rhea', action: 'player.kick', description: 'Kicked a player.' }),
      entry(9003, { targetType: 'member', targetId: '942', targetName: 'x', action: 'member.update', description: 'Edited a character.' }),
      entry(9004, { byKey: ADMIN, byName: 'Lead', action: 'points.add', description: 'Lead gave 5 points to Rheachar.' }),
      entry(9005, { action: 'settings.update', description: 'neutral', after: { owner: 'rhea_rr' } }),
      entry(9006, { byKey: MEM, byName: 'Member Mo', action: 'member.update', description: 'Member Mo edited Mochar.' }));
    assert.equal((await g.api('POST', '/api/import', { cookie: C.admin, body: backup })).status, 200);
    const ids = async (cookie) => { const r = await g.api('GET', '/api/admin/audit?limit=200', { cookie }); assert.equal(r.status, 200, r.text); return { ids: new Set(r.json.entries.map((e) => e.id)), text: r.text, total: r.json.total }; };
    const off = await ids(C.off), adm = await ids(C.admin);
    for (const id of [9001, 9002, 9003, 9004, 9005]) {
      assert.ok(!off.ids.has(id), `officer must not see restricted entry ${id}`);
      assert.ok(adm.ids.has(id), `admin sees entry ${id}`);
    }
    // r10 item 4 (owner clarification O11, 2026-11-28: a text match is not enough; ambiguous entries stay locked for
    // non-admins until the reconciliation is complete): 9006 is a RESTORED entry too (it came with the backup), so while the
    // reconciliation is pending it is withheld from officers as well. Was: "unrelated entries stay visible to officers" and
    // "exactly the five restricted entries are withheld". Now every restored entry is withheld; an entry written after the
    // restore stays visible (r10-audit-restore.test.js covers that and the admin view).
    assert.ok(!off.ids.has(9006) && adm.ids.has(9006), 'restored entries are admin-only while the reconciliation is pending (O11)');
    for (const s of [R, 'Restored Rhea', 'Rheachar', 'rhea_rr']) assert.ok(!off.text.includes(s), `officer view leaks ${s}`);
    const restored = backup.auditLog.length;
    assert.ok(adm.total - off.total >= restored, `every restored entry (${restored}) is withheld from the officer`);
    // the user filter cannot be used to probe for them either
    const probe = await g.api('GET', '/api/admin/audit?user=' + R, { cookie: C.off });
    assert.equal(probe.json.total, 0);
  } finally { await g.close(); }
});
