'use strict';
// Remediation r10, item 3 (INS-026 Option A, O9, O11): the external-AI detectors are fail closed. Every bypass from the
// r9 reviewer's probe (/tmp/rvscripts/det.js) blocks the AI export; legitimate technical text (versions, error codes,
// stack lines without user directories, metrics, ISO timestamps) still passes. Findings name kinds only, never values.
// Fictional data only.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const ZW = String.fromCharCode(0x200b), CYR_A = String.fromCharCode(0x430);
const FW = (s) => [...s].map((c) => String.fromCharCode(c.charCodeAt(0) + 0xfee0)).join('');   // fullwidth forms

const names = ['Rheachar', 'Restored Rhea', 'rheauser', 'Bo', 'rhea#1'];
const base = { id: 'TKT-0001', title: 'Crash', type: 'Bug', status: 'Open', priority: 'Medium', project: 'GuildHub', environment: 'Unknown', guildhubVersion: '1.0', description: 'x',
  comments: [], history: [], attachments: [], createdBy: { name: 'Officer Olaf', key: '791000000000000002' } };

// Every case of the reviewer's det.js (the same inputs), plus the related gaps listed in the finding.
const BYPASSES = {
  'plain snowflake (control)': '791000000000000021',
  'snowflake split by spaces': '7910 0000 0000 0000 021',
  'snowflake with dashes': '791000-000000-000021',
  'snowflake zero-width': '7910000000' + ZW + '00000021',
  'snowflake fullwidth digits': FW('791000000000000021'),
  'snowflake base64': Buffer.from('791000000000000021').toString('base64'),
  'snowflake hex': (791000000000000021n).toString(16),
  'snowflake glued (user=...x)': 'user=791000000000000021x',
  'name control': 'reported by Rheachar',
  'name zero-width': 'reported by Rhea' + ZW + 'char',
  'name cyrillic a': 'reported by Rhe' + CYR_A + 'char',
  'name spaced': 'reported by R h e a c h a r',
  'name leet': 'reported by Rh3achar',
  'name in camel/underscore': 'player_Rheachar_ crashed',
  'name with digit suffix': 'Rheachar2 crashed',
  'name embedded': 'xxRheacharxx',
  'first name of a participant alone': 'Olaf said so',
  'first name token of a known user': 'Rhea crashed again',
  'Discord handle (profile)': 'ask rhea#1 about it',
  'handle with @': '@rheauser please look',
  'email control': 'a.b@example.org',
  'email obfuscated': 'a.b [at] example [dot] org',
  'email fullwidth at': 'a.b' + String.fromCharCode(0xff20) + 'example.org',
  'discord token zero-width': 'MTIzNDU2Nzg5MDEyMzQ1Njc4.' + ZW + 'Gabcde.abcdefghijklmnopqrstuvwxyz0123456789',
  'bot token control': 'MTIzNDU2Nzg5MDEyMzQ1Njc4.Gabcde.abcdefghijklmnopqrstuvwxyz0123456789',
  'base64 of a bot token': Buffer.from('Bot MTIzNDU2Nzg5MDEyMzQ1Njc4.Gabcde.abcdefghijklmnopqrstuvwxyz0123456789').toString('base64'),
  'long letters-only API key': 'header X-Key abcdefghijklmnopqrstuvwxyzABCDEFGHIJ',
  'secret without assignment': 'the client secret is 9f8e7d6c5b4a39281706',
  'password is ...': 'password is hunter2',
  'password: word': 'db password: hunter2',
  'passwort lautet ...': 'das passwort lautet sommer',
  'ipv4 zero-width': '192.168.' + ZW + '1.20',
  'ipv4 dotted with spaces': '192 . 168 . 1 . 20',
  'ipv4 bracket dots': '10[.]0[.]0[.]1',
  'ipv4 integer form': 'http://3232235796/',
  'url with token in path': 'https://api.example.com/reset/7f3a9c1e2b4d6f80a1c3e5g7/confirm',
  'discord mention escaped': '<@!791000000000000021>',
  'phone number': '+49 151 23456789',
  'phone number national': 'call 0151 2345 6789',
  'jwt zero-width': 'eyJhbGciOiJIUzI1NiJ9' + ZW + '.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijk',
  'cookie header lower without keyword': 'gh_sess=abcdef0123456789',
  'private key with zero-width': '-----BEGIN RSA PRIV' + ZW + 'ATE KEY-----\nMIIabc\n-----END RSA PRIVATE KEY-----',
  'full name of a person without account (umlaut)': 'Hans M' + String.fromCharCode(0xfc) + 'ller from Berlin reported this',
  'full name of a person without account (ASCII)': 'Hans Mueller from Berlin reported this',
  'first name of a person without account': 'Kevin said the raid lagged',
  'path into a user directory': 'log at /home/freki/guildhub/app.log',
  'over-long field': 'a'.repeat(9000),
};
const LEGIT = [
  'GuildHub 1.46.2-hotfix.5.rc.4 on Node v24.21.0',
  "TypeError: Cannot read properties of undefined (reading 'status')",
  '    at handler (/app/server.js:2417:13)\n    at process.processTicksAndRejections (node:internal/process/task_queues:105:5)',
  'HTTP 503 Service Unavailable after 30 s',
  'ERR_HTTP2_STREAM_ERROR when the overlay reconnects',
  'Error code E_TIMEOUT, retry 3 of 5',
  'heap 120 MB, rss 300 MB, event loop 12.5 ms',
  'Since 2026-11-28 12:30:45Z the tracking stops',
  'Steps: 1. Open Safe Mode 2. Click Retry',
  'Login Loop After Reconnect',
  'createBackupReconciliation threw RangeError: Maximum call stack size exceeded',
  'MaxListenersExceededWarning: Possible EventEmitter memory leak detected',
  'Chrome 131 on Windows 11, status 409 conflict on PUT, ECONNRESET socket hang up',
];

test('r10 item 3: every reviewer bypass blocks the AI export (kind only, never the value)', () => {
  const ex = require('../tickets-export');
  const passed = [];
  for (const [k, v] of Object.entries(BYPASSES)) {
    const r = ex.aiExportCheck({ ...base, diagnostics: v }, { names });
    if (!r.length) passed.push(k);
    const x = ex.buildAiExport({ ...base, diagnostics: v }, { names, version: 't' });
    if (r.length) { assert.equal(x.blocked, true, k); assert.equal(x.zip, undefined, k); assert.ok(!JSON.stringify(x).includes(v), `${k}: the refusal repeats the value`); }
  }
  assert.deepEqual(passed, [], 'bypasses that still pass the AI export check');
  // every free-text field is checked, not only diagnostics
  for (const f of ex.AI_TEXT_FIELDS) assert.ok(ex.aiExportCheck({ ...base, [f]: 'reported by Rh3achar' }, { names }).some((r) => r.field === f), f);
});

test('r10 item 3: the detector itself (also used for SupportAI) - folding, decoding and legitimate technical text', () => {
  const { detect, fold, nameTokens } = require('../ai-detector');
  assert.equal(fold('R h-e_A' + ZW + 'ch' + CYR_A + 'r2'), 'rheacharz');
  assert.deepEqual(nameTokens(['Officer Olaf', 'Bo', 'rhea#1']).sort(), ['officerolaf', 'olaf', 'rhea', 'rheai'].sort());
  for (const [k, v] of Object.entries(BYPASSES)) assert.ok(detect(v, { names: [...names, 'Officer Olaf'], maxLength: 8000 }).length > 0, k);
  for (const v of LEGIT) assert.deepEqual(detect(v, { names: [...names, 'Officer Olaf'] }), [], v);
  const ex = require('../tickets-export');
  for (const v of LEGIT) {
    const t = { ...base, title: 'Overlay freezes', description: 'The overlay freezes after a reconnect.', diagnostics: v };
    assert.deepEqual(ex.aiExportCheck(t, { names: [...names, 'Officer Olaf'] }), [], v);
    assert.equal(ex.buildAiExport(t, { names, version: 't' }).blocked, false, v);
  }
});

// Remediation r10, item 9: the audit entry of a BLOCKED export never stores the ticket title (it may hold the very
// personal data that blocked the export) - only the ticket id.
test('r10 item 9: ticket.export.blocked audits the ticket id only, never the title', () => {
  const { inProcess } = require('./ticket-helpers');
  const L = '320000000000000001';
  const h = inProcess({ people: { [L]: { name: 'Leadra', officer: true, admin: true } } });
  try {
    const title = 'Leadra crashes when Rheachar joins';
    const t = h.ok('POST', '/api/tickets', L, { title, description: 'The overlay freezes after a reconnect.' });
    const pv = h.ok('GET', `/api/tickets/${t.id}/export-preview`, L);
    assert.equal(pv.blocked, true);
    assert.equal(h.call('GET', `/api/tickets/${t.id}/download?rev=${pv.rev}`, L).status, 409);
    const a = h.audits.filter((x) => x.action === 'ticket.export.blocked');
    assert.equal(a.length, 1);
    assert.deepEqual(a[0].target, { type: 'ticket', id: t.id, name: t.id });
    assert.ok(!JSON.stringify(a[0]).includes('Rheachar') && !JSON.stringify(a[0]).includes(title), 'no title in the blocked-export audit');
  } finally { h.close(); }
});
