// Regression test adopted from the independent review (REVIEW.md), 2026-11-25.
'use strict';
// REVIEW scratch: a kick erasure on a person who already has a tombstone (earlier erasure + legitimate rejoin) keeps
// the OLD tombstone reason (putTombstone: first record wins). After the kick erasure deletes the account record
// (which carried kicked:true), loginGate no longer reports kicked -> the kick is not carried forward.
process.env.PRIVACY_TEST_STORE = 'real';
const test = require('node:test');
const assert = require('node:assert');
const F = require('./helpers/privacy-fixture');

test('kick erasure after an earlier erasure+rejoin loses the kick marker', async () => {
  const h = F.harness({ policy: { departureGraceHours: 0 } });
  const ref = h.store.ref(F.P);
  await h.lc.requestErasure(F.P, { trigger: 'request' });                    // 1. earlier erasure on request
  assert.ok(h.lc.loginGate(F.P).tombstoned);                                  // 2. legitimate rejoin
  h.state.db.users[F.P] = { id: F.P, name: 'Zephyrine Quill', role: 'member', inGuild: true, accepted: true, discordRoles: ['1'], lastLogin: new Date().toISOString() };
  h.lc.admitAccount(F.P, {});
  Object.assign(h.state.db.users[F.P], { kicked: true, kickedAt: new Date().toISOString(), kickedBy: 'Officer Olga', kickReason: 'x' });   // 3. officer kicks (server.js kick route)
  await h.lc.requestErasure(F.P, { trigger: 'kick' });
  h.advance(1000);
  const rep = await h.lc.tick();                                              // 4. grace 0 -> kick erasure executes
  console.log('tick', JSON.stringify(rep), 'tombstone reason now:', h.store.tombstone(ref).reason, 'record present:', !!h.state.db.users[F.P]);
  const gate = h.lc.loginGate(F.P);                                           // 5. P signs in again
  console.log('loginGate after kick erasure:', JSON.stringify(gate));
  assert.equal(gate.kicked, true, 'kicked person is no longer forced to re-apply');
});

test('control: kick erasure without prior tombstone carries the kick forward', async () => {
  const h = F.harness({ policy: { departureGraceHours: 0 } });
  Object.assign(h.state.db.users[F.P], { kicked: true, kickedAt: new Date().toISOString() });
  await h.lc.requestErasure(F.P, { trigger: 'kick' }); h.advance(1000); await h.lc.tick();
  const gate = h.lc.loginGate(F.P);
  console.log('control loginGate:', JSON.stringify(gate));
  assert.equal(gate.kicked, true);
});
