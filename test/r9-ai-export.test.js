'use strict';
// Remediation r9 item 10 - INS-026 Option A (owner decision 2026-11-27): external AI processing only for fully
// anonymized technical content. Pseudonymization is insufficient; personal identifiers, identifiable attachments,
// credentials, API keys and tokens must never be included; if sufficient anonymization cannot be ensured the export is
// blocked; no override by preview or manual confirmation. The per-ticket export (the one meant for external AI tools)
// is tickets-export.buildAiExport: technical allow-list, strict detectors, blocked on any finding, no attachments.
// Fictional data only.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { inProcess, readZip, png, b64 } = require('./ticket-helpers');

const L = '320000000000000001', O = '320000000000000002';
const people = () => ({ [L]: { name: 'Leadra', officer: true, admin: true }, [O]: { name: 'Otto', officer: true } });
const ticket = (over = {}) => ({ id: 'TKT-0042', title: 'Overlay freezes', type: 'Bug Report', status: 'Open', priority: 'High', project: 'Shotcaller', environment: 'LIVE',
  guildhubVersion: '1.46.2', shotcallerVersion: '2.1.0', module: 'overlay', description: 'The overlay freezes after a reconnect.', steps: '1. Start\n2. Reconnect', expected: 'Overlay updates', actual: 'Overlay frozen',
  diagnostics: 'node 24.21.0, heap 120 MB', notes: 'note-secret-xyz', createdBy: { key: L, name: 'Leadra' }, assignee: { key: O, name: 'Otto' },
  comments: [{ id: 'c1', at: '2026-11-01T00:00:00Z', author: { key: O, name: 'Otto' }, text: 'Checked.' }], history: [{ at: '2026-11-01T00:00:00Z', author: { key: L, name: 'Leadra' }, action: 'Created ticket' }],
  attachments: [{ id: 'a1', kind: 'image', ext: 'png', name: 'shot.png', by: { key: L, name: 'Leadra' } }], rev: 3, ...over });

test('r9 item 10: every identifier or secret kind in any technical field blocks the export (field + kind only, never the value)', () => {
  const { buildAiExport, AI_TEXT_FIELDS } = require('../tickets-export');
  const cases = [
    ['Discord ID / snowflake', 'user 123456789012345678 crashed'],
    ['name of a known person or character', 'Seen by Shadowfang in the raid'],
    ['name of a known person or character', 'Otto says it is broken'],                     // a ticket participant
    ['e-mail address', 'mail jane.doe@example.org'],
    ['IP address', 'from 192.168.1.20'],
    ['IPv6 address', 'from fe80::1ff:fe23:4567:890a'],
    ['URL with query, fragment or credentials', 'see https://example.org/cb?code=abc'],
    ['credentials in URL', 'https://bob:pw@example.org/x'],
    ['Discord webhook URL', 'https://discord.com/api/webhooks/1/abc'],
    ['known token format', 'key AKIAFAKEFAKEFAKE1234'],
    ['known token format', 'ghp_FAKEaaaaBBBBccccDDDDeeeeFFFFgggg1234'],
    ['JWT / signed token', 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.c2lnbmF0dXJlc2ln'],
    ['private key', '-----BEGIN RSA PRIVATE KEY-----\nMIIB\n-----END RSA PRIVATE KEY-----'],
    ['authorization / cookie header', 'Authorization: Bearer abcdefghijklmnop'],
    ['secret assignment', 'password=hunter2'],
    ['Discord mention', 'ping <@!42>'],
  ];
  for (const f of AI_TEXT_FIELDS) for (const [kind, text] of cases) {
    const x = buildAiExport(ticket({ [f]: text }), { names: ['Shadowfang', 'Kai'], version: 't' });
    assert.equal(x.blocked, true, `${f}: ${kind}`);
    assert.ok(x.reasons.some((r) => r.field === f && r.kind === kind), `${f}: expected ${kind}, got ${JSON.stringify(x.reasons)}`);
    assert.equal(x.zip, undefined, 'nothing produced');
    assert.ok(!JSON.stringify(x).includes(text), 'the refusal never repeats the value');
  }
  const w = buildAiExport(ticket({ description: '[Withheld until review]' }), { names: [], withheldMarker: '[Withheld until review]' });
  assert.deepEqual(w.reasons, [{ field: 'description', kind: 'free text awaiting privacy review' }]);
  // no override: extra options are ignored
  assert.equal(buildAiExport(ticket({ title: 'Otto broke it' }), { names: [], override: true, confirmed: true, preview: true }).blocked, true);
});

test('r9 item 10: clean technical content is exported with the allow-list only - no people, notes, history, timestamps or attachments', () => {
  const { buildAiExport } = require('../tickets-export');
  const x = buildAiExport(ticket(), { names: ['Shadowfang'], version: 't', now: new Date('2026-11-27T00:00:00Z') });
  assert.equal(x.blocked, false, JSON.stringify(x.reasons));
  const z = readZip(x.zip);
  assert.deepEqual([...z.keys()], ['TKT-0042/ticket.md', 'TKT-0042/manifest.json']);
  const all = [...z.values()].map((b) => b.toString()).join('\n');
  for (const s of ['Leadra', 'Otto', 'Checked.', 'note-secret-xyz', 'Created ticket', 'shot.png', L, O, '2026-11-01', 'Officer A']) assert.ok(!all.includes(s), 'not exported: ' + s);
  const man = JSON.parse(z.get('TKT-0042/manifest.json'));
  assert.deepEqual(Object.keys(man.ticket).sort(), ['actual', 'description', 'diagnostics', 'environment', 'expected', 'guildhubVersion', 'id', 'module', 'priority', 'project', 'shotcallerVersion', 'status', 'steps', 'stepsToReproduce', 'title', 'type'].sort());
  assert.deepEqual(x.excluded, { attachments: 1, internalNotes: 2, historyEntries: 1, people: true });
});

test('r9 item 10: the ticket routes block a non-anonymizable export (preview is no override) and never ship attachments', async () => {
  const h = inProcess({ people: people() });
  try {
    let t = h.ok('POST', '/api/tickets', L, { title: 'Login loop', description: 'Otto sees a login loop' });
    t = h.ok('POST', `/api/tickets/${t.id}/attachments`, L, { rev: t.rev, name: 'a.png', data: b64(png()) });
    const pv = h.ok('GET', `/api/tickets/${t.id}/export-preview`, L);
    assert.equal(pv.blocked, true);
    assert.deepEqual(pv.reasons, [{ field: 'description', kind: 'name of a known person or character' }]);
    const r = h.call('GET', `/api/tickets/${t.id}/download?rev=${pv.rev}&confirm=1`, L);
    assert.equal(r.status, 409, 'blocked even with the reviewed revision and a confirmation');
    assert.match(r.error, /no override/);
    t = h.ok('PUT', `/api/tickets/${t.id}`, L, { rev: t.rev, description: 'A login loop after the reconnect' });
    const pv2 = h.ok('GET', `/api/tickets/${t.id}/export-preview`, L);
    assert.equal(pv2.blocked, false, JSON.stringify(pv2.reasons));
    const z = readZip(h.ok('GET', `/api/tickets/${t.id}/download?rev=${pv2.rev}`, L).body);
    assert.ok(![...z.keys()].some((n) => n.includes('attachments/')), 'attachments are never exported');
    assert.ok(h.audits.some((a) => a.action === 'ticket.export.blocked') && h.audits.some((a) => a.action === 'ticket.export'));
  } finally { h.close(); }
});
