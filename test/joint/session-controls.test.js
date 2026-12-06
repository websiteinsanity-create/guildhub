'use strict';
// Session controls 2026-12-03 (SHOTCALLER-LIVE-SESSION-CONTROLS-REPAIR): add a party channel, end with Move/Disconnect,
// move assigned players into their party channels - through GuildHub's real routes into the REAL Shotcaller code
// (api.js, lifecycle.js, session.js, janitor.js; runtime.js + Alliance Bridge for the bridge cases). Discord is
// simulated (sc-live-world.js): every assertion reads the resulting voice-channel / player state. Fictional data.
// Run with `npm run test:joint` (SHOTCALLER_TREE=<shotcaller tree with node_modules>).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { setup, SKIP } = require('./session-controls-fixture');

const joint = (name, fn) => test(name, { skip: SKIP, timeout: 90000 }, fn);
const S = 'live-session-1';

joint('authorization: only officers can add, move or stop; anonymous and member requests change nothing', async () => {
  const { w, g, close } = await setup();
  try {
    const before = JSON.stringify(w.state());
    for (const [p, body] of [['/api/shotcaller/add-party', { sessionId: S }], ['/api/shotcaller/distribute', { sessionId: S, sourceChannelId: w.channels.staging.id }], ['/api/shotcaller/stop', { sessionId: S, mode: 'disconnect' }]]) {
      assert.equal((await g.call(p, 'POST', body, g.member)).status, 403, p + ' member');
      assert.equal((await g.call(p, 'POST', body, null)).status, 401, p + ' anonymous');
    }
    assert.equal((await g.call('/api/shotcaller/assignments', 'GET', null, g.member)).status, 403);
    assert.equal(JSON.stringify(w.state()), before, 'no channel or player changed');
  } finally { await close(); }
});

joint('stale session id: add, move and stop are refused (409) and nothing changes', async () => {
  const { w, g, close } = await setup();
  try {
    const before = JSON.stringify(w.state());
    for (const [p, body] of [['/api/shotcaller/add-party', { sessionId: 'old-session' }], ['/api/shotcaller/distribute', { sessionId: 'old-session', sourceChannelId: w.channels.staging.id }], ['/api/shotcaller/stop', { sessionId: 'old-session', mode: 'disconnect' }]]) {
      const r = await g.call(p, 'POST', body, g.officer);
      assert.equal(r.status, 409, p); assert.match(r.body.error, /changed/i, p);
    }
    assert.equal(JSON.stringify(w.state()), before);
  } finally { await close(); }
});

joint('add party channel: one new channel with its own relay; existing channels, occupants and relays unchanged; capacity, double clicks and pending creation are refused', async () => {
  const { w, g, close } = await setup({ relays: 4 });
  try {
    const before = w.state();
    const r = await g.call('/api/shotcaller/add-party', 'POST', { sessionId: S }, g.officer);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const after = w.state();
    assert.deepEqual(after.session.channels, ['Raid Lead', 'Party 2', 'Party 3', 'Party 4']);
    assert.deepEqual(after.session.relaySlots, [0, 1, 2, 3], 'existing relay assignments kept, the new party gets the free relay');
    for (const name of Object.keys(before.ours)) assert.deepEqual(after.ours[name], before.ours[name], name + ' occupants unchanged');
    assert.deepEqual(after.ours['Party 4'], []);
    assert.equal(after.session.sessionId, S, 'same session');
    // Capacity: no free relay left.
    const full = await g.call('/api/shotcaller/add-party', 'POST', { sessionId: S }, g.officer);
    assert.equal(full.status, 409); assert.match(full.body.error, /No available relay bot/);
    assert.deepEqual(w.state().session.channels, after.session.channels);
  } finally { await close(); }
  // Double click / concurrent requests: exactly one party is added.
  const t = await setup({ relays: 6 });
  try {
    // The first Add is held while its relay connects (a slow Discord), the second arrives meanwhile.
    let release; t.w.gate = new Promise((r) => { release = r; });
    const first = t.g.call('/api/shotcaller/add-party', 'POST', { sessionId: S }, t.g.officer);
    await new Promise((r) => setTimeout(r, 300));
    const second = await t.g.call('/api/shotcaller/add-party', 'POST', { sessionId: S }, t.g.officer);
    t.w.gate = null; release();
    const a = await first;
    assert.equal(a.status, 200, JSON.stringify(a.body));
    assert.equal(second.status, 409, JSON.stringify(second.body)); assert.match(second.body.error, /another party operation|in progress|transition/i);
    assert.equal(t.w.state().session.channels.length, 4);
    assert.equal(t.w.log.filter((x) => x[0] === 'create').length, 1);
    // An unconfirmed earlier creation must be resolved first (existing recovery flow), never a second creation.
    t.w.session.pendingPartyAdd = { index: 4, slot: 4, name: 'Party 5', operationId: 'op', channelId: null, requestedAt: Date.now() };
    const pending = await t.g.call('/api/shotcaller/add-party', 'POST', { sessionId: S }, t.g.officer);
    assert.equal(pending.status, 409); assert.match(pending.body.error, /unconfirmed/i);
    assert.equal(t.w.log.filter((x) => x[0] === 'create').length, 1);
    const st = await t.g.call('/api/shotcaller/status', 'GET', null, t.g.officer);
    assert.equal(st.body.pendingPartyAdd.channelId, null, 'the recovery panel still sees the pending creation');
  } finally { await t.close(); }
});

joint('move players to parties: only eligible assigned players in the chosen staging channel move, into this session’s channels', async () => {
  const { w, g, close } = await setup();
  try {
    const plan = await g.call('/api/shotcaller/assignments', 'GET', null, g.officer);
    assert.equal(plan.status, 200);
    assert.deepEqual({ available: plan.body.available, event: plan.body.event.title, players: plan.body.players, notEligible: plan.body.notEligible, noDiscord: plan.body.noDiscord },
      { available: true, event: 'Siege North', players: 4, notEligible: 1, noDiscord: 1 });
    const r = await g.call('/api/shotcaller/distribute', 'POST', { sessionId: S, sourceChannelId: w.channels.staging.id }, g.officer);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const d = r.body.distribution;
    assert.deepEqual({ moved: d.moved, skipped: d.skipped, notInStaging: d.notInStaging, unassignedInStaging: d.unassignedInStaging }, { moved: 3, skipped: 0, notInStaging: 1, unassignedInStaging: 2 });
    assert.deepEqual(d.movedPlayers.sort(), ['Ayla', 'Bram', 'Cleo']);
    const s = w.state().ours;
    assert.deepEqual(s['Raid Lead'], ['Ayla', 'Rook']);
    assert.deepEqual(s['Party 2'], ['Bram', 'Hugo']);
    assert.deepEqual(s['Party 3'], ['Cleo']);
    assert.deepEqual(s.Staging, ['Esme', 'Gale', 'Relay Bot (bot)'], 'not eligible, unassigned and bots stay');
    assert.deepEqual(s.Lounge, ['Dax'], 'nobody outside the staging channel is moved');
    assert.deepEqual(w.state().alliance, { 'Alliance Hall': ['Partner'] });
    assert.equal(w.log.filter((x) => x[0] === 'disconnect').length, 0);
    // Repeated action: nobody left to move; nothing changes.
    const again = await g.call('/api/shotcaller/distribute', 'POST', { sessionId: S, sourceChannelId: w.channels.staging.id }, g.officer);
    assert.equal(again.status, 200); assert.equal(again.body.distribution.moved, 0);
    assert.deepEqual(w.state().ours, s);
    // A partner-guild channel as staging channel is refused.
    const cross = await g.call('/api/shotcaller/distribute', 'POST', { sessionId: S, sourceChannelId: w.channels.allyHall.id }, g.officer);
    assert.equal(cross.status, 409); assert.match(cross.body.error, /not available in this server/);
    assert.deepEqual(w.state().alliance, { 'Alliance Hall': ['Partner'] });
  } finally { await close(); }
});

joint('move players: a session not started from an event has no assignments and moves nobody', async () => {
  const { w, g, close } = await setup({ coverageSession: 'some-other-session' });
  try {
    const before = JSON.stringify(w.state());
    const plan = await g.call('/api/shotcaller/assignments', 'GET', null, g.officer);
    assert.equal(plan.body.available, false); assert.match(plan.body.reason, /not started from an event/);
    const r = await g.call('/api/shotcaller/distribute', 'POST', { sessionId: S, sourceChannelId: w.channels.staging.id }, g.officer);
    assert.equal(r.status, 409); assert.match(r.body.error, /not started from an event/);
    assert.equal(JSON.stringify(w.state()), before);
  } finally { await close(); }
});

joint('pause and resume do not move anyone; party controls still work after resuming', async () => {
  const { w, g, close } = await setup();
  try {
    const before = w.state().ours;
    for (const paused of [true, false]) assert.equal((await g.call('/api/shotcaller/pause', 'POST', { sessionId: S, paused }, g.officer)).status, 200);
    assert.deepEqual(w.state().ours, before);
    assert.equal(w.log.filter((x) => ['move', 'disconnect', 'create', 'delete'].includes(x[0])).length, 0);
    assert.equal((await g.call('/api/shotcaller/mute', 'POST', { sessionId: S, muted: true }, g.officer)).status, 200);
    assert.equal(w.state().session.muted, true);
    assert.equal((await g.call('/api/shotcaller/add-party', 'POST', { sessionId: S }, g.officer)).status, 200);
  } finally { await close(); }
});

joint('stop with Move: players in the created party channels go to the chosen channel of this server; Party 1 stays; channels are removed', async () => {
  const { w, g, close } = await setup();
  try {
    await g.call('/api/shotcaller/distribute', 'POST', { sessionId: S, sourceChannelId: w.channels.staging.id }, g.officer);
    // A partner-guild destination is refused before anything ends.
    const cross = await g.call('/api/shotcaller/stop', 'POST', { sessionId: S, mode: 'move', destinationId: w.channels.allyHall.id }, g.officer);
    assert.ok(cross.status >= 400, JSON.stringify(cross.body));
    assert.equal(w.state().session.active, true, 'the session is still active');
    assert.equal(w.log.filter((x) => x[0] === 'move' && x[4] === w.channels.allyHall.id).length, 0);
    const r = await g.call('/api/shotcaller/stop', 'POST', { sessionId: S, mode: 'move', destinationId: w.channels.lobby.id }, g.officer);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const s = w.state();
    assert.equal(s.session.active, false);
    assert.deepEqual(s.ours.Lobby, ['Bram', 'Cleo', 'Hugo']);
    assert.deepEqual(s.ours['Raid Lead'], ['Ayla', 'Rook'], 'Party 1 is the officer’s own channel and is not cleaned up');
    assert.equal(s.ours['Party 2'], undefined); assert.equal(s.ours['Party 3'], undefined);
    assert.deepEqual(s.alliance, { 'Alliance Hall': ['Partner'] });
    assert.equal(w.log.filter((x) => x[0] === 'disconnect').length, 0);
  } finally { await close(); }
});

joint('stop with Disconnect: players in the created party channels are disconnected; nobody else is touched', async () => {
  const { w, g, close } = await setup();
  try {
    const r = await g.call('/api/shotcaller/stop', 'POST', { sessionId: S, mode: 'disconnect' }, g.officer);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const s = w.state();
    assert.equal(s.session.active, false);
    assert.deepEqual(w.log.filter((x) => x[0] === 'disconnect').map((x) => x[2]), ['700000000000000008'], 'only Hugo (Party 2)');
    assert.deepEqual(s.ours.Staging, ['Ayla', 'Bram', 'Cleo', 'Esme', 'Gale', 'Relay Bot (bot)']);
    assert.deepEqual(s.ours['Raid Lead'], ['Rook']); assert.deepEqual(s.ours.Lounge, ['Dax']);
    assert.deepEqual(s.alliance, { 'Alliance Hall': ['Partner'] });
  } finally { await close(); }
});

for (const choice of ['keep', 'end']) {
  joint(`bridge mode (${choice}): the bridge choice stays mandatory and is honoured together with the end option; the partner guild is untouched`, async () => {
    const { w, g, close } = await setup({ bridge: true });
    try {
      const st = await g.call('/api/shotcaller/status', 'GET', null, g.officer);
      assert.equal(st.body.bridge.desired, true);
      const missing = await g.call('/api/shotcaller/stop', 'POST', { sessionId: S, mode: 'disconnect' }, g.officer);
      assert.equal(missing.status, 409); assert.match(missing.body.error, /Keep Bridge Waiting or End Alliance Bridge/);
      assert.equal(w.state().session.active, true);
      const r = await g.call('/api/shotcaller/stop', 'POST', { sessionId: S, mode: 'disconnect', bridgeChoice: choice }, g.officer);
      assert.equal(r.status, 200, JSON.stringify(r.body));
      assert.equal(w.state().session.active, false);
      assert.equal(w.runtime.bridge.desired, choice === 'keep', 'Keep leaves the bridge waiting, End ends it');
      assert.deepEqual(w.log.filter((x) => x[0] === 'disconnect').map((x) => x[2]), ['700000000000000008']);
      assert.deepEqual(w.state().alliance, { 'Alliance Hall': ['Partner'] });
      assert.equal(w.log.filter((x) => x[1] === '222222222222222222').length, 0, 'no action in the partner guild');
    } finally { await close(); }
  });
}
