'use strict';
// Remediation r9 item 7 (owner clarification O5 of 2026-11-27): POST /api/admin/link-owner stays an officer action, but
// it must not bypass account locks, erasures, tombstones, bans or restore restrictions. It is refused (409) when the
// source or the target owner key is restricted or its state cannot be reliably determined; no data moves into or out
// of a restricted account. Fictional IDs only.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { startGuild, poll } = require('./hf2-helpers');

const GUILD = '111111111111111111';
const ADMIN = '795000000000000001', OFF = '795000000000000002', A = '795000000000000003', K = '795000000000000004', R = '795000000000000021';
const user = (id, name) => ({ id, name, username: 'u' + id.slice(-2), role: 'member', inGuild: true, accepted: true, discordRoles: [], lastLogin: '2026-01-01T00:00:00.000Z' });
const ch = (id, owner) => ({ id, owner, name: 'Char' + id, active: true, builds: [], rank: 'Member' });
const seed = () => ({
  nextId: 500, users: { [ADMIN]: user(ADMIN, 'Lead'), [OFF]: user(OFF, 'Offi'), [A]: user(A, 'Active Ann'), [K]: user(K, 'Kicked Kim') },
  members: [ch(31, 'OldName'), ch(32, 'OldNameTwo'), ch(33, A), ch(34, K), ch(35, 'OldNameThree')],
  events: [], points: [], settings: { applications: { enabled: true }, branding: {} },
});
const owners = (g) => Object.fromEntries(JSON.parse(fs.readFileSync(path.join(g.dir, 'db.json'), 'utf8')).members.map((m) => [m.id, m.owner]));

test('r9 item 7 (O5): link-owner refuses locked, restore-restricted or undeterminable source/target accounts', { timeout: 120000 }, async () => {
  const g = await startGuild({ seed: seed(), secret: 'lo'.repeat(32), guild: GUILD, env: { DISCORD_ADMIN_USER_IDS: ADMIN, DISCORD_OFFICER_USER_IDS: `${ADMIN},${OFF}`, MEMBERSHIP_FIRST_DELAY_MS: '600000' } });
  try {
    g.fake.state.memberList = true; g.fake.state.banList = true; g.fake.state.bans = { [GUILD]: [] };
    const C = { admin: await g.login(ADMIN), off: await g.login(OFF), a: await g.login(A), k: await g.login(K) };
    assert.equal((await g.api('POST', '/api/admin/kick', { cookie: C.off, body: { basis: 'other', reviewed: true, ownerKey: K, reason: 'test' } })).status, 200);
    // a restored, unverified account R (import -> reconciliation pending, db mark)
    const backup = (await g.api('GET', '/api/export', { cookie: C.admin })).json;
    backup.users[R] = { id: R, name: 'Restored Rae', role: 'member', inGuild: true, accepted: true, discordRoles: [] };
    assert.equal((await g.api('POST', '/api/import', { cookie: C.admin, body: backup })).status, 200);
    const link = (from, to) => g.api('POST', '/api/admin/link-owner', { cookie: C.off, body: { from, to } });

    const into = await link('OldNameTwo', K);
    assert.equal(into.status, 409, 'into a locked (kicked) account: ' + into.text);
    assert.equal((await link(K, A)).status, 409, 'out of a locked account');
    assert.equal((await link(A, K)).status, 409, 'from an active account into a locked one');
    assert.equal((await link('OldNameThree', R)).status, 409, 'into a restore-restricted account');
    assert.equal((await link(R, A)).status, 409, 'out of a restore-restricted account');
    const ok = await link('OldName', A);
    assert.equal(ok.status, 200, 'unrestricted correction still works for officers: ' + ok.text);
    assert.equal(ok.json.moved, 1);
    await poll(async () => ({ ok: owners(g)[31] === A }));
    const o = owners(g);
    assert.deepEqual([o[32], o[33], o[34], o[35]], ['OldNameTwo', A, K, 'OldNameThree'], 'no refused correction moved anything');
  } finally { await g.close(); }
});
