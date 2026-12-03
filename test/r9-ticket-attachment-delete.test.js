'use strict';
// Remediation r9 item 6 (owner clarification O2 sibling, K2 "administrative permanent deletion", P5): deleting a ticket
// attachment unlinks the file permanently (also one under privacy review), so DELETE /api/tickets/:id/attachments/:aid is
// administrator-only. Officers keep the non-destructive actions (upload, view, comment, close). Fictional IDs only.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { startGuild } = require('./hf2-helpers');
const { png, b64 } = require('./ticket-helpers');

const GUILD = '111111111111111111';
const ADMIN = '794000000000000001', OFF = '794000000000000002';

test('r9 item 6: attachment deletion is administrator-only; officers keep non-destructive ticket actions', { timeout: 90000 }, async () => {
  const g = await startGuild({ seed: { nextId: 100, users: {}, members: [], events: [], points: [], settings: { applications: { enabled: true }, branding: {} } },
    secret: 'ad'.repeat(32), guild: GUILD, env: { DISCORD_ADMIN_USER_IDS: ADMIN, DISCORD_OFFICER_USER_IDS: `${ADMIN},${OFF}`, MEMBERSHIP_FIRST_DELAY_MS: '600000' } });
  try {
    const C = { admin: await g.login(ADMIN), off: await g.login(OFF) };
    let t = (await g.api('POST', '/api/tickets', { cookie: C.off, body: { title: 'Overlay', description: 'x', type: 'Bug Report' } })).json;
    t = (await g.api('POST', `/api/tickets/${t.id}/attachments`, { cookie: C.off, body: { rev: t.rev, name: 'a.png', data: b64(png()) } })).json;
    assert.equal(t.attachments.length, 1, 'officer can upload');
    const a = t.attachments[0], file = path.join(g.dir, 'ticket-files', t.id, a.id + '.png');
    assert.ok(fs.existsSync(file));
    const r = await g.api('DELETE', `/api/tickets/${t.id}/attachments/${a.id}?rev=${t.rev}`, { cookie: C.off });
    assert.equal(r.status, 403, 'plain officer cannot delete permanently: ' + r.text);
    assert.ok(fs.existsSync(file), 'file kept');
    assert.equal((await g.api('GET', `/api/tickets/${t.id}/attachments/${a.id}`, { cookie: C.off })).status, 200, 'officer still views it');
    assert.equal((await g.api('POST', `/api/tickets/${t.id}/comments`, { cookie: C.off, body: { text: 'Looked at it' } })).status, 200, 'officer still comments');
    t = (await g.api('GET', `/api/tickets/${t.id}`, { cookie: C.admin })).json;
    const d = await g.api('DELETE', `/api/tickets/${t.id}/attachments/${a.id}?rev=${t.rev}`, { cookie: C.admin });
    assert.equal(d.status, 200, d.text);
    assert.ok(!fs.existsSync(file), 'administrator deleted it');
  } finally { await g.close(); }
});
