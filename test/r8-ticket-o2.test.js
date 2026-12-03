'use strict';
// Remediation r8, item 10 (owner clarification O2 of 2026-11-27; K2 "administrative permanent deletion", P5): permanently
// deleting a ticket and purging set-aside (unreferenced) attachment files are ADMINISTRATOR-only, server-side. Officers
// keep closing and archiving tickets (status workflow) and the read-only retention view.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { startGuild } = require('./hf2-helpers');

const GUILD = '111111111111111111';
const ADMIN = '792000000000000001', OFF = '792000000000000002';
const base = { title: 'Bridge reconnect', description: 'Seen twice.', type: 'Bug Report', project: 'Shotcaller', priority: 'High', environment: 'LIVE' };

test('r8 item 10 (O2): ticket deletion and set-aside purge are administrator-only; officers still close tickets', { timeout: 90000 }, async () => {
  const g = await startGuild({ seed: { nextId: 100, users: {}, members: [], events: [], points: [], settings: { applications: { enabled: true }, branding: {} } },
    secret: 'o2'.repeat(32), guild: GUILD, env: { DISCORD_ADMIN_USER_IDS: ADMIN, DISCORD_OFFICER_USER_IDS: `${ADMIN},${OFF}`, MEMBERSHIP_FIRST_DELAY_MS: '600000' } });
  try {
    const C = { admin: await g.login(ADMIN), off: await g.login(OFF) };
    const mk = async () => { const r = await g.api('POST', '/api/tickets', { cookie: C.off, body: base }); assert.equal(r.status, 200, r.text); return r.json; };
    const t1 = await mk();
    // ---- an officer cannot delete permanently or purge
    const del = await g.api('DELETE', `/api/tickets/${t1.id}?rev=${t1.rev}&confirm=${t1.id}`, { cookie: C.off });
    assert.equal(del.status, 403, 'officer delete: ' + del.text);
    assert.equal(del.json.error, 'Administrator only.');
    assert.equal((await g.api('GET', `/api/tickets/${t1.id}`, { cookie: C.off })).status, 200, 'the ticket still exists');
    fs.mkdirSync(path.join(g.dir, 'ticket-files', '.unreferenced', '20260101T000000Z'), { recursive: true });
    fs.writeFileSync(path.join(g.dir, 'ticket-files', '.unreferenced', '20260101T000000Z', 'x.png'), 'set aside');
    const pur = await g.api('POST', '/api/tickets/retention/purge-unreferenced', { cookie: C.off, body: { confirm: true, olderThanDays: 0 } });
    assert.equal(pur.status, 403, 'officer purge: ' + pur.text);
    assert.ok(fs.existsSync(path.join(g.dir, 'ticket-files', '.unreferenced', '20260101T000000Z', 'x.png')), 'nothing purged');
    assert.equal((await g.api('GET', '/api/tickets/retention', { cookie: C.off })).status, 200, 'officers keep the read-only retention view');
    // ---- officers keep the close/archive workflow
    let t = (await g.api('PUT', `/api/tickets/${t1.id}`, { cookie: C.off, body: { status: 'Resolved', rev: t1.rev } })).json;
    const closed = await g.api('PUT', `/api/tickets/${t1.id}`, { cookie: C.off, body: { status: 'Closed', rev: t.rev } });
    assert.equal(closed.status, 200, closed.text);
    assert.equal(closed.json.status, 'Closed');
    // ---- the administrator can do both
    t = closed.json;
    const okDel = await g.api('DELETE', `/api/tickets/${t1.id}?rev=${t.rev}&confirm=${t1.id}`, { cookie: C.admin });
    assert.equal(okDel.status, 200, okDel.text);
    assert.equal((await g.api('GET', `/api/tickets/${t1.id}`, { cookie: C.off })).status, 404);
    const okPur = await g.api('POST', '/api/tickets/retention/purge-unreferenced', { cookie: C.admin, body: { confirm: true, olderThanDays: 0 } });
    assert.equal(okPur.status, 200, okPur.text);
    assert.ok(!fs.existsSync(path.join(g.dir, 'ticket-files', '.unreferenced', '20260101T000000Z', 'x.png')), 'purged by the administrator');
  } finally { await g.close(); }
});
