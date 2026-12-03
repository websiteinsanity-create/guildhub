// Integration tests for "one character per player": the rule itself, and the cleanup tool for data from before it existed.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

async function startServer(seedDb) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'guild-hall-1char-'));
  if (seedDb) fs.writeFileSync(path.join(dir, 'db.json'), JSON.stringify(seedDb));
  // RC2.3 (port allocation): PORT=0 - the OS picks the port when the child binds it; the bound port is read from the
  // server's start line (helpers/server-start.js startOnBoundPort). No reserve-then-release window any more.
  const spawnChild = () => spawn(process.execPath, ['server.js'], {
    cwd: path.join(__dirname, '..'),
    env: { ...process.env, PORT: '0', DATA_DIR: dir, MEMBER_PASSCODE: 'm1', OFFICER_PASSCODE: 'o1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  // r8 item 13: 20 s limit; on a timeout or early exit the child is killed (and awaited) and the data folder removed.
  let proc, port;
  try { ({ proc, port } = await require('./helpers/server-start').startOnBoundPort(spawnChild)); }
  catch (e) { fs.rmSync(dir, { recursive: true, force: true }); throw e; }
  const base = `http://localhost:${port}`;
  const call = async (p, method = 'GET', body, token) => {
    const res = await fetch(base + p, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) }, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, body: await res.json().catch(() => null) };
  };
  const login = async (name, code) => (await call('/api/login', 'POST', { name, passcode: code })).body.token;
  return { base, call, officer: await login('Boss', 'o1'), zed: await login('Zed', 'm1'), stop: async () => { if (proc.exitCode === null && proc.signalCode === null) { proc.kill(); await new Promise((r) => proc.once('exit', r)); }   /* r8 item 13: never wait for the exit of a child that is already gone */ fs.rmSync(dir, { recursive: true, force: true }); } };
}
const withServer = (name, fn, seed) => test(name, async () => { const s = await startServer(seed); try { await fn(s); } finally { await s.stop(); } });
const state = async (s, who) => (await s.call('/api/state', 'GET', null, s[who])).body;

withServer('a member cannot create a second character themselves, and a helpful message explains why', async (s) => {
  await s.call('/api/members', 'POST', { name: 'Vaelin', role: 'Tank' }, s.zed);
  const again = await s.call('/api/members', 'POST', { name: 'Second try', role: 'Healer' }, s.zed);
  assert.equal(again.status, 409);
  assert.match(again.body.error, /You already have a character/);
  assert.equal((await state(s, 'zed')).members.filter((m) => m.owner === 'Zed').length, 1);
});

withServer("an officer cannot create a second character on a player's behalf either - the API itself enforces it, not just the UI", async (s) => {
  await s.call('/api/members', 'POST', { name: 'Vaelin', role: 'Tank' }, s.zed);
  const viaOfficer = await s.call('/api/members', 'POST', { name: 'Via officer', role: 'DPS', owner: 'Zed' }, s.officer);
  assert.equal(viaOfficer.status, 409);
  assert.match(viaOfficer.body.error, /Zed already has a character/);
});

withServer('a character waiting for approval also counts as "already has one" - no queuing a second application', async (s) => {
  await s.call('/api/admin/options', 'PUT', { approvals: { newCharacter: true } }, s.officer);
  const first = (await s.call('/api/members', 'POST', { name: 'Pending one', role: 'DPS' }, s.zed)).body;
  assert.equal(first.pendingApproval, true);
  const again = await s.call('/api/members', 'POST', { name: 'Second pending', role: 'Tank' }, s.zed);
  assert.equal(again.status, 409);
});

withServer('deleting the one character frees the player up to make a new one', async (s) => {
  const m = (await s.call('/api/members', 'POST', { name: 'Vaelin', role: 'Tank' }, s.zed)).body;
  await s.call('/api/members/' + m.id, 'DELETE', null, s.zed);
  const second = await s.call('/api/members', 'POST', { name: 'Fresh start', role: 'Healer' }, s.zed);
  assert.equal(second.status, 200);
  assert.equal(second.body.name, 'Fresh start');
});

withServer('the "Add character" option is only blocked by the server - officers can still see and manage every character that already exists', async (s) => {
  const m = (await s.call('/api/members', 'POST', { name: 'Vaelin', role: 'Tank' }, s.zed)).body;
  assert.equal((await s.call('/api/members/' + m.id, 'PUT', { name: 'Vaelin', role: 'Healer' }, s.officer)).status, 200, 'editing the existing one is unaffected');
});

// A realistic pre-existing guild: three players, one of them (Zed) with two characters from before the rule
// existed. The second one has real references scattered around - loot, points, a party, a sign-up - to prove
// the cleanup uses the exact same safe cascade as a normal delete, not a shortcut that leaves orphans behind.
const now = Date.now();
const seed = {
  nextId: 100,
  members: [
    { id: 1, owner: 'Zed', name: 'Old Main', role: 'Tank', rank: 'Member', active: true, gearScore: 2000, level: 50, builds: [], questlogs: [], joinedAt: new Date(now - 10 * 864e5).toISOString() },
    { id: 2, owner: 'Zed', name: 'Alt Healer', role: 'Healer', rank: 'Member', active: true, gearScore: 1800, level: 45, builds: [], questlogs: [], joinedAt: new Date(now - 3 * 864e5).toISOString() },
    { id: 3, owner: 'Other', name: 'Solo Player', role: 'DPS', rank: 'Member', active: true, gearScore: 2100, level: 50, builds: [], questlogs: [], joinedAt: new Date(now - 5 * 864e5).toISOString() },
  ],
  events: [{
    id: 10, title: 'Old siege', type: 'Castle Siege', start: new Date(now - 864e5).toISOString(), createdBy: 'Boss',
    description: '', points: 5, mandatory: true, maxSignups: 0, signupCloseMinutes: 30, pinWindowMinutes: 15, reminders: true,
    rsvps: { 2: 'yes', 3: 'yes' }, attended: [2, 3], parties: [{ name: 'Front', members: [2, 3], leader: 2, builds: {} }],
    pin: null, pinEntries: {}, remindersSent: {}, reminderLog: [],
  }],
  points: [{ id: 20, memberId: 2, delta: 5, reason: 'Siege', at: new Date().toISOString(), by: 'Boss' }],
  duties: [{ id: 21, memberId: 2, text: 'Bring potions', status: 'open', at: new Date().toISOString() }],
  presets: [{ id: 30, name: 'Standard', description: '', parties: [{ name: 'Front', members: [2], leader: 2, builds: {} }], createdBy: 'Boss', at: new Date().toISOString() }],
  loot: [{ id: 40, memberId: 2, item: 'Ancient Sword', type: 'Item', amount: 0, date: new Date().toISOString().slice(0, 10), by: 'Boss', at: new Date().toISOString() }],
};

withServer('the duplicate-character finder shows exactly who has more than one and which would be kept', async (s) => {
  const dupes = (await s.call('/api/admin/duplicate-characters', 'GET', null, s.officer)).body;
  assert.equal(dupes.length, 1, 'only Zed has more than one');
  assert.equal(dupes[0].owner, 'Zed');
  assert.equal(dupes[0].keep.name, 'Old Main', 'the older character (lower id) is the one that would be kept');
  assert.deepEqual(dupes[0].remove.map((m) => m.name), ['Alt Healer']);
  assert.equal((await s.call('/api/admin/duplicate-characters', 'GET', null, s.zed)).status, 403, 'members cannot run this');
}, seed);

// r8 item 11 (P5 + K2): the system-wide cleanup is executed by administrators only, and passcode sessions are never
// administrators: here the officer (and member) get 403 and nothing is removed. The cascade assertions of this test
// ("removes the extra character everywhere it was referenced, exactly like a normal delete would") moved unchanged to
// the Discord-mode test/r8-onecharacter-admin.test.js, run by an allowlisted administrator.
withServer('applying the cleanup is administrator-only (P5): officers and members get 403 and nothing is removed', async (s) => {
  assert.equal((await s.call('/api/admin/enforce-one-character', 'POST', {}, s.zed)).status, 403);
  assert.equal((await s.call('/api/admin/enforce-one-character', 'POST', {}, s.officer)).status, 403);
  const st = await state(s, 'officer');
  assert.deepEqual(st.members.filter((m) => m.owner === 'Zed').map((m) => m.name).sort(), ['Alt Healer', 'Old Main'], 'nothing removed');
  assert.equal((await s.call('/api/admin/duplicate-characters', 'GET', null, s.officer)).body.length, 1, 'officers still inspect it');
}, seed);
