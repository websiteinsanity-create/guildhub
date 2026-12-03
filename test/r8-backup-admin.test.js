'use strict';
// Remediation r8, item 2 (review finding 2; owner decision P4): full backup export, import and restoration are
// ADMINISTRATOR-only. A plain officer (env officer by ID) gets 403 for GET /api/export and POST /api/import, also while
// a backup reconciliation is pending, so restored personal data that is restricted to administrators (Decision 14,
// Q5) cannot leave through the full export. The administrator's export stays complete.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { startGuild, poll } = require('./hf2-helpers');
const { Q, O, fixtureDb } = require('./helpers/privacy-fixture');
const GUILD = '111111111111111111';
const R = '300000000000000021';
const seed = () => { const d = fixtureDb(); for (const k of ['gearScreens', 'gearFolder', 'series']) d[k] = [];
  for (const u of Object.values(d.users)) u.lastLogin = '2026-01-01T00:00:00.000Z';
  d.settings.coachUserIds = []; d.settings.allianceAccess.officerUserIds = []; d.guestCoaches = []; return d; };

test('r8 item 2: /api/export and /api/import are administrator-only; restricted restored data never reaches a plain officer', { timeout: 120000 }, async () => {
  const g = await startGuild({ seed: seed(), secret: 'r8'.repeat(32), guild: GUILD, env: { DISCORD_ADMIN_USER_IDS: O, DISCORD_OFFICER_USER_IDS: Q, MEMBERSHIP_FIRST_DELAY_MS: '600000', MEMBERSHIP_PAGE_DELAY_MS: '0' } });
  try {
    g.fake.state.memberList = true; g.fake.state.banList = true; g.fake.state.bans = { [GUILD]: [] };
    const admin = await g.login(O, ['9']);
    const officer = await g.login(Q, ['1']);
    assert.equal((await g.api('GET', '/api/state', { cookie: officer })).json.user.role, 'officer', 'precondition: Q is an officer (not an admin)');

    // ---- plain officer: no full export, no import (nothing changes)
    const ex0 = await g.api('GET', '/api/export', { cookie: officer });
    assert.equal(ex0.status, 403, 'officer export: ' + ex0.text.slice(0, 120));
    assert.equal(ex0.json.error, 'Administrator only.');
    const backup = (await g.api('GET', '/api/export', { cookie: admin })).json;
    assert.ok(backup && backup.users && backup.users[O], 'admin export works');
    // r10 (harness timing only, assertion unchanged): wait until the debounced save of the sign-ins above has reached disk,
    // so "refused import changed nothing" compares against the flushed state, not against a write still pending (flake
    // seen once under the parallel full suite).
    { let prev = '', same = 0; for (let i = 0; i < 60 && same < 3; i++) { await new Promise((r) => setTimeout(r, 250)); const cur = fs.readFileSync(path.join(g.dir, 'db.json'), 'utf8'); same = cur === prev ? same + 1 : 0; prev = cur; } }
    const dbBefore = fs.readFileSync(path.join(g.dir, 'db.json'), 'utf8');
    backup.users[R] = { id: R, name: 'Restored Rhea', role: 'member', inGuild: true, accepted: true, discordRoles: ['1'] };
    backup.members.push({ id: 942, owner: R, name: 'Rheachar', active: true, builds: [], questlogs: [] });
    backup.members.push({ id: 943, owner: R, name: 'Rheasecond', active: true, builds: [], questlogs: [] });
    const imp0 = await g.api('POST', '/api/import', { cookie: officer, body: backup });
    assert.equal(imp0.status, 403, 'officer import: ' + imp0.text.slice(0, 120));
    assert.equal(fs.readFileSync(path.join(g.dir, 'db.json'), 'utf8'), dbBefore, 'refused import changed nothing');

    // ---- administrator: import -> reconciliation pending; the restored, unverified account is restricted
    const imp = await g.api('POST', '/api/import', { cookie: admin, body: backup });
    assert.equal(imp.status, 200, imp.text);
    assert.equal(imp.json.reconciliation, true);
    const st = await poll(async () => { const r = await g.api('GET', '/api/admin/privacy/reconcile', { cookie: admin }); return { ok: r.json && r.json.discord === 'complete', r }; }, { timeoutMs: 15000, everyMs: 100 });
    assert.equal(st.r.json.pending, true, 'reconciliation pending');
    const ex1 = await g.api('GET', '/api/export', { cookie: officer });
    assert.equal(ex1.status, 403, 'officer export during reconciliation');
    assert.ok(!ex1.text.includes('Rheachar') && !ex1.text.includes('Restored Rhea'), 'no restricted restored data for the officer');
    const s = await g.api('GET', '/api/state', { cookie: officer });
    assert.equal(s.status, 200);
    assert.ok(!s.text.includes('Rheachar') && !s.text.includes('Restored Rhea'), 'state view of the officer hides restricted restored data');
    const dup = await g.api('GET', '/api/admin/duplicate-characters', { cookie: officer });
    assert.equal(dup.status, 200);
    assert.ok(!dup.text.includes('Rheachar') && !dup.text.includes('Restored Rhea'), 'inspection views hide restricted restored data from officers');
    assert.ok((await g.api('GET', '/api/admin/duplicate-characters', { cookie: admin })).text.includes('Restored Rhea'), 'administrators see it');
    // the administrator's backup stays complete (protected operator data, Decision 14: restricted to admins)
    const full = await g.api('GET', '/api/export', { cookie: admin });
    assert.equal(full.status, 200);
    assert.match(full.headers.get('content-disposition') || '', /guild-backup\.json/);
    assert.ok(full.text.includes('Rheachar'), 'admin export remains full');
  } finally { await g.close(); }
});
