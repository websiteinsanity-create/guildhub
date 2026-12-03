'use strict';
// Remediation r8 item 11 (P5 + K2): the "one character per player" cleanup (POST /api/admin/enforce-one-character) is a
// system-wide destructive repair - officers inspect it, administrators execute it. Moved here from onecharacter.test.js
// (passcode mode has no administrators): same seed shape and the same cascade assertions, run by an allowlisted
// administrator who is also an officer; a plain officer gets 403 first.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { startGuild } = require('./hf2-helpers');

const GUILD = '111111111111111111';
const ADMIN = '794000000000000001', OFF = '794000000000000002', ZED = '794000000000000003', OTHER = '794000000000000004';
const now = Date.now();
const user = (id, name) => ({ id, name, username: 'u' + id.slice(-2), role: 'member', inGuild: true, accepted: true, discordRoles: [], lastLogin: new Date().toISOString() });
const seed = () => ({
  nextId: 100,
  users: { [ADMIN]: user(ADMIN, 'Boss'), [OFF]: user(OFF, 'Plainofficer'), [ZED]: user(ZED, 'Zed'), [OTHER]: user(OTHER, 'Other') },
  members: [
    { id: 1, owner: ZED, name: 'Old Main', role: 'Tank', rank: 'Member', active: true, gearScore: 2000, level: 50, builds: [], questlogs: [], joinedAt: new Date(now - 10 * 864e5).toISOString() },
    { id: 2, owner: ZED, name: 'Alt Healer', role: 'Healer', rank: 'Member', active: true, gearScore: 1800, level: 45, builds: [], questlogs: [], joinedAt: new Date(now - 3 * 864e5).toISOString() },
    { id: 3, owner: OTHER, name: 'Solo Player', role: 'DPS', rank: 'Member', active: true, gearScore: 2100, level: 50, builds: [], questlogs: [], joinedAt: new Date(now - 5 * 864e5).toISOString() },
  ],
  events: [{
    id: 10, title: 'Old siege', type: 'Castle Siege', start: new Date(now - 864e5).toISOString(), createdBy: ADMIN,
    description: '', points: 5, mandatory: true, maxSignups: 0, signupCloseMinutes: 30, pinWindowMinutes: 15, reminders: true,
    rsvps: { 2: 'yes', 3: 'yes' }, attended: [2, 3], parties: [{ name: 'Front', members: [2, 3], leader: 2, builds: {} }],
    pin: null, pinEntries: {}, remindersSent: {}, reminderLog: [],
  }],
  points: [{ id: 20, memberId: 2, delta: 5, reason: 'Siege', at: new Date().toISOString(), by: 'Boss' }],
  duties: [{ id: 21, memberId: 2, text: 'Bring potions', status: 'open', at: new Date().toISOString() }],
  presets: [{ id: 30, name: 'Standard', description: '', parties: [{ name: 'Front', members: [2], leader: 2, builds: {} }], createdBy: 'Boss', at: new Date().toISOString() }],
  loot: [{ id: 40, memberId: 2, item: 'Ancient Sword', type: 'Item', amount: 0, date: new Date().toISOString().slice(0, 10), by: 'Boss', at: new Date().toISOString() }],
  settings: { applications: { enabled: true }, branding: {} },
});

test('r8 item 11 (P5): the administrator\'s cleanup removes the extra character everywhere it was referenced, exactly like a normal delete would', { timeout: 90000 }, async () => {
  const g = await startGuild({ seed: seed(), secret: '1c'.repeat(32), guild: GUILD, env: { DISCORD_ADMIN_USER_IDS: ADMIN, DISCORD_OFFICER_USER_IDS: `${ADMIN},${OFF}`, MEMBERSHIP_FIRST_DELAY_MS: '600000', SCHEDULER_INTERVAL_MS: '600000' } });
  try {
    const C = { admin: await g.login(ADMIN), off: await g.login(OFF), zed: await g.login(ZED) };
    const call = async (m, p, who) => { const r = await g.api(m, p, { cookie: C[who], body: m === 'GET' ? undefined : {} }); return { status: r.status, body: r.json }; };
    const state = async (who) => (await call('GET', '/api/state', who)).body;
    assert.equal((await call('POST', '/api/admin/enforce-one-character', 'zed')).status, 403);
    assert.equal((await call('POST', '/api/admin/enforce-one-character', 'off')).status, 403, 'P5: a plain officer cannot execute');
    assert.equal((await call('GET', '/api/admin/duplicate-characters', 'off')).body.length, 1, 'P5: officers inspect');
    const r = (await call('POST', '/api/admin/enforce-one-character', 'admin')).body;
    assert.deepEqual(r, { players: 1, removed: 1 });

    const st = await state('admin');
    assert.deepEqual(st.members.filter((m) => m.owner === ZED).map((m) => m.name), ['Old Main'], 'Alt Healer is gone, Old Main remains');
    assert.ok(st.members.some((m) => m.owner === OTHER && m.name === 'Solo Player'), "Other's character is untouched");
    const ev = st.events.find((e) => e.id === 10);
    assert.equal(ev.rsvps[2], undefined, 'the sign-up by the removed character is gone');
    assert.equal(ev.rsvps[3], 'yes', 'someone else\'s sign-up is untouched');
    assert.deepEqual(ev.attended, [3]);
    assert.deepEqual(ev.parties[0].members, [3], 'removed from the party (without breaking the party itself)');
    assert.equal(ev.parties[0].leader, null, 'was the party leader - the crown is cleared, not left dangling on a deleted character');
    assert.equal(st.points.some((p) => p.memberId === 2), false, 'the points entry for the removed character is gone');
    assert.equal(st.duties.some((d) => d.memberId === 2), false, 'their task is gone too');
    assert.equal(st.loot.some((l) => l.memberId === 2), false, 'and their loot entry');
    assert.deepEqual(st.presets[0].parties[0].members, [], 'removed from the saved preset as well');

    const again = (await call('POST', '/api/admin/enforce-one-character', 'admin')).body;
    assert.deepEqual(again, { players: 0, removed: 0 }, 'running it again is a safe no-op');
    assert.equal((await call('GET', '/api/admin/duplicate-characters', 'admin')).body.length, 0);
    const a = (await call('GET', '/api/admin/audit', 'admin')).body;
    assert.ok(a.entries.some((e) => e.action === 'member.cleanup' && /removed 1/.test(e.description)), 'written to the audit log');
  } finally { await g.close(); }
});
