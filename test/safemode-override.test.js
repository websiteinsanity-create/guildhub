'use strict';
// S1 / Decision 19 emergency override (INS-032, first release only) end to end, plus owner clarification Q5(a):
// the override resumes background jobs but never lifts restored-account (reconciliation-pending) restrictions, and is
// process-local (gone after a restart).
// r8 item 8 adaptations: (O1, owner 2026-11-27) the override now also reopens normal app access for signed-in officers and
// members - asserted 200 during the override and 503 again after the restart (was: 503 during the override). (8a) the
// reminder job is gated per recipient on accessState 'active'; in this readable recovery state the store cannot be read,
// so every accessState is 'unknown' and nobody is messaged - the job's resumption is asserted through its reminder log
// entry (was: a DM to MEM). Everything else is unchanged.
// r9 adaptations (owner clarification O4, remediation r9 item 1): the override is refused (409) while the in-app import
// reconciliation is pending (new assertion); the rest runs in the same Safe Mode after the reconciliation mark was removed
// from db.json (fixture: reconciliation completed; R's characters stay hidden). O4: officer/member eligibility cannot be
// reliably determined while the store is unreadable, so they get 503 during the override (r8: 200).
// Readable recovery state: the anchored privacy-state.json is replaced by an older generation ('state-rollback').
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { startGuild, poll } = require('./hf2-helpers');

const GUILD = '111111111111111111';
const ADMIN = '720000000000000001', OFF = '720000000000000002', MEM = '720000000000000003', GONE = '720000000000000009', R = '720000000000000021';
const user = (id, name) => ({ id, name, username: 'u' + id.slice(-2), role: 'member', inGuild: true, accepted: true, discordRoles: [], lastLogin: '2026-01-01T00:00:00.000Z' });
const seed = () => ({
  nextId: 500, users: { [ADMIN]: user(ADMIN, 'Lead'), [OFF]: user(OFF, 'Second'), [MEM]: user(MEM, 'Member'), [GONE]: user(GONE, 'Gone') },
  members: [{ id: 10, owner: MEM, name: 'Memchar', active: true, builds: [], rank: 'Member' }],
  events: [], points: [], settings: { applications: { enabled: true }, branding: {}, remindersEnabled: false },
});
const readDb = (g) => JSON.parse(fs.readFileSync(path.join(g.dir, 'db.json'), 'utf8'));
const stateFile = (g) => path.join(g.dir, 'security-ledger', 'privacy-state.json');
async function waitTicks(g, cookie, n) {
  const t0 = (await g.api('GET', '/api/admin/maintenance', { cookie })).json.scheduler.ticks;
  const r = await poll(async () => { const x = await g.api('GET', '/api/admin/maintenance', { cookie }); return { ok: x.json.scheduler.ticks >= t0 + n, x }; }, { timeoutMs: 15000, everyMs: 50 });
  assert.ok(r.ok, 'scheduler passes completed');
  return r.x.json;
}

test('override: admin + confirmation + reason, audited, resumes jobs; restored-account restrictions stay (Q5a); officers/members regain access (O1); reset on restart', { timeout: 150000 }, async () => {
  const g = await startGuild({ seed: seed(), secret: 'so'.repeat(32), guild: GUILD, env: { DISCORD_ADMIN_USER_IDS: ADMIN, DISCORD_OFFICER_USER_IDS: `${ADMIN},${OFF}`, SCHEDULER_INTERVAL_MS: '100', MEMBERSHIP_FIRST_DELAY_MS: '600000', MEMBERSHIP_PAGE_DELAY_MS: '0' } });
  try {
    g.fake.state.memberList = true; g.fake.state.banList = true; g.fake.state.bans = { [GUILD]: [] };
    const C = { admin: await g.login(ADMIN), off: await g.login(OFF), mem: await g.login(MEM) };
    assert.equal((await g.api('POST', '/api/admin/kick', { cookie: C.off, body: { basis: 'other', reviewed: true, ownerKey: GONE, reason: 'test' } })).status, 200);
    await poll(async () => ({ ok: fs.existsSync(stateFile(g)) }));
    const older = fs.readFileSync(stateFile(g));                                   // an older anchored generation

    // ---- restore with an unknown account R: reconciliation pending, R restricted (characters hidden)
    const backup = (await g.api('GET', '/api/export', { cookie: C.admin })).json;
    backup.users[R] = { id: R, name: 'Restored Rhea', role: 'member', inGuild: true, accepted: true, discordRoles: [] };
    backup.members.push({ id: 942, owner: R, name: 'Rheachar', active: true, builds: [], questlogs: [] });
    const imp = await g.api('POST', '/api/import', { cookie: C.admin, body: backup });
    assert.equal(imp.status, 200, imp.text);
    assert.equal(imp.json.reconciliation, true);
    const rChar = () => readDb(g).members.find((m) => m.id === 942);
    await poll(async () => ({ ok: rChar() && rChar().active === false }));
    assert.equal(rChar().active, false, 'restored data restricted');

    // ---- the store goes into a READABLE recovery state (stale generation) with a reminder due
    await g.stop();
    fs.writeFileSync(stateFile(g), older); fs.chmodSync(stateFile(g), 0o600);
    const f = path.join(g.dir, 'db.json'), d = JSON.parse(fs.readFileSync(f, 'utf8'));
    d.settings.remindersEnabled = true; d.settings.reminderMinutes = [60];
    d.events.push({ id: 801, title: 'Reminder due', start: new Date(Date.now() + 30 * 60000).toISOString(), pinWindowMinutes: 60, signupCloseMinutes: 0, reminders: true, pinEnabled: false, pinOffsetMinutes: 0, rsvps: {}, attended: [], parties: [], remindersSent: {}, reminderLog: [] });
    fs.writeFileSync(f, JSON.stringify(d));
    g.fake.state.dms.length = 0;
    await g.start();
    assert.match(g.logs.join(''), /SAFE MODE \(state-rollback\)/);
    { const blocked = await g.api('POST', '/api/admin/maintenance/override', { cookie: C.admin, body: { reason: 'Raid tonight, reminders needed', confirm: true } });
      assert.equal(blocked.status, 409, 'r9: no override while the import reconciliation is pending: ' + blocked.text); }
    await g.stop();
    { const d2 = JSON.parse(fs.readFileSync(f, 'utf8')); delete d2.restoreReconcile; fs.writeFileSync(f, JSON.stringify(d2)); }
    await g.start();
    assert.match(g.logs.join(''), /SAFE MODE \(state-rollback\)/);
    let st = await waitTicks(g, C.admin, 3);
    assert.equal(st.safeMode, true);
    assert.equal(st.restrictedRecovery, false, 'readable state: the override is available');
    assert.equal(st.override, null);
    assert.equal(g.fake.state.dms.length, 0, 'paused before the override');

    // ---- activation rules
    assert.equal((await g.api('POST', '/api/admin/maintenance/override', { cookie: C.off, body: { reason: 'I am an officer, not an admin', confirm: true } })).status, 503, 'officer: Safe Mode gate');
    assert.equal((await g.api('POST', '/api/admin/maintenance/override', { cookie: C.admin, body: { reason: 'Raid tonight, reminders needed' } })).status, 400, 'confirmation required');
    assert.equal((await g.api('POST', '/api/admin/maintenance/override', { cookie: C.admin, body: { reason: 'short', confirm: true } })).status, 400, 'reason required');
    assert.equal((await g.api('POST', '/api/admin/maintenance/override', { cookie: C.admin, body: { reason: 'Raid tonight, reminders needed', confirm: true }, headers: { Origin: 'https://evil.example' } })).status, 403, 'CSRF still enforced');
    const ok = await g.api('POST', '/api/admin/maintenance/override', { cookie: C.admin, body: { reason: 'Raid tonight, reminders needed', confirm: true } });
    assert.equal(ok.status, 200, ok.text);
    assert.equal(ok.json.override.active, true);
    assert.equal(ok.json.overrideEffective, true);
    assert.equal(ok.json.logged, true);
    const log = fs.readFileSync(path.join(g.dir, 'maintenance-override.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.deepEqual([log.length, log[0].action, log[0].adminKey, log[0].code, log[0].reason], [1, 'activate', ADMIN, 'state-rollback', 'Raid tonight, reminders needed']);
    const s = await g.api('GET', '/api/state', { cookie: C.admin });
    assert.equal(s.json.maintenance.override.active, true, 'persistent warning data for the banner');

    // ---- jobs resume (r8 8a: per-recipient accessState gate - 'unknown' while the store is unreadable - so nobody is DMed)
    const r = await poll(async () => ({ ok: (readDb(g).events.find((e) => e.id === 801)?.reminderLog || []).length > 0 }), { timeoutMs: 15000, everyMs: 50 });
    assert.ok(r.ok, 'the reminder job resumed under the override');
    await waitTicks(g, C.admin, 2);
    const dmTo = new Set(g.fake.state.dms.map((x) => x.to));
    assert.ok(!dmTo.has(MEM), 'r8 8a: no reminder to a member whose accessState cannot be established (unknown)');
    // ---- Q5(a): the restored, unverified account stays restricted while the override is active
    assert.ok(!dmTo.has(R), 'no reminder to the restricted restored account');
    assert.equal(rChar().active, false, 'restored characters stay hidden');
    assert.equal(await g.login(R, [], { expectCookie: false }), null, 'restored account cannot sign in');
    const rToken = g.legacy(R, 'Restored Rhea', 'member', { sid: 'old', iat: Date.now() - 1000 });
    assert.notEqual((await g.api('GET', '/api/state', { cookie: rToken })).status, 200, 'restored account session gets nothing');
    // ---- O1 as made precise by O4 (r9): officer/member eligibility cannot be reliably determined while the store is
    // unreadable - they keep the Safe Mode diagnostic during the override (r8: 200)
    assert.equal((await g.api('GET', '/api/state', { cookie: C.off })).status, 503);
    assert.equal((await g.api('GET', '/api/state', { cookie: C.mem })).status, 503);
    assert.ok(readDb(g).auditLog.some((e) => e.action === 'maintenance.override.activate' && e.byKey === ADMIN), 'audit log entry');

    // ---- process-local: a restart ends it
    await g.restart();
    st = await waitTicks(g, C.admin, 1);
    assert.equal(st.override, null, 'override reset on restart');
    assert.equal(st.paused.length, 5);
    assert.equal((await g.api('GET', '/api/state', { cookie: C.off })).status, 503, 'O1 access ends with the override');
    assert.equal((await g.api('GET', '/api/state', { cookie: C.mem })).status, 503);
  } finally { await g.close(); }
});
