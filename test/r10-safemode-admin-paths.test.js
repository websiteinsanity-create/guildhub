'use strict';
// Remediation r10, item 7 (owner clarification O8, 2026-11-28): Safe Mode keeps the "administrators only" model - no
// officer view, not even read-only. The Safe Mode allowed admin paths (GET /api/admin/privacy, /api/admin/security-ledger,
// /api/admin/diagnostics) are refused for officer and SupportAI sessions (503 diagnostic); only a live-verified
// administrator reads them. /api/config stays public, anonymous requests get the normal 401. Fictional IDs only.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { startGuild, poll } = require('./hf2-helpers');

const GUILD = '111111111111111111';
const ADMIN = '794000000000000001', OFF = '794000000000000002', SPARE = '794000000000000003';
const user = (id, name) => ({ id, name, username: 'u' + id.slice(-2), role: 'member', inGuild: true, accepted: true, discordRoles: [], lastLogin: '2026-01-01T00:00:00.000Z' });
const PATHS = ['/api/admin/privacy', '/api/admin/security-ledger', '/api/admin/diagnostics'];

test('r10 item 7 (O8): in Safe Mode the allowed admin paths are for verified administrators only', { timeout: 120000 }, async () => {
  const g = await startGuild({ seed: { nextId: 100, users: { [ADMIN]: user(ADMIN, 'Lead'), [OFF]: user(OFF, 'Offi'), [SPARE]: user(SPARE, 'Spare') }, members: [], events: [], points: [], settings: { applications: { enabled: true }, branding: {} } },
    secret: 'sm'.repeat(32), guild: GUILD, env: { DISCORD_ADMIN_USER_IDS: ADMIN, DISCORD_OFFICER_USER_IDS: `${ADMIN},${OFF}`, MEMBERSHIP_FIRST_DELAY_MS: '600000' } });
  try {
    const C = { admin: await g.login(ADMIN), off: await g.login(OFF) };
    const gen = await g.api('POST', '/api/admin/support-access/generate', { cookie: C.admin, body: {} });
    const sl = await fetch(g.base + '/api/support/login', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: g.base }, body: JSON.stringify({ username: 'SupportAI', code: gen.json.code }) });
    C.support = (sl.headers.get('set-cookie') || '').split(';')[0];
    for (const p of PATHS) assert.equal((await g.api('GET', p, { cookie: C.off })).status, 200, `precondition (normal mode): officer ${p}`);
    assert.equal((await g.api('GET', '/api/admin/diagnostics', { cookie: C.support })).status, 200, 'precondition: SupportAI diagnostics view');
    assert.equal((await g.api('POST', '/api/admin/kick', { cookie: C.off, body: { basis: 'other', reviewed: true, ownerKey: SPARE } })).status, 200);   // a store commit
    await poll(async () => ({ ok: fs.existsSync(path.join(g.dir, 'security-ledger', 'privacy-state.json')) }));
    // ---- Safe Mode: the anchored privacy state is gone
    await g.stop();
    fs.rmSync(path.join(g.dir, 'security-ledger', 'privacy-state.json'));
    await g.start();
    assert.match(g.logs.join(''), /SAFE MODE/);
    for (const p of PATHS) {
      const o = await g.api('GET', p, { cookie: C.off });
      assert.equal(o.status, 503, `officer ${p}: ${o.status}`);
      assert.equal(o.json.safeMode, true);
      assert.equal((await g.api('GET', p, { cookie: C.support })).status, 503, `SupportAI ${p}`);
      assert.equal((await g.api('GET', p)).status, 401, `anonymous ${p}: normal authentication`);
      assert.equal((await g.api('GET', p, { cookie: C.admin })).status, 200, `administrator ${p}`);
    }
    assert.equal((await g.api('GET', '/api/config')).status, 200, '/api/config stays public');
  } finally { await g.close(); }
});
