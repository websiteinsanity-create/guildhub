'use strict';
// Integration S1 x S3 (ARCHITECTURE-FREEZE-R 3.1-3.3): the Ticket Center consults the live S1 modules.
// - retention.get('officerAttribution') set by an administrator (K3 bounds) drives the D16 attribution window;
// - maintenance.allows('personal-data-job') pauses the ticket retention job in Safe Mode;
// - an administrator who is not an officer gets isAdmin in /api/state and reaches Admin > Privacy & Recovery plus the administrator-only panels (r9 item 9).
// End-to-end coverage of the S3 late-bound wiring against S1's real modules (the package tests used S2 fallbacks or stubs).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { startGuild, poll } = require('./hf2-helpers');

const GUILD = '111111111111111111';
const LEAD = '730000000000000001', ADMONLY = '730000000000000002', MEM = '730000000000000003', GONE = '730000000000000009';
const user = (id, name) => ({ id, name, username: 'u' + id.slice(-2), role: 'member', inGuild: true, accepted: true, discordRoles: [], lastLogin: '2026-01-01T00:00:00.000Z' });
const seed = () => ({ nextId: 500, users: { [LEAD]: user(LEAD, 'Lead'), [ADMONLY]: user(ADMONLY, 'Ada'), [MEM]: user(MEM, 'Mem'), [GONE]: user(GONE, 'Gone') },
  members: [], events: [], points: [], settings: { branding: {} } });

test('integration: admin retention setting drives the ticket attribution window; Safe Mode pauses ticket jobs; non-officer admin sees Privacy & Recovery and the admin-only panels (r9)', { timeout: 120000 }, async () => {
  const g = await startGuild({ seed: seed(), secret: 'is'.repeat(32), guild: GUILD,
    env: { DISCORD_ADMIN_USER_IDS: `${LEAD},${ADMONLY}`, DISCORD_OFFICER_USER_IDS: LEAD, SCHEDULER_INTERVAL_MS: '100', MEMBERSHIP_FIRST_DELAY_MS: '600000' } });
  try {
    let lead = await g.login(LEAD);
    const ada = await g.login(ADMONLY);
    // retention -> tickets
    const before = await g.api('GET', '/api/tickets/privacy', { cookie: lead });
    assert.equal(before.status, 200, before.text);
    assert.equal(before.json.attributionDays, 14, 'K3 default');
    const put = await g.api('PUT', '/api/admin/retention', { cookie: lead, body: { values: { officerAttribution: 7 } } });
    assert.equal(put.status, 200, put.text);
    const after = await g.api('GET', '/api/tickets/privacy', { cookie: lead });
    assert.equal(after.json.attributionDays, 7, 'ticket module reads the live S1 retention setting');
    assert.equal((await g.api('PUT', '/api/admin/retention', { cookie: lead, body: { values: { officerAttribution: 31 } } })).status, 400, 'K3 maximum enforced');

    // non-officer admin: isAdmin true, not an officer, ticket review reachable, ordinary ticket list not
    const st = await g.api('GET', '/api/state', { cookie: ada });
    assert.equal(st.status, 200, st.text);
    assert.equal(st.json.user.isAdmin, true);
    assert.notEqual(st.json.user.role, 'officer');
    assert.equal((await g.api('GET', '/api/tickets/review', { cookie: ada })).status, 200, 'admin-only review reachable for a non-officer admin');
    assert.equal((await g.api('GET', '/api/tickets', { cookie: ada })).status, 403, 'admin is not an officer');
    const appSrc = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
    const featSrc = fs.readFileSync(path.join(__dirname, '..', 'public', 'features.js'), 'utf8');
    assert.match(appSrc, /if \(n\.officerOrAdmin\) return isOfficer\(\) \|\| S\.user\?\.isAdmin === true;/);
    // r9 item 9 (K2/P1/P4): the non-officer admin now also sees the administrator-only panels (Officers form, Backup) in
    // their categories, not Privacy & Recovery alone (was: /adminOnly ? ADMIN_CATEGORIES.filter(([key])=>key==='privacy')/).
    // Rendered behaviour: r9-admin-ui-visibility.test.js.
    assert.match(featSrc, /const ADMIN_ONLY_PANELS = new Set\(\[officersAdmin, adminBackup\]\);/);
    assert.match(featSrc, /adminOnly \? ADMIN_CATEGORIES\.map\(/);

    // Safe Mode -> ticket personal-data jobs paused
    assert.match((await g.api('GET', '/api/tickets/retention', { cookie: lead })).json.personalDataJobs, /^running/);
    const k = await g.api('POST', '/api/admin/kick', { cookie: lead, body: { basis: 'other', reviewed: true, ownerKey: GONE, reason: 'test' } });
    assert.equal(k.status, 200, k.text);
    assert.ok((await poll(async () => ({ ok: fs.existsSync(path.join(g.dir, 'security-ledger', 'privacy-state.json')) }))).ok);
    await g.stop();
    fs.rmSync(path.join(g.dir, 'security-ledger', 'privacy-state.json'));
    await g.start();
    lead = await g.login(LEAD);
    const r = await g.api('GET', '/api/tickets/retention', { cookie: lead });
    assert.equal(r.status, 200, r.text);
    assert.match(r.json.personalDataJobs, /paused/, 'ticket jobs consult maintenance.allows');
  } finally { await g.close(); }
});
