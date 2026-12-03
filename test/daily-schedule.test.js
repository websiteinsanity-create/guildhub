// Tests for the daily schedule Discord post: a banner message plus one message per event for that guild "day"
// (4am cutover, same as the Daily Schedule dashboard panel), each event's own message carrying its own live
// ✅/❌ buttons directly below its own text. Discord always renders a message's buttons after all of that
// SAME message's text, never interleaved mid-message - so this is deliberately several separate messages, not
// one combined post, to get per-event text-then-buttons with the banner on top. A fake Discord API
// (test/fake-discord.js) stands in for Discord.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { startFakeDiscord } = require('./fake-discord');

const interactionKeys = crypto.generateKeyPairSync('ed25519');
const interactionPublicKeyHex = interactionKeys.publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('hex');
function signedInteraction(bodyObj) {
  const body = JSON.stringify(bodyObj);
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = crypto.sign(null, Buffer.concat([Buffer.from(timestamp), Buffer.from(body)]), interactionKeys.privateKey).toString('hex');
  return { body, headers: { 'Content-Type': 'application/json', 'X-Signature-Ed25519': signature, 'X-Signature-Timestamp': timestamp } };
}

const GUILD = '111111111111111111', OFFICER_ROLE = '900000000000000001';
const A = '100000000000000001', B = '100000000000000002';
const PARTIES_CHANNEL = '800000000000000001';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, ms = 6000) { const t = Date.now(); for (;;) { const v = await fn(); if (v) return v; if (Date.now() - t > ms) throw new Error('timed out waiting'); await sleep(100); } }


// RC2.2: the guild clock. Every GuildHub server in this file runs on a controlled wall clock (test/helpers/guild-clock.js,
// loaded with --require; the clock keeps running at real speed). The shared server and the isolated ones start at 12:00
// guild time of the current guild date, the boundary scenario just before 04:00. The game day flips at 04:00 in
// config.defaultTimezone, so without this the file depended on the hour at which the suite ran (events created at
// +120..+180 minutes fell into the next game day between about 01:00 and 04:00 guild time).
const CLOCK = path.join(__dirname, 'helpers', 'guild-clock.js');
const GUILD_TZ = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config.json'), 'utf8')).defaultTimezone || 'Europe/Berlin';
const wallParts = (ms) => Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: GUILD_TZ, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }).formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
const guildYmd = (ms) => { const p = wallParts(ms); return `${p.year}-${p.month}-${p.day}`; };
function guildWallTime(ymd, hh, mm = 0, ss = 0) {   // the instant at which the guild's wall clock shows ymd hh:mm:ss
  const [y, m, d] = ymd.split('-').map(Number), wanted = Date.UTC(y, m - 1, d, hh, mm, ss);
  let t = wanted;
  for (let i = 0; i < 3; i++) { const p = wallParts(t); t += wanted - Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second); }
  return t;
}
const addDays = (ymd, n) => new Date(Date.parse(ymd + 'T12:00:00Z') + n * 864e5).toISOString().slice(0, 10);
const utcOffsetAt = (ms) => { const p = wallParts(ms); return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second) - Math.floor(ms / 1000) * 1000; };
const dayLabel = (ymd) => new Date(ymd + 'T00:00:00Z').toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric' });   // as server.js
const clockOffset = guildWallTime(guildYmd(Date.now()), 12) - Date.now();   // the shared server's clock: 12:00 guild time
const serverNow = () => Date.now() + clockOffset;

function spawnGuildHub({ dataDir, port: p, base: url, fakeUrl, offsetMs }) {
  return spawn(process.execPath, ['--require', CLOCK, 'server.js'], {
    cwd: path.join(__dirname, '..'),
    env: {
      ...process.env, GUILDHUB_TEST_CLOCK_OFFSET_MS: String(offsetMs), PORT: String(p), DATA_DIR: dataDir, SCHEDULER_INTERVAL_MS: '300', DISCORD_DM_DELAY_MS: '0',
      DISCORD_CLIENT_ID: '555', DISCORD_CLIENT_SECRET: 'shh', PUBLIC_URL: url, DISCORD_GUILD_ID: GUILD,
      DISCORD_OFFICER_ROLE_IDS: OFFICER_ROLE, DISCORD_BOT_TOKEN: 'bot-token', DISCORD_API_BASE: fakeUrl,
      DISCORD_PUBLIC_KEY: interactionPublicKeyHex,
    },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],   // RC2.3: stderr piped (EADDRINUSE visible), still forwarded
  });
}
async function loginAt(url, fakeBot, id, roles) {
  fakeBot.state.guildMembers[id] = { roles };
  const start = await fetch(url + '/auth/discord', { redirect: 'manual' });
  const oauth = /gh_oauth=([^;]+)/.exec(start.headers.get('set-cookie'))[1];
  const cb = await fetch(`${url}/auth/discord/callback?code=${id}&state=${oauth}`, { redirect: 'manual', headers: { Cookie: `gh_oauth=${oauth}` } });
  return /gh_session=([^;]+)/.exec(cb.headers.get('set-cookie') || '')[1];
}
// Same bound as before RC2.2 (100 x 100 ms) for every schedule synchronization wait.
const wait = async (predicate) => { for (let i = 0; i < 100; i++) { const found = predicate(); if (found) return found; await sleep(100); } throw Error('schedule mutation did not synchronize'); };
const unixOf = (iso) => Math.floor(Date.parse(iso) / 1000);
// RC2.2: one message is "the" message of an event only once the schedule has SETTLED: the channel shows exactly the
// expected events, one message each, in chronological message order, each with its own title, its own time and its own
// RSVP buttons. Inserting an event ahead of later ones first APPENDS a message and then re-maps the chronological slots
// (server.js updateScheduleBlock), so the first message that happens to show a title can belong to another event a
// moment later. Returns Map(eventId -> message) or null.
function settledSchedule(eventMessages, expected) {
  const posts = eventMessages();
  if (posts.length !== expected.length) return null;
  const order = [...expected].sort((a, b) => Date.parse(a.start) - Date.parse(b.start));
  const out = new Map();
  for (let i = 0; i < order.length; i++) {
    const post = posts[i], ev = order[i];
    const buttons = (post.components?.[0]?.components || []).map((b) => b.custom_id);
    if (!post.content.includes(`**${ev.title}**`) || !post.content.includes(`<t:${unixOf(ev.start)}:t>`)) return null;
    if (JSON.stringify(buttons) !== JSON.stringify([`schedrsvp:${ev.id}:yes`, `schedrsvp:${ev.id}:no`])) return null;
    out.set(ev.id, post);
  }
  return out;
}
// RC2.2: a separate server + fake bot with its own data folder, so a test sees only its own events (no state left
// behind by earlier tests). atMs = the guild clock at start.
async function isolatedGuildHub({ atMs = serverNow() } = {}) {
  const fakeBot = await startFakeDiscord();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'guild-hall-dailysched-iso-'));
  // RC2.3 (port allocation): PUBLIC_URL must name the port before the start - bounded R9 approach (helpers/server-start.js
  // startOnReservedPort: only a start that lost its port, EADDRINUSE, is repeated on a fresh port).
  let offset = atMs - Date.now(), url, child;
  const spawnChild = (p) => { url = `http://localhost:${p}`; offset = atMs - Date.now(); return spawnGuildHub({ dataDir, port: p, base: url, fakeUrl: fakeBot.url, offsetMs: offset }); };
  try { ({ proc: child } = await require('./helpers/server-start').startOnReservedPort(spawnChild)); }
  catch (e) { fakeBot.close(); fs.rmSync(dataDir, { recursive: true, force: true }); throw e; }
  const session = await loginAt(url, fakeBot, A, [OFFICER_ROLE]);
  const h = {
    fake: fakeBot,
    now: () => Date.now() + offset,
    inMinutes: (m) => new Date(Date.now() + offset + m * 60000).toISOString(),
    call: async (route, method = 'GET', body) => {
      const res = await fetch(url + route, { method, headers: { 'Content-Type': 'application/json', Cookie: `gh_session=${session}` }, body: body ? JSON.stringify(body) : undefined });
      return { status: res.status, body: await res.json().catch(() => null) };
    },
    posts: () => fakeBot.state.posts.filter((x) => x.channel === PARTIES_CHANNEL && !x.deleted),
    eventPosts: () => h.posts().filter((x) => !x.file),
    bannerPosts: () => h.posts().filter((x) => x.file),
    settledSchedule: (expected) => settledSchedule(h.eventPosts, expected),
    event: async (title, start) => { const r = await h.call('/api/events', 'POST', { title, type: 'Other', start, reminders: false }); assert.equal(r.status, 200, JSON.stringify(r.body)); return r.body; },
    setClock: (ms) => new Promise((resolve) => {
      const id = crypto.randomUUID(), next = ms - Date.now();
      const onMessage = (m) => { if (m && m.type === 'guild-clock:ack' && m.id === id) { child.off('message', onMessage); offset = next; resolve(); } };
      child.on('message', onMessage);
      child.send({ type: 'guild-clock:set', id, offsetMs: next });
    }),
    stop: async () => {
      if (child.exitCode === null && child.signalCode === null) { child.kill(); await new Promise((r) => child.once('exit', r)); }
      fakeBot.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
    },
  };
  return h;
}

let fake, dir, proc, port, base;
const sessions = {};

async function startServer() {
  fake = await startFakeDiscord();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'guild-hall-dailysched-'));
  // RC2.3 (port allocation): PUBLIC_URL must name the port before the start - bounded R9 approach (helpers/server-start.js
  // startOnReservedPort: only a start that lost its port, EADDRINUSE, is repeated on a fresh port).
  const spawnChild = (p) => { port = p; base = `http://localhost:${port}`; return spawnGuildHub({ dataDir: dir, port, base, fakeUrl: fake.url, offsetMs: clockOffset }); };   // RC2.2: guild clock at 12:00
  // r8 item 13: 20 s limit; on a timeout or early exit the child is killed (and awaited) and the data folder removed.
  try { ({ proc } = await require('./helpers/server-start').startOnReservedPort(spawnChild)); }
  catch (e) { fs.rmSync(dir, { recursive: true, force: true }); throw e; }
}
async function stopServer() {
  if (proc) { if (proc.exitCode === null && proc.signalCode === null) { proc.kill(); await new Promise((r) => proc.once('exit', r)); }   /* r8 item 13: never wait for the exit of a child that is already gone */ }
  fake && fake.close();
  dir && fs.rmSync(dir, { recursive: true, force: true });
}
async function discordLogin(id, roles = []) {
  fake.state.guildMembers[id] = { roles };
  const start = await fetch(base + '/auth/discord', { redirect: 'manual' });
  const oauth = /gh_oauth=([^;]+)/.exec(start.headers.get('set-cookie'))[1];
  const cb = await fetch(`${base}/auth/discord/callback?code=${id}&state=${oauth}`, { redirect: 'manual', headers: { Cookie: `gh_oauth=${oauth}` } });
  return /gh_session=([^;]+)/.exec(cb.headers.get('set-cookie') || '')[1];
}
const call = async (p, method = 'GET', body, who) => {
  const res = await fetch(base + p, { method, headers: { 'Content-Type': 'application/json', ...(who ? { Cookie: `gh_session=${sessions[who]}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: await res.json().catch(() => null) };
};
const state = async (who) => (await call('/api/state', 'GET', null, who)).body;
const inMinutes = (m) => new Date(serverNow() + m * 60000).toISOString();   // RC2.2: on the server's guild clock
const click = async (customId, userId) => {
  const { body, headers } = signedInteraction({ type: 3, data: { custom_id: customId }, user: { id: userId } });
  const res = await fetch(`${base}/discord/interactions`, { method: 'POST', headers, body });
  return { status: res.status, body: await res.json() };
};
// Every real message posted to the daily-schedule channel so far, in post order.
const schedulePosts = () => fake.state.posts.filter((p) => p.channel === PARTIES_CHANNEL && !p.deleted);
const bannerPosts = () => schedulePosts().filter((p) => p.file);
const eventPosts = () => schedulePosts().filter((p) => !p.file);
const postFor = (title) => eventPosts().find((p) => p.content.includes(title));

before(async () => {
  await startServer();
  sessions.A = await discordLogin(A, [OFFICER_ROLE]);
  sessions.B = await discordLogin(B, []);
  // postHour: 0 makes the automatic tick fire the instant it is enabled, regardless of the real wall-clock
  // hour where the test happens to run - guildHour(now) is never less than 0, so the "not time yet" guard in
  // dailyScheduleTick never holds anything back. This keeps the test deterministic without faking the clock.
  await call('/api/admin/discord', 'PUT', { dailySchedulePost: { channelId: PARTIES_CHANNEL, postHour: 0 } }, 'A');
});
after(stopServer);

test('officers set the channel/hour/mention-roles for the daily schedule post, members cannot', async () => {
  assert.equal((await call('/api/admin/discord', 'PUT', { dailySchedulePost: { postHour: 5 } }, 'B')).status, 403);
  const bad = await call('/api/admin/discord', 'PUT', { dailySchedulePost: { postHour: 24 } }, 'A');
  assert.equal(bad.status, 400);
  const saved = (await call('/api/admin/discord', 'PUT', { dailySchedulePost: { mentionRoleIds: [OFFICER_ROLE] } }, 'A')).body;
  assert.deepEqual(saved.dailySchedulePost.mentionRoleIds, [OFFICER_ROLE]);
  assert.equal(saved.dailySchedulePost.channelId, PARTIES_CHANNEL, 'earlier setting (in before()) untouched by this unrelated field update');
  await call('/api/admin/discord', 'PUT', { dailySchedulePost: { mentionRoleIds: [] } }, 'A');   // leave it clean for the tests below
});

test('switching the automatic post on posts the banner once for today, even across several scheduler ticks', async () => {
  const ev = (await call('/api/events', 'POST', { title: 'Auto post test event', type: 'Other', start: inMinutes(120), reminders: false }, 'A')).body;
  assert.equal((await call('/api/admin/discord', 'PUT', { dailySchedulePost: { enabled: true } }, 'B')).status, 403, 'officers only');
  await call('/api/admin/discord', 'PUT', { dailySchedulePost: { enabled: true } }, 'A');
  await waitFor(() => postFor('Auto post test event'));
  const banner = await waitFor(() => bannerPosts()[0]);
  assert.match(banner.content, /Today's schedule/);
  assert.equal(banner.file.name, 'daily-schedule.png');
  assert.ok(banner.file.png, 'a real PNG, not an empty/broken attachment');
  assert.equal(banner.components, null, 'the banner message carries no buttons of its own');

  const countAfterFirst = schedulePosts().length;
  await sleep(1200);   // several more scheduler ticks (300ms each)
  assert.equal(schedulePosts().length, countAfterFirst, 'still exactly one banner + one event message for today, not reposted per tick');
  assert.equal(bannerPosts().length, 1, 'only one banner ever, for the whole day');
  await call('/api/admin/discord', 'PUT', { dailySchedulePost: { enabled: false } }, 'A');
});

test('each event gets its own separate message, text with its own buttons directly below, posted after the banner', async () => {
  const lead = (await call('/api/members', 'POST', { name: 'ScheduleLead', role: 'Tank', primaryWeapon: 'Sword & Shield', secondaryWeapon: 'Greatsword' }, 'A')).body;
  const mem = (await call('/api/members', 'POST', { name: 'ScheduleMem', role: 'DPS' }, 'B')).body;
  const ev1 = (await call('/api/events', 'POST', { title: 'Siege prep', type: 'Castle Siege', start: inMinutes(150), reminders: false }, 'A')).body;
  const ev2 = (await call('/api/events', 'POST', { title: 'Guild bosses run', type: 'Guild bosses', start: inMinutes(180), reminders: false }, 'A')).body;
  await call(`/api/events/${ev1.id}/rsvp`, 'POST', { memberId: lead.id, status: 'yes' }, 'A');

  const before = schedulePosts().length;   // the earlier auto-post test already has a banner + one event message for today
  const posted = await call('/api/admin/discord/daily-schedule/post-now', 'POST', {}, 'A');
  assert.equal(posted.status, 200, JSON.stringify(posted.body));

  assert.equal(bannerPosts().length, 1, 'still just the one banner - "post now" never reposts it');
  assert.equal(schedulePosts().length, before + 2, 'two brand-new messages, one for each new event - the earlier event keeps its own existing message');

  const p1 = postFor('Siege prep'), p2 = postFor('Guild bosses run');
  assert.ok(p1 && p2, 'each event has its own message');
  assert.notEqual(p1.id, p2.id, 'genuinely separate messages, not one shared post');
  assert.match(p1.content, /🔒 Mandatory/, 'Castle Siege is a mandatory type');
  assert.match(p1.content, /✅ 1 going · ❌ 0 can't · ❔ 1 no reply/, 'Siege prep: Lead answered yes, Mem has not answered');
  assert.match(p2.content, /✅ 0 going · ❌ 0 can't · ❔ 2 no reply/, 'Guild bosses run: nobody has answered yet');
  assert.doesNotMatch(p1.content, /Guild bosses run/, "each event's message only ever mentions its own event");

  assert.equal(p1.components.length, 1, "one action row - this event's own buttons, directly under its own text in THIS message");
  const [goBtn, noBtn] = p1.components[0].components;
  assert.equal(goBtn.custom_id, `schedrsvp:${ev1.id}:yes`);
  assert.equal(noBtn.custom_id, `schedrsvp:${ev1.id}:no`);

  // clicking it answers inside Discord: a private ephemeral confirmation, and only THIS event's own message is touched
  const r = await click(noBtn.custom_id, B);
  assert.equal(r.status, 200);
  assert.equal(r.body.type, 4, 'a private, ephemeral reply - not UPDATE_MESSAGE');
  assert.equal(r.body.data.flags, 64, 'ephemeral: only the clicker sees this');
  assert.match(r.body.data.content, /can't come/i);
  assert.equal((await state('A')).events.find((e) => e.id === ev1.id).rsvps[mem.id], 'no');

  const refreshed = await waitFor(() => { const p = eventPosts().find((x) => x.id === p1.id); return p && p.edits ? p : null; });
  assert.equal(schedulePosts().length, before + 2, 'still the same messages - refreshed, not reposted');
  assert.match(refreshed.content, /✅ 1 going · ❌ 1 can't · ❔ 0 no reply/, 'Siege prep now also shows Mem\'s "can\'t"');
  const p2again = eventPosts().find((x) => x.id === p2.id);
  assert.equal(p2again.edits || 0, 0, "Guild bosses run's own separate message is untouched by Siege prep's click");

  // pressing "post now" again just refreshes the still-current messages instead of posting duplicates
  const again = await call('/api/admin/discord/daily-schedule/post-now', 'POST', {}, 'A');
  assert.equal(again.status, 200);
  assert.equal(schedulePosts().length, before + 2, 'no duplicate messages');
});

test('a bad click (unknown event, closed sign-ups, no character) replies ephemerally without crashing', async () => {
  const { body: missingBody, headers: missingHeaders } = signedInteraction({ type: 3, data: { custom_id: 'schedrsvp:999999:yes' }, user: { id: A } });
  const missing = await fetch(`${base}/discord/interactions`, { method: 'POST', headers: missingHeaders, body: missingBody });
  const missingJson = await missing.json();
  assert.equal(missingJson.type, 4);
  assert.match(missingJson.data.content, /could not be found/);

  const closed = (await call('/api/events', 'POST', { title: 'Already closing', type: 'Other', start: inMinutes(1), signupCloseMinutes: 2, reminders: false }, 'A')).body;
  await sleep(1300);   // sign-ups close 2 minutes before the start of an event only 1 minute out - already closed
  const r = await click(`schedrsvp:${closed.id}:yes`, A);
  assert.equal(r.body.type, 4);
  assert.match(r.body.data.content, /already closed/);

  const r2 = await click(`schedrsvp:${closed.id}:yes`, '999999999999999999');
  assert.match(r2.body.data.content, /could not find your character/i);
});

test('persisted HTTP calendar mutations synchronize only the already-published current day', async () => {
  // RC2.2: isolated server (only this test's events exist, no state from earlier tests) on the guild clock. Every message
  // is selected only once the schedule has settled - final chronological order, content and the event's own buttons -
  // never as the first message that happens to show a title (the old race at this point: the inserted event is first
  // APPENDED, then moved into its chronological slot, and the appended message then shows another event).
  const h = await isolatedGuildHub();
  try {
    assert.equal((await h.call('/api/admin/discord', 'PUT', { dailySchedulePost: { channelId: PARTIES_CHANNEL, postHour: 0 } })).status, 200);
    const early = await h.event('Sync early anchor', h.inMinutes(10));
    const late = await h.event('Sync late anchor', h.inMinutes(240));
    assert.equal((await h.call('/api/admin/discord/daily-schedule/post-now', 'POST', {})).status, 200);
    await wait(() => h.settledSchedule([early, late]));
    const ev = await h.event('Sync integration original', h.inMinutes(30));   // sorts between the anchors: slot remap
    const message = (await wait(() => h.settledSchedule([early, ev, late]))).get(ev.id);
    const edited = await h.call('/api/events/' + ev.id, 'PUT', { title: 'Sync integration renamed', type: ev.type, start: h.inMinutes(45) }); assert.equal(edited.status, 200);
    await wait(() => message.content.includes('Sync integration renamed'));
    assert(message.content.includes('<t:' + unixOf(edited.body.start) + ':t>'));
    assert.equal((await wait(() => h.settledSchedule([early, edited.body, late]))).get(ev.id), message, "the change edited the event's own message in place");
    const bannerId = h.bannerPosts()[0].id;
    const tomorrow = new Date(h.now() + 86400000).toISOString();
    await h.call('/api/events/' + ev.id, 'PUT', { type: ev.type, start: tomorrow }); await wait(() => message.deleted);
    await wait(() => h.settledSchedule([early, late]));
    const count = h.posts().length;
    await h.call('/api/events/' + ev.id, 'PUT', { type: ev.type, start: tomorrow, title: 'Tomorrow must stay unposted' }); await sleep(700); assert.equal(h.posts().length, count);
    const moved = (await h.call('/api/events/' + ev.id, 'PUT', { type: ev.type, start: h.inMinutes(50), title: 'Moved into today' })).body;
    const back = (await wait(() => h.settledSchedule([early, moved, late]))).get(ev.id);
    await h.call('/api/events/' + ev.id, 'DELETE', null); await wait(() => back.deleted);
    await wait(() => h.settledSchedule([early, late]));
    assert.equal(h.bannerPosts()[0].id, bannerId, 'calendar changes preserve the current banner');
  } finally { await h.stop(); }
});

test('changing the channel clears the tracked live messages, so the next post goes out fresh rather than editing messages in the old channel', async () => {
  const GENERAL_CHANNEL = '800000000000000002';
  const before = (await state('A')).settings;
  assert.equal(before.dailySchedulePost.channelId, PARTIES_CHANNEL);
  const after = (await call('/api/admin/discord', 'PUT', { dailySchedulePost: { channelId: GENERAL_CHANNEL } }, 'A')).body;
  assert.equal(after.dailySchedulePost.channelId, GENERAL_CHANNEL);
  assert.equal(after.dailySchedulePost.current, null, 'no live messages carried over to the new channel');
  await call('/api/admin/discord', 'PUT', { dailySchedulePost: { channelId: PARTIES_CHANNEL } }, 'A');   // restore for any later test runs
});

test('a new game day deletes yesterday\'s banner and event messages before posting today\'s fresh ones', async () => {
  // A standalone server+fake-bot pair, separate from the shared one above, seeded with a db.json that already
  // has a "yesterday" live block tracked - the cleanest way to exercise a real day rollover without waiting
  // for one or faking the system clock.
  const fake2 = await startFakeDiscord();
  const oldBanner = { channel: PARTIES_CHANNEL, content: 'old banner', file: { name: 'old.png' }, mentions: [], deleted: false, components: null, id: '900000000000000101' };
  const oldEvent = { channel: PARTIES_CHANNEL, content: 'old event', file: null, mentions: [], deleted: false, components: null, id: '900000000000000102' };
  fake2.state.posts.push(oldBanner, oldEvent);

  const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'guild-hall-dailysched-rollover-'));
  const yesterday = new Date(serverNow() - 36 * 3600000).toISOString().slice(0, 10);   // a calendar day definitely not "today" (RC2.2: server clock)
  fs.writeFileSync(path.join(dir2, 'db.json'), JSON.stringify({
    nextId: 1000,
    settings: {
      dailySchedulePost: {
        channelId: PARTIES_CHANNEL, channelName: 'parties', mentionRoleIds: [], enabled: false, postHour: 0,
        lastPostedDay: yesterday,
        current: { gameDay: yesterday, channelId: PARTIES_CHANNEL, bannerMessageId: oldBanner.id, events: { 1: oldEvent.id } },
      },
    },
  }));
  // RC2.3 (port allocation): PUBLIC_URL must name the port before the start - bounded R9 approach (helpers/server-start.js
  // startOnReservedPort: only a start that lost its port, EADDRINUSE, is repeated on a fresh port).
  let base2, proc2;
  const spawnChild = (p) => { base2 = `http://localhost:${p}`; return spawnGuildHub({ dataDir: dir2, port: p, base: base2, fakeUrl: fake2.url, offsetMs: clockOffset }); };   // RC2.2: guild clock at 12:00
  try {
    ({ proc: proc2 } = await require('./helpers/server-start').startOnReservedPort(spawnChild));   // r8 item 13: 20 s limit, child killed on failure
    fake2.state.guildMembers[A] = { roles: [OFFICER_ROLE] };
    const start = await fetch(base2 + '/auth/discord', { redirect: 'manual' });
    const oauth = /gh_oauth=([^;]+)/.exec(start.headers.get('set-cookie'))[1];
    const cb = await fetch(`${base2}/auth/discord/callback?code=${A}&state=${oauth}`, { redirect: 'manual', headers: { Cookie: `gh_oauth=${oauth}` } });
    const session2 = /gh_session=([^;]+)/.exec(cb.headers.get('set-cookie') || '')[1];
    const call2 = async (p, method = 'GET', body) => {
      const res = await fetch(base2 + p, { method, headers: { 'Content-Type': 'application/json', Cookie: `gh_session=${session2}` }, body: body ? JSON.stringify(body) : undefined });
      return { status: res.status, body: await res.json().catch(() => null) };
    };

    await call2('/api/events', 'POST', { title: 'Today real event', type: 'Other', start: inMinutes(60), reminders: false });
    const posted = await call2('/api/admin/discord/daily-schedule/post-now', 'POST', {});
    assert.equal(posted.status, 200, JSON.stringify(posted.body));

    assert.equal(fake2.state.posts.find((p) => p.id === oldBanner.id).deleted, true, "yesterday's banner message was deleted");
    assert.equal(fake2.state.posts.find((p) => p.id === oldEvent.id).deleted, true, "yesterday's event message was deleted");
    const live = fake2.state.posts.filter((p) => p.channel === PARTIES_CHANNEL && !p.deleted);
    assert.ok(live.some((p) => p.file), "today's fresh banner was posted");
    assert.ok(live.some((p) => p.content.includes('Today real event')), "today's fresh event message was posted");
  } finally {
    if (proc2 && proc2.exitCode === null && proc2.signalCode === null) { proc2.kill(); await new Promise((r) => proc2.once('exit', r)); }   // r8 item 13
    fake2.close();
    fs.rmSync(dir2, { recursive: true, force: true });
  }
});

// RC2.2 permanent regression for the message-selection race (root cause 2026-12-02): with every Discord edit delayed,
// the window between "the inserted event is appended" and "the slots are re-mapped" is always observable. The old
// first-match selection picks the appended message, which ends up showing another event; the settled selection picks
// the event's real slot, and later changes reach it.
test('regression RC2.2: with slow Discord edits an inserted event is first appended, then moved into its chronological slot; only the settled message is the event\'s message', async () => {
  const h = await isolatedGuildHub();
  try {
    assert.equal((await h.call('/api/admin/discord', 'PUT', { dailySchedulePost: { channelId: PARTIES_CHANNEL, postHour: 0 } })).status, 200);
    const early = await h.event('Slow early anchor', h.inMinutes(10));
    const late = await h.event('Slow late anchor', h.inMinutes(240));
    assert.equal((await h.call('/api/admin/discord/daily-schedule/post-now', 'POST', {})).status, 200);
    await wait(() => h.settledSchedule([early, late]));
    const known = new Set(h.eventPosts().map((p) => p.id));
    h.fake.state.editDelayMs = 300;   // every Discord edit takes 300 ms
    const mid = await h.event('Inserted between anchors', h.inMinutes(30));
    // 1. The race window: the freshly appended message shows the new event, and the schedule is not settled yet.
    let appended = null;
    for (let i = 0; i < 200 && !appended; i++) { appended = h.eventPosts().find((p) => !known.has(p.id) && p.content.includes('**Inserted between anchors**')) || null; if (!appended) await sleep(10); }
    assert.ok(appended, 'the inserted event is first posted as a new, appended message');
    assert.equal(h.settledSchedule([early, mid, late]), null, 'at that moment the messages are out of chronological order');
    // 2. Settled: final order, content and the event's own buttons.
    const slots = await wait(() => h.settledSchedule([early, mid, late]));
    const message = slots.get(mid.id);
    assert.notEqual(message.id, appended.id, 'the inserted event now lives in an older message slot');
    assert.equal(slots.get(late.id), appended, 'the appended message now carries the last event, text and buttons');
    // 3. A later change reaches the selected message; the appended one (the old first match) never shows it.
    const renamed = (await h.call('/api/events/' + mid.id, 'PUT', { title: 'Inserted and renamed', type: mid.type, start: mid.start })).body;
    await wait(() => message.content.includes('**Inserted and renamed**') && h.settledSchedule([early, renamed, late]));
    assert.doesNotMatch(appended.content, /Inserted/, 'the appended message never shows the inserted event again');
  } finally { await h.stop(); }
});

// RC2.2/RC2.3: the game-day boundary (04:00 guild time), validated end to end on a controlled clock, for an ordinary day
// and for the next spring-forward and fall-back days (RC2.3 correction: the boundary is 04:00 local on those days too;
// before, guildDate(ms - 4 h) flipped at 05:00 / 03:00 there), with the automatic post and with the manual "Post now".
function boundaryDay(kind) {
  const offsetChange = (ymd) => utcOffsetAt(guildWallTime(ymd, 23, 30)) - utcOffsetAt(guildWallTime(ymd, 0, 30));
  let day = addDays(guildYmd(Date.now()), 1);
  for (let i = 0; i < 400; i++, day = addDays(day, 1)) {
    const change = offsetChange(day);
    if (kind === 'ordinary' && !change && !offsetChange(addDays(day, -1))) return day;
    if (kind === 'spring-forward' && change > 0) return day;
    if (kind === 'fall-back' && change < 0) return day;
  }
  throw new Error(`no ${kind} day within 400 days in ${GUILD_TZ}`);
}
async function boundaryScenario(kind, mode, { postResponseDelayMs = 0 } = {}) {
  const day = boundaryDay(kind), cutover = guildWallTime(day, 4), previous = addDays(day, -1);
  const h = await isolatedGuildHub({ atMs: cutover - 3 * 60000 });   // 03:57 guild time
  try {
    h.fake.state.postResponseDelayMs = postResponseDelayMs;
    assert.equal((await h.call('/api/admin/discord', 'PUT', { dailySchedulePost: { channelId: PARTIES_CHANNEL, postHour: 0 } })).status, 200);
    const evening = await h.event('Boundary evening', new Date(guildWallTime(previous, 20)).toISOString());
    const lastMinute = await h.event('Boundary last minute', new Date(cutover - 30000).toISOString());      // 03:59:30
    const atFour = await h.event('Boundary exactly four', new Date(cutover).toISOString());                   // 04:00:00.000
    const firstMinute = await h.event('Boundary first minute', new Date(cutover + 30000).toISOString());    // 04:00:30
    if (mode === 'automatic') assert.equal((await h.call('/api/admin/discord', 'PUT', { dailySchedulePost: { enabled: true } })).status, 200);
    else assert.equal((await h.call('/api/admin/discord/daily-schedule/post-now', 'POST', {})).status, 200);
    const before = await wait(() => h.settledSchedule([evening, lastMinute]));
    const oldBanner = await wait(() => h.bannerPosts()[0]);
    assert.ok(oldBanner.content.includes(`Today's schedule — ${dayLabel(previous)}`), 'before 04:00 the banner names the previous game day');
    assert.ok(!h.eventPosts().some((p) => /Boundary (exactly four|first minute)/.test(p.content)), 'events at 04:00:00 and later belong to the next game day');
    const count = h.posts().length;
    const firstRenamed = (await h.call('/api/events/' + firstMinute.id, 'PUT', { title: 'Boundary first minute renamed', type: firstMinute.type, start: firstMinute.start })).body;
    await sleep(700);
    assert.equal(h.posts().length, count, "changing the next game day's event before 04:00 publishes nothing");
    assert.ok(h.now() < cutover, 'the pre-cutover phase ended before 04:00 on the guild clock');
    // RC2.3: updateScheduleBlock records lastPostedDay only after the response to its last Discord request; the messages
    // can be visible in the fake a moment earlier, so the recorded day is awaited (existing waitFor, 6 s bound), not read once.
    const postedDay = async () => (await h.call('/api/state')).body.settings.dailySchedulePost.lastPostedDay;
    await waitFor(async () => (await postedDay()) === previous);
    assert.equal(await postedDay(), previous);

    await h.setClock(cutover + 2000);   // 04:00:02 guild time
    if (mode === 'manual') {
      await sleep(700);
      assert.equal(oldBanner.deleted, false, 'with the automatic post off nothing happens by itself at 04:00');
      assert.equal((await h.call('/api/admin/discord/daily-schedule/post-now', 'POST', {})).status, 200);
    }
    const after = await wait(() => h.settledSchedule([atFour, firstRenamed]));
    const newBanner = await wait(() => h.bannerPosts().find((p) => p.id !== oldBanner.id));
    assert.ok(newBanner.content.includes(`Today's schedule — ${dayLabel(day)}`), 'after 04:00 the banner names the new game day');
    assert.equal(h.bannerPosts().length, 1, 'exactly one banner after the cutover');
    assert.equal(oldBanner.deleted, true, "the previous game day's banner was deleted");
    assert.equal(before.get(evening.id).deleted, true, "the previous game day's messages were deleted");
    assert.equal(before.get(lastMinute.id).deleted, true, 'the event 30 s before 04:00 left with its game day');
    assert.ok(after.get(atFour.id) && after.get(firstMinute.id), 'the events at 04:00:00 and 04:00:30 are published on their game day');
    await waitFor(async () => (await postedDay()) === day);
    assert.equal(await postedDay(), day);
    const countAfter = h.posts().length;
    await h.call('/api/events/' + lastMinute.id, 'PUT', { title: 'Boundary last minute renamed', type: lastMinute.type, start: lastMinute.start });
    await sleep(700);
    assert.equal(h.posts().length, countAfter, "after 04:00 a change to the previous game day's event publishes nothing");
    assert.ok(!h.posts().some((p) => p.content.includes('Boundary last minute')));
  } finally { await h.stop(); }
}
for (const kind of ['ordinary', 'spring-forward', 'fall-back']) {
  for (const mode of ['automatic', 'manual']) {
    test(`game-day boundary (${kind} day, ${mode} post): until 04:00 local guild time the previous game day stays published; at 04:00 the new day replaces it`, () => boundaryScenario(kind, mode));
  }
}
// RC2.3 regression (seen on Node 22): the automatic post records lastPostedDay only after Discord's answer to its last
// request, while the messages are already visible. With every post answered 400 ms late the old immediate read failed
// every time; the recorded day is awaited instead.
test('regression RC2.3: game-day boundary (ordinary day, automatic post) with slow Discord replies: lastPostedDay follows the published day', () => boundaryScenario('ordinary', 'automatic', { postResponseDelayMs: 400 }));
