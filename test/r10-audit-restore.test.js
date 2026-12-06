'use strict';
// Remediation r10, item 4 (O6 + O11): the audit log after an import/restore does not rely on text matching. Every entry
// that arrives with restored data is tagged at backupReconcile.begin(); while any reconciliation is pending or any restore
// mark exists, all restored entries are withheld from non-admins (officers; SupportAI has no audit-entry access at all).
// Only entries written after the restore that do not reference a restricted account stay visible. Admins see everything.
// Fictional IDs only.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { startGuild, poll } = require('./hf2-helpers');

const GUILD = '111111111111111111';
const ADMIN = '797000000000000001', OFF = '797000000000000002', MEM = '797000000000000003', R = '797000000000000021';
const user = (id, name) => ({ id, name, username: 'u' + id.slice(-2), role: 'member', inGuild: true, accepted: true, discordRoles: [], lastLogin: '2026-01-01T00:00:00.000Z' });
const seed = () => ({ nextId: 500, users: { [ADMIN]: user(ADMIN, 'Lead'), [OFF]: user(OFF, 'Offi'), [MEM]: user(MEM, 'Member Mo') },
  members: [{ id: 10, owner: MEM, name: 'Mochar', active: true, builds: [], rank: 'Member' }], events: [], points: [], settings: { applications: { enabled: true }, branding: {} } });
const readDb = (g) => JSON.parse(fs.readFileSync(path.join(g.dir, 'db.json'), 'utf8'));
const ZW = String.fromCharCode(0x200b);
const entry = (id, at, x) => ({ id, at, byKey: '', byName: 'System', action: 'test.entry', targetType: '', targetId: '', targetName: '', description: 'neutral', before: null, after: null, ...x });

test('r10 item 4: every restored audit entry is admin-only while the reconciliation is pending; later unrelated entries stay visible', { timeout: 120000 }, async () => {
  const g = await startGuild({ seed: seed(), secret: 'ar'.repeat(32), guild: GUILD, env: { DISCORD_ADMIN_USER_IDS: ADMIN, DISCORD_OFFICER_USER_IDS: `${ADMIN},${OFF}`, MEMBERSHIP_FIRST_DELAY_MS: '600000' } });
  try {
    g.fake.state.memberList = true; g.fake.state.banList = true; g.fake.state.bans = { [GUILD]: [] };
    const C = { admin: await g.login(ADMIN), off: await g.login(OFF) };
    const backup = (await g.api('GET', '/api/export', { cookie: C.admin })).json;
    backup.users[R] = { id: R, name: 'Restored Rhea', username: 'rheauser', role: 'member', inGuild: true, accepted: true, discordRoles: [] };
    backup.members.push({ id: 942, owner: R, name: 'Rheachar', active: false, builds: [], questlogs: [] });
    const future = new Date(Date.now() + 3600e3).toISOString();      // a restored entry stamped later than the restore (clock skew)
    backup.auditLog.push(
      entry(9905, '2026-01-01T00:00:00.000Z', { byKey: OFF, byName: 'Offi', action: 'x', targetType: 'player', targetId: 'z', targetName: 'z', description: 'Offi edited r' + ZW + 'heauser' }),   // the reviewer's probe
      entry(9906, '2026-01-01T00:00:00.000Z', { description: 'She asked for the raid slot again.' }),     // implicit reference: no name at all
      entry(9907, future, { description: 'neutral restored entry with a future time' }),
      entry(9908, 'not a date', { description: 'unreadable time' }));
    assert.equal((await g.api('POST', '/api/import', { cookie: C.admin, body: backup })).status, 200);
    await poll(async () => ({ ok: !!(readDb(g).restoreReconcile && readDb(g).restoreReconcile.pending) }));
    const restoredIds = readDb(g).auditLog.filter((e) => e.restored).map((e) => e.id);
    for (const id of [9905, 9906, 9907, 9908]) assert.ok(restoredIds.includes(id), `restored entry ${id} is tagged`);
    // after the restore: an unrelated officer action, and an admin action on the restricted character
    assert.equal((await g.api('POST', '/api/events', { cookie: C.off, body: { title: 'Post restore event', start: '2027-01-01T20:00:00Z' } })).status, 200);
    assert.equal((await g.api('PUT', '/api/members/942', { cookie: C.admin, body: { name: 'Rheachar', role: 'Tank' } })).status, 200, 'an administrator may act on restricted data');
    const list = async (cookie) => { const r = await g.api('GET', '/api/admin/audit?limit=200', { cookie }); assert.equal(r.status, 200, r.text); return r; };
    const off = await list(C.off), adm = await list(C.admin);
    const offIds = new Set(off.json.entries.map((e) => e.id)), admIds = new Set(adm.json.entries.map((e) => e.id));
    for (const id of restoredIds) { assert.ok(!offIds.has(id), `officer must not see restored entry ${id}`); assert.ok(admIds.has(id), `admin sees restored entry ${id}`); }
    assert.ok(off.json.entries.some((e) => e.action === 'event.create' && /Post restore event/.test(e.description)), 'an entry written after the restore stays visible');
    assert.ok(!off.json.entries.some((e) => e.targetId === '942' || /Rheachar/.test(JSON.stringify(e))), 'a later entry about the restricted character stays admin-only');
    assert.ok(adm.json.entries.some((e) => e.targetId === '942'), 'admin sees it');
    for (const s of [R, 'Restored Rhea', 'Rheachar', 'rheauser', 'raid slot']) assert.ok(!off.text.includes(s), `officer audit view leaks ${s}`);
    // the restore mark exists without a start time (malformed/unknown): everything is withheld from non-admins
    await g.editDb((d) => { d.restoreReconcile.pending = { trigger: 'import' }; });
    const blind = await list(C.off);
    assert.equal(blind.json.total, 0, 'pending without a known start: every entry withheld (fail closed)');
    assert.ok((await list(C.admin)).json.total > 0, 'admins still see every entry');
  } finally { await g.close(); }
});
