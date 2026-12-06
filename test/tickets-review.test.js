'use strict';
// S3: Ticket Center Decisions 16-18 and GH-X06/GH-X07. In-process (ticket-helpers inProcess: controlled clock and stubs of
// the frozen interfaces admin.needAdmin, retention.get, maintenance.allows, privacy.accessState) plus end-to-end checks
// against the real server with fake Discord (admin allowlist, officer demotion Q4, protected operator backup).
// Fictional people, IDs and files only.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const { inProcess, readZip, png, jpeg, b64 } = require('./ticket-helpers');
const { startGuild } = require('./hf2-helpers');
const P = require('../tickets-privacy');
const X = require('../tickets-export');

const ANON = P.ANON, DAY = 86400e3;
const L = '300000000000000111', O = '300000000000000222', K = '300000000000000777';
const people = () => ({ [L]: { name: 'Leadra', officer: true, admin: true }, [O]: { name: 'Otto', officer: true }, [K]: { name: 'Kira', officer: true } });
const payload = (extra = {}) => ({ key: K, ref: 'a'.repeat(64), names: ['Kira', 'Shadowfang'], trigger: 'request', opId: 'op-0100', ...extra });
// Kira works on t1 (note, screenshot, log); t2 by Otto only mentions Kira and carries Otto's screenshot.
function seed(h) {
  let t1 = h.ok('POST', '/api/tickets', L, { title: 'Overlay bug', description: 'Kira saw it first.', diagnostics: `user Kira (${K})` });
  t1 = h.ok('POST', `/api/tickets/${t1.id}/comments`, K, { text: 'Kira here: confirmed' });
  t1 = h.ok('POST', `/api/tickets/${t1.id}/attachments`, K, { rev: t1.rev, name: 'capture.png', data: b64(png({ w: 8, h: 6, text: 'Author\u0000Kira' })) });
  t1 = h.ok('POST', `/api/tickets/${t1.id}/attachments`, K, { rev: t1.rev, name: 'client.log', data: b64(Buffer.from(`21:04 Kira (${K}) reconnect\n21:05 token=abc ok\n21:06 done\n`)) });
  let t2 = h.ok('POST', '/api/tickets', O, { title: 'AFK detection', description: 'Kira was AFK during the raid.' });
  t2 = h.ok('POST', `/api/tickets/${t2.id}/attachments`, O, { rev: t2.rev, name: 'overlay.jpg', data: b64(jpeg()) });
  return { t1: t1.id, t2: t2.id };
}
const get = (h, id) => h.ok('GET', `/api/tickets/${id}`, L);
const att = (h, id, kind) => get(h, id).attachments.find((a) => a.kind === kind);
const regOf = (h) => (fs.existsSync(path.join(h.dir, 'ticket-privacy.json')) ? JSON.parse(h.read('ticket-privacy.json')) : { pending: {}, erased: {} });

// ------------------------------------------------------------------ Decision 16: officer loss and attribution window
test('D16/Q4: a confirmed demotion keeps attribution for 14 days (fixed at loss), then anonymizes; outages never count', () => {
  const h = inProcess({ people: people() });
  try {
    const T = seed(h);
    const lossAt = h.clock.t;
    // Outage: officer flag gone without an authoritative observation - nothing starts, however long.
    h.people[K].officer = false;
    h.tc.authorizationChanged({ key: K, wasOfficer: true, isOfficer: false, authoritative: false, at: lossAt });
    h.clock.t += 100 * DAY; h.tc.sweep();
    assert.equal(get(h, T.t1).comments[0].author, 'Kira', 'stale role / unverified: never a demotion');
    assert.equal(regOf(h).pending[P.hashKey(K)], undefined);
    // Confirmed demotion (authoritative), window fixed at the loss time.
    const r = h.tc.authorizationChanged({ key: K, wasOfficer: true, isOfficer: false, authoritative: true, at: h.clock.t });
    assert.deepEqual(r, { pending: true, until: new Date(h.clock.t + 14 * DAY).toISOString() });
    h.settings.officerAttribution = 30;                                         // a later change never extends it
    h.clock.t += 13 * DAY; h.tc.sweep();
    const t1 = get(h, T.t1);
    assert.equal(t1.comments[0].author, 'Kira', 'attribution retained inside the window');
    assert.deepEqual(t1.privacy.formerOfficers.map((f) => [f.name, f.reason, f.until]), [['Kira', 'demoted', r.until]]);
    assert.equal(h.ok('GET', '/api/tickets/privacy', L).people.find((p) => p.name === 'Kira').state, 'demoted');
    h.clock.t += 1 * DAY + 1; h.tc.sweep();
    const after1 = get(h, T.t1);
    assert.equal(after1.comments[0].author, ANON); assert.equal(JSON.parse(h.read('tickets.json')).tickets.find((t) => t.id === T.t1).diagnostics, `user ${ANON} (${ANON})`, 'identifiers removed');
    assert.equal(after1.diagnostics, '[Withheld until an administrator completes the privacy review of this text]', 'r8 item 12: flagged free text withheld from officers until reviewed');
    assert.ok(after1.privacy.textReview && after1.privacy.textReview.reason === 'officer-loss', 'free text queued for review');
    assert.ok(after1.attachments.every((a) => a.restricted), 'screenshot and log restricted until the admin review');
    assert.equal(after1.attachments[0].reviewDue, new Date(h.clock.t + 14 * DAY).toISOString(), 'review deadline = obligation start + unreviewedAttachments');
    assert.ok(h.audits.some((a) => a.action === 'ticket.privacy.anonymize' && /demoted/.test(a.text)));
    // Member data untouched (Q4): the Ticket Center never calls into member data; the person still exists as a member.
    assert.ok(h.people[K] && !h.people[K].gone);
  } finally { h.close(); }
});

test('D16: regaining the officer role within the window restores attribution; nothing is anonymized later', () => {
  const h = inProcess({ people: people() });
  try {
    const T = seed(h);
    h.people[K].officer = false;
    h.tc.authorizationChanged({ key: K, wasOfficer: true, isOfficer: false, authoritative: true, at: h.clock.t });
    h.clock.t += 5 * DAY;
    h.people[K].officer = true;
    assert.deepEqual(h.tc.authorizationChanged({ key: K, wasOfficer: false, isOfficer: true, authoritative: true, at: h.clock.t }), { pending: false, reinstated: true });
    h.clock.t += 30 * DAY; h.tc.sweep();
    assert.equal(get(h, T.t1).comments[0].author, 'Kira');
    assert.ok(h.audits.some((a) => a.action === 'ticket.privacy.reinstated'));
    // A kick: the window starts at the recorded kick time; re-acceptance as officer (state 'officer') cancels it too.
    h.people[K].officer = false; h.people[K].kicked = true; h.people[K].kickedAt = new Date(h.clock.t - 2 * DAY).toISOString();
    h.tc.sweep();
    assert.equal(regOf(h).pending[P.hashKey(K)].until, new Date(h.clock.t + 12 * DAY).toISOString(), 'kick time is the loss time');
    h.people[K].kicked = false; h.people[K].officer = true; h.tc.sweep();
    assert.equal(regOf(h).pending[P.hashKey(K)], undefined, 'reinstated');
  } finally { h.close(); }
});

test('D16: lock/ban (privacy.accessState) is an officer loss with the configured window; lawful erasure applies at once', () => {
  const h = inProcess({ people: { ...people(), '300000000000000999': { name: 'Banri', officer: true } }, settings: { officerAttribution: 3 } });
  try {
    const T = seed(h);
    const B = '300000000000000999';
    let t = h.ok('POST', '/api/tickets', B, { title: 'Bridge lag', description: 'Banri measured it.' });
    h.people[K].access = 'locked'; h.people[K].officer = false;
    h.people[B].access = 'banned'; h.people[B].officer = false;
    h.tc.sweep();
    const reg = regOf(h);
    assert.equal(reg.pending[P.hashKey(K)].reason, 'locked'); assert.equal(reg.pending[P.hashKey(B)].reason, 'banned');
    assert.equal(Date.parse(reg.pending[P.hashKey(K)].until) - Date.parse(reg.pending[P.hashKey(K)].since), 3 * DAY, 'officerAttribution = 3 days');
    h.clock.t += 3 * DAY; h.tc.sweep();
    assert.equal(get(h, T.t1).comments[0].author, ANON); assert.equal(get(h, t.id).createdBy, ANON);
    // Lawful erasure (accessState 'erased' without a completed hook): no window.
    const h2 = inProcess({ people: people() });
    try {
      const T2 = seed(h2);
      h2.people[K].access = 'erased'; h2.tc.sweep();
      assert.equal(get(h2, T2.t1).comments[0].author, ANON);
    } finally { h2.close(); }
  } finally { h.close(); }
});

test('Safe Mode: no automatic expiry or deadline deletion while personal-data jobs are paused; deadlines are kept', () => {
  const h = inProcess({ people: people(), jobs: { allowed: false } });
  try {
    const T = seed(h);
    h.people[K].officer = false; h.people[K].kicked = true; h.people[K].kickedAt = new Date(h.clock.t).toISOString();
    h.tc.sweep();
    h.clock.t += 20 * DAY; h.tc.sweep();
    assert.equal(get(h, T.t1).comments[0].author, 'Kira', 'expiry paused');
    h.jobs.allowed = true; h.tc.sweep();
    assert.equal(get(h, T.t1).comments[0].author, ANON, 'applied once allowed, from the original deadline');
    h.jobs.allowed = false; h.clock.t += 30 * DAY;
    assert.equal(h.tc.runRetention().skipped, 'maintenance');
    assert.equal(get(h, T.t1).attachments.length, 2, 'no deadline deletion while paused');
    h.jobs.allowed = true;
    assert.equal(h.tc.runRetention().reviewScreenshotsDeleted, 3, 'overdue restricted attachments deleted (t1 png+log, t2 jpg)');
  } finally { h.close(); }
});

// ------------------------------------------------------------------ Decision 17: restriction and administrator review
test('D17: restricted attachments are withheld from downloads, previews, exports and the operator backup; admin only', async () => {
  const h = inProcess({ people: people() });
  try {
    const T = seed(h);
    delete h.people[K]; h.tc.identityErased(payload());
    const two = get(h, T.t2);
    assert.ok(two.attachments[0].restricted, "other author's file in a ticket that only mentions the person");
    for (const id of [T.t1, T.t2]) for (const a of get(h, id).attachments) assert.equal(h.call('GET', `/api/tickets/${id}/attachments/${a.id}`, L).status, 403);
    const pv = h.ok('GET', `/api/tickets/${T.t1}/export-preview`, L);
    assert.deepEqual([pv.withheld, pv.screenshots, pv.logs], [2, 0, 0]);
    // Officers who are not administrators cannot review or back up.
    for (const [m, u, b] of [['GET', '/api/tickets/review'], ['GET', `/api/tickets/review/${T.t2}/${two.attachments[0].id}/file`], ['POST', `/api/tickets/review/${T.t2}/${two.attachments[0].id}`, { action: 'keep', rev: two.rev }], ['GET', '/api/tickets/backup']])
      assert.equal((await h.call(m, u, O, b)).status, 403, `${m} ${u}`);
    const q = await h.ok('GET', '/api/tickets/review', L);
    assert.equal(q.counts.pending, 3); assert.equal(q.texts.length, 2, 'free text of both tickets queued');
    assert.ok(q.items.every((i) => i.due && i.reason === 'erasure'));
    // The protected operator backup keeps restricted originals (they stay restricted after a restore), with a notice.
    const z = readZip((await h.ok('GET', '/api/tickets/backup', L)).body);
    assert.ok(z.has('guildhub-tickets/OPERATOR-BACKUP.txt') && /NOT sanitized/.test(z.get('guildhub-tickets/OPERATOR-BACKUP.txt')));
    assert.equal([...z.keys()].filter((n) => n.includes('/ticket-files/')).length, 3);
    assert.ok(h.audits.some((a) => a.action === 'ticket.backup' && /3 restricted original/.test(a.text)));
  } finally { h.close(); }
});

test('D17: Keep, Redact (image blackout re-encoded server-side, log lines/patterns), Delete, exceptions and the deadline', async () => {
  const h = inProcess({ people: people() });
  try {
    const T = seed(h);
    delete h.people[K]; h.tc.identityErased(payload());
    let t1 = get(h, T.t1);
    const shot = t1.attachments.find((a) => a.kind === 'image'), log = t1.attachments.find((a) => a.kind === 'log');
    const orig = X.decodePng(fs.readFileSync(path.join(h.dir, 'ticket-files', T.t1, shot.id + '.png')));
    const black = (img, r) => { const c = Buffer.from(img.rgba); for (let y = r.y; y < r.y + r.h; y++) for (let x = r.x; x < r.x + r.w; x++) c.set([0, 0, 0, 255], (y * img.w + x) * 4); return c; };
    const rect = { x: 1, y: 1, w: 3, h: 2 };
    // Validation: a marked area that is not black, a wrong size, a non-PNG.
    const notBlack = X.encodePng(orig.w, orig.h, orig.rgba);
    assert.equal((await h.call('POST', `/api/tickets/review/${T.t1}/${shot.id}`, L, { action: 'redact', rev: t1.rev, rects: [rect], data: b64(notBlack) })).status, 400);
    assert.equal((await h.call('POST', `/api/tickets/review/${T.t1}/${shot.id}`, L, { action: 'redact', rev: t1.rev, rects: [rect], data: b64(X.encodePng(4, 4, Buffer.alloc(64))) })).status, 400);
    assert.equal((await h.call('POST', `/api/tickets/review/${T.t1}/${shot.id}`, L, { action: 'redact', rev: t1.rev, rects: [rect], data: b64(jpeg()) })).status, 400);
    assert.equal((await h.call('POST', `/api/tickets/review/${T.t1}/${shot.id}`, L, { action: 'redact', rev: t1.rev, rects: [{ x: 7, y: 5, w: 3, h: 3 }], data: b64(X.encodePng(orig.w, orig.h, black(orig, rect))) })).status, 400, 'area outside');
    // Browser-style output: extra metadata chunk in the upload; the stored copy is re-encoded without it.
    const up = X.encodePng(orig.w, orig.h, black(orig, rect));
    const withText = Buffer.concat([up.subarray(0, 33), (() => { const d = Buffer.from('Comment\u0000Kira', 'latin1'), b = Buffer.alloc(12 + d.length); b.writeUInt32BE(d.length); b.write('tEXt', 4, 'latin1'); d.copy(b, 8); b.writeUInt32BE(X.crc32(b.subarray(4, 8 + d.length)), 8 + d.length); return b; })(), up.subarray(33)]);
    await h.ok('POST', `/api/tickets/review/${T.t1}/${shot.id}`, L, { action: 'redact', rev: t1.rev, rects: [rect], data: b64(withText) });
    t1 = get(h, T.t1);
    const red = t1.attachments.find((a) => a.kind === 'image');
    assert.equal(red.review, 'redacted'); assert.ok(!red.restricted); assert.notEqual(red.id, shot.id, 'new file, original removed');
    assert.ok(!fs.existsSync(path.join(h.dir, 'ticket-files', T.t1, shot.id + '.png')));
    const stored = fs.readFileSync(path.join(h.dir, 'ticket-files', T.t1, red.id + '.png'));
    assert.ok(!stored.includes(Buffer.from('tEXt')) && !stored.includes(Buffer.from('Kira')));
    const dec = X.decodePng(stored);
    assert.deepEqual([dec.w, dec.h], [orig.w, orig.h]);
    assert.deepEqual([...dec.rgba.subarray((1 * dec.w + 1) * 4, (1 * dec.w + 1) * 4 + 4)], [0, 0, 0, 255]);
    assert.equal(h.ok('GET', `/api/tickets/${T.t1}/attachments/${red.id}`, L).body.length, stored.length, 'available to officers again');
    // Log: line + pattern redaction (pattern text is never stored or audited).
    assert.equal((await h.call('POST', `/api/tickets/review/${T.t1}/${log.id}`, L, { action: 'redact', rev: t1.rev, lines: [], patterns: ['zz-not-there'] })).status, 400);
    await h.ok('POST', `/api/tickets/review/${T.t1}/${log.id}`, L, { action: 'redact', rev: t1.rev, lines: [1], patterns: ['reconnect'] });
    t1 = get(h, T.t1);
    const rl = t1.attachments.find((a) => a.kind === 'log');
    assert.equal(fs.readFileSync(path.join(h.dir, 'ticket-files', T.t1, rl.id + '.log'), 'utf8'), `21:04 ${ANON} (${ANON}) [redacted]\n[redacted line]\n21:06 done\n`);
    assert.ok(!JSON.stringify(h.audits).includes('reconnect'));
    // Free-text review: redact a nickname pattern everywhere in the ticket, then nothing is pending. (r8 item 12: done before
    // the deadline below, because unreviewed flagged free text now shares that deadline and is removed with it.)
    t1 = get(h, T.t1);
    await h.ok('POST', `/api/tickets/review/${T.t1}/text`, L, { action: 'redact', rev: t1.rev, patterns: ['Overlay'] });
    assert.equal(get(h, T.t1).title, '[redacted] bug'); assert.equal(get(h, T.t1).privacy.textReview, null);
    { const t2r = get(h, T.t2); await h.ok('POST', `/api/tickets/review/${T.t2}/text`, L, { action: 'keep', rev: t2r.rev }); }
    // JPEG of another author: exception needs a reason; with it, the deadline passes without deletion.
    let t2 = get(h, T.t2);
    const j = t2.attachments[0];
    assert.equal((await h.call('POST', `/api/tickets/review/${T.t2}/${j.id}/exception`, L, { rev: t2.rev, reason: 'short' })).status, 400);
    await h.ok('POST', `/api/tickets/review/${T.t2}/${j.id}/exception`, L, { rev: t2.rev, reason: 'Needed for an open dispute (legal hold).' });
    assert.ok(h.audits.some((a) => a.action === 'ticket.review.exception' && /legal hold/.test(a.text)));
    h.clock.t += 15 * DAY;
    assert.equal(h.tc.runRetention().reviewScreenshotsDeleted, 0, 'exception: kept (still restricted)');
    assert.ok(get(h, T.t2).attachments[0].restricted);
    t2 = get(h, T.t2);
    await h.ok('POST', `/api/tickets/review/${T.t2}/${j.id}/exception`, L, { rev: t2.rev, clear: true });
    assert.equal(h.tc.runRetention().reviewScreenshotsDeleted, 1, 'deleted at the (past) deadline once the exception is removed');
    assert.equal(get(h, T.t2).attachments.length, 0);
    const q = await h.ok('GET', '/api/tickets/review', L);
    assert.deepEqual([q.counts.pending, q.counts.texts, q.counts.reviewed], [0, 0, 2]);
  } finally { h.close(); }
});

// ------------------------------------------------------------------ GH-X06: durable pending-rewrite
test('GH-X06: an injected log-rewrite failure keeps the file restricted and pending, the hook throws, completion waits for the retry', async () => {
  const h = inProcess({ people: people() });
  const realRename = fs.renameSync;
  try {
    const T = seed(h);
    delete h.people[K];
    const logId = att(h, T.t1, 'log').id;
    let failing = true;
    fs.renameSync = function (from, to) { if (failing && String(to).endsWith(logId + '.log')) { const e = new Error('injected EIO'); e.code = 'EIO'; throw e; } return realRename.apply(this, arguments); };
    assert.throws(() => h.tc.identityErased(payload()), /attachment rewrite\(s\) failed; kept restricted and pending/);
    const raw = JSON.parse(h.read('tickets.json'));
    const a = raw.tickets.find((t) => t.id === T.t1).attachments.find((x) => x.id === logId);
    assert.equal(a.rewrite.status, 'pending', 'durable pending-rewrite in tickets.json');
    assert.equal(raw.privacyApplied, undefined, 'completion not committed');
    assert.ok(fs.readFileSync(path.join(h.dir, 'ticket-files', T.t1, logId + '.log'), 'utf8').includes('Kira'), 'old bytes still on disk...');
    assert.equal(h.call('GET', `/api/tickets/${T.t1}/attachments/${logId}`, L).status, 403, '...but not downloadable');
    assert.equal(h.ok('GET', `/api/tickets/${T.t1}/export-preview`, L).logs, 0, 'not exported');
    assert.equal((await h.call('GET', `/api/tickets/review/${T.t1}/${logId}/file`, L)).status, 409, 'not even previewed by the admin');
    const z = readZip((await h.ok('GET', '/api/tickets/backup', L)).body);
    assert.ok(![...z.keys()].some((n) => n.includes(logId)), 'not in the operator backup');
    assert.ok(h.audits.some((x) => x.action === 'ticket.privacy.erasure.pending'));
    assert.equal(h.audits.filter((x) => x.action === 'ticket.privacy.erasure').length, 0, 'no completion audit');
    // The sweep retries with the stored markers while the fault persists: still pending, nothing else breaks.
    h.tc.sweep();
    assert.ok(get(h, T.t1).attachments.find((x) => x.id === logId).rewritePending);
    // Fault gone: the lifecycle retries the hook; the rewrite completes and only then the completion is committed.
    failing = false;
    h.tc.identityErased(payload());
    const done = JSON.parse(h.read('tickets.json'));
    assert.equal(done.tickets.find((t) => t.id === T.t1).attachments.find((x) => x.id === logId).rewrite, undefined);
    assert.ok(done.privacyApplied, 'completion committed after every write succeeded');
    assert.ok(!fs.readFileSync(path.join(h.dir, 'ticket-files', T.t1, logId + '.log'), 'utf8').includes('Kira'));
    assert.ok(get(h, T.t1).attachments.find((x) => x.id === logId).restricted, 'still under privacy review (D17)');
  } finally { fs.renameSync = realRename; h.close(); }
});

test('GH-X06: the sweep alone completes a pending rewrite from the stored name markers once the fault is gone', () => {
  const h = inProcess({ people: people() });
  const realRename = fs.renameSync;
  try {
    const T = seed(h);
    delete h.people[K];
    const logId = att(h, T.t1, 'log').id;
    fs.renameSync = function (from, to) { if (String(to).endsWith(logId + '.log')) { const e = new Error('injected ENOSPC'); e.code = 'ENOSPC'; throw e; } return realRename.apply(this, arguments); };
    assert.throws(() => h.tc.identityErased(payload()));
    fs.renameSync = realRename;
    h.tc.sweep();
    assert.ok(!get(h, T.t1).attachments.find((x) => x.id === logId).rewritePending);
    assert.ok(!fs.readFileSync(path.join(h.dir, 'ticket-files', T.t1, logId + '.log'), 'utf8').match(/Kira|300000000000000777/));
  } finally { fs.renameSync = realRename; h.close(); }
});

// ------------------------------------------------------------------ GH-X07: restore verified against the privacy store
test('GH-X07: restored data newer erasures cannot be matched for is queued for review and restricted; covered restores are verified', () => {
  const tombs = [];
  const h = inProcess({ people: people(), erasureLog: () => tombs.slice() });
  const backup = h.dir + '-backup';
  try {
    const T = seed(h);
    h.tc.sweep();
    fs.mkdirSync(backup); fs.copyFileSync(path.join(h.dir, 'tickets.json'), path.join(backup, 'tickets.json'));
    // A text-only mention ("Memberly") of a member erased later: no ticket participant, so no structured link.
    // The lifecycle erases her: tombstone first, then the hook (normal order) - covered, nothing queued.
    h.clock.t += DAY; tombs.push(new Date(h.clock.t).toISOString());
    h.tc.identityErased({ key: '300000000000000555', ref: 'b'.repeat(64), names: ['Memberly'], trigger: 'request', opId: 'op-1' });
    h.tc.sweep();
    assert.equal(h.ok('GET', '/api/tickets/retention', L).privacyMarkers.restoreVerification.state, 'verified');
    assert.equal(get(h, T.t2).privacy.textReview, null);
    // Disaster: ticket-privacy.json lost and tickets.json restored from before the erasure.
    fs.rmSync(path.join(h.dir, 'ticket-privacy.json'));
    fs.copyFileSync(path.join(backup, 'tickets.json'), path.join(h.dir, 'tickets.json'));
    h.restart();
    const v = h.ok('GET', '/api/tickets/retention', L).privacyMarkers.restoreVerification;
    assert.equal(v.state, 'queued'); assert.equal(v.queued, 2);
    for (const id of [T.t1, T.t2]) {
      const t = get(h, id);
      assert.equal(t.privacy.textReview.reason, 'restore-unverified');
      assert.ok(t.attachments.every((a) => a.restricted), 'attachments restricted until reviewed');
    }
    assert.ok(h.audits.some((a) => a.action === 'ticket.privacy.restore-review'));
    const snap = h.read('tickets.json');
    h.restart(); h.tc.sweep();
    assert.equal(h.read('tickets.json'), snap, 'idempotent: verified once per store state');
  } finally { h.close(); fs.rmSync(backup, { recursive: true, force: true }); }
});

test('PNG codec: decodes filtered RGB/RGBA/grey PNGs, refuses damaged ones, re-encodes pixels only', () => {
  const img = X.decodePng(png({ w: 5, h: 4, text: 'x\u0000y' }));
  assert.deepEqual([img.w, img.h, img.rgba.length], [5, 4, 80]);
  assert.deepEqual([...img.rgba.subarray(0, 4)], [120, 120, 120, 255]);
  // Sub/Up/Average/Paeth filters (Chromium uses them): encode rows with filter 4 by hand and compare.
  const w = 3, h = 2, rgba = Buffer.from([1, 2, 3, 255, 9, 8, 7, 255, 50, 60, 70, 128, 4, 5, 6, 255, 200, 100, 50, 255, 0, 0, 0, 0]);
  const raw = Buffer.alloc((w * 4 + 1) * h);
  for (let y = 0; y < h; y++) {
    raw[y * (w * 4 + 1)] = y === 0 ? 1 : 4;
    for (let x = 0; x < w * 4; x++) {
      const v = rgba[y * w * 4 + x], a = x >= 4 ? rgba[y * w * 4 + x - 4] : 0, b = y ? rgba[(y - 1) * w * 4 + x] : 0, c = y && x >= 4 ? rgba[(y - 1) * w * 4 + x - 4] : 0;
      const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c), pred = y === 0 ? a : pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      raw[y * (w * 4 + 1) + 1 + x] = (v - pred) & 255;
    }
  }
  const enc = X.encodePng(w, h, rgba);
  const ihdrEnd = 33, tail = enc.subarray(enc.length - 12);
  const idat = zlib.deflateSync(raw), chunk = Buffer.alloc(12 + idat.length);
  chunk.writeUInt32BE(idat.length); chunk.write('IDAT', 4, 'latin1'); idat.copy(chunk, 8); chunk.writeUInt32BE(X.crc32(chunk.subarray(4, 8 + idat.length)), 8 + idat.length);
  const filtered = Buffer.concat([enc.subarray(0, ihdrEnd), chunk, tail]);
  assert.deepEqual(X.decodePng(filtered).rgba, rgba);
  assert.deepEqual(X.decodePng(enc).rgba, rgba);
  const bad = Buffer.from(enc); bad[40] ^= 0xff;
  assert.throws(() => X.decodePng(bad), /checksum/);
  assert.throws(() => X.decodePng(jpeg()), /not a PNG/);
});

// ------------------------------------------------------------------ end to end: real server, fake Discord
const GUILD = '111111111111111111', ROLE = '900000000000000001';
const gid = (n) => '2200000000000001' + String(n).padStart(2, '0');
const U = { LEAD: gid(1), ADM: gid(2), OFF: gid(3), MEM: gid(4) };
let G;
const C = {};
const api = (method, p, cookie, body) => G.api(method, p, { cookie, body });
const okj = async (method, p, cookie, body) => { const r = await api(method, p, cookie, body); assert.equal(r.status, 200, `${method} ${p} -> ${r.status} ${r.text}`); return r.json; };
before(async () => {
  G = await startGuild({ seed: { nextId: 100, users: {}, members: [], events: [], points: [], leaves: [], applications: [], settings: { officerUserIds: [U.ADM, U.OFF], branding: {} } },
    secret: 'tickets-review-test-secret-not-real', guild: GUILD,
    env: { DISCORD_OFFICER_ROLE_IDS: ROLE, DISCORD_OFFICER_USER_IDS: U.LEAD, DISCORD_ADMIN_USER_IDS: U.ADM } });
  for (const k of Object.keys(U)) C[k] = await G.login(U[k], []);
});
after(async () => { if (G) await G.close(); });

test('e2e K2/Q4: officers are not admins; demotion revokes ticket access at once, keeps member access and attribution, admin unaffected', async () => {
  let t = await okj('POST', '/api/tickets', C.OFF, { title: 'Bridge reconnect', description: 'Seen twice.' });
  t = await okj('POST', `/api/tickets/${t.id}/comments`, C.OFF, { text: 'My note.' });
  t = await okj('POST', `/api/tickets/${t.id}/comments`, C.ADM, { text: 'Admin note.' });
  for (const k of ['LEAD', 'OFF', 'MEM']) for (const p of ['/api/tickets/review', '/api/tickets/backup']) assert.equal((await api('GET', p, C[k])).status, 403, `${k} ${p}`);
  assert.equal((await api('GET', '/api/tickets/review', C.ADM)).status, 200, 'allowlisted Discord admin');
  const usersBefore = (await okj('GET', '/api/export', C.ADM)).users;   // r8 item 2 (P4): the full export is administrator-only
  // Demote OFF and ADM (officer settings): authoritative officer loss. r8 item 11 (P1): officer grant management is
  // administrator-only, so the allowlisted administrator ADM makes the change (was: the env officer LEAD, now 403).
  assert.equal((await api('PUT', '/api/admin/officers', C.LEAD, { userIds: [] })).status, 403, 'P1: a plain officer cannot change officer grants');
  await okj('PUT', '/api/admin/officers', C.ADM, { userIds: [] });
  C.OFF = await G.login(U.OFF, []); C.ADM = await G.login(U.ADM, []);       // sessions were ended by the demotion
  assert.equal((await api('GET', `/api/tickets/${t.id}`, C.OFF)).status, 403, 'ticket access revoked at once');
  assert.equal((await api('GET', '/api/tickets', C.ADM)).status, 403, 'admin is not automatically an officer');
  assert.equal((await api('GET', '/api/tickets/review', C.ADM)).status, 200, 'K2: admin rights unaffected by the officer demotion');
  const st = await okj('GET', '/api/state', C.OFF);
  assert.equal(st.user.role, 'member', 'Q4: member access kept');
  const usersAfter = (await okj('GET', '/api/export', C.ADM)).users;
  for (const k of [U.OFF, U.ADM]) assert.deepEqual({ name: usersAfter[k].name, kicked: !!usersAfter[k].kicked, inGuild: usersAfter[k].inGuild }, { name: usersBefore[k].name, kicked: !!usersBefore[k].kicked, inGuild: usersBefore[k].inGuild }, 'Q4: member record untouched');
  const d = await okj('GET', `/api/tickets/${t.id}`, C.LEAD);
  assert.ok(d.comments.every((c) => c.author !== ANON), 'attribution kept inside the window');
  assert.equal(d.privacy.formerOfficers.length, 2);
  for (const f of d.privacy.formerOfficers) { assert.equal(f.reason, 'demoted'); assert.equal(Date.parse(f.until) - Date.parse(f.since), 14 * DAY); }
  const pr = await okj('GET', '/api/tickets/privacy', C.LEAD);
  assert.equal(pr.attributionDays, 14);
  assert.ok(pr.people.filter((p) => p.state === 'demoted').length === 2);
  // Privacy lifecycle untouched: no lock or erasure for a demotion.
  const audit = JSON.parse(fs.readFileSync(path.join(G.dir, 'db.json'), 'utf8')).auditLog || [];
  assert.ok(!audit.some((a) => /^privacy\.(lock|erase)/.test(a.action || '')), 'no member lock/erasure');
});

test('e2e: protected operator backup for the administrator; restricted originals marked, body limit fits a redaction upload', async () => {
  const r = await fetch(G.base + '/api/tickets/backup', { headers: { Cookie: C.ADM } });
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-disposition'), /guildhub-tickets-operator-backup-/);
  assert.equal(r.headers.get('cache-control'), 'private, no-store');
  const z = readZip(Buffer.from(await r.arrayBuffer()));
  assert.ok(z.has('guildhub-tickets/OPERATOR-BACKUP.txt') && z.has('guildhub-tickets/tickets.json'));
  const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  assert.match(src, /api\\\/tickets\\\/review\\\/\[\^\/\]\+\\\/\[a-f0-9\]\{16\}\$\/\.test\(url\.pathname\) \? 9e6/);
  assert.match(src, /hooks\.authorizationChanged\.push\(\(payload\) => tickets\.authorizationChanged\(payload\)\)/);
});

test('client: the review panel lives in Admin > Privacy & Recovery, sends nothing off-site and keeps the existing Ticket Center nav', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'tickets-review.js'), 'utf8');
  assert.match(src, /ADMIN_CATEGORIES\.find\(\(c\) => c\[0\] === 'privacy'\)/);
  assert.equal((src.match(/\bfetch\(/g) || []).length, 1);
  assert.match(src, /fetch\(`\/api\/tickets\/review\//);
  assert.doesNotMatch(src, /sendBeacon|WebSocket|XMLHttpRequest|https?:\/\//);
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  assert.ok(html.indexOf('/tickets-review.js') > html.indexOf('/tickets.js'));
  const ui = fs.readFileSync(path.join(__dirname, '..', 'public', 'tickets.js'), 'utf8');
  assert.match(ui, /drafts: new Map\(\)/, 'GH-X10 draft store');
});
