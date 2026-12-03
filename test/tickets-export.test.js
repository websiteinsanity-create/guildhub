'use strict';
// Unit tests for tickets-export.js: sanitisation rules, metadata removal and the ZIP writer.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const x = require('../tickets-export');
const { readZip, png, jpeg } = require('./ticket-helpers');

test('sanitiser removes credentials and identifiers, reports categories without values, keeps ordinary prose', () => {
  const cases = [
    ['Authorization: Bearer abcdefghijklmnopqrstu', 'abcdefghijklmnopqrstu'], ['Set-Cookie: gh_session=abc.def; HttpOnly', 'gh_session=abc'],
    ['Bot MTIzNDU2Nzg5MDEyMzQ1Njc4OQ.GaBcDe.abcdefghijklmnopqrstuvwxyz0123', 'MTIzNDU2'], ['jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.c2lnbmF0dXJlc2ln', 'eyJhbGci'],
    ['DISCORD_CLIENT_SECRET=abcd1234efgh', 'abcd1234efgh'], ['"apiKey": "k-123456"', 'k-123456'], ['password: hunter2', 'hunter2'],
    ['https://alice:pw123@example.com/x', 'pw123'], ['https://x.test/cb?code=ABCDEF&state=xyz', 'ABCDEF'], ['https://discord.com/api/webhooks/123/abcDEF', 'abcDEF'],
    ['-----BEGIN PRIVATE KEY-----\nMIIabc\n-----END PRIVATE KEY-----', 'MIIabc'], ['mail me at jane@example.org', 'jane@example.org'],
    ['from 10.20.30.40', '10.20.30.40'], ['user 123456789012345678', '123456789012345678'],
    ['signing key ' + 'a1'.repeat(32), 'a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1'],
  ];
  for (const [input, secret] of cases) {
    const report = {};
    const out = x.sanitizeText(input, report);
    assert.ok(!out.includes(secret), `${input} -> ${out}`);
    assert.ok(Object.keys(report).length >= 1);
    assert.ok(!JSON.stringify(report).includes(secret), 'report has counts only');
  }
  const prose = 'Session: restored after reconnect. Steps 1-5 fail at 21:04 on version 1.46.2-hotfix.5.rc.4 (TKT-0042).';
  assert.equal(x.sanitizeText(prose), prose);
});

test('metadata removal keeps image structure and drops text/EXIF/comment blocks', () => {
  const p = x.stripPng(png());
  assert.equal(p.removed, 1);
  assert.ok(!p.data.includes(Buffer.from('tEXt')));
  assert.ok(p.data.includes(Buffer.from('IHDR')) && p.data.includes(Buffer.from('IDAT')) && p.data.subarray(-8, -4).toString() === 'IEND');
  const j = x.stripJpeg(jpeg());
  assert.equal(j.removed, 2);
  assert.ok(!j.data.includes(Buffer.from('Exif')) && !j.data.includes(Buffer.from('comment')));
  assert.ok(j.data.includes(Buffer.from('JFIF')));
  assert.deepEqual([...j.data.subarray(-2)], [0xff, 0xd9]);
  assert.throws(() => x.stripPng(Buffer.from('nope')));
});

test('ZIP writer: valid stored and deflated entries with CRCs, UTF-8 names, refuses unsafe names', () => {
  const big = Buffer.alloc(200000, 'ab');
  const z = x.zip([{ name: 'TKT-0001/ticket.md', data: '# Ä Ö Ü – test', compress: true }, { name: 'TKT-0001/attachments/screenshot-01.png', data: png() }, { name: 'TKT-0001/big.log', data: big, compress: true }]);
  const r = readZip(z);
  assert.equal(r.get('TKT-0001/ticket.md').toString(), '# Ä Ö Ü – test');
  assert.deepEqual(r.get('TKT-0001/attachments/screenshot-01.png'), png());
  assert.deepEqual(r.get('TKT-0001/big.log'), big);
  assert.ok(z.length < 50000, 'text is compressed');
  for (const bad of ['../evil', '/abs', 'a/../../b', 'a\\b', 'TKT-0001/x y.md', '']) assert.throws(() => x.zip([{ name: bad, data: 'x' }]), /unsafe/, bad);
  assert.equal(x.crc32(Buffer.from('123456789')), 0xcbf43926);
});
