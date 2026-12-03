// Regression test adopted from the independent review (REVIEW.md), 2026-11-25.
'use strict';
// REVIEW scratch: default config (no grace policy). Officer kicks P (queued kick case), then erases P on request.
process.env.PRIVACY_TEST_STORE = 'real';
const test = require('node:test');
const assert = require('node:assert');
const F = require('./helpers/privacy-fixture');
test('kick (queued, awaiting-policy) followed by erasure on request forgets the kick', async () => {
  const h = F.harness();   // departureGraceHours: null
  Object.assign(h.state.db.users[F.P], { kicked: true, kickedAt: new Date().toISOString(), kickReason: 'spam' });
  const q = await h.lc.requestErasure(F.P, { trigger: 'kick' });
  const r = await h.lc.requestErasure(F.P, { trigger: 'request' });
  const gate = h.lc.loginGate(F.P);
  console.log('kick op', q.state, '| request op', r.state, '| tombstone reason', h.store.tombstone(h.store.ref(F.P)).reason, '| loginGate', JSON.stringify(gate));
  assert.equal(gate.kicked, true, 'kick not carried forward after request-erasure');
});
