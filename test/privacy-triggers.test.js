'use strict';
// D11 adaptation note: a departure now LOCKS (privacy-store locks) instead of queueing an erasure op, so "queued"
// below reads the locks and every "nothing queued" check also asserts that no lock exists.
// A1 trigger safety: automatic departure erasure is queued ONLY from an authoritative role-refresh `not_member`
// (Discord 404/10007) transition or an explicit kick/ban. Never from timeouts, 5xx, 429, no_access/no_bot/invalid
// ("cache miss"), a missing record, a stale stored inGuild:false, a leave of absence or being offline.
// Uses the real role-refresh.js and the real discord.js guildMember() against test/fake-discord.js.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createRoleRefresh } = require('../role-refresh');
const { createDiscord } = require('../discord');
const { startFakeDiscord } = require('./fake-discord');
const { P, Q, O, T0, DAY, harness } = require('./helpers/privacy-fixture');

const GUILD = '111111111111111111';
const HOUR = 3600e3;

// role refresh wired exactly like server.js: onChange -> lifecycle.observeMembership(key, before, after)
function wire(h, discord) {
  const pending = [];
  const rr = createRoleRefresh({
    discord, getDb: () => h.state.db, now: h.now, maxStaleMs: 60 * 60e3, delayMs: 0, log: { log() {}, warn() {}, error() {} },
    onChange: (key, before, after) => { const p = h.lc.observeMembership(key, before, after); if (p) pending.push(p); },
  });
  return { rr, settle: () => Promise.all(pending) };
}
const fakeDiscord = (answers) => ({ botEnabled: true, cfg: { guildId: GUILD }, async guildMember(g, u) { const a = answers[u]; if (typeof a === 'function') return a(); return a || { ok: false, kind: 'error' }; } });
const freshLogins = (h) => { for (const k of [P, Q]) h.state.db.users[k].lastLogin = new Date(h.now() - DAY).toISOString(); };
const queued = (h) => [...h.store.pendingOps().map((o) => [o.trigger, o.ref]), ...h.store.listLocks().map((l) => [l.reason, l.ref])];

test('authoritative 10007 (not_member) queues exactly one departure case for that person', async () => {
  const h = harness({ policy: { departureGraceHours: 24 } });
  freshLogins(h);
  const { rr, settle } = wire(h, fakeDiscord({ [P]: { ok: false, kind: 'not_member' }, [Q]: { ok: true, roles: ['1'] } }));
  await rr.tick(); await settle();
  assert.deepEqual(queued(h), [['departure', h.store.ref(P)]]);
  // the next tick sees no change (already inGuild:false): no second case
  await rr.tick(); await settle();
  assert.equal(queued(h).length, 1);
  h.advance(14 * DAY + HOUR);                                    // D11: erased when the memberData window ends
  assert.equal((await h.lc.tick()).executed, 1);
  assert.ok(!h.state.db.users[P]);
});

for (const [label, answer] of [
  ['timeout / network error', { ok: false, kind: 'error' }],
  ['HTTP 5xx', { ok: false, kind: 'error', status: 503 }],
  ['HTTP 429 rate limit', { ok: false, kind: 'rate_limited', retryAfter: 5 }],
  ['no_access (401/403/10004)', { ok: false, kind: 'no_access', status: 403 }],
  ['no_bot (cache miss: nothing was asked)', { ok: false, kind: 'no_bot' }],
  ['invalid id', { ok: false, kind: 'invalid' }],
  ['thrown exception', () => { throw new Error('socket hang up'); }],
  ['malformed answer', () => null],
]) {
  test(`no departure from ${label}`, async () => {
    const h = harness({ policy: { departureGraceHours: 0 } });
    freshLogins(h);
    const { rr, settle } = wire(h, fakeDiscord({ [P]: answer, [Q]: answer }));
    await rr.tick(); await settle();
    h.advance(1000 * DAY);
    await h.lc.tick();
    assert.deepEqual(queued(h), []);
    assert.equal(h.state.db.users[P].inGuild, true);
    assert.ok(h.state.db.members.some((m) => m.owner === P));
  });
}

test('real discord.guildMember: 500, 429, hung request and 403 never queue; a missing member (10007) does', async () => {
  const fake = await startFakeDiscord();
  try {
    fake.state.memberLookup = true;
    fake.state.guildMembersByGuild = { [GUILD]: { [P]: { roles: ['1'] }, [Q]: { roles: ['1'] }, [O]: { roles: ['9'] } } };
    const discord = createDiscord({ DISCORD_BOT_TOKEN: 'bot', DISCORD_GUILD_ID: GUILD, DISCORD_API_BASE: fake.url, DISCORD_MEMBER_TIMEOUT_MS: '200' });
    for (const mode of ['500', '429', 'hang', '403', '10004', 'reset']) {
      const h = harness({ policy: { departureGraceHours: 0 } });
      freshLogins(h);
      fake.state.memberFail = { mode, retryAfter: 1 };
      const { rr, settle } = wire(h, discord);
      await rr.tick(); await settle();
      await h.lc.tick();
      assert.deepEqual(queued(h), [], mode);
      assert.equal(h.state.db.users[P].inGuild, true, mode);
    }
    fake.state.memberFail = null;
    delete fake.state.guildMembersByGuild[GUILD][P];       // P really left: 404 10007
    const h = harness({ policy: { departureGraceHours: 0 } });
    freshLogins(h);
    const { rr, settle } = wire(h, discord);
    await rr.tick(); await settle();
    assert.deepEqual(queued(h), [['departure', h.store.ref(P)]]);
  } finally { fake.close(); }
});

test('a record missing from the db (cache miss in role refresh) does not queue anything', async () => {
  const h = harness({ policy: { departureGraceHours: 0 } });
  freshLogins(h);
  const { rr, settle } = wire(h, fakeDiscord({ [P]: () => { delete h.state.db.users[P]; return { ok: false, kind: 'not_member' }; } }));
  await rr.tick(); await settle();
  assert.deepEqual(queued(h), []);
});

test('a stale stored inGuild:false (restored backup, login-time lookup failure) is never treated as a departure', async () => {
  const h = harness({ policy: { departureGraceHours: 0 } });
  h.state.db.users[P].inGuild = false;                       // no authoritative observation behind it
  h.state.db.users[P].lastLogin = new Date(T0 - 300 * DAY).toISOString();
  h.advance(1000 * DAY);
  assert.equal((await h.lc.tick()).executed, 0);
  await h.lc.resumePending();
  assert.deepEqual(queued(h), []);
  // and role refresh re-observing the same stored false is not a transition either
  freshLogins(h);
  h.state.db.users[P].inGuild = false;
  const { rr, settle } = wire(h, fakeDiscord({ [P]: { ok: false, kind: 'not_member' }, [Q]: { ok: true, roles: ['1'] } }));
  await rr.tick(); await settle();
  assert.deepEqual(queued(h), [], 'inGuild false -> false is not a departure event');
});

test('observeMembership ignores everything except an inGuild true -> false transition', async () => {
  const h = harness({ policy: { departureGraceHours: 0 } });
  assert.equal(h.lc.observeMembership(P, { inGuild: true, discordRoles: ['1'] }, { inGuild: true, discordRoles: [] }), null, 'role loss only');
  assert.equal(h.lc.observeMembership(P, { inGuild: false, discordRoles: [] }, { inGuild: true, discordRoles: ['1'] }), null, 'rejoin');
  assert.equal(h.lc.observeMembership(P, { inGuild: false }, { inGuild: false }), null);
  assert.equal(h.lc.observeMembership(P, undefined, { inGuild: false }), null);
  assert.deepEqual(queued(h), []);
});

test('leave of absence, inactive character and long offline time never trigger erasure', async () => {
  const h = harness({ policy: { departureGraceHours: 0 } });
  h.state.db.leaves.push({ id: 777, ownerKey: Q, name: 'Bystander Bob', from: '2026-11-01', to: '2027-10-01', status: 'approved' });
  for (const m of h.state.db.members) if (m.owner === Q) m.active = false;
  h.state.db.users[Q].lastLogin = new Date(T0 - 400 * DAY).toISOString();   // offline for over a year
  h.advance(400 * DAY);
  assert.equal((await h.lc.tick()).executed, 0);
  assert.deepEqual(queued(h), []);
  assert.ok(h.state.db.users[Q] && h.state.db.members.some((m) => m.owner === Q));
});

// D11 adaptation (was: "cancels the queued departure"): the role-refresh 200 is a verified readmission and unlocks.
test('rejoin observed by role refresh (200 again) inside the window readmits the locked account', async () => {
  const h = harness();
  freshLogins(h);
  const answers = { [P]: { ok: false, kind: 'not_member' }, [Q]: { ok: true, roles: ['1'] } };
  const { rr, settle } = wire(h, fakeDiscord(answers));
  await rr.tick(); await settle();
  assert.equal(queued(h).length, 1);
  assert.equal(h.lc.accessState(P), 'locked');
  answers[P] = { ok: true, roles: ['1'] };
  h.advance(HOUR);
  await rr.tick(); await settle();
  h.advance(20 * DAY);
  const rep = await h.lc.tick();
  assert.equal(rep.executed, 0);
  assert.deepEqual(queued(h), []);
  assert.ok(h.state.db.users[P]);
  assert.equal(h.lc.accessState(P), 'active');
});

// Still true for role-refresh.js itself (principal file, isFresh semantics unchanged). Decision 12's membership
// reconciliation (membership-reconcile.js, test/membership-reconcile.test.js) closes this gap for every account.
test('role-refresh coverage gap (documented): accounts without a sign-in in 30 days are never re-checked, so never queued', async () => {
  const h = harness({ policy: { departureGraceHours: 0 } });
  h.state.db.users[P].lastLogin = new Date(h.now() - 31 * DAY).toISOString();
  h.state.db.users[Q].lastLogin = new Date(h.now() - DAY).toISOString();
  let askedP = false;
  const { rr, settle } = wire(h, fakeDiscord({ [P]: () => { askedP = true; return { ok: false, kind: 'not_member' }; }, [Q]: { ok: true, roles: ['1'] } }));
  await rr.tick(); await settle();
  assert.equal(askedP, false);
  assert.deepEqual(queued(h), []);
});
