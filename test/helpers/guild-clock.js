'use strict';
// RC2.2 (test-only): a controllable wall clock for a GuildHub server spawned by a test, loaded with
// `node --require test/helpers/guild-clock.js server.js`. Same approach as the in-process harnesses
// (`class Clock extends Date`, e.g. test/daily-schedule-sync.test.js), applied to a real server child so the
// Daily Schedule end-to-end tests no longer depend on the hour at which the suite happens to run (the guild game
// day flips at 04:00 in config.defaultTimezone).
//
//   GUILDHUB_TEST_CLOCK_OFFSET_MS  initial offset added to the real clock (the clock keeps running at real speed)
//   IPC { type: 'guild-clock:set', id, offsetMs }  moves the clock (e.g. across the game-day boundary);
//                                                   answered with { type: 'guild-clock:ack', id, offsetMs }
//
// Never loaded by production code: only tests pass this file to --require.
const RealDate = Date;
let offsetMs = Number(process.env.GUILDHUB_TEST_CLOCK_OFFSET_MS) || 0;

class GuildTestDate extends RealDate {
  constructor(...args) {
    if (args.length) super(...args);
    else super(RealDate.now() + offsetMs);
  }
  static now() { return RealDate.now() + offsetMs; }
  // Dates created before the swap or by Node internals (fs.Stats, ...) are still real Dates.
  static [Symbol.hasInstance](value) { return value instanceof RealDate; }
}
globalThis.Date = GuildTestDate;

if (typeof process.send === 'function') {
  process.on('message', (message) => {
    if (!message || message.type !== 'guild-clock:set' || !Number.isFinite(message.offsetMs)) return;
    offsetMs = message.offsetMs;
    process.send({ type: 'guild-clock:ack', id: message.id, offsetMs });
  });
  if (process.channel && typeof process.channel.unref === 'function') process.channel.unref();   // never keeps the server alive
}
