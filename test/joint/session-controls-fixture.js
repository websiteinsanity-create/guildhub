'use strict';
// Shared synthetic data for the session-controls tests (API and browser): fictional players, one event whose party
// plan is bound to the live session, and the starting voice occupancy. See sc-live-world.js for what is simulated.
const { liveWorld, SKIP } = require('./sc-live-world');
const { startGuildHub, KEY } = require('../helpers/strict-shotcaller');

const U = { ayla: '700000000000000001', bram: '700000000000000002', cleo: '700000000000000003', dax: '700000000000000004', esme: '700000000000000005', gale: '700000000000000006', bot: '700000000000000009' };
const SESSION = 'live-session-1';
const KEYS = ['1d6f3a52-1111-4a8e-9c11-000000000001', '1d6f3a52-2222-4a8e-9c11-000000000002', '1d6f3a52-3333-4a8e-9c11-000000000003'];
const joined = () => new Date(Date.now() - 864e5).toISOString();
const char = (id, owner, name, extra = {}) => ({ id, name, role: 'DPS', owner, active: true, rank: 'Member', joinedAt: joined(), ...extra });

function seed(w, { coverageSession = SESSION } = {}) {
  const { raid, parties } = w.channels;
  return { nextId: 9300, users: {},
    members: [char(9201, U.ayla, 'Ayla'), char(9202, U.bram, 'Bram'), char(9203, U.cleo, 'Cleo'), char(9204, U.dax, 'Dax'), char(9205, U.esme, 'Esme', { privacyLocked: true }), char(9206, 'Finn', 'Finn'), char(9207, U.gale, 'Gale')],
    events: [{ id: 9100, title: 'Siege North', type: 'Castle Siege', start: new Date(Date.now() - 5 * 60000).toISOString(), createdAt: Date.now() - 864e5, rsvps: {}, attended: [], parties: [
      { members: [9201], leader: 9201, builds: {}, voiceKey: KEYS[0] },
      { members: [9202, 9204, 9205], leader: 9202, builds: {}, voiceKey: KEYS[1] },
      { members: [9203, 9206], leader: 9203, builds: {}, voiceKey: KEYS[2] }],
      // What GuildHub records when the session is started from this event (server-shotcaller.js snapshotVoiceSession).
      shotcallerCoverage: { sessionId: coverageSession, operationId: null, at: Date.now() - 60000, parties: [
        { key: KEYS[0], status: 'managed', channelId: raid.id }, { key: KEYS[1], status: 'managed', channelId: parties[0].id }, { key: KEYS[2], status: 'managed', channelId: parties[1].id }] } }] };
}
// Ayla, Bram, Cleo (assigned), Esme (assigned but not eligible), Gale (no party) and a bot wait in Staging; Dax is
// assigned but in the Lounge; Hugo is already in Party 2, Rook in Raid Lead (Party 1); the alliance partner has its
// own player in its own hall.
function populate(w) {
  const g = w.guild, c = w.channels;
  for (const [id, n] of [[U.ayla, 'Ayla'], [U.bram, 'Bram'], [U.cleo, 'Cleo'], [U.esme, 'Esme'], [U.gale, 'Gale']]) g.person(id, n, c.staging);
  g.person(U.bot, 'Relay Bot', c.staging, { bot: true });
  g.person(U.dax, 'Dax', c.lounge);
  g.person('700000000000000008', 'Hugo', c.parties[0]);
  g.person('700000000000000010', 'Rook', c.raid);
  w.ally.person('710000000000000001', 'Partner', c.allyHall);
}
async function setup(opts = {}) {
  const w = await liveWorld({ key: KEY, ...opts });
  populate(w);
  const g = await startGuildHub(w.url, { key: KEY, seed: seed(w, opts), env: { SHOTCALLER_SESSION_CACHE_MS: '0' } });
  return { w, g, close: async () => { await g.stop(); await w.close(); } };
}

module.exports = { setup, seed, populate, U, SESSION, SKIP, KEY };
