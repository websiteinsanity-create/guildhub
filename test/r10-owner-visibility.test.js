'use strict';
// Remediation r10, item 1 (Q5 / D14 / O6 / O9 / O11): ONE central owner-visibility predicate for every per-owner
// collection and every per-owner route. An unverified restored account R (restore mark, reconciliation pending) is
// restricted: none of its data (characters, points, loot, change requests, profile, player tags, warnings, leaves,
// requests, duties, VODs, applications, gear-thread chat, event references) reaches officers or members through
// /api/state or any per-owner route, and non-admins cannot mutate or delete it (409) - only Backup Reconciliation
// (administrators) decides about it. Originated from the r9 reviewer probe zz-rev-state-leak.test.js.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { startGuild, poll } = require('./hf2-helpers');

const GUILD = '111111111111111111';
const ADMIN = '791000000000000001', OFF = '791000000000000002', MEM = '791000000000000003', R = '791000000000000021';
const user = (id, name) => ({ id, name, username: 'u' + id.slice(-2), role: 'member', inGuild: true, accepted: true, discordRoles: [], lastLogin: '2026-01-01T00:00:00.000Z' });
const seed = () => ({ nextId: 500, users: { [ADMIN]: user(ADMIN, 'Lead'), [OFF]: user(OFF, 'Second'), [MEM]: user(MEM, 'Member') },
  members: [{ id: 10, owner: MEM, name: 'Memchar', active: true, builds: [], rank: 'Member' }], events: [], points: [],
  settings: { applications: { enabled: true }, branding: {}, remindersEnabled: false, pointsEnabled: true } });
const readDb = (g) => JSON.parse(fs.readFileSync(path.join(g.dir, 'db.json'), 'utf8'));
const AT = '2026-01-01T00:00:00.000Z';
const NEEDLES = ['Rheachar', 'Restored Rhea', R, 'rheauser', 'PROFILENOTE_RHEA', 'POINTREASON_RHEA', 'LOOT_RHEA', 'CHANGE_RHEA', 'WARN_RHEA', 'TAG_RHEA',
  'LEAVE_RHEA', 'REQ_RHEA', 'DUTY_RHEA', 'VOD_RHEA', 'APP_RHEA', 'CHAT_RHEA', 'EXPL_RHEA'];
const leaks = (text) => NEEDLES.filter((n) => String(text).includes(n));

function restoredBackup(backup) {
  backup.users[R] = { id: R, name: 'Restored Rhea', username: 'rheauser', role: 'member', inGuild: true, accepted: true, discordRoles: [] };
  backup.members.push({ id: 942, owner: R, name: 'Rheachar', active: true, builds: [], questlogs: [], rank: 'Officer' });
  backup.profiles = backup.profiles || {}; backup.profiles[R] = { discord: 'rhea#1', timezone: 'Europe/Berlin', notes: 'PROFILENOTE_RHEA' };
  backup.points.push({ id: 9901, memberId: 942, delta: 5, reason: 'POINTREASON_RHEA', at: AT });
  backup.loot = backup.loot || []; backup.loot.push({ id: 9902, memberId: 942, item: 'LOOT_RHEA', date: '2026-01-01', type: 'Item', amount: 1, reason: '', at: AT });
  backup.changes = backup.changes || []; backup.changes.push({ id: 9903, status: 'pending', by: 'Restored Rhea', byKey: R, ownerKey: R, kind: 'profile', changes: { notes: { from: '', to: 'CHANGE_RHEA' } }, at: AT });
  backup.warnings = backup.warnings || []; backup.warnings.push({ id: 9904, ownerKey: R, name: 'Restored Rhea', kind: 'manual', reason: 'WARN_RHEA', auto: false, by: 'Second', at: AT, status: 'active', expiresAt: null });
  backup.playerTags = backup.playerTags || {}; backup.playerTags[R] = ['TAG_RHEA'];
  backup.leaves = backup.leaves || []; backup.leaves.push({ id: 9906, ownerKey: R, name: 'Restored Rhea', from: '2026-01-02', to: '2026-01-03', reason: 'LEAVE_RHEA', status: 'pending', by: 'Restored Rhea', at: AT });
  backup.explanations = backup.explanations || []; backup.explanations.push({ id: 9907, ownerKey: R, name: 'Restored Rhea', reason: 'EXPL_RHEA', triggers: [], upTo: '2026-01-01', status: 'pending', at: AT });
  backup.requests = backup.requests || []; backup.requests.push({ id: 9908, memberId: 942, buildKey: 'main', kind: 'Item', item: 'REQ_RHEA', amount: 0, lootType: 'Item', reason: '', status: 'open', by: 'Restored Rhea', byKey: R, at: AT });
  backup.duties = backup.duties || []; backup.duties.push({ id: 9909, memberId: 942, text: 'DUTY_RHEA' });
  backup.vods = backup.vods || []; backup.vods.push({ id: 9910, owner: R, postedBy: R, postedAt: AT, url: 'https://youtu.be/abcdefghijk', videoId: 'abcdefghijk', type: '', recordedDate: '', enemyGuild: '', spectator: false, title: 'VOD_RHEA', note: 'VOD_RHEA', visibility: 'guild', visibleClass: '', reviews: [], finished: false });
  backup.applications = backup.applications || []; backup.applications.push({ id: 9911, userKey: R, name: 'Restored Rhea', username: 'rheauser', avatar: '', character: { name: 'Rheachar' }, about: 'APP_RHEA about me', status: 'pending', at: AT });
  backup.gearChat = backup.gearChat || []; backup.gearChat.push({ id: 9912, memberId: 942, buildKey: 'main', by: R, byName: 'Restored Rhea', at: AT, text: 'CHAT_RHEA own' });
  backup.gearChat.push({ id: 9913, memberId: 10, buildKey: 'main', by: R, byName: 'Restored Rhea', at: AT, text: 'CHAT_RHEA in another thread' });
  backup.events.push({ id: 9920, title: 'Siege', start: '2027-01-01T20:00:00.000Z', rsvps: { 942: 'yes', 10: 'yes' }, attended: [942], parties: [{ name: 'P1', members: [942, 10], leader: 942, builds: { 942: 'main' } }],
    pinWindowMinutes: 60, signupCloseMinutes: 0, reminders: false, pinEnabled: false, pinOffsetMinutes: 0, remindersSent: {}, reminderLog: [], loaOverride: [R], createdBy: R });
  return backup;
}

test('r10 item 1: one owner-visibility predicate hides every per-owner collection and route of an unverified restored account; non-admin mutations 409', { timeout: 180000 }, async () => {
  const g = await startGuild({ seed: seed(), secret: 'r10'.repeat(22), guild: GUILD, env: { DISCORD_ADMIN_USER_IDS: ADMIN, DISCORD_OFFICER_USER_IDS: `${ADMIN},${OFF}`, MEMBERSHIP_FIRST_DELAY_MS: '600000' } });
  try {
    g.fake.state.memberList = true; g.fake.state.banList = true; g.fake.state.bans = { [GUILD]: [] };
    const C = { admin: await g.login(ADMIN), off: await g.login(OFF), mem: await g.login(MEM) };
    const backup = restoredBackup((await g.api('GET', '/api/export', { cookie: C.admin })).json);
    const imp = await g.api('POST', '/api/import', { cookie: C.admin, body: backup });
    assert.equal(imp.status, 200, imp.text);
    await poll(async () => ({ ok: !!(readDb(g).restoreReconcile && readDb(g).restoreReconcile.keys && readDb(g).restoreReconcile.keys[R]) }));
    const before = readDb(g);

    // ---- aggregate state: nothing of R for officers, members and (roster design) the admin
    for (const [who, cookie] of Object.entries(C)) {
      const s = await g.api('GET', '/api/state', { cookie });
      assert.equal(s.status, 200, who);
      assert.deepEqual(leaks(s.text), [], `${who} /api/state leaks restored data`);
      assert.ok(s.json.members.some((m) => m.id === 10), `${who}: visible data stays`);
      const ev = s.json.events.find((e) => e.id === 9920);
      assert.ok(ev, `${who}: the event itself stays`);
      assert.ok(!(942 in (ev.rsvps || {})), `${who}: no RSVP of the restricted character`);
      if (Array.isArray(ev.attended)) assert.ok(!ev.attended.includes(942), `${who}: not attended`);
      for (const p of ev.parties || []) { assert.ok(!p.members.includes(942)); assert.notEqual(p.leader, 942); }
    }
    // ---- per-owner and aggregate GET routes
    for (const p of ['/api/attendance-stats', '/api/admin/duplicate-characters', '/api/events/9920/tracking-state', '/api/merc-event/9920', '/api/gearthreads/10', '/api/gearthreads/10/chat']) {
      const r = await g.api('GET', p, { cookie: C.off });
      assert.deepEqual(leaks(r.text), [], `officer ${p} (${r.status}) leaks`);
    }
    for (const who of ['off', 'mem']) {
      for (const p of ['/api/gearthreads/942', '/api/gearthreads/942/chat']) {
        const r = await g.api('GET', p, { cookie: C[who] });
        assert.equal(r.status, 404, `${who} ${p}: ${r.text.slice(0, 120)}`);
        assert.deepEqual(leaks(r.text), [], `${who} ${p}`);
      }
    }
    assert.equal((await g.api('GET', '/api/gearthreads/942', { cookie: C.admin })).status, 200, 'an administrator may open restricted restored data');

    // ---- non-admin mutations of the restricted owner: 409, nothing changes
    const writes = [
      ['PUT', '/api/members/942', { name: 'Rheachar', active: true, rank: 'Member' }], ['DELETE', '/api/members/942'],
      ['POST', '/api/members/942/builds', { name: 'b' }], ['PUT', '/api/members/942/jobs', { jobs: [] }],
      ['POST', '/api/points', { memberId: 942, delta: 3, reason: 'x' }], ['DELETE', '/api/points/9901'],
      ['POST', '/api/loot', { memberId: 942, item: 'x', date: '2026-01-05' }], ['PUT', '/api/loot/9902', { memberId: 10, item: 'x' }], ['DELETE', '/api/loot/9902'],
      ['POST', '/api/changes/9903/decide', { approve: true }], ['DELETE', '/api/changes/9903'],
      ['PUT', `/api/profile/${R}`, { notes: 'x' }], ['PUT', `/api/player-tags/${R}`, { tags: [] }],
      ['PUT', '/api/warnings/9904', { status: 'withdrawn' }], ['POST', `/api/warnings/clear/${R}`], ['POST', '/api/warnings', { ownerKey: R, reason: 'x' }],
      ['PUT', '/api/leaves/9906', { status: 'approved' }], ['DELETE', '/api/leaves/9906'], ['PUT', '/api/explanations/9907', { status: 'approved' }],
      ['PUT', '/api/requests/9908', { status: 'rejected' }], ['DELETE', '/api/requests/9908'],
      ['PUT', '/api/duties/9909', { text: 'x' }], ['DELETE', '/api/duties/9909'],
      ['PUT', '/api/vods/9910', { note: 'x' }], ['DELETE', '/api/vods/9910'],
      ['PUT', '/api/applications/9911', { status: 'rejected' }], ['DELETE', '/api/applications/9911'],
      ['POST', '/api/gearthreads/942/chat', { text: 'hello' }],
      ['POST', '/api/events/9920/rsvp', { memberId: 942, answer: 'no' }], ['POST', '/api/events/9920/attendance', { memberIds: [942, 10] }],
      ['POST', '/api/admin/kick', { basis: 'other', reviewed: true, ownerKey: R }],
    ];
    for (const [method, p, body] of writes) {
      const r = await g.api(method, p, { cookie: C.off, body: body || {} });
      assert.equal(r.status, 409, `officer ${method} ${p}: ${r.status} ${r.text.slice(0, 160)}`);
      assert.deepEqual(leaks(r.text), [], `${method} ${p} refusal leaks`);
    }
    for (const [method, p, body] of [['PUT', '/api/members/942', { name: 'x' }], ['DELETE', '/api/members/942'], ['POST', '/api/gearthreads/942/chat', { text: 'hello' }]]) {
      const r = await g.api(method, p, { cookie: C.mem, body: body || {} });
      assert.ok([403, 404, 409].includes(r.status) && r.status !== 200, `member ${method} ${p}: ${r.status}`);
    }
    const after = readDb(g);
    for (const k of ['members', 'points', 'loot', 'changes', 'profiles', 'playerTags', 'warnings', 'leaves', 'explanations', 'requests', 'duties', 'vods', 'applications', 'gearChat'])
      assert.deepEqual(after[k], before[k], `${k}: restored data was not changed or deleted outside Backup Reconciliation`);
    assert.ok(after.members.some((m) => m.id === 942), 'the restored character still exists (restricted, not deleted)');
    // ---- a full attendance save (the officer cannot see R's character) keeps R's restored attendance record
    assert.equal((await g.api('POST', '/api/events/9920/attendance', { cookie: C.off, body: { memberIds: [10] } })).status, 200);
    await poll(async () => ({ ok: readDb(g).events.find((e) => e.id === 9920).attended.includes(10) }));
    assert.ok(readDb(g).events.find((e) => e.id === 9920).attended.includes(942), 'restored attendance is not removed by a save that could not show it');
    // ---- a whole-parties save (built from a roster without R) keeps R's restored party slot and leader role
    const evNow = (await g.api('GET', '/api/state', { cookie: C.off })).json.events.find((e) => e.id === 9920);
    assert.equal((await g.api('POST', '/api/events/9920/parties', { cookie: C.off, body: { parties: evNow.parties.map((p) => ({ ...p, members: [...p.members], name: p.name })), baseVersion: evNow.partiesVersion || 0 } })).status, 200);
    await poll(async () => ({ ok: (readDb(g).events.find((e) => e.id === 9920).partiesVersion || 0) > (evNow.partiesVersion || 0) }));
    { const p1 = readDb(g).events.find((e) => e.id === 9920).parties.find((p) => p.name === 'P1');
      assert.ok(p1.members.includes(942) && p1.members.includes(10), 'restored party member kept: ' + JSON.stringify(p1));
      assert.equal(p1.leader, 942, 'restored leader role kept'); }
    // ---- unrestricted data keeps working for officers
    assert.equal((await g.api('POST', '/api/points', { cookie: C.off, body: { memberId: 10, delta: 1, reason: 'ok' } })).status, 200, 'normal officer work continues');
  } finally { await g.close(); }
});
