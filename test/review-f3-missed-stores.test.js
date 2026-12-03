// Regression test adopted from the independent review (REVIEW.md), 2026-11-25.
'use strict';
// REVIEW scratch: stores not covered by scrubIdentity. Runs on A2's real store.
process.env.PRIVACY_TEST_STORE = 'real';
const test = require('node:test');
const assert = require('node:assert');
const F = require('./helpers/privacy-fixture');

test('erasure leaves K / officer name in notices.recipients, users[*].kickedBy, events[].mercRequest.by', async () => {
  const db = F.fixtureDb();
  db.users[F.P].role = 'officer';                                   // P acted as an officer
  db.notices[0].recipients = [F.P, F.Q];                            // notice addressed to selected players (server-features.js:680)
  Object.assign(db.users[F.Q], { kicked: true, kickedAt: new Date().toISOString(), kickedBy: 'Zephyrine Quill', kickReason: 'spam' });   // server.js:931
  db.loot[0].proofConfirmed = true; db.loot[0].proofConfirmedBy = 'Zephyrine Quill';   // server.js:1362
  db.events[0].mercRequest = { at: 'x', by: 'Zephyrine Quill', overall: 1, needs: {}, note: '', ok: true };   // server-community.js:380
  const h = F.harness({ db });
  const r = await h.lc.requestErasure(F.P, { trigger: 'request' });
  assert.equal(r.state, 'done');
  const s = h.state.disk;
  const found = { recipientsHasKey: JSON.stringify(JSON.parse(s).notices[0].recipients), kickedBy: JSON.parse(s).users[F.Q].kickedBy, mercRequestBy: JSON.parse(s).events[0].mercRequest.by, lootProofConfirmedBy: JSON.parse(s).loot[0].proofConfirmedBy };
  console.log('AFTER ERASURE (durable db):', JSON.stringify(found));
  console.log('fixture leftovers helper says:', JSON.stringify(F.leftovers(JSON.parse(s))));
  assert.ok(!s.includes(F.P), 'account key survives erasure');
  assert.ok(!s.includes('Zephyrine Quill'), 'display name survives erasure');
});
