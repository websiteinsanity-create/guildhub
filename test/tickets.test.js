'use strict';
// Ticket Center: workflow, history, concurrency, persistence, attachments, export package, backup and the
// existing backup format. Real server (passcode mode) with a throw-away data folder; fictional data only.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { startServer, readZip, png, jpeg, b64 } = require('./ticket-helpers');

const base = { title: 'Attendance not updating', description: 'Attendance stops after reconnect.', type: 'Bug Report', project: 'Shotcaller', priority: 'High', environment: 'LIVE',
  steps: '1. Start a session\n2) Disconnect\n- Reconnect\nCheck attendance', expected: 'List updates.', actual: 'List frozen.', module: 'Attendance', shotcallerVersion: 'v4.6.0' };

async function setup(fn, opts) {
  const s = await startServer(opts);
  try {
    s.off = await s.login('Vaylen', 'o1'); s.off2 = await s.login('Nexarion', 'o1'); s.mem = await s.login('Member', 'm1');
    await fn(s);
  } finally { await s.close(); }
}
const ok = (r, msg) => { assert.equal(r.status, 200, (msg || '') + ' ' + JSON.stringify(r.body)); return r.body; };

test('workflow: create, edit, assign, priority, status transitions, close/reopen, notes and history', () => setup(async (s) => {
  let t = ok(await s.call('/api/tickets', 'POST', { ...base, id: 'TKT-9999', status: 'Closed', createdBy: { key: 'x', name: 'Forged' }, history: [], rev: 99 }, s.off));
  assert.equal(t.id, 'TKT-0001'); assert.equal(t.status, 'Open'); assert.equal(t.rev, 1); assert.equal(t.createdBy, 'Vaylen');
  assert.deepEqual(t.history.map((h) => h.action), ['Created ticket']);
  assert.equal((await s.call('/api/tickets', 'POST', { ...base, title: '' }, s.off)).status, 400);
  assert.equal((await s.call('/api/tickets', 'POST', { ...base, type: 'Spam' }, s.off)).status, 400);
  assert.equal((await s.call('/api/tickets', 'POST', { ...base, description: { $gt: '' } }, s.off)).status, 400);
  t = ok(await s.call('/api/tickets/TKT-0001', 'PUT', { rev: t.rev, title: 'Attendance frozen after reconnect', priority: 'Critical' }, s.off));
  assert.match(t.history.at(-1).action, /Edited title, priority High → Critical/);
  // assignment only to officers
  const list = ok(await s.call('/api/tickets', 'GET', undefined, s.off));
  assert.deepEqual(list.assignable.map((p) => p.name).sort(), ['Vaylen']);
  assert.equal((await s.call('/api/tickets/TKT-0001', 'PUT', { rev: t.rev, assignee: 'Member' }, s.off)).status, 400);
  t = ok(await s.call('/api/tickets/TKT-0001', 'PUT', { rev: t.rev, assignee: 'Vaylen' }, s.off));
  assert.equal(t.assignee.name, 'Vaylen');
  // invalid transitions are refused and recorded nowhere
  assert.equal((await s.call('/api/tickets/TKT-0001', 'PUT', { rev: t.rev, status: 'Closed' }, s.off)).status, 409);
  assert.equal((await s.call('/api/tickets/TKT-0001', 'PUT', { rev: t.rev, status: 'Done' }, s.off)).status, 400);
  for (const st of ['In Review', 'Planned', 'In Progress', 'On Hold', 'In Progress', 'Resolved']) t = ok(await s.call('/api/tickets/TKT-0001', 'PUT', { rev: t.rev, status: st }, s.off), st);
  assert.ok(t.resolvedAt);
  assert.deepEqual(t.transitions, ['Closed', 'Reopened']);
  t = ok(await s.call('/api/tickets/TKT-0001', 'PUT', { rev: t.rev, status: 'Closed' }, s.off));
  assert.ok(t.closedAt);
  assert.equal((await s.call('/api/tickets/TKT-0001', 'PUT', { rev: t.rev, title: 'changed while closed' }, s.off)).status, 409, 'closed is read-only');
  assert.equal((await s.call('/api/tickets/TKT-0001', 'PUT', { rev: t.rev, status: 'In Progress' }, s.off)).status, 409, 'must reopen first');
  t = ok(await s.call('/api/tickets/TKT-0001/comments', 'POST', { text: 'Still visible after closing.' }, s.off2));
  t = ok(await s.call('/api/tickets/TKT-0001', 'PUT', { rev: t.rev, status: 'Reopened' }, s.off));
  assert.equal(t.reopenCount, 1); assert.equal(t.closedAt, null);
  t = ok(await s.call('/api/tickets/TKT-0001', 'PUT', { rev: t.rev, status: 'Rejected' }, s.off));
  const statuses = t.history.map((h) => h.action).filter((a) => a.startsWith('Status')).map((a) => a.replace('Status ', ''));
  assert.deepEqual(statuses, ['Open → In Review', 'In Review → Planned', 'Planned → In Progress', 'In Progress → On Hold', 'On Hold → In Progress', 'In Progress → Resolved', 'Resolved → Closed', 'Closed → Reopened', 'Reopened → Rejected']);
  // notes: only the author edits; edits are recorded
  const c = t.comments[0];
  assert.equal(c.mine, false);
  assert.equal((await s.call(`/api/tickets/TKT-0001/comments/${c.id}`, 'PUT', { text: 'tampered' }, s.off)).status, 403);
  t = ok(await s.call(`/api/tickets/TKT-0001/comments/${c.id}`, 'PUT', { text: 'Corrected note.' }, s.off2));
  assert.equal(t.comments[0].text, 'Corrected note.'); assert.ok(t.comments[0].edited);
  assert.match(t.history.at(-1).action, /Edited note/);
  // statistics are counted from stored tickets
  ok(await s.call('/api/tickets', 'POST', { ...base, title: 'Second' }, s.off));
  const L = ok(await s.call('/api/tickets', 'GET', undefined, s.off));
  assert.equal(L.total, 2); assert.equal(L.counts.Rejected, 1); assert.equal(L.counts.Open, 1);
  assert.ok(!('description' in L.tickets[0]), 'list returns summaries only');
}));

test('concurrency: stale revisions are refused, parallel creates get unique IDs, nothing is lost', () => setup(async (s) => {
  const t = ok(await s.call('/api/tickets', 'POST', base, s.off));
  ok(await s.call('/api/tickets/' + t.id, 'PUT', { rev: t.rev, priority: 'Low' }, s.off));
  const stale = await s.call('/api/tickets/' + t.id, 'PUT', { rev: t.rev, priority: 'Critical' }, s.off2);
  assert.equal(stale.status, 409); assert.match(stale.body.error, /changed by someone else/);
  assert.equal((await s.call('/api/tickets/' + t.id, 'PUT', { priority: 'Critical' }, s.off2)).status, 409, 'revision is mandatory');
  const many = await Promise.all(Array.from({ length: 25 }, (_, i) => s.call('/api/tickets', 'POST', { ...base, title: 'Parallel ' + i }, i % 2 ? s.off : s.off2)));
  const ids = many.map((r) => ok(r).id);
  assert.equal(new Set(ids).size, 25);
  const notes = await Promise.all(Array.from({ length: 15 }, (_, i) => s.call(`/api/tickets/${t.id}/comments`, 'POST', { text: 'note ' + i }, s.off)));
  notes.forEach((r) => ok(r));
  assert.equal(ok(await s.call('/api/tickets/' + t.id, 'GET', undefined, s.off)).comments.length, 15);
}));

test('persistence: atomic file with restricted permissions, survives restarts, damaged file is never overwritten', () => setup(async (s) => {
  const t = ok(await s.call('/api/tickets', 'POST', base, s.off));
  ok(await s.call(`/api/tickets/${t.id}/attachments`, 'POST', { rev: t.rev, name: 'a.png', data: b64(png()) }, s.off));
  const file = path.join(s.dir, 'tickets.json');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.join(s.dir, 'ticket-files')).mode & 0o777, 0o700);
  assert.deepEqual(fs.readdirSync(s.dir).filter((f) => f.includes('.tmp')), []);
  await s.restart();
  let d = ok(await s.call('/api/tickets/' + t.id, 'GET', undefined, s.off));
  assert.equal(d.title, base.title); assert.equal(d.attachments.length, 1);
  const n = ok(await s.call('/api/tickets', 'POST', base, s.off));
  assert.equal(n.id, 'TKT-0002', 'IDs continue after a restart');
  // damaged file: Ticket Center unavailable, GuildHub keeps running, file byte-identical
  await s.stop();
  fs.writeFileSync(file, '{"next":3,"tickets":[{"id":"TKT-0001"');
  const before = fs.readFileSync(file);
  await s.restart();
  const r = await s.call('/api/tickets', 'GET', undefined, s.off);
  assert.equal(r.status, 503); assert.match(r.body.error, /left untouched/);
  assert.equal((await s.call('/api/tickets', 'POST', base, s.off)).status, 503);
  assert.equal((await s.call('/api/state', 'GET', undefined, s.off)).status, 200, 'rest of GuildHub works');
  assert.deepEqual(fs.readFileSync(file), before);
  // the first (unreleased) build stored screenshots inside the JSON: refused, not converted or overwritten
  await s.stop();
  fs.writeFileSync(file, JSON.stringify({ next: 2, enabled: true, tickets: [{ id: 'TKT-0001', attachments: [{ name: 'x.png', data: 'AAAA', ext: 'png' }], comments: [], history: [] }] }));
  await s.restart();
  assert.equal((await s.call('/api/tickets', 'GET', undefined, s.off)).status, 503);
}));

test('attachments: type/size/count limits, inert names, private binary delivery, deletion and orphan handling', () => setup(async (s) => {
  let t = ok(await s.call('/api/tickets', 'POST', base, s.off));
  const up = (name, data, rev = t.rev, tok = s.off) => s.call(`/api/tickets/${t.id}/attachments`, 'POST', { rev, name, data }, tok);
  t = ok(await up('../../../etc/passwd.png', b64(png())));
  t = ok(await up('photo.jpg', b64(jpeg())));
  t = ok(await up('C:\\Users\\me\\server.log', b64(Buffer.from('line 1\npassword=hunter2\n'))));
  const [p, j, l] = t.attachments;
  assert.equal(p.name, 'passwd.png'); assert.equal(p.kind, 'image'); assert.equal(j.ext, 'jpg'); assert.equal(l.kind, 'log'); assert.equal(l.name, 'server.log');
  assert.deepEqual(fs.readdirSync(path.join(s.dir, 'ticket-files', t.id)).sort(), [p, j, l].map((a) => a.id + '.' + a.ext).sort());
  assert.equal(fs.statSync(path.join(s.dir, 'ticket-files', t.id, p.id + '.png')).mode & 0o777, 0o600);
  // refused content
  const gif = Buffer.from('GIF89a\x01\x00\x01\x00\x00\x00\x00;', 'latin1');
  for (const [name, data, why] of [['x.gif', b64(gif), 'gif'], ['x.png', b64(Buffer.from('<svg onload=alert(1)>')), 'svg as png'], ['x.html', b64(Buffer.from('<script>x</script>')), 'html'],
    ['trunc.png', b64(png().subarray(0, 40)), 'truncated png'], ['bin.log', b64(Buffer.from([0, 1, 2, 255])), 'binary log'], ['x.png', 'not base64!', 'bad base64'], ['x.png', '', 'empty']]) {
    assert.equal((await up(name, data)).status, 400, why);
  }
  const big = png(); const huge = Buffer.concat([big.subarray(0, big.length - 12), Buffer.alloc(2.1 * 1024 * 1024), big.subarray(big.length - 12)]);
  assert.equal((await up('huge.png', b64(huge))).status, 400, 'over 2 MB');
  assert.equal((await up('a.png', b64(png()), t.rev - 1)).status, 409, 'stale revision');
  assert.equal((await up('a.png', b64(png()), t.rev, s.mem)).status, 403, 'members cannot upload');
  for (let i = t.attachments.length; i < 10; i++) t = ok(await up('n' + i + '.png', b64(png())));
  assert.equal((await up('eleven.png', b64(png()))).status, 409, 'count limit');
  // binary delivery: correct type, inert headers, officers only, bound to its own ticket
  const g = await s.call(`/api/tickets/${t.id}/attachments/${p.id}`, 'GET', undefined, s.off);
  assert.equal(g.status, 200); assert.equal(g.headers.get('content-type'), 'image/png'); assert.deepEqual(g.buf, png());
  assert.equal(g.headers.get('x-content-type-options'), 'nosniff'); assert.match(g.headers.get('content-security-policy'), /default-src 'none'; sandbox/);
  assert.equal(g.headers.get('cache-control'), 'private, no-store');
  const lg = await s.call(`/api/tickets/${t.id}/attachments/${l.id}`, 'GET', undefined, s.off);
  assert.equal(lg.headers.get('content-type'), 'text/plain; charset=utf-8'); assert.match(lg.buf.toString(), /password=hunter2/, 'stored original is unchanged');
  assert.equal((await s.call(`/api/tickets/${t.id}/attachments/${p.id}`, 'GET', undefined, s.mem)).status, 403);
  assert.equal((await s.call(`/api/tickets/${t.id}/attachments/${p.id}`)).status, 401);
  const other = ok(await s.call('/api/tickets', 'POST', base, s.off));
  assert.equal((await s.call(`/api/tickets/${other.id}/attachments/${p.id}`, 'GET', undefined, s.off)).status, 404, 'attachment of another ticket');
  for (const evil of ['..%2F..%2Ftickets.json', '%2e%2e', p.id + '.png', '../' + p.id]) assert.equal((await s.call(`/api/tickets/${t.id}/attachments/${evil}`, 'GET', undefined, s.off)).status, 404, evil);
  assert.equal((await s.call(`/api/tickets/..%2Fticket-files/attachments/${p.id}`, 'GET', undefined, s.off)).status, 404);
  // r9 item 6 (O2 sibling): permanent attachment deletion is administrator-only; passcode mode has no administrators
  // (K2/O3), so the officer is refused and nothing is removed. "Deletion removes the file and is recorded" moved to the
  // administrator in tickets-lifecycle (in-process, Discord identities), which asserts the file removal, history and audit.
  assert.equal((await s.call(`/api/tickets/${t.id}/attachments/${p.id}?rev=${t.rev}`, 'DELETE', undefined, s.off)).status, 403, 'officer: attachment deletion is administrator-only');
  assert.ok(fs.existsSync(path.join(s.dir, 'ticket-files', t.id, p.id + '.png')), 'nothing deleted');
  // an unreferenced file (interrupted upload, older restore) is moved aside at start, never deleted
  fs.writeFileSync(path.join(s.dir, 'ticket-files', t.id, 'ffffffffffffffff.png'), png());
  await s.restart();
  assert.ok(!fs.existsSync(path.join(s.dir, 'ticket-files', t.id, 'ffffffffffffffff.png')));
  const aside = fs.readdirSync(path.join(s.dir, 'ticket-files', '.unreferenced'));
  assert.equal(aside.length, 1);
  assert.ok(fs.existsSync(path.join(s.dir, 'ticket-files', '.unreferenced', aside[0], t.id, 'ffffffffffffffff.png')));
  assert.equal(ok(await s.call('/api/tickets/' + t.id, 'GET', undefined, s.off)).attachments.length, 10, 'r9: 10 (was 9) - the officer could not delete one');
}));

// r9 item 10 (INS-026 Option A, owner 2026-11-27): this test was "export: one ZIP per ticket with ticket.md, manifest.json
// and its own attachments; sanitised copy". The shareable export is the one for external AI tools, so it now carries
// fully anonymized technical content only: a ticket with secrets/identifiers in its technical fields is BLOCKED (was:
// redacted + pseudonymized copy after a review checkbox), attachments, notes, history and people are never included
// (was: screenshots, sanitised logs, "Officer A/B" pseudonyms). Kept: preview/revision binding, 401/403, headers, file
// hashes, the stored ticket keeps its text, a change needs a new preview, the export audit.
test('export (INS-026 Option A): technical allow-list only; blocked while identifiers or secrets remain; never attachments, notes or people', () => setup(async (s) => {
  const secretText = 'Authorization: Bearer abcdefghijklmnopqrstuv\nCookie: gh_session=eyJrZXkiOiIxMjMifQ.c2lnbmF0dXJlLXZhbHVl\nuser 123456789012345678 mail jane.doe@example.org ip 192.168.1.20 password=hunter2 https://discord.com/api/webhooks/111/xyz';
  let t = ok(await s.call('/api/tickets', 'POST', { ...base, diagnostics: secretText }, s.off));
  t = ok(await s.call(`/api/tickets/${t.id}/attachments`, 'POST', { rev: t.rev, name: 'one.png', data: b64(png()) }, s.off));
  t = ok(await s.call(`/api/tickets/${t.id}/attachments`, 'POST', { rev: t.rev, name: 'two.jpg', data: b64(jpeg()) }, s.off));
  t = ok(await s.call(`/api/tickets/${t.id}/attachments`, 'POST', { rev: t.rev, name: 'app.log', data: b64(Buffer.from('boot\ntoken=abc123def456\n')) }, s.off));
  ok(await s.call(`/api/tickets/${t.id}/comments`, 'POST', { text: 'First note by Vaylen' }, s.off));
  t = ok(await s.call(`/api/tickets/${t.id}/comments`, 'POST', { text: 'Second note, ask Nexarion' }, s.off2));
  // blocked: identifiers and secrets in a technical field - the preview reports it, there is nothing to confirm
  const pv = ok(await s.call(`/api/tickets/${t.id}/export-preview`, 'GET', undefined, s.off));
  assert.equal(pv.rev, t.rev); assert.equal(pv.blocked, true); assert.equal(pv.bytes, 0);
  const kinds = new Set(pv.reasons.map((r) => r.kind));
  for (const k of ['authorization / cookie header', 'e-mail address', 'IP address', 'Discord ID / snowflake', 'Discord webhook URL']) assert.ok(kinds.has(k), 'detected: ' + k);
  assert.ok(pv.reasons.every((r) => r.field === 'diagnostics'));
  assert.equal((await s.call(`/api/tickets/${t.id}/download`, 'GET', undefined, s.off)).status, 409, 'download needs the reviewed revision');
  assert.equal((await s.call(`/api/tickets/${t.id}/download?rev=${t.rev}`, 'GET', undefined, s.mem)).status, 403);
  assert.equal((await s.call(`/api/tickets/${t.id}/download?rev=${t.rev}`)).status, 401);
  const blocked = await s.call(`/api/tickets/${t.id}/download?rev=${t.rev}&confirm=1&override=1`, 'GET', undefined, s.off);
  assert.equal(blocked.status, 409, 'blocked - no override by confirmation');
  assert.match(blocked.body.error, /no override/);
  for (const leak of ['abcdefghijklmnopqrstuv', '123456789012345678', 'jane.doe@example.org', '192.168.1.20', 'hunter2']) assert.ok(!blocked.buf.toString().includes(leak) && !JSON.stringify(pv).includes(leak), 'refusal never repeats ' + leak);
  // r10 item 8 (restored from r8; dropped in r9): the stored ticket keeps its original text - checking and blocking the
  // export works on copies and never changes what officers entered
  let d = ok(await s.call('/api/tickets/' + t.id, 'GET', undefined, s.off));
  assert.equal(d.diagnostics, secretText, 'stored ticket keeps the original text');
  // a name of a known person in a technical field blocks as well (pseudonymization is not enough)
  d = ok(await s.call('/api/tickets/' + t.id, 'PUT', { rev: d.rev, diagnostics: 'Reported by Vaylen after reconnect' }, s.off));
  assert.ok(ok(await s.call(`/api/tickets/${t.id}/export-preview`, 'GET', undefined, s.off)).reasons.some((r) => r.kind === 'name of a known person or character'));
  // clean technical content: exported, technical fields only
  d = ok(await s.call('/api/tickets/' + t.id, 'PUT', { rev: d.rev, diagnostics: 'node 24.21.0; reconnect after 30 s; attendance list stays empty' }, s.off));
  const pv2 = ok(await s.call(`/api/tickets/${t.id}/export-preview`, 'GET', undefined, s.off));
  assert.equal(pv2.blocked, false, JSON.stringify(pv2.reasons)); assert.equal(pv2.screenshots, 0); assert.equal(pv2.logs, 0);
  assert.deepEqual(pv2.excluded, { attachments: 3, internalNotes: 2, historyEntries: d.history.length, people: true });
  const r = await s.call(`/api/tickets/${t.id}/download?rev=${d.rev}`, 'GET', undefined, s.off);
  assert.equal(r.status, 200); assert.equal(r.headers.get('content-type'), 'application/zip');
  assert.equal(r.headers.get('content-disposition'), `attachment; filename="${t.id}.zip"`); assert.equal(r.headers.get('cache-control'), 'private, no-store');
  const z = readZip(r.buf);
  assert.deepEqual([...z.keys()], [`${t.id}/ticket.md`, `${t.id}/manifest.json`], 'no attachments');
  const md = z.get(`${t.id}/ticket.md`).toString(), man = JSON.parse(z.get(`${t.id}/manifest.json`));
  for (const h of ['# TKT-0001 — Attendance not updating', 'TECHNICAL CONTENT ONLY', '## Description', '## Steps to reproduce', '## Expected behavior', '## Actual behavior', '## Technical details', '## Not included', '| Priority | High |', '| Project / category | Shotcaller |'])
    assert.ok(md.includes(h), 'ticket.md has ' + h);
  assert.match(md, /1\. Start a session\n2\. Disconnect\n3\. Reconnect\n4\. Check attendance/);
  const all = [...z.values()].map((b) => b.toString('latin1')).join('\n');
  for (const leak of ['Vaylen', 'Nexarion', 'First note', 'Second note', 'Officer A', 'one.png', 'app.log', 'abc123def456', 'Created ticket'])
    assert.ok(!all.includes(leak), 'export must not contain ' + leak);
  assert.equal(man.format, 'guildhub-ticket-export'); assert.equal(man.formatVersion, 2);
  assert.deepEqual([man.anonymization.pseudonymization, man.anonymization.attachmentsIncluded, man.anonymization.overridable], [false, false, false]);
  assert.equal(man.ticket.createdBy, undefined); assert.equal(man.ticket.assignee, undefined); assert.equal(man.comments, undefined); assert.equal(man.history, undefined);
  for (const f of man.files) assert.equal(crypto.createHash('sha256').update(z.get(`${t.id}/${f.path}`)).digest('hex'), f.sha256, f.path);
  assert.equal(ok(await s.call('/api/tickets/' + t.id, 'GET', undefined, s.off)).diagnostics, d.diagnostics, 'the export leaves the stored ticket unchanged');   // r10 item 8
  // latest saved data: a change after the preview needs a new preview, the new export contains the change
  const t2 = ok(await s.call('/api/tickets/' + t.id, 'PUT', { rev: d.rev, actual: 'List frozen until restart.' }, s.off));
  assert.equal((await s.call(`/api/tickets/${t.id}/download?rev=${d.rev}`, 'GET', undefined, s.off)).status, 409);
  const z2 = readZip((await s.call(`/api/tickets/${t.id}/download?rev=${t2.rev}`, 'GET', undefined, s.off)).buf);
  assert.match(z2.get(`${t.id}/ticket.md`).toString(), /List frozen until restart\./);
  // audit trail: blocked and completed exports
  await s.restart();   // the main database is flushed on shutdown
  const log = JSON.parse(fs.readFileSync(path.join(s.dir, 'db.json'), 'utf8')).auditLog || [];
  assert.ok(log.some((e) => e.action === 'ticket.export' && e.targetId === t.id));
  assert.ok(log.some((e) => e.action === 'ticket.export.blocked' && e.targetId === t.id && !e.description.includes('jane.doe')));
}));

test('backup: ticket archive contains data and files and restores; the existing database export/import is unchanged', () => setup(async (s) => {
  let t = ok(await s.call('/api/tickets', 'POST', base, s.off));
  t = ok(await s.call(`/api/tickets/${t.id}/attachments`, 'POST', { rev: t.rev, name: 'a.png', data: b64(png()) }, s.off));
  assert.equal((await s.call('/api/tickets/backup', 'GET', undefined, s.mem)).status, 403);
  // S3 (Decision 17, K2): the raw operator backup is a protected administrator download. Passcode/demo sessions never
  // qualify as administrators, so a passcode officer is refused; the archive contents are tested with a Discord
  // administrator in tickets-review.test.js. The restore drill below uses the same two items the archive holds.
  const r = await s.call('/api/tickets/backup', 'GET', undefined, s.off);
  assert.equal(r.status, 403); assert.equal(r.body.error, 'Administrator only.');
  const z = new Map([['guildhub-tickets/tickets.json', fs.readFileSync(path.join(s.dir, 'tickets.json'))],
    ['guildhub-tickets/ticket-files/TKT-0001/' + t.attachments[0].id + '.png', fs.readFileSync(path.join(s.dir, 'ticket-files', 'TKT-0001', t.attachments[0].id + '.png'))]]);
  // restore drill: stop, lose the ticket data, put the archive contents back, start
  await s.stop();
  fs.rmSync(path.join(s.dir, 'tickets.json')); fs.rmSync(path.join(s.dir, 'ticket-files'), { recursive: true });
  for (const [name, data] of z) { const dest = path.join(s.dir, name.replace(/^guildhub-tickets\//, '')); fs.mkdirSync(path.dirname(dest), { recursive: true }); fs.writeFileSync(dest, data, { mode: 0o600 }); }
  await s.restart();
  const d = ok(await s.call('/api/tickets/' + t.id, 'GET', undefined, s.off));
  assert.equal(d.title, base.title); assert.equal(d.attachments[0].missing, false);
  assert.deepEqual((await s.call(`/api/tickets/${t.id}/attachments/${t.attachments[0].id}`, 'GET', undefined, s.off)).buf, png());
  // r8 item 2 (P4 + K2): the guild database export/import is administrator-only (passcode officers get 403); that it
  // contains no tickets and that a database import does not touch tickets is proven by an administrator in
  // r8-backup-roundtrip.test.js.
  assert.equal((await s.call('/api/export', 'GET', undefined, s.off)).status, 403);
  assert.equal((await s.call('/api/import', 'POST', { members: [], events: [], points: [] }, s.off)).status, 403);
  assert.equal(ok(await s.call('/api/tickets', 'GET', undefined, s.off)).total, 1, 'tickets unchanged');
}));

test('intake switch, member/character deletion and settings are officer-only and audited', () => setup(async (s) => {
  const t = ok(await s.call('/api/tickets', 'POST', base, s.off));
  assert.equal((await s.call('/api/tickets/settings', 'PUT', { enabled: false }, s.mem)).status, 403);
  ok(await s.call('/api/tickets/settings', 'PUT', { enabled: false }, s.off));
  assert.equal((await s.call('/api/tickets', 'POST', base, s.off)).status, 409);
  ok(await s.call(`/api/tickets/${t.id}/comments`, 'POST', { text: 'existing tickets stay usable' }, s.off));
  ok(await s.call('/api/tickets/settings', 'PUT', { enabled: true }, s.off));
  // deleting a character does not touch tickets (tickets reference officers, not characters)
  const st = ok(await s.call('/api/state', 'GET', undefined, s.off));
  const m = st.members[0];
  if (m) ok(await s.call('/api/members/' + m.id, 'DELETE', undefined, s.off));
  assert.equal(ok(await s.call('/api/tickets/' + t.id, 'GET', undefined, s.off)).comments.length, 1);
  await s.restart();
  const audit = JSON.parse(fs.readFileSync(path.join(s.dir, 'db.json'), 'utf8')).auditLog;
  assert.equal(audit.filter((e) => e.action === 'ticket.settings').length, 2);
}));
