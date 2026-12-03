'use strict';
// C08 – Joint Attendance finalization with Discord sign-in and the REAL privacy lifecycle/store (Decision 20, Q3,
// Decision 19 Safe Mode), acceptance gate A08 "exclusions" and "retries/resume".
//
// REAL code: Shotcaller src/api.js + src/attendance-snapshot.js (preview producer installed only in this harness,
// capability advertisement = test shim; see sc-world.js) and GuildHub server.js (Discord mode, real privacy store,
// real maintenance/Safe Mode, real import reconciliation) with the S4 consumer enabled only through
// GUILDHUB_ATTENDANCE_SNAPSHOT=1 in this child process. Discord itself is the existing fake (test/fake-discord.js).
// Fictional IDs only. Not part of `npm test`; run with `npm run test:joint`.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { world, SKIP, GUILD, until: untilRaw, sleep } = require('./sc-world');
// Every wait must reach its condition; a timeout fails with the condition text instead of a later TypeError.
const until = async (fn, opts) => { const v = await untilRaw(fn, opts); assert.ok(v, 'timed out waiting for: ' + String(fn).replace(/\s+/g, ' ').slice(0, 200)); return v; };
const { startGuild, poll } = require('../hf2-helpers');

const KEY = 'c08-d20-shotcaller-key';
const id = (n) => '7300000000000000' + String(n).padStart(2, '0');
const U = { ADMIN: id(1), OFF: id(2), E: id(3), K: id(4), X: id(5), MERC: id(6), R: id(7), GONE: id(8), GONE2: id(9) };
const UNKNOWN_VOICE = id(99);                                  // in voice, no GuildHub account
const T = '2026-01-01T00:00:00.000Z';
const user = (uid, name, extra = {}) => ({ id: uid, name, username: 'u' + uid.slice(-2), role: 'member', inGuild: true, accepted: true, discordRoles: [], lastLogin: T, ...extra });
const char = (mid, owner, name, extra = {}) => ({ id: mid, owner, name, role: 'DPS', rank: 'Member', active: true, joinedAt: new Date(Date.now() - 864e5).toISOString(), builds: [], ...extra });
const event = (eid) => ({ id: eid, title: 'Siege ' + eid, type: 'Castle Siege', start: new Date(Date.now() - 5 * 60000).toISOString(), createdAt: Date.now() - 864e5, pinWindowMinutes: 60, signupCloseMinutes: 0, reminders: false, pinEnabled: false, pinOffsetMinutes: 0, rsvps: {}, attended: [], parties: [], remindersSent: {}, reminderLog: [], points: 10, voiceTrackAuto: false, voiceTrackExtraChannelIds: [] });
const readDb = (g) => JSON.parse(fs.readFileSync(path.join(g.dir, 'db.json'), 'utf8'));
const evDisk = (g, eid) => readDb(g).events.find((e) => e.id === eid);
const stateFile = (g) => path.join(g.dir, 'security-ledger', 'privacy-state.json');
const ENV = (w, extra = {}) => ({ SHOTCALLER_URL: w.url, SHOTCALLER_API_KEY: KEY, GUILDHUB_ATTENDANCE_SNAPSHOT: '1', SHOTCALLER_SESSION_CACHE_MS: '0',
  DISCORD_ADMIN_USER_IDS: U.ADMIN, DISCORD_OFFICER_USER_IDS: `${U.ADMIN},${U.OFF}`, MEMBERSHIP_FIRST_DELAY_MS: '600000', MEMBERSHIP_PAGE_DELAY_MS: '0', ...extra });
const ok = async (g, method, p, cookie, body) => { const r = await g.api(method, p, { cookie, body }); assert.equal(r.status, 200, `${method} ${p} -> ${r.status} ${r.text}`); return r.json; };
const evApi = async (g, cookie, eid) => (await ok(g, 'GET', '/api/state', cookie)).events.find((e) => e.id === eid);

test('D20/Q3 at commit: eligible credited; kicked (locked) and erased after observation, mercenary, restore-restricted and unknown participants never credited; nothing created', { skip: SKIP, timeout: 120000 }, async () => {
  const w = await world({ key: KEY, parties: 2, preview: true, capability: true });
  const seed = { nextId: 9000, users: { [U.ADMIN]: user(U.ADMIN, 'Lead'), [U.OFF]: user(U.OFF, 'Second'), [U.E]: user(U.E, 'Eligible'), [U.K]: user(U.K, 'Kickee'), [U.X]: user(U.X, 'Erasee'),
      [U.MERC]: user(U.MERC, 'Mercer', { role: 'applicant', applicant: true, accepted: false, inGuild: false }) },
    members: [char(7401, U.E, 'Elli'), char(7402, U.K, 'Kiro'), char(7403, U.X, 'Xeno'), char(7404, U.MERC, 'Mero', { active: false, mercenary: true, mercFor: 7501 })],
    events: [event(7501), event(7502)], points: [], settings: { applications: { enabled: true }, branding: {}, remindersEnabled: false } };
  const g = await startGuild({ seed, secret: 'c8'.repeat(32), guild: GUILD, env: ENV(w, { VOICE_POLL_INTERVAL_MS: '1500', SCHEDULER_INTERVAL_MS: '300' }) });
  try {
    const C = { admin: await g.login(U.ADMIN), off: await g.login(U.OFF) };
    for (const k of ['E', 'K', 'X']) C[k] = await g.login(U[k]);
    await ok(g, 'PUT', '/api/settings', C.admin, { attendanceMode: 'voice' });
    for (const k of ['E', 'K', 'X']) w.join(w.partyChannels[0], U[k]);
    w.join(w.partyChannels[1], U.MERC); w.join(w.partyChannels[1], UNKNOWN_VOICE);
    const users0 = Object.keys(readDb(g).users).length;
    await ok(g, 'POST', '/api/events/7501/voice-track/start', C.off, {});
    await until(async () => (await evApi(g, C.off, 7501)).voiceTracking.checksDone >= 1, { gap: 50 });
    // After the first observation: K is kicked (O13: basis + confirmation) and X is erased on request.
    await ok(g, 'POST', '/api/admin/kick', C.off, { ownerKey: U.K, basis: 'other', reviewed: true });
    await ok(g, 'POST', '/api/admin/privacy/erase', C.admin, { ownerKey: U.X });
    const e = await until(async () => { const v = await evApi(g, C.off, 7501); return v.voiceTracking.finishedAt ? v : null; }, { tries: 200 });
    const vt = e.voiceTracking;
    assert.equal(vt.observation.mode, 'snapshot');
    assert.equal(vt.checksDone, 3);
    assert.deepEqual(e.attended, [7401], 'only the eligible guild member is credited');
    assert.equal(vt.reconciliation.state, 'committed');
    assert.equal(vt.reconciliation.credited, 1);
    assert.ok(vt.reconciliation.excluded.privacy >= 1, 'the kicked (locked) member is excluded at the commit-time recheck');
    assert.ok(vt.reconciliation.excluded.mercenary >= 1);
    assert.equal(vt.seen[U.MERC]?.mercenary, true, 'mercenary tracked (Who got tracked)');
    assert.equal(vt.seen[U.MERC]?.credited, false, 'never credited (Q3)');
    assert.equal(vt.seen[U.X], undefined, 'erased identity purged from the sighting record');
    assert.equal(vt.seen[U.K], undefined, 'locked identity pruned at commit');
    assert.ok(vt.unrecognizedCount >= 1, 'unknown participant: count only');
    const db = readDb(g);
    assert.equal(db.users[UNKNOWN_VOICE], undefined, 'no account created from a voice observation');
    assert.ok(Object.keys(db.users).length <= users0, 'no user record created');
    assert.doesNotMatch(JSON.stringify(db), new RegExp(UNKNOWN_VOICE), 'unknown voice ID never persisted');
    assert.doesNotMatch(JSON.stringify(db.events.find((x) => x.id === 7501).voiceTracking), new RegExp(U.X), 'no erased ID in the attendance record');

    // Restore-restricted: an imported, unverified account (reconciliation pending) is in voice: never seen or credited.
    const backup = await ok(g, 'GET', '/api/export', C.admin);
    backup.users[U.R] = user(U.R, 'Restored');
    backup.members.push(char(7405, U.R, 'Resto'));
    const imp = await g.api('POST', '/api/import', { cookie: C.admin, body: backup });
    assert.equal(imp.status, 200, imp.text);
    await poll(async () => ({ ok: readDb(g).members.find((m) => m.id === 7405)?.active === false }));
    w.join(w.partyChannels[1], U.R);
    await ok(g, 'POST', '/api/events/7502/voice-track/start', C.off, {});
    const e2 = await until(async () => { const v = evDisk(g, 7502); return v?.voiceTracking?.finishedAt && v.voiceTracking.reconciliation ? v : null; }, { tries: 200 });
    assert.equal(e2.voiceTracking.checksDone, 3);
    assert.ok(!e2.attended.includes(7405), 'restore-restricted account not credited');
    assert.ok(e2.attended.includes(7401));
    assert.equal(e2.voiceTracking.seen[U.R], undefined, 'restore-restricted account not even recorded');
    assert.equal(readDb(g).members.find((m) => m.id === 7405).active, false, 'its character stays restricted');
  } finally { await g.close(); w.close(); }
});

test('Safe Mode pauses checks without using the retry budget; under the override an unverifiable eligibility DEFERS the commit; after recovery the same track commits once (resume across GuildHub restarts)', { skip: SKIP, timeout: 150000 }, async () => {
  const w = await world({ key: KEY, parties: 1, preview: true, capability: true });
  const seed = { nextId: 9000, users: { [U.ADMIN]: user(U.ADMIN, 'Lead'), [U.OFF]: user(U.OFF, 'Second'), [U.E]: user(U.E, 'Eligible'), [U.GONE]: user(U.GONE, 'Gone'), [U.GONE2]: user(U.GONE2, 'Gone two') },
    members: [char(7401, U.E, 'Elli')], events: [event(7601)], points: [], settings: { applications: { enabled: true }, branding: {}, remindersEnabled: false } };
  const g = await startGuild({ seed, secret: 'c9'.repeat(32), guild: GUILD, env: ENV(w, { VOICE_POLL_INTERVAL_MS: '800', SCHEDULER_INTERVAL_MS: '200' }) });
  try {
    let C = { admin: await g.login(U.ADMIN), off: await g.login(U.OFF), e: await g.login(U.E) };
    await ok(g, 'PUT', '/api/settings', C.admin, { attendanceMode: 'voice' });
    // Two anchored privacy-store generations (fixture for a readable "state-rollback" recovery state).
    await ok(g, 'POST', '/api/admin/kick', C.off, { ownerKey: U.GONE, basis: 'other', reviewed: true });
    await poll(async () => ({ ok: fs.existsSync(stateFile(g)) }));
    const older = fs.readFileSync(stateFile(g));
    await ok(g, 'POST', '/api/admin/kick', C.off, { ownerKey: U.GONE2, basis: 'other', reviewed: true });
    await poll(async () => ({ ok: !fs.readFileSync(stateFile(g)).equals(older) }));
    w.join(w.partyChannels[0], U.E); w.join(w.partyChannels[0], UNKNOWN_VOICE);
    await ok(g, 'POST', '/api/events/7601/voice-track/start', C.off, {});
    await until(async () => (evDisk(g, 7601)?.voiceTracking?.checksDone || 0) >= 1, { gap: 50 });
    // ---- Safe Mode (readable recovery state) with the attempt in flight
    await g.stop();
    const current = fs.readFileSync(stateFile(g));
    fs.writeFileSync(stateFile(g), older); fs.chmodSync(stateFile(g), 0o600);
    await g.start();
    assert.match(g.logs.join(''), /SAFE MODE \(state-rollback\)/);
    C = { admin: await g.login(U.ADMIN, [], { expectCookie: false }) || C.admin, off: C.off };
    const atPause = evDisk(g, 7601).voiceTracking, requests = w.log.length;
    await sleep(3000);                                                    // ~15 scheduler passes, ~4 check intervals
    const paused = evDisk(g, 7601).voiceTracking;
    assert.equal(paused.checksDone, atPause.checksDone, 'Safe Mode: no check counted');
    assert.equal(paused.checkErrors || 0, atPause.checkErrors || 0, 'Safe Mode: no retry budget used');
    assert.equal(paused.active, true, 'the attempt stays open');
    assert.equal(w.log.length, requests, 'Safe Mode: no observation requested');
    // ---- Emergency override (admin): checks resume; identities cannot be verified -> commit deferred, nothing written
    const ov = await g.api('POST', '/api/admin/maintenance/override', { cookie: C.admin, body: { reason: 'Raid tonight, attendance test', confirm: true } });
    assert.equal(ov.status, 200, ov.text);
    const deferred = await until(async () => { const v = evDisk(g, 7601); return v.voiceTracking.reconciliation?.state === 'deferred' ? v : null; }, { tries: 200 });
    assert.equal(deferred.voiceTracking.checksDone, 3, 'the remaining checks ran under the override');
    assert.deepEqual(deferred.attended, [], 'eligibility unknown: nothing written, nobody marked');
    assert.equal(deferred.voiceTracking.reconciliation.reason, 'eligibility-unknown');
    // ---- Recovery: the current store generation is back; the scheduler retries the deferred commit exactly once.
    await g.stop();
    fs.writeFileSync(stateFile(g), current); fs.chmodSync(stateFile(g), 0o600);
    const from = g.logs.length;
    await g.start();
    assert.doesNotMatch(g.logs.slice(from).join(''), /SAFE MODE/);
    const committed = await until(async () => { const v = evDisk(g, 7601); return v.voiceTracking.reconciliation?.state === 'committed' ? v : null; }, { tries: 200 });
    assert.deepEqual(committed.attended, [7401], 'credited once after recovery');
    assert.equal(committed.voiceTracking.reconciliation.credited, 1);
    const at = committed.voiceTracking.reconciliation.at;
    await sleep(1000);
    assert.equal(evDisk(g, 7601).voiceTracking.reconciliation.at, at, 'no second commit');
    assert.doesNotMatch(JSON.stringify(readDb(g)), new RegExp(UNKNOWN_VOICE), 'temporary voice evidence never persisted');
    assert.deepEqual(committed.voiceTracking.partialSeen || [], [], 'temporary evidence cleaned up after the commit');
  } finally { await g.close(); w.close(); }
});
