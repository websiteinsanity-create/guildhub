'use strict';
// Remediation r8, item 3 (review finding 3; Decision 20, Q3): the automatic "no PIN, RSVP fallback" attendance writer
// applies the same eligibility rules as the voice commit (S4 commitAttendance): the character exists, is active and is
// not a mercenary, privacy.eligibility(owner) === 'eligible' and privacy.accessState(owner) === 'active' at the write.
// If any candidate's eligibility is unknown the event is deferred (retried next tick): nothing is credited and the
// event is not marked autoAttended (no partial finalize).
//
// Scenario: event 41 (no PIN, finished) with "Going" from a LOCKED member (kicked; the stale character flag is set
// back to active while stopped), a registered MERCENARY and an eligible member. The privacy store is put into a
// readable recovery state (state-rollback) and the emergency override lets the attendance-write job run: every
// eligibility is 'unknown' -> deferred. With the healthy store restored the fallback finalizes for the eligible member only.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { startGuild, poll } = require('./hf2-helpers');

const GUILD = '111111111111111111';
const ADMIN = '730000000000000001', LOCKED = '730000000000000002', MERC = '730000000000000003', MEM = '730000000000000004', SPARE = '730000000000000005';
const user = (id, name, extra = {}) => ({ id, name, username: 'u' + id.slice(-2), role: 'member', inGuild: true, accepted: true, discordRoles: [], lastLogin: '2026-01-01T00:00:00.000Z', ...extra });
const seed = () => ({
  nextId: 500,
  users: { [ADMIN]: user(ADMIN, 'Lead'), [LOCKED]: user(LOCKED, 'Locky'), [MERC]: user(MERC, 'Mercy', { role: 'applicant', applicant: true, accepted: false, inGuild: false }), [MEM]: user(MEM, 'Memy'), [SPARE]: user(SPARE, 'Spare') },
  members: [
    { id: 10, owner: LOCKED, name: 'Lockchar', role: 'DPS', active: true, builds: [], rank: 'Member' },
    { id: 13, owner: MERC, name: 'Mercchar', role: 'DPS', active: true, mercenary: true, mercFor: 41, builds: [], rank: 'Member' },
    { id: 20, owner: MEM, name: 'Memchar', role: 'Tank', active: true, builds: [], rank: 'Member' },
  ],
  events: [{ id: 41, title: 'Raid', type: 'Archboss', start: new Date(Date.now() + 7 * 864e5).toISOString(), createdBy: ADMIN, rsvps: { 10: 'yes', 13: 'yes', 20: 'yes' }, attended: [], autoAttended: false,
    pinEnabled: false, points: 7, parties: [], pinEntries: {}, loaOverride: [], remindersSent: {}, reminderLog: [], reminders: false }],
  points: [], settings: { applications: { enabled: true }, branding: {}, pointsEnabled: true, remindersEnabled: false },
});
const stateFile = (g) => path.join(g.dir, 'security-ledger', 'privacy-state.json');
const readDb = (g) => JSON.parse(fs.readFileSync(path.join(g.dir, 'db.json'), 'utf8'));
async function ticks(g, cookie, n) {
  const t0 = (await g.api('GET', '/api/admin/maintenance', { cookie })).json.scheduler.ticks;
  const r = await poll(async () => { const x = await g.api('GET', '/api/admin/maintenance', { cookie }); return { ok: x.json.scheduler.ticks >= t0 + n, x }; }, { timeoutMs: 20000, everyMs: 50 });
  assert.ok(r.ok, 'scheduler passes completed');
}

test('r8 item 3: RSVP fallback credits only eligible members; locked and mercenary excluded; unknown eligibility defers without a partial finalize', { timeout: 150000 }, async () => {
  const g = await startGuild({ seed: seed(), secret: 'rs'.repeat(32), guild: GUILD, env: { DISCORD_ADMIN_USER_IDS: ADMIN, DISCORD_OFFICER_USER_IDS: ADMIN, SCHEDULER_INTERVAL_MS: '150', MEMBERSHIP_FIRST_DELAY_MS: '600000' } });
  try {
    let admin = await g.login(ADMIN);
    // LOCKED is kicked: one privacy-store commit (lock). Keep that generation, then a second commit (SPARE kicked).
    assert.equal((await g.api('POST', '/api/admin/kick', { cookie: admin, body: { basis: 'other', reviewed: true, ownerKey: LOCKED, reason: 'test' } })).status, 200);
    await poll(async () => ({ ok: fs.existsSync(stateFile(g)) && /"locks"/.test(fs.readFileSync(stateFile(g), 'utf8')) }));
    const older = fs.readFileSync(stateFile(g));
    assert.equal((await g.api('POST', '/api/admin/kick', { cookie: admin, body: { basis: 'other', reviewed: true, ownerKey: SPARE, reason: 'test' } })).status, 200);
    await poll(async () => ({ ok: !fs.readFileSync(stateFile(g)).equals(older) }));
    await g.stop();
    const newer = fs.readFileSync(stateFile(g));
    // ---- readable recovery (stale generation); the event is now finished; the locked member's character flag is stale-active
    fs.writeFileSync(stateFile(g), older); fs.chmodSync(stateFile(g), 0o600);
    const f = path.join(g.dir, 'db.json'), d = JSON.parse(fs.readFileSync(f, 'utf8'));
    const ev = d.events.find((e) => e.id === 41); ev.start = new Date(Date.now() - 3 * 3600e3).toISOString();
    d.members.find((m) => m.id === 10).active = true;
    fs.writeFileSync(f, JSON.stringify(d));
    await g.start();
    assert.match(g.logs.join(''), /SAFE MODE \(state-rollback\)/);
    admin = await g.login(ADMIN);
    const ov = await g.api('POST', '/api/admin/maintenance/override', { cookie: admin, body: { reason: 'Attendance fallback test run', confirm: true } });
    assert.equal(ov.status, 200, ov.text);
    await ticks(g, admin, 4);
    const deferred = (await g.api('GET', '/api/export', { cookie: admin })).json.events.find((e) => e.id === 41);
    assert.deepEqual(deferred.attended, [], 'eligibility unknown: nothing credited (no partial finalize)');
    assert.equal(!!deferred.autoAttended, false, 'eligibility unknown: the event stays open for the next tick');

    // ---- healthy store again: the fallback finalizes, for the eligible member only
    await g.stop();
    fs.writeFileSync(stateFile(g), newer); fs.chmodSync(stateFile(g), 0o600);
    await g.start();
    admin = await g.login(ADMIN);
    const r = await poll(async () => { const e = readDb(g).events.find((x) => x.id === 41); return { ok: e && e.autoAttended === true, e }; }, { timeoutMs: 20000, everyMs: 100 });
    assert.ok(r.ok, 'finalized once eligibility is known');
    assert.deepEqual(r.e.attended, [20], 'only the eligible member is credited (locked and mercenary excluded)');
    const pts = readDb(g).points.filter((p) => p.eventId === 41).map((p) => p.memberId);
    assert.deepEqual(pts, [20], 'no attendance points for the locked member or the mercenary');
  } finally { await g.close(); }
});
