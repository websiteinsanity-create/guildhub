// Regression test adopted from the independent review (REVIEW.md), 2026-11-25.
'use strict';
// REVIEW scratch: ban does not rotate the rejoin epoch (markRejoined 409 on a banned ref is tolerated); after an
// unban, a backup taken before the ban is treated as a "legitimate rejoin snapshot" and its data survives reconcile.
process.env.PRIVACY_TEST_STORE = 'real';
const test = require('node:test');
const assert = require('node:assert');
const F = require('./helpers/privacy-fixture');

test('ban -> unban -> restore of pre-ban backup brings the person back', async () => {
  const h = F.harness();
  const { store } = h;
  const ref = store.ref(F.P);
  // 1. first erasure (request)
  await h.lc.requestErasure(F.P, { trigger: 'request' });
  const e1 = store.tombstone(ref).epoch;
  // 2. legitimate rejoin (OAuth callback order: loginGate -> record write -> admitAccount)
  const g = h.lc.loginGate(F.P); assert.ok(g.tombstoned);
  h.state.db.users[F.P] = { id: F.P, name: 'Zephyrine Quill', username: 'zephy_q', role: 'member', inGuild: true, discordRoles: ['1'], lastLogin: new Date().toISOString() };
  const e2 = h.lc.admitAccount(F.P, {});
  h.state.db.members.push({ id: 777, owner: F.P, name: 'Moonvale', active: true, builds: [], questlogs: [] });
  h.state.db.profiles[F.P] = { bio: 'Second life bio' };
  const backupBeforeBan = JSON.parse(JSON.stringify(h.state.db));
  assert.equal(backupBeforeBan.users[F.P].privacyEpoch, e2);
  // 3. ban (server-bans.js order: putBan, revoke, requestErasure trigger 'ban')
  store.putBan({ ref, reason: 'cheating', actor: F.O });
  await h.lc.requestErasure(F.P, { trigger: 'ban' });
  const tb = store.tombstone(ref);
  console.log('epochs: first', e1, 'rejoin', e2, 'tombstone after ban', tb.epoch, 'reason', tb.reason);
  // while banned, reconcile scrubs (banned is never legitimate)
  const whileBanned = JSON.parse(JSON.stringify(backupBeforeBan));
  h.lc.reconcile(whileBanned, { currentAccounts: [] });
  console.log('restore while banned  -> P record present:', !!whileBanned.users[F.P]);
  // 4. unban
  assert.ok(store.liftBan(ref, { actor: F.O }));
  console.log('after unban: tombstone still present for ref:', JSON.stringify({ reason: store.tombstone(ref)?.reason, refListed: store.listTombstones().some((t) => t.ref === ref) }));
  // 5. restore of the pre-ban backup (DATA_DIR restore or /api/import)
  const restored = JSON.parse(JSON.stringify(backupBeforeBan));
  const rep = h.lc.reconcile(restored, { currentAccounts: [] });
  console.log('restore after unban   -> report', JSON.stringify(rep), 'P record present:', !!restored.users[F.P], 'P chars:', restored.members.filter((m) => m.owner === F.P).length, 'profile:', JSON.stringify(restored.profiles[F.P]));
  assert.ok(!restored.users[F.P], 'pre-ban data of a banned-then-unbanned person was resurrected by restore');
});
