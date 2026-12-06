'use strict';
// C08 – Joint Attendance contract / finalization (fixture-only), INSANITY Combined Release, acceptance gate A08.
//
// REAL code on both sides:
//  - Shotcaller: src/api.js handleApi + src/attendance-snapshot.js (the current producer: ATT-1 requested-only,
//    ATT-2 503 + Retry-After, epochs via bindGateway) + the real legacy /session and /voice-presence routes.
//    The preview producer is installed only inside this harness (sessions.attendancePreview), and the
//    capabilities.attendanceSnapshot advertisement is a test shim (no Shotcaller build advertises it).
//  - GuildHub: the real server.js child process with its S4 consumer (server-shotcaller.js observeSnapshot), enabled
//    only by GUILDHUB_ATTENDANCE_SNAPSHOT=1 in this test's child environment.
// Simulated: Discord only (gateway client, guild, voice-state/member caches; see sc-world.js). Fictional IDs.
// Eligibility/privacy at commit and Safe Mode need Discord sign-in and the real privacy store: see
// attendance-c08-d20.test.js. Not part of `npm test`; run with `npm run test:joint`.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { world, SKIP, SC, GUILD, snow, sleep, until: untilRaw } = require('./sc-world');
// Every wait must reach its condition; a timeout fails with the condition text instead of a later TypeError.
const until = async (fn, opts) => { const v = await untilRaw(fn, opts); assert.ok(v, 'timed out waiting for: ' + String(fn).replace(/\s+/g, ' ').slice(0, 200)); return v; };
const { startGuildHub, KEY } = require('../helpers/strict-shotcaller');

const FLAG = { GUILDHUB_ATTENDANCE_SNAPSHOT: '1' };
const BASE_ENV = { SHOTCALLER_SESSION_CACHE_MS: '0', VOICE_POLL_INTERVAL_MS: '250', SCHEDULER_INTERVAL_MS: '200' };
const joined = () => new Date(Date.now() - 864e5).toISOString();
const char = (id, owner, name, extra = {}) => ({ id, name, role: 'DPS', owner, active: true, rank: 'Member', joinedAt: joined(), ...extra });
const event = (id, extra = {}) => ({ id, title: 'Siege ' + id, type: 'Castle Siege', start: new Date(Date.now() - 5 * 60000).toISOString(), createdAt: Date.now() - 864e5, rsvps: {}, attended: [], autoAttended: false, attendanceTracked: false, attendanceUndo: null, parties: [], pin: null, pinEntries: {}, remindersSent: {}, reminderLog: [], loaOverride: [], points: 10, mandatory: true, pinEnabled: false, voiceTrackAuto: false, voiceTrackExtraChannelIds: [], ...extra });

const joint = (name, fn, { timeout = 90000 } = {}) => test(name, { skip: SKIP, timeout }, fn);
async function gh(w, { env = {}, seed = null, dir = null } = {}) {
  const g = await startGuildHub(w.url, { key: KEY, seed, dir, env: { ...BASE_ENV, ...env } });
  assert.equal((await g.call('/api/settings', 'PUT', { attendanceMode: 'voice', pointsEnabled: true }, g.officer)).status, 200);
  return g;
}
const evOf = async (g, id) => (await g.call('/api/state', 'GET', null, g.officer)).body.events.find((e) => e.id === id);
const finished = (g, id, opts) => until(async () => { const e = await evOf(g, id); return e && e.voiceTracking && !e.voiceTracking.active && e.voiceTracking.finishedAt ? e : null; }, opts);
const start = async (g, id) => { const r = await g.call(`/api/events/${id}/voice-track/start`, 'POST', {}, g.officer); assert.equal(r.status, 200, JSON.stringify(r.body)); return r.body; };
const readDb = (g) => JSON.parse(fs.readFileSync(path.join(g.dir, 'db.json'), 'utf8'));

// ---------------------------------------------------------------------------------------------------------------
joint('normal runtime: the new path is inactive on both sides (real Shotcaller 404/no capability; GuildHub consumer off even if a producer advertises)', async () => {
  // Shotcaller startup installs no producer: no code outside api.js touches sessions.attendancePreview, and index.js
  // never loads the snapshot module.
  for (const f of fs.readdirSync(path.join(SC, 'src')).filter((x) => x.endsWith('.js'))) {
    const src = fs.readFileSync(path.join(SC, 'src', f), 'utf8');
    if (f !== 'api.js') assert.doesNotMatch(src, /attendancePreview/, `${f} must not install the preview producer`);
    assert.doesNotMatch(src, /attendanceSnapshot\s*:/, `${f} must not advertise the capability`);
  }
  assert.doesNotMatch(fs.readFileSync(path.join(SC, 'src', 'index.js'), 'utf8'), /attendance-snapshot/);
  const w = await world({ key: KEY, parties: 1 });
  const P = 'c08-normal-player';
  const g = await gh(w, { seed: { nextId: 9100, events: [event(9001)], members: [char(9002, P, 'Norma')] } });   // no flag
  try {
    assert.equal((await w.direct('/attendance-snapshot?channels=' + w.partyChannels[0].id)).status, 404, 'real handleApi: no producer installed');
    assert.equal((await w.direct('/session')).body.capabilities, undefined, 'real /session advertises nothing');
    assert.equal((await g.call(`/api/guilds/${GUILD}/attendance-snapshot?channels=1`, 'GET', null, g.officer)).status, 404, 'GuildHub hosts no producer route');
    // Even when a producer is installed and advertised, GuildHub without its flag never uses it (consumer off).
    w.enablePreview(); w.shim.capability = true;
    w.log.length = 0;
    w.join(w.partyChannels[0], P);
    await start(g, 9001);
    const e = await finished(g, 9001);
    assert.ok(e, 'track finished');
    assert.deepEqual(e.voiceTracking.observation, { mode: 'legacy' }, 'consumer off: plain legacy, capability ignored');
    assert.equal(e.voiceTracking.checksDone, 3);
    assert.equal(w.log.length, 0, 'GuildHub never called the snapshot route');
    assert.ok(e.attended.includes(9002), 'legacy credit unchanged');
  } finally { await g.stop(); w.close(); }
});

joint('legacy negotiation: flag on but capability absent -> unchanged legacy path, surfaced as unavailable, three real checks credit', async () => {
  const w = await world({ key: KEY, parties: 2, preview: true, capability: false });
  const P = 'c08-legacy-player';
  const g = await gh(w, { env: FLAG, seed: { nextId: 9200, events: [event(9101)], members: [char(9102, P, 'Lega')] } });
  try {
    w.join(w.partyChannels[1], P);
    await start(g, 9101);
    const e = await finished(g, 9101);
    assert.equal(e.voiceTracking.observation.mode, 'legacy');
    assert.equal(e.voiceTracking.observation.snapshotUnavailable, true);
    assert.equal(e.voiceTracking.checksDone, 3);
    assert.equal(e.voiceTracking.incomplete, false);
    assert.ok(e.attended.includes(9102));
    assert.equal(w.log.length, 0, 'no snapshot request without the negotiated capability (no beta/legacy mixing)');
  } finally { await g.stop(); w.close(); }
});

joint('three complete observations credit; requested-only scope; mercenary tracked not credited; unknown participant count only; no voice IDs persisted', async () => {
  const w = await world({ key: KEY, parties: 2, extras: 1, spare: 1, preview: true, capability: true });
  const P1 = 'c08-p1', P2 = 'c08-p2', OUT = 'c08-outsider', MERC = 'c08-merc', UNK = 'c08-unknown-voice-person', BOT = 'c08-bot';
  const seed = { nextId: 9300, events: [event(9201, { voiceTrackExtraChannelIds: w.extraIds })], members: [char(9202, P1, 'Pia'), char(9203, P2, 'Pax'), char(9204, OUT, 'Otto'),
    { id: 9205, name: 'Rook', role: 'DPS', owner: MERC, active: false, mercenary: true, mercFor: 9201, joinedAt: joined() }] };
  const g = await gh(w, { env: FLAG, seed });
  try {
    w.join(w.partyChannels[0], P1); w.join(w.partyChannels[0], BOT, { bot: true }); w.join(w.partyChannels[1], MERC);
    w.join(w.extraChannels[0], P2); w.join(w.partyChannels[1], UNK);
    w.join(w.spareChannels[0], OUT);                                   // a voice channel nobody requested
    // Producer, directly: requested-only occupancy; the session's party set only as IDs.
    const only = await w.direct('/attendance-snapshot?channels=' + w.partyChannels[0].id);
    assert.equal(only.status, 200);
    assert.deepEqual(only.body.channels.map((c) => c.channelId), [w.partyChannels[0].id]);
    assert.deepEqual(only.body.sessionChannelIds, w.partyChannels.map((c) => c.id));
    assert.doesNotMatch(JSON.stringify(only.body), new RegExp(`${MERC}|${UNK}|${OUT}|${P2}|${BOT}`), 'unrequested occupants never leave the producer');
    const members0 = (await g.call('/api/state', 'GET', null, g.officer)).body.members.length;
    w.log.length = 0;
    await start(g, 9201);
    const e = await finished(g, 9201);
    const vt = e.voiceTracking;
    assert.equal(vt.observation.mode, 'snapshot');
    assert.equal(vt.checksDone, 3);
    assert.equal(vt.incomplete, false);
    const ok = w.log.filter((x) => x.status === 200);
    assert.equal(ok.length, 3, 'exactly three observations were taken');
    const want = [...w.partyChannels.map((c) => c.id), ...w.extraIds].sort();
    for (const x of w.log) assert.deepEqual([...x.channels].sort(), want, 'every request = the attempt\'s fixed requested set');
    assert.equal(new Set(ok.map((x) => x.epoch)).size, 1);
    assert.deepEqual(ok.map((x) => x.revision), [...ok.map((x) => x.revision)].sort((a, b) => a - b));
    assert.equal(new Set(ok.map((x) => x.revision)).size, 3, 'three distinct revisions');
    assert.equal(vt.observation.binding.sourceEpoch, ok[0].epoch);
    assert.equal(vt.observation.lastRevision, ok[2].revision);
    assert.deepEqual([...e.attended].sort(), [9202, 9203], 'P1 (party) and P2 (extra) credited; outsider, mercenary, unknown not');
    assert.equal(vt.reconciliation.state, 'committed');
    assert.equal(vt.reconciliation.credited, 2);
    assert.ok(vt.reconciliation.excluded.mercenary >= 1, 'the mercenary is excluded from credit');
    assert.equal(vt.seen[MERC]?.mercenary, true, 'mercenary visible in Who got tracked');
    assert.equal(vt.seen[MERC]?.credited, false);
    assert.equal(vt.seen[OUT], undefined, 'nothing about an unrequested channel');
    assert.equal(vt.seen[UNK], undefined);
    assert.equal(vt.unrecognizedCount, 1, 'unknown participant: count only');
    assert.equal((await g.call('/api/state', 'GET', null, g.officer)).body.members.length, members0, 'no profile/character created from voice');
    const persisted = readDb(g).events.find((x) => x.id === 9201).voiceTracking;
    assert.doesNotMatch(JSON.stringify(persisted.observation), new RegExp(`${P1}|${P2}|${UNK}|${MERC}`), 'the observation record holds binding/revision/digest only');
    assert.doesNotMatch(JSON.stringify(readDb(g)), new RegExp(UNK), 'the unknown voice ID is never persisted');
  } finally { await g.stop(); w.close(); }
});

joint('incomplete / partial coverage never advances a check; reliable sightings of the same event are preserved (Decision 05, VA-01/VA-04)', async () => {
  const w = await world({ key: KEY, parties: 2, extras: 1, preview: true, capability: true });
  const P1 = 'c08-steady', P2 = 'c08-briefly';
  const g = await gh(w, { env: { ...FLAG, VOICE_POLL_INTERVAL_MS: '700' }, seed: { nextId: 9400, events: [event(9301, { voiceTrackExtraChannelIds: w.extraIds })], members: [char(9302, P1, 'Stea'), char(9303, P2, 'Brie')] } });
  try {
    w.join(w.partyChannels[0], P1);
    w.join(w.partyChannels[1], P2);
    w.join(w.partyChannels[1], 'c08-unresolved-identity', { unresolved: true });   // VA-01: voice state without a resolvable member
    await start(g, 9301);
    const partial = await until(async () => { const e = await evOf(g, 9301); return e.voiceTracking.checkErrors >= 1 ? e : null; }, { gap: 50 });
    const rowsOf = (b) => b.channels.map((c) => [c.channelId === w.extraIds[0] ? 'extra' : 'party', c.complete, c.reason || null]).sort();
    assert.deepEqual(rowsOf(w.shim.recorded[0]), [['extra', true, null], ['party', false, 'identity-unresolved'], ['party', true, null]].sort(), 'real producer: unresolved identity = incomplete, never empty');
    assert.deepEqual(w.shim.recorded[0].channels.find((c) => c.reason).connectedStates.map((x) => x.id), [P2], 'verified partial sighting in the incomplete row');
    assert.equal(partial.voiceTracking.checksDone, 0, 'an incomplete check never counts');
    assert.ok(partial.voiceTracking.partialSeen.includes(9303), 'the verified partial sighting is kept');
    assert.match(partial.voiceTracking.lastError, /Could not verify/);
    // P2 leaves and the identity resolves; now a requested extra channel becomes inaccessible (VA-04: unknown, not empty).
    w.leave(P2); w.leave('c08-unresolved-identity'); w.extraChannels[0].viewable = false;
    const second = await until(async () => { const e = await evOf(g, 9301); return e.voiceTracking.checkErrors >= 2 ? e : null; }, { gap: 50 });
    assert.deepEqual(rowsOf(w.shim.recorded[1]), [['extra', false, 'inaccessible'], ['party', true, null], ['party', true, null]].sort());
    assert.equal(second.voiceTracking.checksDone, 0);
    w.extraChannels[0].viewable = true;
    const e = await finished(g, 9301);
    assert.equal(e.voiceTracking.checksDone, 3, 'exactly three complete checks');
    assert.equal(e.voiceTracking.incomplete, false);
    assert.ok(e.voiceTracking.checkErrors >= 1 && e.voiceTracking.checkErrors < 5);
    assert.deepEqual([...e.attended].sort(), [9302, 9303], 'the person seen only in a partial check is credited once (dedup)');
    assert.equal(w.log.filter((x) => x.status === 200).length, 3 + e.voiceTracking.checkErrors);
  } finally { await g.stop(); w.close(); }
});

// O17 (owner decision 2026-11-30): 26 IDs on the new path are refused AT START (409, clear operator message, no track,
// nothing persisted). Before O17 the start was accepted, the attempt could never count, spent its one restart and locked
// out ('coverage-unverifiable'); that pinned outcome is replaced below.
joint('25-channel request cap vs 12 parties: 12 parties + 13 extras complete; 26 is refused at start, never requested', async () => {
  const w = await world({ key: KEY, parties: 12, extras: 14, preview: true, capability: true });
  const A = 'c08-last-party', B = 'c08-last-extra';
  const ext13 = w.extraIds.slice(0, 13), ext14 = w.extraIds;
  const g = await gh(w, { env: FLAG, seed: { nextId: 9500, events: [event(9401, { voiceTrackExtraChannelIds: ext13 }), event(9402, { voiceTrackExtraChannelIds: ext14 })], members: [char(9403, A, 'Lasp'), char(9404, B, 'Laxe')] } });
  try {
    assert.equal((await w.direct('/attendance-snapshot?channels=' + [...w.partyChannels.map((c) => c.id), ...ext14].join(','))).status, 400, 'real producer: 26 IDs refused');
    w.log.length = 0;
    w.join(w.partyChannels[11], A); w.join(w.extraChannels[12], B);
    await start(g, 9401);
    const e = await finished(g, 9401);
    assert.equal(e.voiceTracking.checksDone, 3);
    assert.ok(w.log.every((x) => x.channels.length === 25), 'every request carries all 25 IDs');
    assert.deepEqual([...e.attended].sort(), [9403, 9404]);
    // 12 parties + 14 extras = 26: refused at start (O17); GuildHub never sends an over-cap request.
    const before = w.log.length;
    const r = await g.call('/api/events/9402/voice-track/start', 'POST', {}, g.officer);
    assert.equal(r.status, 409, JSON.stringify(r.body));
    assert.match(r.body.error, /not started.*26 voice channels.*at most 25/);
    await sleep(800);                                                    // scheduler passes
    const x = await evOf(g, 9402);
    assert.equal(x.voiceTracking, undefined, 'no track created');
    assert.deepEqual(x.attended, [], 'nothing credited');
    assert.equal(w.log.length, before, 'no snapshot request was sent for 26 channels');
    const disk = readDb(g);
    assert.equal(disk.events.find((v) => v.id === 9402).voiceTracking, undefined, 'nothing persisted');
    assert.deepEqual(disk.auditLog.filter((a) => a.targetId === '9402').map((a) => a.action), [], 'no audit entry for the refused start');
  } finally { await g.stop(); w.close(); }
});

// O16 (owner decision 2026-11-30): the ATT-2 pending 503 is a WAIT on the snapshot path - no retry-budget unit (was: one
// unit per 503, contract §B / G.2 before O16). The later topology mismatch is a different failure class and still uses it.
joint('dynamic party add: pending -> real 503 Retry-After, a wait (no retry budget), never counted, attempt open; the added party is not counted until the one restart freezes it', async () => {
  const w = await world({ key: KEY, parties: 1, spare: 1, preview: true, capability: true });
  const P1 = 'c08-anchor', NEWP = 'c08-new-party';
  const g = await gh(w, { env: FLAG, seed: { nextId: 9600, events: [event(9501)], members: [char(9502, P1, 'Anka'), char(9503, NEWP, 'Neva')] } });
  try {
    w.join(w.partyChannels[0], P1); w.join(w.spareChannels[0], NEWP);
    await start(g, 9501);
    await until(async () => (await evOf(g, 9501)).voiceTracking.checksDone >= 1, { gap: 30 });
    w.s.pendingPartyAdd = { index: 2, slot: 1, name: 'Party 2', channelId: null, requestedAt: Date.now(), operationId: 'op-c08' };
    const at503 = w.log.length;
    const pending = await until(async () => { const e = await evOf(g, 9501); return (e.voiceTracking.wait?.count || 0) >= 2 ? e : null; });
    const r503 = w.log.slice(at503).filter((x) => x.status === 503);
    assert.ok(r503.length >= 2 && r503.every((x) => String(x.retryAfter) === '2'), 'real ATT-2: 503 with Retry-After 2');
    assert.ok(r503[1].at - r503[0].at >= 1900, `Retry-After honoured (${r503[1].at - r503[0].at} ms)`);
    assert.equal(pending.voiceTracking.checksDone, 1, '503 never counts');
    assert.equal(pending.voiceTracking.active, true, 'the attempt stays open');
    assert.equal(pending.voiceTracking.checkErrors || 0, 0, 'O16: waiting on a pending party add consumes no retry budget');
    assert.equal(pending.voiceTracking.wait.count, r503.length, 'every 503 was recorded as a wait');
    // The add completes: a new party channel joins the session. The bound attempt's topology no longer matches.
    w.s.channels.push(w.spareChannels[0]); w.s.pendingPartyAdd = null;
    const e = await until(async () => { const v = await evOf(g, 9501); return v.voiceTracking.attempt === 2 && v.voiceTracking.finishedAt ? v : null; }, { tries: 300 });
    const vt = e.voiceTracking;
    assert.equal(vt.attempt, 2, 'exactly one automatic restart');
    assert.equal(vt.track.restarts, 1);
    assert.equal(vt.track.attempts[0].reason, 'presence-unavailable', 'the topology mismatch (not the wait) used the budget');
    assert.equal(vt.checksDone, 3);
    assert.equal(vt.incomplete, false);
    assert.deepEqual([...vt.monitored.session].sort(), [w.partyChannels[0].id, w.spareChannels[0].id].sort(), 'the restart froze the new topology');
    assert.deepEqual([...e.attended].sort(), [9502, 9503]);
    const firstAttempt = w.log.filter((x) => x.status === 200 && x.channels.length === 1);
    assert.ok(firstAttempt.length >= 2, 'topology-mismatch observations were taken but not counted');
  } finally { await g.stop(); w.close(); }
}, { timeout: 120000 });

joint('session change -> one automatic restart, persisted across a GuildHub process restart (resume); epoch change -> terminal lockout; evidence kept', async () => {
  const w = await world({ key: KEY, parties: 1, preview: true, capability: true });
  const P1 = 'c08-first-attempt', P2 = 'c08-second-attempt';
  let g = await gh(w, { env: { ...FLAG, SCHEDULER_INTERVAL_MS: '600000' }, seed: { nextId: 9700, events: [event(9601)], members: [char(9602, P1, 'Fira'), char(9603, P2, 'Secu')] } });
  const t0 = Date.now();
  try {
    await sleep(Math.max(0, 5600 - (Date.now() - t0)));                 // the boot scheduler pass (<= 5 s) is over
    w.join(w.partyChannels[0], P1);
    await start(g, 9601);
    const e1 = await until(async () => { const e = await evOf(g, 9601); return e.voiceTracking.checksDone >= 1 ? e : null; }, { gap: 30 });
    const epoch1 = e1.voiceTracking.observation.binding.sourceEpoch;
    w.leave(P1);
    w.s.sessionId = 'session-replaced'; w.s.logicalSessionId = 'logical-replaced';      // the session was replaced
    const ended = await until(async () => { const e = await evOf(g, 9601); return e.voiceTracking.track?.restartPending ? e : null; });
    assert.equal(ended.voiceTracking.finishReason, 'session-changed');
    assert.equal(ended.voiceTracking.track.restarts, 1);
    assert.ok(await until(() => readDb(g).events.find((x) => x.id === 9601).voiceTracking.track?.restartPending), 'restart allowance persisted');
    const disk = readDb(g).events.find((x) => x.id === 9601).voiceTracking;
    assert.equal(disk.track.restarts, 1, 'the restart count is persisted with the attempt end');
    assert.equal(disk.finishReason, 'session-changed', 'in the same save as the attempt end');
    // GuildHub process restart: the persisted restart is resumed by the new process (the first process' scheduler is
    // idle until then, so the restart has not happened yet).
    const before = await evOf(g, 9601);
    assert.equal(before.voiceTracking.attempt, 1);
    assert.ok(before.voiceTracking.track.restartPending);
    const dir = g.dir; await g.stop({ keep: true });
    g = await gh(w, { env: FLAG, dir });
    w.join(w.partyChannels[0], P2);
    const a2 = await until(async () => { const e = await evOf(g, 9601); return e.voiceTracking.attempt === 2 && e.voiceTracking.checksDone >= 1 ? e : null; }, { gap: 30 });
    assert.equal(a2.voiceTracking.observation.binding.sessionId, 'session-replaced');
    assert.equal(a2.voiceTracking.observation.binding.sourceEpoch, epoch1, 'same producer process: same epoch');
    w.reconnect();                                                       // Gateway continuity lost: real producer rotates the epoch
    const locked = await until(async () => { const e = await evOf(g, 9601); return e.voiceTracking.track?.lockout ? e : null; });
    const vt = locked.voiceTracking;
    assert.equal(vt.track.lockout.reason, 'epoch-changed');
    assert.ok(vt.track.retiredEpochs.includes(epoch1), 'the old epoch is retired for good');
    assert.equal(vt.track.restarts, 1, 'no second restart');
    assert.equal(locked.voiceTrackAuto, false, 'automatic tracking locked');
    assert.equal(vt.incomplete, true, 'provisional, manual resolution');
    assert.deepEqual([...locked.attended].sort(), [9602, 9603], 'reliable sightings of both attempts kept, each once');
    await sleep(1500);
    const later = await evOf(g, 9601);
    assert.equal(later.voiceTracking.attempt, 2, 'no further attempt after the lockout');
    assert.ok(readDb(g).auditLog.some((x) => x.action === 'event.voicetrack.lockout'));
  } finally { await g.stop(); w.close(); }
}, { timeout: 120000 });

joint('no double finalization: duplicate, stale and conflicting re-deliveries of real observations never count; a finished track stays finished across ticks, Finish and a restart', async () => {
  const w = await world({ key: KEY, parties: 1, preview: true, capability: true });
  const P1 = 'c08-once';
  let g = await gh(w, { env: { ...FLAG, VOICE_POLL_INTERVAL_MS: '600' }, seed: { nextId: 9800, events: [event(9701)], members: [char(9702, P1, 'Onca')] } });
  try {
    w.join(w.partyChannels[0], P1);
    await start(g, 9701);
    const step = async (n) => until(async () => { const e = await evOf(g, 9701); return e.voiceTracking.checksDone >= n ? e : null; }, { gap: 30 });
    const errs = async (n) => until(async () => { const e = await evOf(g, 9701); return e.voiceTracking.checkErrors >= n ? e : null; }, { gap: 30 });
    await step(1);
    w.shim.replay = 'duplicate';                                         // the same real observation delivered again
    let e = await errs(1);
    assert.equal(e.voiceTracking.checksDone, 1, 'duplicate revision not counted');
    assert.match(e.voiceTracking.lastError, /stale or repeated/);
    await step(2);
    w.shim.replay = 'stale';                                             // an older real observation arrives late
    e = await errs(2);
    assert.equal(e.voiceTracking.checksDone, 2);
    w.shim.replay = 'conflict';                                          // same revision, different payload
    e = await errs(3);
    assert.equal(e.voiceTracking.checksDone, 2);
    assert.match(e.voiceTracking.lastError, /conflicting payload/);
    const done = await finished(g, 9701);
    assert.equal(done.voiceTracking.checksDone, 3);
    assert.deepEqual(done.attended, [9702]);
    const snap = (x) => JSON.stringify({ attended: x.attended, rec: x.voiceTracking.reconciliation, fin: x.voiceTracking.finishedAt, checks: x.voiceTracking.checksDone });
    const points = async () => JSON.stringify(((await g.call('/api/state', 'GET', null, g.officer)).body.points || []).filter((p) => String(p.eventId) === '9701'));
    const ref = snap(done), refPoints = await points(), requests = w.log.length;
    await sleep(1200);                                                   // several scheduler passes
    await g.call('/api/events/9701/voice-track/finish', 'POST', {}, g.officer);
    assert.equal(snap(await evOf(g, 9701)), ref, 'ticks and a second Finish change nothing');
    assert.equal(await points(), refPoints, 'points synced once');
    const dir = g.dir; await g.stop({ keep: true });
    g = await gh(w, { env: FLAG, dir });
    await sleep(1200);
    assert.equal(snap(await evOf(g, 9701)), ref, 'a GuildHub restart does not finalize again');
    assert.equal(await points(), refPoints);
    assert.equal(w.log.length, requests, 'no further observation for a finished track');
  } finally { await g.stop(); w.close(); }
}, { timeout: 120000 });

joint('scale: 12 channels x 100 users = 1,200 occupants, three complete real observations within a reasonable time', async () => {
  const w = await world({ key: KEY, parties: 12, extras: 13, preview: true, capability: true });
  const members = [];
  for (let c = 0; c < 12; c++) for (let u = 0; u < 100; u++) {
    const owner = `c08-scale-${c}-${u}`;
    w.join(w.partyChannels[c], owner, { mute: u % 7 === 0, deaf: u % 11 === 0 });
    members.push(char(20000 + c * 100 + u, owner, `S${c}x${u}`));
  }
  const g = await gh(w, { env: FLAG, seed: { nextId: 30000, events: [event(9801, { voiceTrackExtraChannelIds: w.extraIds })], members } });
  try {
    const t = process.hrtime.bigint();
    const probe = await w.direct('/attendance-snapshot?channels=' + [...w.partyChannels.map((c) => c.id), ...w.extraIds].join(','));
    const probeMs = Number(process.hrtime.bigint() - t) / 1e6;
    assert.equal(probe.status, 200);
    assert.equal(probe.body.channels.reduce((n, c) => n + c.connectedStates.length, 0), 1200);
    assert.ok(probe.body.channels.every((c) => c.complete));
    const t0 = Date.now();
    await start(g, 9801);
    const e = await finished(g, 9801, { tries: 400 });
    const ms = Date.now() - t0;
    assert.ok(e, 'finished');
    assert.equal(e.voiceTracking.checksDone, 3);
    assert.equal(e.voiceTracking.incomplete, false);
    assert.equal(e.attended.length, 1200, 'every occupant credited once');
    assert.equal(e.voiceTracking.reconciliation.credited, 1200);
    assert.ok(ms < 30000, `three checks + commit took ${ms} ms`);
    console.log(`[c08 scale] producer read 1,200 occupants / 25 channels: ${probeMs.toFixed(1)} ms; GuildHub start -> committed: ${ms} ms`);
  } finally { await g.stop(); w.close(); }
}, { timeout: 120000 });

// ATT-3, decided by the owner (O16, 2026-11-30). A degraded Shotcaller session answers 503 + Retry-After 2 for as long as it
// stays degraded (real producer). On the snapshot path GuildHub treats this as a WAIT: never counted, attempt open,
// Retry-After honoured, NO retry-budget unit. Waiting is bounded by a separate limit (10 minutes by default; shortened
// here through GUILDHUB_ATTENDANCE_WAIT_LIMIT_MS, a bounded configuration constant). After the limit: the attempt ends
// 'wait-expired', the one automatic restart is refused while /session reports no active session (5 tries, D04), then the
// track is locked for manual resolution.
joint('ATT-3 / O16: a degraded session -> 503 indefinitely; waiting uses no retry budget; after the wait limit the one restart is refused, then lockout', async () => {
  const w = await world({ key: KEY, parties: 1, preview: true, capability: true });
  const P1 = 'c08-degraded';
  const g = await gh(w, { env: { ...FLAG, GUILDHUB_ATTENDANCE_WAIT_LIMIT_MS: '15000' }, seed: { nextId: 9900, events: [event(9851)], members: [char(9852, P1, 'Dega')] } });
  try {
    w.join(w.partyChannels[0], P1);
    await start(g, 9851);
    await until(async () => (await evOf(g, 9851)).voiceTracking.checksDone >= 1, { gap: 30 });
    const from = w.log.length, t0 = Date.now();
    w.s.degraded = true;
    assert.equal((await w.direct('/session')).body.active, false, 'legacy projection: degraded is not active');
    const locked = await until(async () => { const e = await evOf(g, 9851); return e.voiceTracking.track?.lockout ? e : null; }, { tries: 400 });
    const r503 = w.log.slice(from);
    assert.ok(r503.length > 5, `more 503s than the old 5-try budget were waited out (${r503.length})`);
    assert.ok(r503.every((x) => x.status === 503 && String(x.retryAfter) === '2'));
    for (let i = 1; i < r503.length; i++) assert.ok(r503[i].at - r503[i - 1].at >= 1900, 'Retry-After honoured');
    assert.ok(r503[r503.length - 1].at - r503[0].at < 15000 + 2500, 'no request after the wait limit');
    assert.ok(Date.now() - t0 >= 15000, 'the attempt waited out the limit');
    const vt = locked.voiceTracking;
    assert.equal(vt.checksDone, 1, 'no 503 ever counted');
    assert.equal(vt.checkErrors || 0, 0, 'no retry-budget unit was consumed by waiting');
    assert.equal(vt.wait.count, r503.length);
    assert.equal(vt.track.attempts[0].reason, 'wait-expired');
    assert.equal(vt.track.restarts, 1, 'the single restart was granted after the limit');
    assert.equal(vt.track.lockout.reason, 'restart-unavailable', 'restart refused while degraded -> terminal lockout');
    assert.equal(vt.attempt, 1, 'the restart never started while degraded');
    assert.equal(locked.voiceTrackAuto, false);
    assert.deepEqual(locked.attended, [9852], 'the reliable sighting of the first check is kept (provisional)');
  } finally { await g.stop(); w.close(); }
}, { timeout: 120000 });

// RC2.1 regression (Retry-After across the O16 restart). A pending party change keeps the legacy /session active, so the one
// automatic restart after 'wait-expired' DOES start a new attempt. Its first snapshot request must still respect the
// Retry-After (2 s) of the last 503 of the expired attempt. The wait limit is set to its 1 s minimum so the restart is
// due well inside that Retry-After window (deterministic: before RC2.1 the new attempt asked again after ~1.2 s).
joint('RC2.1 / O16: the one restart after wait-expired does not shorten the last Retry-After', async () => {
  const w = await world({ key: KEY, parties: 1, preview: true, capability: true });
  const P1 = 'c08-retry-after';
  const g = await gh(w, { env: { ...FLAG, GUILDHUB_ATTENDANCE_WAIT_LIMIT_MS: '1000' }, seed: { nextId: 9960, events: [event(9961)], members: [char(9962, P1, 'Reta')] } });
  try {
    w.join(w.partyChannels[0], P1);
    await start(g, 9961);
    await until(async () => (await evOf(g, 9961)).voiceTracking.checksDone >= 1, { gap: 30 });
    const from = w.log.length;
    w.s.pendingPartyAdd = true;
    assert.equal((await w.direct('/session')).body.active, true, 'a pending party change keeps the legacy session active');
    const restarted = await until(async () => { const e = await evOf(g, 9961); return (e.voiceTracking.track?.restarts || 0) >= 1 && (e.voiceTracking.attempt || 1) >= 2 ? e : null; }, { tries: 400 });
    await sleep(2500);
    const r503 = w.log.slice(from);
    assert.ok(r503.length >= 2, `the expired attempt and the restarted attempt both asked (${r503.length})`);
    assert.ok(r503.every((x) => x.status === 503 && String(x.retryAfter) === '2'));
    for (let i = 1; i < r503.length; i++) assert.ok(r503[i].at - r503[i - 1].at >= 1900, `Retry-After honoured across the restart (gap ${r503[i].at - r503[i - 1].at} ms before request ${i})`);
    assert.equal(restarted.voiceTracking.track.attempts[0].reason, 'wait-expired');
  } finally { await g.stop(); w.close(); }
}, { timeout: 60000 });

joint('ATT-3 / O16: a degraded session that recovers within the wait limit -> no budget used, no restart, the track credits normally', async () => {
  const w = await world({ key: KEY, parties: 1, preview: true, capability: true });
  const P1 = 'c08-recovers', P2 = 'c08-joins-later';
  const g = await gh(w, { env: { ...FLAG, GUILDHUB_ATTENDANCE_WAIT_LIMIT_MS: '60000' }, seed: { nextId: 9950, events: [event(9901)], members: [char(9902, P1, 'Reca'), char(9903, P2, 'Late')] } });
  try {
    w.join(w.partyChannels[0], P1);
    await start(g, 9901);
    await until(async () => (await evOf(g, 9901)).voiceTracking.checksDone >= 1, { gap: 30 });
    const from = w.log.length;
    w.s.degraded = true;
    await until(async () => w.log.slice(from).filter((x) => x.status === 503).length >= 6, { tries: 300 });   // beyond the old 5-try budget
    const waiting = await evOf(g, 9901);
    assert.equal(waiting.voiceTracking.active, true);
    assert.equal(waiting.voiceTracking.checkErrors || 0, 0);
    w.s.degraded = false; w.join(w.partyChannels[0], P2);
    const e = await finished(g, 9901, { tries: 300 });
    const vt = e.voiceTracking;
    assert.equal(vt.checksDone, 3);
    assert.equal(vt.incomplete, false);
    assert.equal(vt.finishReason, 'completed');
    assert.equal(vt.track.restarts, 0, 'no restart');
    assert.equal(vt.checkErrors || 0, 0);
    assert.ok(vt.wait.count >= 6);
    assert.deepEqual([...e.attended].sort(), [9902, 9903]);
  } finally { await g.stop(); w.close(); }
}, { timeout: 120000 });
