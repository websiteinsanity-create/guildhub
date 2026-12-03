'use strict';
// Remediation r8, item 8 (review; Decision 19, Q5, owner clarification O1 of 2026-11-27).
//  a) The emergency override is refused (409) while an application-data restore was detected and its reconciliation is
//     pending / the startup scrub was skipped (Safe Mode at boot). Reminders and the RSVP fallback are additionally
//     gated per recipient on privacy.accessState(owner) === 'active'.
//  b) O1: an active override also reopens normal app access for officers and members (verified existing sessions, normal
//     authorization). Unchanged: restricted restored data stays hidden/blocked (Q5), locks/bans/erasures stay, no
//     authentication bypass (sign-in in Safe Mode stays administrator-only), verified admin + reason + confirmation +
//     audit + persistent warning, process-local, never automatic. Access ends with the override.
// r9 adaptations (owner clarification O4 of 2026-11-27, remediation r9 item 1):
//  - the override is now refused (409) while the in-app import reconciliation is pending (new assertion). The rest of the
//    test runs in the same Safe Mode after the reconciliation mark was removed from db.json (fixture: reconciliation done);
//  - O4: officer/member sessions cannot be reliably determined while the privacy store is unreadable, so they keep the
//    503 diagnostic during the override (was: 200). The "no reason / admin key for non-admins" check now applies to the
//    503 body they get. Everything else is unchanged.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { startGuild, poll } = require('./hf2-helpers');

const GUILD = '111111111111111111';
const ADMIN = '790000000000000001', OFF = '790000000000000002', MEM = '790000000000000003', SPARE = '790000000000000004', R = '790000000000000021';
const user = (id, name) => ({ id, name, username: 'u' + id.slice(-2), role: 'member', inGuild: true, accepted: true, discordRoles: [], lastLogin: '2026-01-01T00:00:00.000Z' });
const seed = () => ({
  nextId: 500, users: { [ADMIN]: user(ADMIN, 'Lead'), [OFF]: user(OFF, 'Second'), [MEM]: user(MEM, 'Member'), [SPARE]: user(SPARE, 'Spare') },
  members: [{ id: 10, owner: MEM, name: 'Memchar', active: true, builds: [], rank: 'Member' }],
  events: [], points: [], settings: { applications: { enabled: true }, branding: {}, remindersEnabled: false },
});
const readDb = (g) => JSON.parse(fs.readFileSync(path.join(g.dir, 'db.json'), 'utf8'));
const stateFile = (g) => path.join(g.dir, 'security-ledger', 'privacy-state.json');
async function waitTicks(g, cookie, n) {
  const t0 = (await g.api('GET', '/api/admin/maintenance', { cookie })).json.scheduler.ticks;
  const r = await poll(async () => { const x = await g.api('GET', '/api/admin/maintenance', { cookie }); return { ok: x.json.scheduler.ticks >= t0 + n, x }; }, { timeoutMs: 15000, everyMs: 50 });
  assert.ok(r.ok, 'scheduler passes completed');
}
const OVERRIDE = { reason: 'Raid tonight, the guild needs the app', confirm: true };

test('r8 item 8: O1 override reopens officer/member access (not restricted restored data, not sign-in); per-recipient gate; refused after a detected restore', { timeout: 180000 }, async () => {
  const g = await startGuild({ seed: seed(), secret: 'o1'.repeat(32), guild: GUILD, env: { DISCORD_ADMIN_USER_IDS: ADMIN, DISCORD_OFFICER_USER_IDS: `${ADMIN},${OFF}`, SCHEDULER_INTERVAL_MS: '100', MEMBERSHIP_FIRST_DELAY_MS: '600000', MEMBERSHIP_PAGE_DELAY_MS: '0' } });
  try {
    g.fake.state.memberList = true; g.fake.state.banList = true; g.fake.state.bans = { [GUILD]: [] };
    const C = { admin: await g.login(ADMIN), off: await g.login(OFF), mem: await g.login(MEM) };
    const dbAtStart = fs.readFileSync(path.join(g.dir, 'db.json'));
    const bindingAtStart = fs.readFileSync(path.join(g.dir, 'security-ledger-binding.json'));
    assert.equal((await g.api('POST', '/api/admin/kick', { cookie: C.off, body: { basis: 'other', reviewed: true, ownerKey: SPARE } })).status, 200);   // a store commit
    await poll(async () => ({ ok: fs.existsSync(stateFile(g)) }));
    const older = fs.readFileSync(stateFile(g));
    // ---- import with an unknown restored account R: reconciliation pending, R's characters hidden (restricted)
    const backup = (await g.api('GET', '/api/export', { cookie: C.admin })).json;
    backup.users[R] = { id: R, name: 'Restored Rhea', role: 'member', inGuild: true, accepted: true, discordRoles: [] };
    backup.members.push({ id: 942, owner: R, name: 'Rheachar', active: true, builds: [], questlogs: [] });
    assert.equal((await g.api('POST', '/api/import', { cookie: C.admin, body: backup })).status, 200);
    await poll(async () => ({ ok: readDb(g).members.find((m) => m.id === 942)?.active === false }));

    // ---- readable recovery (stale generation, no DATA_DIR restore) with a reminder due for MEM
    await g.stop();
    fs.writeFileSync(stateFile(g), older); fs.chmodSync(stateFile(g), 0o600);
    const f = path.join(g.dir, 'db.json'), d = JSON.parse(fs.readFileSync(f, 'utf8'));
    d.settings.remindersEnabled = true; d.settings.reminderMinutes = [60];
    d.events.push({ id: 801, title: 'Reminder due', start: new Date(Date.now() + 30 * 60000).toISOString(), pinWindowMinutes: 60, signupCloseMinutes: 0, reminders: true, pinEnabled: false, pinOffsetMinutes: 0, rsvps: {}, attended: [], parties: [], remindersSent: {}, reminderLog: [] });
    fs.writeFileSync(f, JSON.stringify(d));
    g.fake.state.dms.length = 0;
    await g.start();
    assert.match(g.logs.join(''), /SAFE MODE \(state-rollback\)/);
    // r9 item 1: no override while the import reconciliation is pending (db-level mark; the store cannot be read)
    { const blocked = await g.api('POST', '/api/admin/maintenance/override', { cookie: C.admin, body: OVERRIDE });
      assert.equal(blocked.status, 409, blocked.text); assert.match(blocked.json.error, /reconcil/i); }
    await g.stop();
    { const d2 = JSON.parse(fs.readFileSync(f, 'utf8')); delete d2.restoreReconcile; fs.writeFileSync(f, JSON.stringify(d2)); }
    await g.start();
    assert.match(g.logs.join(''), /SAFE MODE \(state-rollback\)/);
    assert.equal((await g.api('GET', '/api/state', { cookie: C.off })).status, 503, 'officer restricted before the override');
    assert.equal((await g.api('GET', '/api/state', { cookie: C.mem })).status, 503, 'member restricted before the override');

    // ---- O1: the override reopens normal app access for officers and members
    const ov = await g.api('POST', '/api/admin/maintenance/override', { cookie: C.admin, body: OVERRIDE });
    assert.equal(ov.status, 200, ov.text);
    const so = await g.api('GET', '/api/state', { cookie: C.off });
    assert.equal(so.status, 503, 'O4 (r9): officer eligibility cannot be reliably determined while the store is unreadable');
    assert.ok(!so.text.includes(OVERRIDE.reason) && !so.text.includes(ADMIN), 'no reason or admin key for non-admins');
    const sa = await g.api('GET', '/api/state', { cookie: C.admin });
    assert.ok(sa.json.maintenance && sa.json.maintenance.override && sa.json.maintenance.override.active === true, 'persistent warning data for the administrator');
    // r10 item 8: the Q5 check ran on the officer's 503 body (which contains no state at all) and proved nothing. It now
    // checks the one roster that is served during the override - the administrator's: R's restored characters are not in
    // it (the existing design: restricted restored data is hidden from every roster, administrators included, and only
    // reviewed in Backup Reconciliation), while the data still exists, restricted (inactive + privacy-locked), not deleted.
    assert.equal(sa.status, 200);
    assert.ok(Array.isArray(sa.json.members) && sa.json.members.some((m) => m.id === 10), 'the admin roster is served during the override');
    assert.ok(!sa.text.includes('Rheachar') && !sa.text.includes('Restored Rhea') && !sa.text.includes(R), 'restricted restored data stays hidden (Q5), also from the admin roster');
    const rc = readDb(g).members.find((m) => m.id === 942);
    assert.ok(rc && rc.active === false && rc.privacyLocked === true, 'R\'s character is kept as restricted (inactive, privacy-locked), not deleted');
    assert.equal((await g.api('GET', '/api/state', { cookie: C.mem })).status, 503, 'O4 (r9): member eligibility not determinable');
    assert.equal((await g.api('GET', '/api/admin/retention', { cookie: C.off })).status, 503, 'admin-only routes stay admin-only (r9: refused at the Safe Mode gate, was 403 at the route)');
    assert.equal((await g.api('GET', '/api/state', { cookie: g.legacy(R, 'Restored Rhea', 'member', { sid: 'old', iat: Date.now() - 1000 }) })).status, 401, 'restricted restored account blocked during the override');
    assert.equal(await g.login(R, [], { expectCookie: false }), null, 'restored account cannot sign in');
    assert.equal(await g.login(OFF, [], { expectCookie: false }), null, 'no authentication bypass: Safe Mode sign-in stays administrator-only');
    assert.equal((await g.api('GET', '/api/state')).status, 401, 'anonymous: normal authentication');
    // ---- per-recipient gate: the reminder job runs, but nobody whose access state cannot be established is messaged
    await waitTicks(g, C.admin, 4);
    const ev = readDb(g).events.find((e) => e.id === 801);
    assert.ok(ev.reminderLog.length >= 1, 'the reminder job ran under the override');
    assert.equal(ev.reminderLog[0].sent, 0);
    assert.ok(!g.fake.state.dms.some((x) => x.to === MEM || x.to === R), 'no reminder to a recipient whose accessState is not active');

    // ---- the override ends: access ends
    assert.equal((await g.api('POST', '/api/admin/maintenance/override/end', { cookie: C.admin, body: {} })).status, 200);
    assert.equal((await g.api('GET', '/api/state', { cookie: C.off })).status, 503, 'officer access ends with the override');
    assert.equal((await g.api('GET', '/api/state', { cookie: C.mem })).status, 503);

    // ---- a detected application-data restore in Safe Mode (startup scrub skipped): the override is refused
    await g.stop();
    fs.writeFileSync(path.join(g.dir, 'db.json'), dbAtStart);
    fs.writeFileSync(path.join(g.dir, 'security-ledger-binding.json'), bindingAtStart);
    await g.start();
    assert.match(g.logs.join(''), /SAFE MODE \(state-rollback\)/);
    const refused = await g.api('POST', '/api/admin/maintenance/override', { cookie: C.admin, body: OVERRIDE });
    assert.equal(refused.status, 409, refused.text);
    assert.match(refused.json.error, /restore/i);
    assert.equal(refused.json.error.length > 40, true, 'a clear message');
    const m = (await g.api('GET', '/api/admin/maintenance', { cookie: C.admin })).json;
    assert.equal(m.override, null, 'not activated');
    assert.equal(m.overrideBlocked && typeof m.overrideBlocked.code, 'string', 'the block is visible to the administrator');
    assert.equal((await g.api('GET', '/api/state', { cookie: C.off })).status, 503);
  } finally { await g.close(); }
});
