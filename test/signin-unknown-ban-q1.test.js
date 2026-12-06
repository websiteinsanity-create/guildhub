'use strict';
// Owner clarification Q1 (2026-11-25): no persistent GuildHub ban records for people GuildHub has never seen; Discord stays
// authoritative. A Discord-banned unknown person signing in gets no session and no profile; an unverifiable ban status
// refuses the sign-in too (fail closed). A non-banned applicant still signs in normally.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { startGuild } = require('./hf2-helpers');

const GUILD = '111111111111111111';
const OFF = '300000000000000041', BANNED = '300000000000000042', FLAKY = '300000000000000043', NEW = '300000000000000044';

test('Q1: unknown Discord-banned person gets no access and no profile; unknown ban status fails closed', { timeout: 60000 }, async () => {
  const seed = { nextId: 100, users: {}, members: [], settings: { officerUserIds: [OFF], applications: { enabled: true }, branding: {} }, events: [], points: [] };
  const g = await startGuild({ seed, secret: 'q1'.repeat(32), guild: GUILD });
  try {
    g.fake.state.bans = { [GUILD]: [BANNED] };
    assert.equal(await g.login(BANNED, [], { inGuild: false, expectCookie: false }), null, 'banned unknown person: no session');
    g.fake.state.banUserFail = { mode: '500' };
    assert.equal(await g.login(FLAKY, [], { inGuild: false, expectCookie: false }), null, 'ban status unverifiable: no session');
    g.fake.state.banUserFail = null;
    assert.ok(await g.login(NEW, [], { inGuild: false, expectCookie: false }), 'a non-banned applicant can still sign in');
    await new Promise((r) => setTimeout(r, 400));   // debounced db flush (SAVE_DEBOUNCE_MS)
    const db = JSON.parse(fs.readFileSync(path.join(g.dir, 'db.json'), 'utf8'));
    assert.ok(!db.users[BANNED] && !db.users[FLAKY], 'no profile for the refused people');
    const ps = path.join(g.dir, 'security-ledger', 'privacy-state.json');
    const state = fs.existsSync(ps) ? JSON.parse(fs.readFileSync(ps, 'utf8')) : {};   // written lazily on the first durable change
    assert.equal(Object.keys(state.bans || (state.state && state.state.bans) || {}).length, 0, 'no persistent ban record for an unknown person');
  } finally { await g.close(); }
});
