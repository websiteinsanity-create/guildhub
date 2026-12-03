'use strict';
// Remediation r9 item 3 (Decisions 11/19, r8 item 8a): attendance-PIN DMs had no per-recipient privacy gate - a locked
// (kicked) account was still messaged as party leader, as leadership rank and as stored officer. pinRecipients now adds
// only accounts whose accessState is 'active' (party leaders: active character AND active owner), like
// reminderRecipients; and every other DM path (warnings, decisions, VOD notices, party pictures, ...) goes through the
// same server-side gate (discord.sendDM wrapper in server.js). Fictional IDs only.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { startGuild, poll } = require('./hf2-helpers');

const GUILD = '111111111111111111';
const OFF = '792000000000000002', K = '792000000000000005', L = '792000000000000006';
const user = (id, name, extra = {}) => ({ id, name, username: 'u' + id.slice(-2), role: 'member', inGuild: true, accepted: true, discordRoles: [], lastLogin: '2026-01-01T00:00:00.000Z', ...extra });
const seed = () => ({
  nextId: 500, users: { [OFF]: user(OFF, 'Offi'), [K]: user(K, 'Kicked Kai'), [L]: user(L, 'Leader Lu') },
  members: [{ id: 21, owner: K, name: 'Kaichar', active: true, builds: [], rank: 'Officer' }, { id: 22, owner: L, name: 'Luchar', active: true, builds: [], rank: 'Member' }],
  events: [{ id: 301, title: 'Siege', start: new Date(Date.now() + 3600e3).toISOString(), pinWindowMinutes: 60, signupCloseMinutes: 0, reminders: false, pinEnabled: false, pinOffsetMinutes: 0, rsvps: {}, attended: [], parties: [{ name: 'P1', members: [21], leader: 21 }, { name: 'P2', members: [22], leader: 22 }], remindersSent: {}, reminderLog: [] }],
  changes: [{ id: 401, kind: 'profile', ownerKey: K, ownerName: 'Kicked Kai', changes: { timezone: { from: '', to: 'UTC' } }, status: 'pending', at: '2026-01-01T00:00:00.000Z' }, { id: 402, kind: 'profile', ownerKey: L, ownerName: 'Leader Lu', changes: { timezone: { from: '', to: 'UTC' } }, status: 'pending', at: '2026-01-01T00:00:00.000Z' }],
  points: [], settings: { applications: { enabled: true }, branding: {}, remindersEnabled: false },
});

test('r9 item 3: PIN DMs and other notifications reach only accounts whose privacy accessState is active', { timeout: 120000 }, async () => {
  const g = await startGuild({ seed: seed(), secret: 'dm'.repeat(32), guild: GUILD, env: { DISCORD_OFFICER_USER_IDS: OFF, MEMBERSHIP_FIRST_DELAY_MS: '600000' } });
  try {
    const C = { off: await g.login(OFF), k: await g.login(K), l: await g.login(L) };
    assert.equal((await g.api('POST', '/api/admin/kick', { cookie: C.off, body: { basis: 'other', reviewed: true, ownerKey: K, reason: 'test' } })).status, 200);
    // stale data after the lock: K's character flagged active again and K stored as officer (the gate must not rely on them)
    await g.stop();
    { const f = path.join(g.dir, 'db.json'), d = JSON.parse(fs.readFileSync(f, 'utf8'));
      d.members.find((m) => m.id === 21).active = true; delete d.members.find((m) => m.id === 21).privacyLocked; d.users[K].role = 'officer';
      fs.writeFileSync(f, JSON.stringify(d)); }
    await g.start();
    g.fake.state.dms.length = 0;
    const r = await g.api('POST', '/api/events/301/pin/send', { cookie: C.off, body: {} });
    assert.equal(r.status, 200, r.text);
    await poll(async () => ({ ok: g.fake.state.dms.length >= 2 }));
    const to = new Set(g.fake.state.dms.map((x) => x.to)); 
    assert.ok(to.has(OFF) && to.has(L), 'officer and eligible party leader get the PIN');
    assert.ok(!to.has(K), 'locked account gets no PIN (party leader, leadership rank, stored officer)');
    assert.ok(!(r.json.pin.sent || []).some((x) => x.id === K), 'not even listed as a recipient');
    // another notification path (server-features notify): a change-request decision DM
    g.fake.state.dms.length = 0;
    assert.equal((await g.api('POST', '/api/changes/401/decide', { cookie: C.off, body: { decision: 'reject' } })).status, 200);
    assert.equal((await g.api('POST', '/api/changes/402/decide', { cookie: C.off, body: { decision: 'reject' } })).status, 200);
    await poll(async () => ({ ok: g.fake.state.dms.some((x) => x.to === L) }));
    await new Promise((res) => setTimeout(res, 300));
    assert.ok(!g.fake.state.dms.some((x) => x.to === K), 'no decision DM to the locked account');
  } finally { await g.close(); }
});
