// Regression test adopted from the independent review (REVIEW.md), 2026-11-25.
'use strict';
process.env.PRIVACY_TEST_STORE = 'real';
const test = require('node:test');
const assert = require('node:assert');
const F = require('./helpers/privacy-fixture');
const { createRoleRefresh } = require('../role-refresh');
test('only 404/10007 queues a departure; transient answers never do (tick + refreshOne)', async () => {
  const h = F.harness({ policy: { departureGraceHours: 0 } });
  const now = Date.now(); for (const u of Object.values(h.state.db.users)) u.lastLogin = new Date(now).toISOString();
  let answer;
  const discord = { botEnabled: true, cfg: { guildId: '111111111111111111' }, guildMember: async () => { if (answer === 'throw') throw new Error('ETIMEDOUT'); return answer; } };
  const rr = createRoleRefresh({ discord, getDb: () => h.state.db, delayMs: 0, log: { log() {}, warn() {} }, onChange: (k, b, a) => h.lc.observeMembership(k, b, a) });
  const kinds = [{ ok: false, kind: 'error' }, { ok: false, kind: 'timeout' }, { ok: false, kind: 'rate_limited', retryAfter: 0.001 }, { ok: false, kind: 'no_access' }, { ok: false, kind: 'unknown' }, 'throw', null, { ok: true }];
  for (const a of kinds) { answer = a; await rr.tick(); await new Promise((r) => setTimeout(r, 5)); await rr.refreshOne(F.P, { cooldownMs: 0 }); }
  await new Promise((r) => setTimeout(r, 20));
  const opsTransient = h.store.pendingOps().length + h.store.listLocks().length;   // D11 adaptation: a departure is a lock
  const rep0 = await h.lc.tick();
  console.log('after transient answers: pending ops', opsTransient, 'P inGuild', h.state.db.users[F.P].inGuild, 'tick', JSON.stringify(rep0));
  assert.equal(opsTransient, 0); assert.equal(h.state.db.users[F.P].inGuild, true);
  answer = { ok: false, kind: 'not_member' }; await new Promise((r) => setTimeout(r, 1100));
  await rr.refreshOne(F.P, { cooldownMs: 0 });
  await new Promise((r) => setTimeout(r, 20));
  console.log('after 10007 via refreshOne: locks', JSON.stringify(h.store.listLocks().map((l) => l.reason)));
  assert.equal(h.store.listLocks().length, 1);
  assert.equal(h.store.listLocks()[0].reason, 'departure');
});
// D11 adaptation (was: "unset PRIVACY_DEPARTURE_GRACE_HOURS: queued departure never executes"). The variable is
// superseded by retention settings: a departure locks and is erased when the memberData window (default 14 d) ends.
test('PRIVACY_DEPARTURE_GRACE_HOURS is superseded: a departure is erased exactly when the memberData window ends', async () => {
  assert.equal(require('../privacy-lifecycle').policyFromEnv, undefined);
  const h = F.harness();
  h.state.db.users[F.P].inGuild = false; h.lc.observeMembership(F.P, { inGuild: true }, { inGuild: false }); await new Promise((r) => setTimeout(r, 20));
  h.advance(14 * F.DAY - 1); let rep = await h.lc.tick();
  assert.ok(h.state.db.users[F.P]); assert.equal(rep.waiting, 1);
  h.advance(2); rep = await h.lc.tick();
  console.log('after the window:', JSON.stringify(rep), 'P present', !!h.state.db.users[F.P]);
  assert.ok(!h.state.db.users[F.P]); assert.equal(rep.executed, 1);
});
