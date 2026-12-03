'use strict';
// Ticket Center x identity lifecycle (hooks.identityErased), retention mechanisms, export credential removal and
// ticket-privacy.json resilience. In-process tests use server-tickets.js with a controlled clock (ticket-helpers
// inProcess); authorization of the new routes is checked end to end against the real server and router.
// Fictional people, IDs and tokens only.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { inProcess, startServer, readZip, png, b64 } = require('./ticket-helpers');
const { startGuild } = require('./hf2-helpers');
const P = require('../tickets-privacy');
const BINARY = require('../server-tickets').BINARY;

const ANON = P.ANON;
const L = '300000000000000111', O = '300000000000000222', K = '300000000000000777', K2 = '300000000000000888';
const AVATAR = 'f00dfacecafe1234';
const DAY = 86400e3;

// Every byte the Ticket Center stores in DATA_DIR (tickets.json, ticket-privacy.json, files incl. .unreferenced).
function stored(dir) {
  let out = '';
  for (const f of fs.readdirSync(dir, { recursive: true })) {
    const p = path.join(dir, f);
    if (fs.statSync(p).isFile() && /^(tickets\.json|ticket-privacy\.json|ticket-files)/.test(f)) out += fs.readFileSync(p, 'latin1') + '\n';
  }
  return out;
}
const assertGone = (dir, needles, label) => { const s = stored(dir).toLowerCase(); for (const n of needles) assert.ok(!s.includes(String(n).toLowerCase()), `${label}: "${n}" still stored`); };
function copyTicketData(from, to) {
  fs.mkdirSync(to, { recursive: true });
  fs.copyFileSync(path.join(from, 'tickets.json'), path.join(to, 'tickets.json'));
  fs.cpSync(path.join(from, 'ticket-files'), path.join(to, 'ticket-files'), { recursive: true });
}
function restoreTicketData(backup, dir) {
  fs.rmSync(path.join(dir, 'ticket-files'), { recursive: true, force: true });
  copyTicketData(backup, dir);
}

// Kira (K) is an officer who works on tickets and will be erased by the identity lifecycle; Leadra (L) and Otto (O)
// stay. Memberly is a member only mentioned in text. Shadowfang is Kira's character name.
function seed(h) {
  let t1 = h.ok('POST', '/api/tickets', L, { title: 'Overlay bug seen by Kira', type: 'Bug Report',
    description: `Kira saw it with Shadowfang; <@${K}> has the log. Avatar https://cdn.discordapp.com/avatars/${K}/${AVATAR}.png`, diagnostics: `user Kira (${K})` });
  t1 = h.ok('POST', `/api/tickets/${t1.id}/comments`, K, { text: 'Kira here: confirmed' });
  t1 = h.ok('PUT', `/api/tickets/${t1.id}`, L, { rev: t1.rev, assignee: K });
  t1 = h.ok('POST', `/api/tickets/${t1.id}/attachments`, K, { rev: t1.rev, name: 'kira-capture.png', data: b64(png({ text: '' })) });
  t1 = h.ok('POST', `/api/tickets/${t1.id}/attachments`, K, { rev: t1.rev, name: 'kira.log', data: b64(Buffer.from(`21:04 Kira (${K}) reconnect\n21:05 Shadowfang joined\n`)) });
  // Ticket 2: Otto's ticket that only mentions Kira, with Otto's own screenshot.
  let t2 = h.ok('POST', '/api/tickets', O, { title: 'AFK detection', description: 'Memberly reported that Kira was AFK during the raid.' });
  t2 = h.ok('POST', `/api/tickets/${t2.id}/attachments`, O, { rev: t2.rev, name: 'overlay.png', data: b64(png({ text: '' })) });
  // Ticket 3: unrelated.
  let t3 = h.ok('POST', '/api/tickets', O, { title: 'Tooltip typo', description: 'Otto noticed a typo.' });
  t3 = h.ok('POST', `/api/tickets/${t3.id}/attachments`, O, { rev: t3.rev, name: 'typo.png', data: b64(png({ text: '' })) });
  return { t1: t1.id, t2: t2.id, t3: t3.id };
}
// Leadra is also a GuildHub administrator (K2): only administrators complete privacy reviews (Decision 17).
const people = () => ({ [L]: { name: 'Leadra', officer: true, admin: true }, [O]: { name: 'Otto', officer: true }, [K]: { name: 'Kira', officer: true } });
const payload = (extra = {}) => ({ key: K, ref: 'a'.repeat(64), names: ['Kira', 'Shadowfang'], trigger: 'ban', opId: 'op-0001', ...extra });

// ------------------------------------------------------------------ identity lifecycle hook
// r8 item 12: free text flagged at the erasure is withheld from the officer view until the administrator's free-text
// review; the anonymized TEXT is read where the administrator reads it (GET /api/tickets/review/:tid/text), like the log
// file above it. storedTicket(): the stored copy, for checks that are about what is stored.
const storedTicket = (h, id) => JSON.parse(h.read('tickets.json')).tickets.find((t) => t.id === id);
const WITHHELD = '[Withheld until an administrator completes the privacy review of this text]';
test('hook: anonymizes at once, with the account record already deleted, using the names in the payload', async () => {
  const h = inProcess({ people: people() });
  try {
    const T = seed(h);
    delete h.people[K];                                         // the lifecycle removed the account before the hook ran
    const before3 = h.ok('GET', `/api/tickets/${T.t3}`, L);
    const res = h.tc.identityErased(payload());
    assert.deepEqual(res, { deferred: false, tickets: 2 });
    const t1 = h.ok('GET', `/api/tickets/${T.t1}`, L), t2 = h.ok('GET', `/api/tickets/${T.t2}`, L), t3 = h.ok('GET', `/api/tickets/${T.t3}`, L);
    assert.equal(t1.createdBy, 'Leadra', 'other officers keep their records');
    assert.deepEqual(t1.assignee, { key: null, name: ANON, anonymized: true });
    assert.equal(t1.title, `Overlay bug seen by ${ANON}`);
    const rv1 = await h.ok('GET', `/api/tickets/review/${T.t1}/text`, L);
    assert.equal(rv1.fields.description, `${ANON} saw it with ${ANON}; ${ANON} has the log. Avatar ${P.IMG}`);
    assert.equal(rv1.fields.diagnostics, `user ${ANON} (${ANON})`);
    assert.equal(t1.description, WITHHELD, 'r8 item 12: withheld from officers until reviewed');
    const note = t1.comments[0];
    assert.equal(note.author, ANON); assert.equal(rv1.comments[0].text, `${ANON} here: confirmed`); assert.ok(note.anonymized && !note.mine && note.withheld);
    assert.ok(t1.attachments.every((a) => a.by === ANON), 'upload attribution');
    assert.equal(t1.attachments[0].name, `${ANON}-capture.png`, 'attachment file name');
    assert.ok(t1.history.some((x) => x.action === 'Assigned to ' + ANON));
    assert.ok(t1.history.some((x) => x.author === 'System' && /privacy erasure/.test(x.action)));
    // Decision 17 (S3): the rewritten log is restricted for officers until the administrator review; read it there.
    assert.equal(h.call('GET', `/api/tickets/${T.t1}/attachments/${t1.attachments[1].id}`, L).status, 403, 'restricted for officers');
    const log = await h.ok('GET', `/api/tickets/review/${T.t1}/${t1.attachments[1].id}/file`, L);
    assert.equal(log.body.toString(), `21:04 ${ANON} (${ANON}) reconnect\n21:05 ${ANON} joined\n`, 'stored diagnostic log');
    assert.equal(t1.attachments[0].review, 'pending');
    // Otto's ticket only mentions Kira: text replaced, Otto's own screenshot goes to privacy review.
    assert.equal((await h.ok('GET', `/api/tickets/review/${T.t2}/text`, L)).fields.description, `Memberly reported that ${ANON} was AFK during the raid.`);
    assert.equal(t2.createdBy, 'Otto');
    assert.equal(t2.attachments[0].by, 'Otto'); assert.equal(t2.attachments[0].review, 'pending', "other officer's screenshot flagged");
    assert.deepEqual(t3, before3, 'unrelated ticket untouched');
    // Nothing of Kira left in Ticket Center storage (names, Discord ID, profile-image hash).
    assertGone(h.dir, ['Kira', K, 'Shadowfang', AVATAR], 'after hook');
    assert.ok(stored(h.dir).includes('Leadra') && stored(h.dir).includes('Memberly'));
    const reg = JSON.parse(h.read('ticket-privacy.json'));
    assert.ok(reg.erased[P.hashKey(K)], 'identity marker persisted');
    assert.equal(Object.keys(reg.names).length, 2, 'two keyed name markers (no names)');
    // Audit: that it happened, not who.
    const a = h.audits.filter((x) => x.action === 'ticket.privacy.erasure');
    assert.equal(a.length, 1);
    assert.match(a[0].text, /ban; 2 ticket\(s\); operation op-0001/);
    assert.ok(!/Kira|Shadowfang/.test(a[0].text) && !a[0].text.includes(K));
    // Export after the erasure: no name or ID either. r9 item 10 (INS-026 Option A): the anonymized free text awaits the
    // privacy review, so the external-AI export is blocked (was: a ZIP without names and without the screenshot);
    // attachments are never exported.
    const pv = h.ok('GET', `/api/tickets/${T.t1}/export-preview`, L);
    const dl = h.call('GET', `/api/tickets/${T.t1}/download?rev=${t1.rev}`, L);
    assert.equal(pv.blocked, true); assert.equal(dl.status, 409);
    const all = JSON.stringify([pv, dl.error || '']);
    assert.ok(!/kira|shadowfang/i.test(all) && !all.includes(K));
    assert.equal(pv.screenshots, 0, 'no screenshot is ever exported');
  } finally { h.close(); }
});

test('hook: idempotent - a repeated call changes nothing, writes nothing and audits nothing', async () => {
  const h = inProcess({ people: people() });
  try {
    const T = seed(h);
    delete h.people[K];
    h.tc.identityErased(payload());
    const snap = [h.read('tickets.json'), h.read('ticket-privacy.json'), h.audits.length];
    h.clock.t += 3600e3;
    assert.deepEqual(h.tc.identityErased(payload()), { deferred: false, tickets: 0 });
    assert.deepEqual(h.tc.identityErased(payload({ opId: 'op-0002', trigger: 'request' })), { deferred: false, tickets: 0 });
    h.tc.sweep();
    assert.deepEqual([h.read('tickets.json'), h.read('ticket-privacy.json'), h.audits.length], snap);
    // A reviewed screenshot is not flagged again by a repeated hook.
    const t2 = h.ok('GET', `/api/tickets/${T.t2}`, L);
    await h.ok('POST', `/api/tickets/${T.t2}/attachments/${t2.attachments[0].id}/review`, L, { rev: t2.rev });   // administrator route (async)
    h.tc.identityErased(payload());
    assert.equal(h.ok('GET', `/api/tickets/${T.t2}`, L).attachments[0].review, 'reviewed');
    // Invalid payloads are refused without side effects.
    for (const bad of [null, {}, { key: '' }, { key: '\u0000name:x' }]) assert.throws(() => h.tc.identityErased(bad), TypeError);
  } finally { h.close(); }
});

test('hook: a same-named active officer is not anonymized; tickets mentioning the shared name get a screenshot review', () => {
  const h = inProcess({ people: { ...people(), [K2]: { name: 'Kira', officer: true } } });
  try {
    const T = seed(h);
    let t4 = h.ok('POST', '/api/tickets', K2, { title: 'Party sync', description: 'Kira (the other one) will check.' });
    t4 = h.ok('POST', `/api/tickets/${t4.id}/comments`, K2, { text: 'On it.' });
    let t5 = h.ok('POST', '/api/tickets', L, { title: 'Ask Kira', description: 'Kira knows the raid setup.' });
    t5 = h.ok('POST', `/api/tickets/${t5.id}/attachments`, L, { rev: t5.rev, name: 'raid.png', data: b64(png({ text: '' })) });
    delete h.people[K];
    h.tc.identityErased(payload());
    const one = h.ok('GET', `/api/tickets/${T.t1}`, L);
    assert.equal(one.comments[0].author, ANON, 'the erased person is anonymized by account key');
    assert.equal(one.assignee.name, ANON);
    const four = h.ok('GET', `/api/tickets/${t4.id}`, K2);
    assert.equal(four.createdBy, 'Kira'); assert.equal(four.comments[0].author, 'Kira'); assert.ok(four.comments[0].mine, 'active officer keeps her identity');
    assert.equal(four.description, 'Kira (the other one) will check.', 'shared name left alone in text');
    const five = h.ok('GET', `/api/tickets/${t5.id}`, L);
    assert.equal(five.description, 'Kira knows the raid setup.');
    assert.equal(five.attachments[0].review, 'pending', 'ambiguous mention: screenshot reviewed before export');
    assert.ok(h.ok('GET', '/api/tickets', L).assignable.some((p) => p.key === K2 && p.name === 'Kira'));
    assert.ok(!stored(h.dir).includes(K), 'Discord ID of the erased person removed');
  } finally { h.close(); }
});

test('hook: an older ticket backup restored after the erasure is anonymized again at start-up (names, mentions, logs)', () => {
  const h = inProcess({ people: people() });
  const backup = h.dir + '-backup';
  try {
    const T = seed(h);
    copyTicketData(h.dir, backup);                              // ticket backup before the erasure
    delete h.people[K];
    h.tc.identityErased(payload());
    h.clock.t += 2 * DAY;
    // Later work (after the erasure) by others must survive the restore check.
    const t3 = h.ok('POST', `/api/tickets/${T.t3}/comments`, O, { text: 'Fixed in build 7.' });
    assert.ok(t3);
    restoreTicketData(backup, h.dir);                           // operator restores the older backup; privacy file kept
    assert.ok(stored(h.dir).includes('Shadowfang'), 'precondition: restored data has the names');
    h.restart();
    assertGone(h.dir, ['Kira', K, 'Shadowfang', AVATAR], 'after restore');
    const two = h.ok('GET', `/api/tickets/${T.t2}`, L);
    assert.equal(storedTicket(h, T.t2).description, `Memberly reported that ${ANON} was AFK during the raid.`, 'mention-only person re-anonymized via keyed name markers');
    assert.equal(two.description, WITHHELD, 'r8 item 12: restricted until the free-text review');
    assert.equal(two.attachments[0].review, 'pending');
    // A second restart does not change anything further.
    const snap = h.read('tickets.json');
    h.restart();
    assert.equal(h.read('tickets.json'), snap);
  } finally { h.close(); fs.rmSync(backup, { recursive: true, force: true }); }
});

test('hook: while tickets.json is unreadable only the markers are stored; the next readable start anonymizes', () => {
  const h = inProcess({ people: people() });
  const backup = h.dir + '-backup';
  try {
    seed(h);
    copyTicketData(h.dir, backup);
    fs.writeFileSync(path.join(h.dir, 'tickets.json'), '{broken');
    h.restart();
    assert.equal(h.call('GET', '/api/tickets', L).status, 503);
    delete h.people[K];
    assert.deepEqual(h.tc.identityErased(payload()), { deferred: true, tickets: 0 });
    assert.equal(fs.readFileSync(path.join(h.dir, 'tickets.json'), 'utf8'), '{broken', 'unreadable file left untouched');
    restoreTicketData(backup, h.dir);
    h.restart();
    assertGone(h.dir, ['Kira', K, 'Shadowfang'], 'after recovery');
  } finally { h.close(); fs.rmSync(backup, { recursive: true, force: true }); }
});

test('hook: a save failure is reported to the lifecycle (throws) so the operation stays pending', () => {
  const h = inProcess({ people: people() });
  try {
    seed(h);
    delete h.people[K];
    fs.mkdirSync(path.join(h.dir, 'ticket-privacy.json'));     // the marker file cannot be written
    assert.throws(() => h.tc.identityErased(payload()), /markers could not be saved/);
    assert.ok(stored(h.dir).includes('Shadowfang'), 'nothing anonymized without durable markers');
    fs.rmSync(path.join(h.dir, 'ticket-privacy.json'), { recursive: true });
    assert.equal(h.tc.identityErased(payload()).tickets, 2, 'retry succeeds');
  } finally { h.close(); }
});

test('wiring: server.js registers the Ticket Center handler on hooks.identityErased', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  assert.match(src, /const hooks = \{[^}]*identityErased: \[\]/);
  assert.match(src, /hooks\.identityErased\.push\(\(payload\) => tickets\.identityErased\(payload\)\)/);
});

// ------------------------------------------------------------------ ticket-privacy.json resilience
test('resilience: loss of ticket-privacy.json - identity markers come back from tickets.json; keyed name markers are lost (documented)', () => {
  const h = inProcess({ people: people() });
  const backup = h.dir + '-backup';
  try {
    const T = seed(h);
    copyTicketData(h.dir, backup);
    delete h.people[K];
    h.tc.identityErased(payload());
    fs.rmSync(path.join(h.dir, 'ticket-privacy.json'));
    h.restart();
    const reg = JSON.parse(h.read('ticket-privacy.json'));
    assert.ok(reg.erased[P.hashKey(K)], 'marker restored from tickets.json and written again');
    assert.equal(h.ok('GET', '/api/tickets/retention', L).privacyMarkers.file, 'missing');
    restoreTicketData(backup, h.dir);
    h.restart();
    const one = h.ok('GET', `/api/tickets/${T.t1}`, L);
    assert.ok(!JSON.stringify(one).includes('Kira') && !JSON.stringify(one).includes(K), 'participant re-anonymized');
    // Names the person carried as a participant are replaced in every ticket, including mention-only tickets.
    assert.equal(storedTicket(h, T.t2).description, `Memberly reported that ${ANON} was AFK during the raid.`);   // r8 item 12: stored copy (withheld from officers)
    // Known limitation: a name known only from the lifecycle payload (here the character name) needs the keyed
    // name markers, which exist only in ticket-privacy.json - lost with that file.
    assert.equal(storedTicket(h, T.t1).description, `${ANON} saw it with Shadowfang; ${ANON} has the log. Avatar ${P.IMG}`);
  } finally { h.close(); fs.rmSync(backup, { recursive: true, force: true }); }
});

test('resilience: both marker copies lost or rolled back - the privacy-store tombstone (erasedAt) still re-anonymizes participants', () => {
  const tomb = { at: null };
  const h = inProcess({ people: people(), erasedAt: (key) => (key === K ? tomb.at : null) });
  const backup = h.dir + '-backup', oldReg = h.dir + '-reg';
  try {
    const T = seed(h);
    copyTicketData(h.dir, backup);
    if (fs.existsSync(path.join(h.dir, 'ticket-privacy.json'))) fs.copyFileSync(path.join(h.dir, 'ticket-privacy.json'), oldReg);
    h.clock.t += 3600e3;
    tomb.at = new Date(h.clock.t).toISOString();               // lifecycle: tombstone first, then hook
    delete h.people[K];
    h.tc.identityErased(payload());
    h.clock.t += DAY;
    // Stale restore of everything in DATA_DIR (tickets and marker file from before the erasure).
    restoreTicketData(backup, h.dir);
    fs.rmSync(path.join(h.dir, 'ticket-privacy.json'), { force: true });
    if (fs.existsSync(oldReg)) fs.copyFileSync(oldReg, path.join(h.dir, 'ticket-privacy.json'));
    h.restart();
    const one = h.ok('GET', `/api/tickets/${T.t1}`, L);
    assert.ok(!JSON.stringify(one).includes('Kira') && !JSON.stringify(one).includes(K), 'participant re-anonymized from the tombstone');
    assert.ok(JSON.parse(h.read('ticket-privacy.json')).erased[P.hashKey(K)], 'marker re-created');
    assert.ok(h.audits.some((a) => a.action === 'ticket.privacy.anonymize' && /tombstone/.test(a.text)));
  } finally { h.close(); fs.rmSync(backup, { recursive: true, force: true }); fs.rmSync(oldReg, { force: true }); }
});

test('resilience: a corrupt ticket-privacy.json is kept aside, the Ticket Center keeps working and markers from tickets.json apply', () => {
  const h = inProcess({ people: people() });
  const backup = h.dir + '-backup';
  try {
    const T = seed(h);
    copyTicketData(h.dir, backup);
    delete h.people[K];
    h.tc.identityErased(payload());
    // Worst case: the marker file is damaged AND an older ticket backup (without markers) is restored together.
    fs.writeFileSync(path.join(h.dir, 'ticket-privacy.json'), '{"erased": [garbage');
    restoreTicketData(backup, h.dir);
    h.restart();
    assert.equal(h.call('GET', '/api/tickets', L).status, 200, 'Ticket Center still serves');
    const aside = fs.readdirSync(h.dir).filter((f) => f.startsWith('ticket-privacy.json.unreadable-'));
    assert.equal(aside.length, 1, 'damaged file kept for inspection, not deleted');
    assert.equal(h.ok('GET', '/api/tickets/retention', L).privacyMarkers.file, 'unreadable');
    // With markers in neither file and no tombstone source wired, a restored participant is visible again: this
    // is the documented fail-open gap that erasedAt closes (previous test).
    assert.ok(JSON.stringify(h.ok('GET', `/api/tickets/${T.t1}`, L)).includes('Kira'));
  } finally { h.close(); fs.rmSync(backup, { recursive: true, force: true }); }
});

test('resilience: a corrupt ticket-privacy.json with current tickets.json - identity markers recovered and the file rewritten', () => {
  const h = inProcess({ people: people() });
  try {
    seed(h);
    delete h.people[K];
    h.tc.identityErased(payload());
    fs.writeFileSync(path.join(h.dir, 'ticket-privacy.json'), 'not json');
    h.restart();
    const reg = JSON.parse(h.read('ticket-privacy.json'));
    assert.ok(reg.erased[P.hashKey(K)], 'rewritten from tickets.json markers');
    assertGone(h.dir, ['Kira', K, 'Shadowfang'], 'after corrupt marker file');
  } finally { h.close(); }
});

test('resilience: stale ticket-privacy.json (older copy) with current tickets.json - markers are merged, not lost', () => {
  const h = inProcess({ people: people() });
  const oldReg = h.dir + '-reg';
  try {
    seed(h);
    fs.writeFileSync(oldReg, JSON.stringify({ format: 1, erased: {}, pending: {} }));
    delete h.people[K];
    h.tc.identityErased(payload());
    fs.copyFileSync(oldReg, path.join(h.dir, 'ticket-privacy.json'));
    h.restart();
    assert.ok(JSON.parse(h.read('ticket-privacy.json')).erased[P.hashKey(K)]);
    assertGone(h.dir, ['Kira', K], 'after stale marker restore');
  } finally { h.close(); fs.rmSync(oldReg, { force: true }); }
});

// ------------------------------------------------------------------ retention
function closeTicket(h, id) {
  let t = h.ok('GET', `/api/tickets/${id}`, L);
  t = h.ok('PUT', `/api/tickets/${id}`, L, { rev: t.rev, status: 'Resolved' });
  return h.ok('PUT', `/api/tickets/${id}`, L, { rev: t.rev, status: 'Closed' });
}
function oldUnreferenced(h, ageDays) {
  const name = new Date(h.clock.t - ageDays * DAY).toISOString().replace(/[:.]/g, '-');
  const d = path.join(h.dir, 'ticket-files', '.unreferenced', name, 'TKT-0099');
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, 'aaaaaaaaaaaaaaaa.png'), png());
  return name;
}

// Decision 17/18 (S3): unresolved restricted attachments are no longer an awaiting-policy category - they are deleted at
// their fixed review deadline (retention setting 'unreviewedAttachments', default 14 days). The other two stay off.
test('retention: unset periods = awaiting-policy, nothing is deleted automatically however old', () => {
  const h = inProcess({ people: people() });
  try {
    const T = seed(h);
    closeTicket(h, T.t3);
    delete h.people[K]; h.tc.identityErased(payload());     // screenshots pending review
    oldUnreferenced(h, 900);
    h.clock.t += 3650 * DAY;
    const st = h.ok('GET', '/api/tickets/retention', L);
    for (const k of ['closedTickets', 'unreferencedFiles']) { assert.equal(st.policies[k].state, 'awaiting-policy', k); assert.equal(st.policies[k].days, null); assert.equal(st.policies[k].due, 0); }
    assert.equal(st.policies.closedTickets.env, 'TICKET_CLOSED_RETENTION_DAYS');
    assert.deepEqual([st.policies.reviewScreenshots.state, st.policies.reviewScreenshots.days, st.policies.reviewScreenshots.due], ['configured', 14, 3], 'D17: 3 restricted attachments past their deadline');
    assert.equal(st.policies.unreferencedFiles.env, 'TICKET_UNREFERENCED_RETENTION_DAYS');
    assert.equal(st.policies.unreferencedFiles.folders, 1);
    const r = h.tc.runRetention();
    assert.deepEqual([r.closedTicketsDeleted, r.reviewScreenshotsDeleted, r.unreferencedFoldersPurged], [0, 3, 0]);
    assert.equal(r.reviewTextsRemoved, 2, 'r8 item 12: the flagged free text of t1 and t2 shares the deadline');
    const before = stored(h.dir);
    h.restart();
    assert.equal(stored(h.dir), before, 'nothing else deleted');
    assert.equal(h.ok('GET', `/api/tickets/${T.t3}`, L).status, 'Closed', 'closed ticket kept (awaiting policy)');
    assert.deepEqual(h.audits.filter((a) => /^ticket\.retention/.test(a.action)).map((a) => a.action), ['ticket.retention.screenshots', 'ticket.retention.text']);   // r8 item 12
    // Invalid values are not guessed either.
    const bad = inProcess({ retention: { closedDays: '0', reviewScreenshotDays: 'abc', unreferencedDays: '-3' } });
    const s2 = bad.ok('GET', '/api/tickets/retention', L);
    for (const k of ['closedTickets', 'unreferencedFiles']) assert.deepEqual([s2.policies[k].state, s2.policies[k].invalid], ['awaiting-policy', true]);
    assert.equal(s2.policies.reviewScreenshots.days, 14, 'the superseded env value is ignored');
    bad.close();
  } finally { h.close(); }
});

// S3: the 10-day review period comes from the retention setting 'unreviewedAttachments' (D18) instead of the superseded
// TICKET_REVIEW_SCREENSHOT_RETENTION_DAYS; the log of t1 is restricted as well (D17) and is kept in the review too.
test('retention: configured periods delete only what is due (closed tickets, unreviewed screenshots, unreferenced files), audited', async () => {
  const h = inProcess({ people: people(), retention: { closedDays: '30', unreferencedDays: '5' }, settings: { unreviewedAttachments: 10 } });
  try {
    const T = seed(h);
    closeTicket(h, T.t3);                                      // closed at day 0
    delete h.people[K]; h.tc.identityErased(payload());      // t1 and t2 screenshots pending since day 0
    let t1 = h.ok('GET', `/api/tickets/${T.t1}`, L);
    h.clock.t += 9 * DAY;
    const unrefOld = oldUnreferenced(h, 6), unrefNew = oldUnreferenced(h, 1);
    // Reviewed in time: kept.
    t1 = await h.ok('POST', `/api/tickets/${T.t1}/attachments/${t1.attachments[0].id}/review`, L, { rev: t1.rev });
    t1 = h.ok('GET', `/api/tickets/${T.t1}`, L);
    await h.ok('POST', `/api/tickets/review/${T.t1}/${t1.attachments[1].id}`, L, { rev: t1.rev, action: 'keep' });
    let r = h.tc.runRetention();
    assert.deepEqual([r.closedTicketsDeleted, r.reviewScreenshotsDeleted, r.unreferencedFoldersPurged], [0, 0, 1]);
    assert.ok(!fs.existsSync(path.join(h.dir, 'ticket-files', '.unreferenced', unrefOld)));
    assert.ok(fs.existsSync(path.join(h.dir, 'ticket-files', '.unreferenced', unrefNew)), 'younger folder kept');
    h.clock.t += 2 * DAY;                                      // day 11
    const shot = h.ok('GET', `/api/tickets/${T.t2}`, L).attachments[0];
    r = h.tc.runRetention();
    assert.equal(r.reviewScreenshotsDeleted, 1);
    const two = h.ok('GET', `/api/tickets/${T.t2}`, L);
    assert.equal(two.attachments.length, 0);
    assert.ok(two.history.some((x) => x.author === 'System' && /Retention: deleted a screenshot/.test(x.action)));
    assert.ok(!fs.existsSync(path.join(h.dir, 'ticket-files', T.t2, shot.id + '.png')), 'file removed');
    assert.equal(h.ok('GET', `/api/tickets/${T.t1}`, L).attachments.length, 2, 'reviewed screenshot kept');
    assert.ok(fs.existsSync(path.join(h.dir, 'ticket-files', T.t3)));
    h.clock.t += 20 * DAY;                                     // day 31
    r = h.tc.runRetention();
    assert.equal(r.closedTicketsDeleted, 1);
    assert.equal(h.call('GET', `/api/tickets/${T.t3}`, L).status, 404);
    assert.ok(!fs.existsSync(path.join(h.dir, 'ticket-files', T.t3)), 'attachments of the deleted ticket removed');
    assert.equal(h.ok('GET', '/api/tickets', L).total, 2, 'open tickets are never deleted by retention');
    const acts = h.audits.filter((a) => /^ticket\.retention/.test(a.action)).map((a) => a.action);
    assert.equal(r.unreferencedFoldersPurged, 1, 'the younger folder is due by now');
    assert.ok(!fs.existsSync(path.join(h.dir, 'ticket-files', '.unreferenced', unrefNew)));
    assert.deepEqual(acts, ['ticket.retention.purge', 'ticket.retention.screenshots', 'ticket.retention.text', 'ticket.retention.delete', 'ticket.retention.purge']);   // r8 item 12: unreviewed free text expires with the attachments (day 10)
    const st = h.ok('GET', '/api/tickets/retention', L);
    assert.equal(st.policies.closedTickets.state, 'configured'); assert.equal(st.policies.closedTickets.days, 30);
    assert.ok(st.lastRun && st.lastRun.closedTicketsDeleted === 1);
  } finally { h.close(); }
});

// r8 item 10 (owner clarification O2): the purge and the permanent deletion are administrator routes now (async
// admin.needAdmin in this in-process harness, so the calls are awaited). Leadra (L) is the administrator; the plain
// officer Otto (O) gets 403 for both. Every other assertion is unchanged.
test('retention: administrator purge of unreferenced files and permanent ticket deletion (O2: plain officers 403)', async () => {
  const h = inProcess({ people: people() });
  try {
    const T = seed(h);
    oldUnreferenced(h, 3);
    assert.equal((await h.call('POST', '/api/tickets/retention/purge-unreferenced', O, { confirm: true, olderThanDays: 0 })).status, 403, 'O2: plain officer cannot purge');
    assert.equal((await h.call('POST', '/api/tickets/retention/purge-unreferenced', L, { olderThanDays: 0 })).status, 400, 'needs confirmation');
    assert.equal((await h.call('POST', '/api/tickets/retention/purge-unreferenced', L, { confirm: true })).status, 400, 'no configured period: officer must give one');
    assert.equal((await h.call('POST', '/api/tickets/retention/purge-unreferenced', L, { confirm: true, olderThanDays: -1 })).status, 400);
    assert.deepEqual(await h.ok('POST', '/api/tickets/retention/purge-unreferenced', L, { confirm: true, olderThanDays: 5 }), { ok: true, folders: 0, files: 0, olderThanDays: 5 });
    assert.deepEqual(await h.ok('POST', '/api/tickets/retention/purge-unreferenced', L, { confirm: true, olderThanDays: 0 }), { ok: true, folders: 1, files: 1, olderThanDays: 0 });
    assert.equal(h.audits.filter((a) => a.action === 'ticket.retention.purge').length, 2);
    // Ticket deletion: must repeat the ID and name the current revision.
    const t1 = h.ok('GET', `/api/tickets/${T.t1}`, L);
    assert.equal((await h.call('DELETE', `/api/tickets/${T.t1}?rev=${t1.rev}&confirm=${T.t1}`, O)).status, 403, 'O2: plain officer cannot delete permanently');
    assert.equal((await h.call('DELETE', `/api/tickets/${T.t1}?rev=${t1.rev}`, L)).status, 400);
    assert.equal((await h.call('DELETE', `/api/tickets/${T.t1}?rev=${t1.rev}&confirm=${T.t2}`, L)).status, 400);
    assert.equal((await h.call('DELETE', `/api/tickets/${T.t1}?rev=${t1.rev - 1}&confirm=${T.t1}`, L)).status, 409);
    assert.equal((await h.call('DELETE', '/api/tickets/TKT-9999?rev=1&confirm=TKT-9999', L)).status, 404);
    assert.deepEqual(await h.ok('DELETE', `/api/tickets/${T.t1}?rev=${t1.rev}&confirm=${T.t1}`, L), { ok: true, id: T.t1, files: 2 });
    assert.equal(h.call('GET', `/api/tickets/${T.t1}`, L).status, 404);
    assert.ok(!fs.existsSync(path.join(h.dir, 'ticket-files', T.t1)));
    assert.ok(!h.read('tickets.json').includes('Overlay bug'), 'content gone from tickets.json');
    const a = h.audits.find((x) => x.action === 'ticket.delete');
    assert.match(a.text, new RegExp(`Leadra permanently deleted ${T.t1} and 2 attachment file\\(s\\)\\.`));
    assert.ok(!/Overlay/.test(JSON.stringify(a)), 'audit without ticket content');
    // IDs are never reused; a restart does not resurrect it.
    const n = h.ok('POST', '/api/tickets', L, { title: 'New', description: 'x' });
    assert.notEqual(n.id, T.t1);
    h.restart();
    assert.equal(h.call('GET', `/api/tickets/${T.t1}`, L).status, 404);
    // Individual attachment deletion (existing route) still works and is audited.
    // r9 item 6 (O2 sibling): permanent attachment deletion is administrator-only - the now-async admin route is awaited
    // and the plain officer O gets 403 (was: officer route, called synchronously by the administrator L).
    const t2 = h.ok('GET', `/api/tickets/${T.t2}`, L);
    assert.equal((await h.call('DELETE', `/api/tickets/${T.t2}/attachments/${t2.attachments[0].id}?rev=${t2.rev}`, O)).status, 403, 'r9: plain officer cannot delete an attachment');
    const t2after = await h.ok('DELETE', `/api/tickets/${T.t2}/attachments/${t2.attachments[0].id}?rev=${t2.rev}`, L);
    assert.ok(!t2after.attachments.some((a) => a.id === t2.attachments[0].id));
    assert.match(t2after.history.at(-1).action, /Deleted attachment "/, 'recorded in the history (moved from tickets.test)');
    assert.ok(h.audits.some((x) => x.action === 'ticket.attachment.delete'));
    assert.ok(!fs.existsSync(path.join(h.dir, 'ticket-files', T.t2, t2.attachments[0].id + '.png')));
  } finally { h.close(); }
});

// ------------------------------------------------------------------ export: local download only, no credentials
test('export: a log attachment with token-like strings leaves the export copy without them; stored file unchanged; no network code', () => {
  const h = inProcess({ people: people() });
  try {
    const FAKE = ['ghp_FAKEaaaaBBBBccccDDDDeeeeFFFFgggg1234', 'AKIAFAKEFAKEFAKE1234', 'sk-proj-FAKEfakeFAKEfake1234567890', 'glpat-FAKEfakeFAKE12345678',
      'xoxb-1234567890-0987654321-FAKEfakeFAKEfake', 'MTIzNDU2Nzg5MDEyMzQ1Njc4OQ.GaBcDe.abcdefghijklmnopqrstuvwxyz0123', 's%3Afake-session.Sig123', 'hunter2-fake',
      'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.c2lnbmF0dXJlc2ln'];
    const logText = [`Authorization: Bearer ${FAKE[0]}`, `aws ${FAKE[1]}`, `openai ${FAKE[2]}`, `gitlab ${FAKE[3]}`, `slack ${FAKE[4]}`, `bot ${FAKE[5]}`,
      `Cookie-less line gh_session=${FAKE[6]}`, `password: ${FAKE[7]}`, `jwt ${FAKE[8]}`, 'plain line stays'].join('\n') + '\n';
    let t = h.ok('POST', '/api/tickets', L, { title: 'Login loop', description: `Token in text: ${FAKE[0]} and ${FAKE[1]}`, diagnostics: `DISCORD_BOT_TOKEN=${FAKE[5]}` });
    t = h.ok('POST', `/api/tickets/${t.id}/attachments`, L, { rev: t.rev, name: 'server.log', data: b64(Buffer.from(logText)) });
    // r9 item 10 (INS-026 Option A): secrets are no longer redacted into a shareable copy - their presence BLOCKS the
    // external-AI export (was: redacted ZIP with a sanitised log copy). The refusal names kinds and fields, never values.
    const pv = h.ok('GET', `/api/tickets/${t.id}/export-preview`, L);
    assert.equal(pv.blocked, true);
    const kinds = new Set(pv.reasons.map((r) => r.kind));
    assert.ok(kinds.size >= 3, [...kinds].join(', '));
    assert.ok(pv.reasons.some((r) => r.field === 'description') && pv.reasons.some((r) => r.field === 'diagnostics'));
    const out = h.call('GET', `/api/tickets/${t.id}/download?rev=${pv.rev}`, L);
    assert.equal(out.status, 409, 'blocked - no override');
    const all = JSON.stringify([pv, out.error || '']);
    for (const f of FAKE) assert.ok(!all.includes(f), 'refusal still contains ' + f);
    assert.ok(h.audits.some((x) => x.action === 'ticket.export.blocked'));
    void BINARY;
    // The stored log is the original (redaction happens only in the export copy).
    const att = h.ok('GET', `/api/tickets/${t.id}`, L).attachments[0];
    assert.equal(h.ok('GET', `/api/tickets/${t.id}/attachments/${att.id}`, L).body.toString(), logText);
  } finally { h.close(); }
  // No automatic transmission: the Ticket Center modules open no network connection of their own.
  for (const f of ['server-tickets.js', 'tickets-export.js', 'tickets-privacy.js']) {
    const src = fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
    assert.doesNotMatch(src, /require\(['"](?:node:)?(?:http|https|net|tls|dgram|child_process)['"]\)|\bfetch\(/, f);
  }
  const ui = fs.readFileSync(path.join(__dirname, '..', 'public', 'tickets.js'), 'utf8');
  assert.equal((ui.match(/\bfetch\(/g) || []).length, 1, 'client: one same-origin file fetch');
  assert.match(ui, /fetch\(path, \{ credentials: 'same-origin'/);
  assert.doesNotMatch(ui, /sendBeacon|WebSocket|XMLHttpRequest|https?:\/\//);
});

// ------------------------------------------------------------------ authorization of the new routes (real server)
const GUILD = '111111111111111111', ALLIANCE = '222222222222222222', ALLY_ROLE = '910000000000000001';
const gid = (n) => '2100000000000001' + String(n).padStart(2, '0');
const U = { OFF: gid(1), MEM: gid(2), APPL: gid(3), ADM: gid(4) };   // r8 item 10 (O2): ADM is the allowlisted administrator
let G, T;
const C = {};
before(async () => {
  const mk = (uid, name, extra = {}) => ({ id: uid, name, username: name.toLowerCase(), avatar: '', role: 'member', inGuild: true, accepted: true, ...extra });
  const users = { [U.OFF]: mk(U.OFF, 'Off'), [U.MEM]: mk(U.MEM, 'Mem'), [U.APPL]: mk(U.APPL, 'Applicant', { role: 'applicant', applicant: true, accepted: false, inGuild: false }), [U.ADM]: mk(U.ADM, 'Adm') };
  G = await startGuild({ seed: { nextId: 100, users, members: [], events: [], points: [], settings: { officerUserIds: [], applications: { enabled: true }, branding: {} } },
    secret: 'tickets-lifecycle-test-secret-not-real', guild: GUILD, alliance: ALLIANCE,
    env: { DISCORD_OFFICER_USER_IDS: U.OFF, DISCORD_ADMIN_USER_IDS: U.ADM, ALLIANCE_OFFICER_ROLE_IDS: ALLY_ROLE, TICKET_CLOSED_RETENTION_DAYS: '', TICKET_UNREFERENCED_RETENTION_DAYS: '' } });
  C.OFF = await G.login(U.OFF); C.MEM = await G.login(U.MEM); C.APPL = await G.login(U.APPL, [], { inGuild: false }); C.ADM = await G.login(U.ADM);
  C.PARTNER = G.mint({ key: '300000000000000001', name: 'Partner', role: 'alliance', allianceGuildId: ALLIANCE, allianceRoles: [ALLY_ROLE], discord: true, exp: Date.now() + 3600e3 });
  C.FORGED = G.mint({ key: U.MEM, name: 'Mem', role: 'officer', discord: true, exp: Date.now() + 3600e3 });
  T = (await G.api('POST', '/api/tickets', { cookie: C.OFF, body: { title: 'Delete me', description: 'x' } })).json;
  assert.equal(T.id, 'TKT-0001');
});
after(async () => { if (G) await G.close(); });

test('authz: deletion, purge and retention routes refuse member, applicant, alliance partner, forged claim and anonymous', async () => {
  const urls = [['GET', '/api/tickets/retention'], ['POST', '/api/tickets/retention/purge-unreferenced'], ['DELETE', `/api/tickets/${T.id}?rev=${T.rev}&confirm=${T.id}`]];
  const bad = [];
  for (const [who, cookie] of [['member', C.MEM], ['applicant', C.APPL], ['partner', C.PARTNER], ['forged officer claim', C.FORGED], ['anonymous', undefined]]) {
    for (const [m, u] of urls) {
      const r = await G.api(m, u, { cookie, body: m === 'POST' ? { confirm: true, olderThanDays: 0 } : undefined });
      if (![401, 403].includes(r.status)) bad.push(`${who} ${m} ${u} -> ${r.status}`);
    }
  }
  assert.deepEqual(bad, []);
  assert.equal((await G.api('GET', `/api/tickets/${T.id}`, { cookie: C.OFF })).status, 200, 'ticket survived every refused request');
  // Cross-site deletion with a valid officer cookie is refused by the router (CSRF).
  assert.equal((await G.api('DELETE', `/api/tickets/${T.id}?rev=${T.rev}&confirm=${T.id}`, { cookie: C.OFF, headers: { Origin: 'https://evil.example' } })).status, 403);
  // The officer: policy state is awaiting-policy (empty env = unset). r8 item 10 (O2): permanent deletion is
  // administrator-only - the officer gets 403, the allowlisted administrator deletes (was: the officer deletes).
  const st = (await G.api('GET', '/api/tickets/retention', { cookie: C.OFF })).json;
  assert.equal(st.policies.closedTickets.state, 'awaiting-policy'); assert.equal(st.policies.unreferencedFiles.state, 'awaiting-policy');
  assert.equal((await G.api('DELETE', `/api/tickets/${T.id}?rev=${T.rev}&confirm=${T.id}`, { cookie: C.OFF })).status, 403, 'O2: officer cannot delete permanently');
  assert.equal((await G.api('GET', `/api/tickets/${T.id}`, { cookie: C.OFF })).status, 200);
  const del = await G.api('DELETE', `/api/tickets/${T.id}?rev=${T.rev}&confirm=${T.id}`, { cookie: C.ADM });
  assert.equal(del.status, 200, del.text);
  assert.equal((await G.api('GET', `/api/tickets/${T.id}`, { cookie: C.OFF })).status, 404);
});

test('authz: support sessions cannot delete tickets, purge files or read the retention state', async () => {
  const s = await startServer();
  try {
    const off = await s.login('Lead', 'o1');
    const t = (await s.call('/api/tickets', 'POST', { title: 'S', description: 'd' }, off)).body;
    // r8 item 11 (P3 + K2): passcode officers cannot generate support codes (403); the code is issued operator-side
    // with the server stopped (helpers/passcode-db.js), then the same support-session assertions follow.
    assert.equal((await s.call('/api/admin/support-access/generate', 'POST', {}, off)).status, 403);
    await s.stop(); const code = await require('./helpers/passcode-db').operatorSupportCode(s.dir); await s.restart();
    const login = await fetch(s.base + '/api/support/login', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: s.base }, body: JSON.stringify({ username: 'SupportAI', code }) });
    assert.equal(login.status, 200);
    const cookie = login.headers.get('set-cookie').split(';')[0];
    const H = { Cookie: cookie, 'Content-Type': 'application/json', Origin: s.base };
    assert.equal((await fetch(s.base + '/api/tickets/retention', { headers: H })).status, 403);
    assert.equal((await fetch(s.base + '/api/tickets/retention/purge-unreferenced', { method: 'POST', headers: H, body: JSON.stringify({ confirm: true, olderThanDays: 0 }) })).status, 403);
    assert.equal((await fetch(s.base + `/api/tickets/${t.id}?rev=${t.rev}&confirm=${t.id}`, { method: 'DELETE', headers: H })).status, 403);
    assert.equal((await s.call(`/api/tickets/${t.id}`, 'GET', undefined, off)).status, 200, 'ticket still there');
  } finally { await s.close(); }
});

// ------------------------------------------------------------------ unit: name markers, profile-image URLs, shared names
test('unit: keyed name markers are found again without storing the name; avatar URLs and shared names', () => {
  const secret = 'cd'.repeat(32);
  const marks = {};
  for (const n of ['Kira Lee', 'Zed']) { const m = P.nameMarker(secret, n); marks[m.hash] = { at: '2026-11-01T00:00:00.000Z', len: m.len, cs: m.cs }; }
  assert.ok(!JSON.stringify(marks).includes('Kira') && !JSON.stringify(marks).toLowerCase().includes('kira'));
  const found = P.discoverNames('ask KIRA LEE, or kira leex, or Zed; zed is not her, nor Zedd.', marks, secret).map((f) => f.name);
  assert.deepEqual(found, ['kira lee', 'Zed'], 'case-insensitive for long names, exact for 3-character names, whole words only');
  assert.deepEqual(P.discoverNames('Kira Lee', marks, 'ef'.repeat(32)), [], 'useless without the key');
  const ID = '300000000000000999';
  const r = P.rules(ID, ['Kira', 'Tank', 'Nova'], ['Nova']);
  const c = { n: 0 };
  assert.equal(P.scrub(`Kira the Tank: https://cdn.discordapp.com/avatars/${ID}/abc.png?size=64 and https://media.discordapp.net/guilds/1/users/${ID}/avatars/x.webp`, r, c),
    `${ANON} the Tank: ${P.IMG} and ${P.IMG}`);
  assert.equal(r.ambiguous.length, 1, 'shared name reported as ambiguous, not replaced');
  assert.ok(P.mentions({ created: '2026-01-01', title: 'ask nova', comments: [], history: [], attachments: [] }, r.ambiguous));
});
