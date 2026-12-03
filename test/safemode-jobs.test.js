'use strict';
// S1 / Decision 19, GH-X04: Safe Mode pauses every background job (real server.js, real privacy store, fake Discord and
// fake Shotcaller), while verified administrators keep full access and officers/members get the 503 diagnostic.
// Reproduction: on the S2 baseline (s2-frozen) the reminder DM, automatic PIN, RSVP-fallback attendance, daily schedule
// post and voice-check persistence all run in Safe Mode; this file fails there.
// Synchronisation: completed scheduler passes are counted by maintenance.js (GET /api/admin/maintenance); without that
// route (baseline) the helper waits until a forbidden effect is observable instead (no fixed sleeps).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { startGuild, poll } = require('./hf2-helpers');

const GUILD = '111111111111111111';
const ADMIN = '710000000000000001', OFF = '710000000000000002', MEM = '710000000000000003', GONE = '710000000000000009';
const CHANNEL = '555000000000000001';
const user = (id, name) => ({ id, name, username: 'u' + id.slice(-2), role: 'member', inGuild: true, accepted: true, discordRoles: [], lastLogin: '2026-01-01T00:00:00.000Z' });
const seed = () => ({
  nextId: 500, users: { [ADMIN]: user(ADMIN, 'Lead'), [OFF]: user(OFF, 'Second'), [MEM]: user(MEM, 'Member'), [GONE]: user(GONE, 'Gone') },
  members: [{ id: 10, owner: MEM, name: 'Memchar', active: true, builds: [], rank: 'Member' }, { id: 11, owner: ADMIN, name: 'Leadchar', active: true, builds: [], rank: 'Member' }],
  events: [], points: [], settings: { applications: { enabled: true }, branding: {}, remindersEnabled: false },
});
const iso = (minutes) => new Date(Date.now() + minutes * 60000).toISOString();
const ev = (id, title, start, extra = {}) => ({ id, title, start, pinWindowMinutes: 60, signupCloseMinutes: 0, reminders: true, pinEnabled: false, pinOffsetMinutes: 0, rsvps: {}, attended: [], parties: [], remindersSent: {}, reminderLog: [], ...extra });
const readDb = (g) => JSON.parse(fs.readFileSync(path.join(g.dir, 'db.json'), 'utf8'));
const effects = (g, shotBefore) => {
  const d = readDb(g), e = (id) => d.events.find((x) => x.id === id) || {};
  return {
    dms: g.fake.state.dms.length, posts: g.fake.state.posts.filter((p) => p.channel === CHANNEL).length,
    pin: !!e(202).pin, fallback: !!e(203).autoAttended || (e(203).attended || []).length > 0,
    reminderMarked: Object.keys(e(201).remindersSent || {}).length > 0, voiceAttempt: !!(e(204).voiceTracking || {}).lastAttemptAt,
    shotCalls: g.shot.calls.length - shotBefore,
  };
};
const NONE = { dms: 0, posts: 0, pin: false, fallback: false, reminderMarked: false, voiceAttempt: false, shotCalls: 0 };
async function waitTicks(g, cookie, n, shotBefore) {
  const first = await g.api('GET', '/api/admin/maintenance', { cookie });
  if (first.status !== 200) {   // baseline without maintenance.js: wait for any forbidden effect (bounded)
    await poll(async () => ({ ok: JSON.stringify(effects(g, shotBefore)) !== JSON.stringify(NONE) }), { timeoutMs: 6000, everyMs: 100 });
    return null;
  }
  const t0 = first.json.scheduler.ticks;
  const r = await poll(async () => { const x = await g.api('GET', '/api/admin/maintenance', { cookie }); return { ok: x.json.scheduler.ticks >= t0 + n, x }; }, { timeoutMs: 15000, everyMs: 50 });
  assert.ok(r.ok, 'scheduler passes completed');
  return r.x.json;
}

test('GH-X04: Safe Mode pauses reminders, automatic PINs, RSVP-fallback attendance, daily schedule posts and voice-check persistence; admins keep full access', { timeout: 120000 }, async () => {
  const g = await startGuild({ seed: seed(), secret: 'sj'.repeat(32), guild: GUILD, env: { DISCORD_ADMIN_USER_IDS: ADMIN, DISCORD_OFFICER_USER_IDS: `${ADMIN},${OFF}`, SCHEDULER_INTERVAL_MS: '100', MEMBERSHIP_FIRST_DELAY_MS: '600000', VOICE_POLL_INTERVAL_MS: '50' } });
  try {
    const C = { admin: await g.login(ADMIN), off: await g.login(OFF), mem: await g.login(MEM) };
    assert.equal((await g.api('GET', '/api/state', { cookie: C.off })).status, 200);
    const k = await g.api('POST', '/api/admin/kick', { cookie: C.off, body: { basis: 'other', reviewed: true, ownerKey: GONE, reason: 'test' } });   // first anchored store generation
    assert.equal(k.status, 200, k.text);
    await poll(async () => ({ ok: fs.existsSync(path.join(g.dir, 'security-ledger', 'privacy-state.json')) }));
    // ---- jobs that would all be due at once, and the store in recovery (anchored state file gone)
    await g.stop();
    const f = path.join(g.dir, 'db.json'), d = JSON.parse(fs.readFileSync(f, 'utf8'));
    d.settings.remindersEnabled = true; d.settings.reminderMinutes = [60];
    d.settings.dailySchedulePost = { ...d.settings.dailySchedulePost, enabled: true, channelId: CHANNEL, channelName: 'schedule', postHour: 0, lastPostedDay: '', current: null };
    d.events.push(ev(201, 'Reminder due', iso(30)), ev(202, 'Pin due', iso(-5), { pinEnabled: true }), ev(203, 'Fallback due', iso(-180), { rsvps: { 10: 'yes' } }),
      ev(204, 'Voice running', iso(-2), { attendanceModeOverride: 'voice', attendanceTracked: true, voiceTracking: { active: true, runId: 'run-sj-1', checksDone: 0, startedAt: Date.now() - 60000, seen: {}, sessionSeen: [], channels: [] } }));
    fs.writeFileSync(f, JSON.stringify(d));
    fs.rmSync(path.join(g.dir, 'security-ledger', 'privacy-state.json'));
    g.fake.state.dms.length = 0;
    const shotBefore = g.shot.calls.length;
    await g.start();
    assert.match(g.logs.join(''), /SAFE MODE \(state-missing\)/);
    const st = await waitTicks(g, C.admin, 4, shotBefore);
    assert.deepEqual(effects(g, shotBefore), NONE, 'no background job ran in Safe Mode');
    assert.equal(st.safeMode, true);
    assert.equal(st.restrictedRecovery, true);
    assert.deepEqual(st.paused.sort(), ['attendance-write', 'backup', 'discord-notify', 'erasure-job', 'personal-data-job']);
    for (const k of ['discord-notify', 'attendance-write', 'personal-data-job']) assert.ok(st.scheduler.skipped[k] > 0, 'held back: ' + k);

    // ---- D19 access: verified admin everywhere (personal data, diagnostics, voice proxy); officers and members restricted
    const s = await g.api('GET', '/api/state', { cookie: C.admin });
    assert.equal(s.status, 200, s.text);
    assert.equal(s.json.user.isAdmin, true);
    assert.equal(s.json.maintenance.safeMode, true);
    assert.ok(s.json.members.some((m) => m.name === 'Memchar'), 'admin sees personal data');
    assert.equal((await g.api('GET', '/api/export', { cookie: C.admin })).status, 200, 'controlled recovery: backup export');
    assert.equal((await g.api('GET', '/api/shotcaller/status', { cookie: C.admin })).status, 200, 'Shotcaller proxy keeps working');
    for (const who of ['off', 'mem']) {
      const r = await g.api('GET', '/api/state', { cookie: C[who] });
      assert.equal(r.status, 503, who);
      assert.equal(r.json.safeMode, true);
      assert.equal((await g.api('GET', '/api/admin/maintenance', { cookie: C[who] })).status, 503, who);
    }
    // restricted recovery: no override
    const o = await g.api('POST', '/api/admin/maintenance/override', { cookie: C.admin, body: { reason: 'Raid tonight, need reminders', confirm: true } });
    assert.equal(o.status, 409, o.text);
    assert.match(o.json.error, /Restricted recovery/);
    // a manual correction by the admin still works (D19 controlled correction), automatic jobs stay paused
    const fix = await g.api('POST', '/api/events/203/attendance', { cookie: C.admin, body: { characterIds: [10] } });
    assert.ok([200, 404].includes(fix.status), fix.text);   // route shape differs between releases; the point is: not 503
    // ---- admin sign-in during Safe Mode (allowlist); non-admins are refused
    assert.ok(await g.login(ADMIN), 'allowlisted admin can sign in');
    assert.equal(await g.login(OFF, [], { expectCookie: false }), null, 'officer cannot');
    assert.equal(await g.login(MEM, [], { expectCookie: false }), null, 'member cannot');
    await waitTicks(g, C.admin, 2, shotBefore);
    assert.equal(effects(g, shotBefore).dms, 0);
  } finally { await g.close(); }
});
