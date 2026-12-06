'use strict';
// Remediation r8 item 2 (owner decision P4 + K2): full backup export/import is administrator-only and passcode/demo
// sessions are never administrators. The backup round-trip guarantees that passcode-mode tests used to prove
// (api.test.js "export and import round-trip everything", compliance.test.js "a backup brings back everything ...",
// tickets.test.js "the guild database export does not contain tickets and still imports") are proven here unchanged
// in substance, in Discord mode, by an allowlisted administrator. Fictional IDs only.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { startGuild } = require('./hf2-helpers');

const GUILD = '111111111111111111';
const ADMIN = '760000000000000001', ANN = '760000000000000002', BOB = '760000000000000003', OFF = '760000000000000004';
const T = new Date(Date.now() - 365 * 864e5).toISOString();
const user = (id, name) => ({ id, name, username: 'u' + id.slice(-2), role: 'member', inGuild: true, accepted: true, discordRoles: [], lastLogin: new Date().toISOString() });
const seed = () => ({
  nextId: 100, users: { [ADMIN]: user(ADMIN, 'Lead'), [ANN]: user(ANN, 'Ann'), [BOB]: user(BOB, 'Bob'), [OFF]: user(OFF, 'Plainofficer') },
  members: [
    { id: 10, owner: ANN, name: 'AnnChar', role: 'DPS', active: true, rank: 'Member', builds: [], questlogs: [], joinedAt: T },
    { id: 11, owner: BOB, name: 'BobChar', role: 'Tank', active: true, rank: 'Member', builds: [], questlogs: [], joinedAt: T },
  ],
  events: [], points: [], settings: { applications: { enabled: true }, branding: {} },
});
const dateOf = (n) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Berlin' }).format(new Date(Date.now() + n * 864e5));
const base = { title: 'Attendance not updating', description: 'Attendance stops after reconnect.', type: 'Bug Report', project: 'Shotcaller', priority: 'High', environment: 'LIVE',
  steps: '1. Start a session', expected: 'List updates.', actual: 'List frozen.', module: 'Attendance', shotcallerVersion: 'v4.6.0' };

test('r8 item 2: administrator backup round trip brings back everything; older backups import; tickets are not part of it; officers get 403', { timeout: 120000 }, async () => {
  const g = await startGuild({ seed: seed(), secret: 'rt'.repeat(32), guild: GUILD, env: { DISCORD_ADMIN_USER_IDS: ADMIN, DISCORD_OFFICER_USER_IDS: `${ADMIN},${OFF}`, MEMBERSHIP_FIRST_DELAY_MS: '600000' } });
  try {
    const C = { admin: await g.login(ADMIN), ann: await g.login(ANN), bob: await g.login(BOB), off: await g.login(OFF) };
    const ok = async (m, p, who, body) => { const r = await g.api(m, p, { cookie: C[who], body }); assert.ok(r.status < 300, `${m} ${p} -> ${r.status} ${r.text.slice(0, 160)}`); return r.json; };
    const state = (who) => ok('GET', '/api/state', who);
    // a plain officer: P4
    assert.equal((await g.api('GET', '/api/export', { cookie: C.off })).status, 403, 'plain officer export');
    assert.equal((await g.api('POST', '/api/import', { cookie: C.off, body: { members: [], events: [], points: [] } })).status, 403, 'plain officer import');

    // ---- (api.test.js) loot round trip, older backups without loot/settings still import
    await ok('POST', '/api/loot', 'admin', { memberId: 10, item: 'Thing' });
    let exp = await ok('GET', '/api/export', 'admin');
    assert.equal(exp.loot.length, 1);
    await ok('POST', '/api/import', 'admin', exp);
    assert.equal((await state('ann')).loot.length, 1);
    await ok('POST', '/api/import', 'admin', { users: exp.users, members: exp.members, events: exp.events, points: exp.points });
    assert.equal((await state('ann')).settings.lootThreshold, 60, 'older backups without loot/settings still import (defaults)');

    // ---- (compliance.test.js) a backup brings back everything
    await ok('POST', '/api/series', 'admin', { type: 'Boonstone', weekdays: [1], time: '21:00' });
    await ok('POST', '/api/tags', 'admin', { name: 'Trial', color: '#ffaa00' });
    await ok('PUT', '/api/player-tags/' + ANN, 'admin', { tags: [(await state('admin')).tags[0].id] });
    await ok('POST', '/api/requests', 'ann', { memberId: 10, kind: 'Lucent', amount: 100 });
    await ok('PUT', '/api/profile/' + ANN, 'ann', { bio: 'Hello' });
    await ok('POST', '/api/notices', 'admin', { title: 'Rules', text: 'Read' });
    await ok('PUT', '/api/info-board', 'admin', { title: 'Wiki', categories: [{ title: 'A', buttons: [{ label: 'B', text: 'C' }] }] });
    await ok('POST', '/api/leaves', 'admin', { ownerKey: BOB, from: dateOf(1), to: dateOf(3) });
    await ok('POST', '/api/warnings', 'admin', { ownerKey: ANN, reason: 'Test' });
    await ok('PUT', '/api/prefs', 'ann', { timezone: 'Asia/Tokyo' });
    // ---- (tickets.test.js) the guild database export does not contain tickets
    const t = await ok('POST', '/api/tickets', 'admin', base);
    const before = await state('admin');
    exp = await ok('GET', '/api/export', 'admin');
    assert.ok(!('tickets' in exp), 'the guild database export does not contain tickets');
    await ok('DELETE', '/api/tags/' + before.tags[0].id, 'admin');                       // change things, then restore
    await ok('POST', '/api/warnings', 'admin', { ownerKey: BOB, reason: 'Another' });
    await ok('POST', '/api/import', 'admin', exp);
    const after = await state('admin');
    for (const k of ['series', 'tags', 'requests', 'changes', 'notices', 'leaves', 'warnings', 'explanations', 'events', 'members', 'loot']) assert.equal(after[k].length, before[k].length, k + ' were restored');
    assert.deepEqual(after.playerTags, before.playerTags); assert.deepEqual(after.profiles, before.profiles); assert.deepEqual(after.infoBoard, before.infoBoard);
    assert.equal((await state('ann')).prefs.timezone, 'Asia/Tokyo');
    assert.equal(after.warnings.length, 1, 'the warning added after the backup is gone again');
    assert.ok((await ok('POST', '/api/tags', 'admin', { name: 'New one', color: '#000000' })).id > Math.max(...after.tags.map((x) => x.id)), 'new ids never collide with restored ones');
    assert.equal((await ok('GET', '/api/tickets', 'admin')).total, 1, 'database import does not touch tickets');
    assert.equal((await ok('GET', '/api/tickets/' + t.id, 'admin')).title, base.title);
  } finally { await g.close(); }
});
