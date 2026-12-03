'use strict';
// RC2.3: the guild game day flips at 04:00 LOCAL guild time on every day, daylight-saving transitions included.
// Before RC2.3 both helpers (server.js and public/app.js gameDay) computed guildDate(ms - 4 h): on the spring-forward day
// the flip came at 05:00 local, on the fall-back day at 03:00 local. Runs the REAL helpers (sliced from the sources, same
// technique as daily-schedule-sync.test.js) and the real dashboard view / quote of the day (vm, same technique as
// r9-admin-ui-visibility.test.js) on a controlled clock. The Discord daily schedule (automatic and manual) is covered end
// to end in daily-schedule.test.js.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const SERVER = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
const APP = fs.readFileSync(path.join(ROOT, 'public', 'app.js'), 'utf8');
const FEATURES = fs.readFileSync(path.join(ROOT, 'public', 'features.js'), 'utf8');
const slice = (src, from, to) => { const a = src.indexOf(from), b = src.indexOf(to, a); assert.ok(a >= 0 && b > a, `source marker ${from}`); return src.slice(a, b); };
const SERVER_DATES = slice(SERVER, 'const dateFormatter =', '// Who receives the PIN');
const APP_DATES = slice(APP, 'const guildDate =', 'const onLeaveAt');

function serverGameDay(zone) {
  const c = { config: { defaultTimezone: zone }, Intl, Date, Number, Object };
  vm.createContext(c); vm.runInContext(SERVER_DATES + '\nglobalThis.gameDay = gameDay;', c);
  return c.gameDay;
}
function browserGameDay(zone) {
  const c = { S: { cfg: { defaultTimezone: zone } }, Intl, Date, Number, Object };
  vm.createContext(c); vm.runInContext(APP_DATES + '\nglobalThis.gameDay = gameDay;', c);
  return c.gameDay;
}
// The instant at which the zone's wall clock shows ymd hh:mm:ss.ms; `second` picks the later of two instants in a
// repeated (fall-back) hour.
function wall(zone, ymd, hh, mm = 0, ss = 0, ms = 0, second = false) {
  const f = new Intl.DateTimeFormat('en-CA', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
  const [y, m, d] = ymd.split('-').map(Number), want = Date.UTC(y, m - 1, d, hh, mm, ss, ms);
  const hits = [];
  for (let off = -14; off <= 14; off += 0.25) {
    const t = want - off * 3600000, p = Object.fromEntries(f.formatToParts(new Date(t)).map((x) => [x.type, x.value]));
    if (Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second, ms) === want) hits.push(t);
  }
  assert.ok(hits.length, `${ymd} ${hh}:${mm} exists in ${zone}`);
  hits.sort((a, b) => a - b);
  return second ? hits[hits.length - 1] : hits[0];
}

// [label, zone, ymd, hh, mm, ss, ms, secondOfRepeatedHour, expected game day]
const CASES = [
  ['ordinary day 00:00', 'Europe/Berlin', '2026-12-03', 0, 0, 0, 0, false, '2026-12-02'],
  ['ordinary day immediately before 04:00', 'Europe/Berlin', '2026-12-03', 3, 59, 59, 999, false, '2026-12-02'],
  ['ordinary day exactly 04:00', 'Europe/Berlin', '2026-12-03', 4, 0, 0, 0, false, '2026-12-03'],
  ['ordinary day immediately after 04:00', 'Europe/Berlin', '2026-12-03', 4, 0, 0, 1, false, '2026-12-03'],
  ['ordinary day 23:59:59.999', 'Europe/Berlin', '2026-12-03', 23, 59, 59, 999, false, '2026-12-03'],
  ['spring forward: 01:59 CET (before the gap)', 'Europe/Berlin', '2026-03-29', 1, 59, 0, 0, false, '2026-03-28'],
  ['spring forward: 03:00 CEST (first minute after the gap)', 'Europe/Berlin', '2026-03-29', 3, 0, 0, 0, false, '2026-03-28'],
  ['spring forward: immediately before 04:00 CEST', 'Europe/Berlin', '2026-03-29', 3, 59, 59, 999, false, '2026-03-28'],
  ['spring forward: exactly 04:00 CEST', 'Europe/Berlin', '2026-03-29', 4, 0, 0, 0, false, '2026-03-29'],
  ['spring forward: immediately after 04:00 CEST', 'Europe/Berlin', '2026-03-29', 4, 0, 0, 1, false, '2026-03-29'],
  ['spring forward: 04:30 CEST (old rule: previous day)', 'Europe/Berlin', '2026-03-29', 4, 30, 0, 0, false, '2026-03-29'],
  ['fall back: 02:30 CEST (first pass)', 'Europe/Berlin', '2026-10-25', 2, 30, 0, 0, false, '2026-10-24'],
  ['fall back: 02:30 CET (second pass)', 'Europe/Berlin', '2026-10-25', 2, 30, 0, 0, true, '2026-10-24'],
  ['fall back: 03:00 CET (old rule: already the new day)', 'Europe/Berlin', '2026-10-25', 3, 0, 0, 0, false, '2026-10-24'],
  ['fall back: immediately before 04:00 CET', 'Europe/Berlin', '2026-10-25', 3, 59, 59, 999, false, '2026-10-24'],
  ['fall back: exactly 04:00 CET', 'Europe/Berlin', '2026-10-25', 4, 0, 0, 0, false, '2026-10-25'],
  ['fall back: immediately after 04:00 CET', 'Europe/Berlin', '2026-10-25', 4, 0, 0, 1, false, '2026-10-25'],
  ['spring forward 2027', 'Europe/Berlin', '2027-03-28', 4, 0, 0, 0, false, '2027-03-28'],
  ['spring forward 2027 before', 'Europe/Berlin', '2027-03-28', 3, 59, 59, 999, false, '2027-03-27'],
  ['fall back 2027 03:30', 'Europe/Berlin', '2027-10-31', 3, 30, 0, 0, false, '2027-10-30'],
  ['fall back 2027 04:00', 'Europe/Berlin', '2027-10-31', 4, 0, 0, 0, false, '2027-10-31'],
  ['other guild zone: New York spring forward before 04:00', 'America/New_York', '2026-03-08', 3, 59, 59, 999, false, '2026-03-07'],
  ['other guild zone: New York spring forward 04:00', 'America/New_York', '2026-03-08', 4, 0, 0, 0, false, '2026-03-08'],
  ['other guild zone: New York fall back 03:30', 'America/New_York', '2026-11-01', 3, 30, 0, 0, false, '2026-10-31'],
  ['other guild zone: New York fall back 04:00', 'America/New_York', '2026-11-01', 4, 0, 0, 0, false, '2026-11-01'],
  ['month and year boundary', 'Europe/Berlin', '2027-01-01', 3, 59, 59, 999, false, '2026-12-31'],
  ['leap day', 'Europe/Berlin', '2028-03-01', 3, 0, 0, 0, false, '2028-02-29'],
];

test('server and browser game day: 04:00 local guild time on ordinary days and both DST transitions (before / exactly / after)', () => {
  for (const [label, zone, ymd, hh, mm, ss, ms, second, expected] of CASES) {
    const t = wall(zone, ymd, hh, mm, ss, ms, second);
    assert.equal(serverGameDay(zone)(t), expected, `server: ${label}`);
    assert.equal(browserGameDay(zone)(t), expected, `browser: ${label}`);
  }
});

test('the game day changes exactly once per day, at 04:00:00.000 local, for every day of 2026 and 2027; server === browser at every minute of both DST days', () => {
  for (const zone of ['Europe/Berlin', 'America/New_York']) {
    const s = serverGameDay(zone), b = browserGameDay(zone);
    for (let day = Date.UTC(2026, 0, 2); day <= Date.UTC(2027, 11, 31); day += 864e5) {
      const ymd = new Date(day).toISOString().slice(0, 10), prev = new Date(day - 864e5).toISOString().slice(0, 10);
      const flip = wall(zone, ymd, 4);
      assert.equal(s(flip - 1), prev, `${zone} ${ymd} 03:59:59.999`); assert.equal(s(flip), ymd, `${zone} ${ymd} 04:00`);
      assert.equal(b(flip - 1), prev); assert.equal(b(flip), ymd);
    }
    for (const ymd of zone === 'Europe/Berlin' ? ['2026-03-29', '2026-10-25'] : ['2026-03-08', '2026-11-01']) {
      const from = wall(zone, ymd, 0);
      for (let t = from - 3600000; t < from + 27 * 3600000; t += 60000) assert.equal(b(t), s(t), `${zone} ${new Date(t).toISOString()}`);
    }
  }
});

test('host time zone does not matter: identical results under different TZ settings of the process', () => {
  const instants = CASES.map(([, zone, ymd, hh, mm, ss, ms, second]) => [zone, wall(zone, ymd, hh, mm, ss, ms, second)]);
  const script = `const fs=require('fs'),vm=require('vm');const [serverSrc,appSrc,input]=[process.env.SD,process.env.AD,JSON.parse(process.env.IN)];
    const run=(src,ctx)=>{vm.createContext(ctx);vm.runInContext(src+'\\nglobalThis.gameDay=gameDay;',ctx);return ctx.gameDay;};
    process.stdout.write(JSON.stringify(input.map(([zone,t])=>[run(serverSrc,{config:{defaultTimezone:zone},Intl,Date,Number,Object})(t),run(appSrc,{S:{cfg:{defaultTimezone:zone}},Intl,Date,Number,Object})(t)])));`;
  const expected = CASES.map((c) => [c[8], c[8]]);
  for (const tz of ['UTC', 'Europe/Berlin', 'America/Los_Angeles', 'Asia/Kolkata', 'Pacific/Chatham', 'Pacific/Kiritimati', 'America/St_Johns']) {
    const r = spawnSync(process.execPath, ['-e', script], { env: { ...process.env, TZ: tz, SD: SERVER_DATES, AD: APP_DATES, IN: JSON.stringify(instants) }, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(JSON.parse(r.stdout), expected, `host TZ ${tz}`);
  }
});

// The real browser code (app.js + features.js) in a vm on a controlled clock.
function browser(now, zone = 'Europe/Berlin') {
  const RealDate = Date;
  class Clock extends RealDate { constructor(...a) { super(...(a.length ? a : [now.t])); } static now() { return now.t; } }
  const node = (k) => ({ id: k, innerHTML: '', textContent: '', className: '', style: {}, dataset: {}, classList: { toggle() {}, add() {}, remove() {}, contains: () => false }, setAttribute() {}, removeAttribute() {}, addEventListener() {}, appendChild() {}, remove() {}, getClientRects: () => [], querySelector: () => null, querySelectorAll: () => [] });
  const storage = new Map();
  const c = { console: { log() {}, error() {}, warn() {} }, Date: Clock, Intl, window: { innerWidth: 1440, matchMedia: () => ({ matches: false }), addEventListener() {}, requestAnimationFrame: (fn) => fn() },
    document: { activeElement: null, head: node('head'), documentElement: { style: { setProperty() {}, removeProperty() {} }, dataset: {}, classList: { toggle() {}, add() {}, remove() {} } }, body: node('body'), title: '', querySelector: node, querySelectorAll: () => [], addEventListener() {}, getElementById: node, createElement: node },
    localStorage: { getItem: (k) => storage.get(k), setItem: (k, v) => storage.set(k, v), removeItem: (k) => storage.delete(k) }, setTimeout() {}, clearTimeout() {}, setInterval() {}, clearInterval() {}, URLSearchParams, location: { search: '', hash: '#/dashboard' },
    fetch: async () => ({ ok: true, status: 200, headers: { get: () => 'application/json' }, json: async () => ({}), text: async () => '{}' }) };
  vm.createContext(c);
  for (const f of ['app.js', 'features.js']) vm.runInContext(fs.readFileSync(path.join(ROOT, 'public', f), 'utf8'), c);
  vm.runInContext(`S.cfg = { authMode: 'discord', defaultTimezone: ${JSON.stringify(zone)} }; S.user = { role: 'officer', key: '797000000000000002', isAdmin: false }; render = () => {};`, c);
  return (s) => vm.runInContext(s, c);
}
const schedList = (html) => { const m = /<div class="sched-list">([\s\S]*?)<\/div><\/div><\/div>/.exec(html); assert.ok(m, 'Daily schedule panel rendered'); return m[1]; };

test('dashboard day selection (Daily schedule panel) switches at 04:00 local on ordinary and DST days', () => {
  for (const ymd of ['2026-12-03', '2026-03-29', '2026-10-25']) {
    const prev = new Date(Date.parse(ymd + 'T12:00:00Z') - 864e5).toISOString().slice(0, 10);
    const flip = wall('Europe/Berlin', ymd, 4);
    const now = { t: flip - 1 };
    const run = browser(now);
    run(`S.events = ${JSON.stringify([
      { id: 1, title: 'Previous evening', type: 'Other', start: new Date(wall('Europe/Berlin', prev, 21)).toISOString(), rsvps: {}, parties: [] },
      { id: 2, title: 'Night before four', type: 'Other', start: new Date(flip - 60000).toISOString(), rsvps: {}, parties: [] },
      { id: 3, title: 'Exactly four', type: 'Other', start: new Date(flip).toISOString(), rsvps: {}, parties: [] },
      { id: 4, title: 'Morning raid', type: 'Other', start: new Date(flip + 4 * 3600000).toISOString(), rsvps: {}, parties: [] },
    ])};`);
    let list = schedList(run('VIEWS.dashboard()'));
    assert.ok(list.includes('Previous evening') && list.includes('Night before four'), `${ymd} 03:59:59.999: the previous game day`);
    assert.ok(!list.includes('Exactly four') && !list.includes('Morning raid'), `${ymd} 03:59:59.999: not yet the new day`);
    now.t = flip;
    list = schedList(run('VIEWS.dashboard()'));
    assert.ok(list.includes('Exactly four') && list.includes('Morning raid'), `${ymd} 04:00: the new game day`);
    assert.ok(!list.includes('Previous evening') && !list.includes('Night before four'), `${ymd} 04:00: the previous day is gone`);
  }
});

test('daily quote rollover: one quote per game day, changing at 04:00 local on ordinary and DST days', () => {
  const quotes = Array.from({ length: 101 }, (_, i) => `Quote number ${i}`);
  for (const ymd of ['2026-12-03', '2026-03-29', '2026-10-25', '2027-03-28', '2027-10-31']) {
    const flip = wall('Europe/Berlin', ymd, 4), now = { t: flip - 1 };
    const run = browser(now), q = () => run(`quoteOfDay(${JSON.stringify(quotes)})`);
    const before = q();
    now.t = flip - 3 * 3600000; assert.equal(q(), before, `${ymd}: same quote all night (01:00 .. 03:59:59.999)`);
    now.t = flip; const after = q();
    assert.notEqual(after, before, `${ymd}: a new quote at 04:00`);
    now.t = flip + 19 * 3600000; assert.equal(q(), after, `${ymd}: the same quote until the next 04:00`);
    assert.equal(run('gameDay(Date.now())'), ymd);
  }
});
