'use strict';
// Fictional data for the privacy tests: one person to erase (P), one bystander member (Q), one officer (O).
// P touches every collection the inventory lists, so "search the whole db JSON for the key and names" is meaningful.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { openPrivacyStore } = require('./privacy-store-stub');
const { createPrivacyLifecycle } = require('../../privacy-lifecycle');

const P = '300000000000000001', Q = '300000000000000002', O = '300000000000000003';
const P_NAMES = ['Zephyrine Quill', 'zephy_q', 'Moonvale', 'Sunvale'];   // display, username, two characters
const DAY = 86400e3;
const T0 = Date.parse('2026-11-20T12:00:00Z');

function fixtureDb() {
  const at = new Date(T0 - 5 * DAY).toISOString();
  return {
    nextId: 500,
    users: {
      [P]: { id: P, name: 'Zephyrine Quill', username: 'zephy_q', avatar: 'abc', role: 'member', inGuild: true, accepted: true, acceptedAt: at, discordRoles: ['1'], lastLogin: at, coach: true },
      [Q]: { id: Q, name: 'Bystander Bob', username: 'bob', role: 'member', inGuild: true, accepted: true, discordRoles: ['1'], lastLogin: at },
      [O]: { id: O, name: 'Officer Olga', username: 'olga', role: 'officer', inGuild: true, discordRoles: ['9'], lastLogin: at },
    },
    members: [
      { id: 10, owner: P, name: 'Moonvale', role: 'Tank', active: true, builds: [{ id: 11, name: 'PvP' }], questlogs: [], rank: 'Member' },
      { id: 12, owner: P, name: 'Sunvale', role: 'DPS', active: false, builds: [], questlogs: [], mercenary: true, mercFor: 40 },
      { id: 20, owner: Q, name: 'Bobsword', role: 'Healer', active: true, builds: [], questlogs: [], rank: 'Member' },
      { id: 30, owner: O, name: 'Olgablade', role: 'DPS', active: true, builds: [], questlogs: [], rank: 'Officer' },
    ],
    events: [{
      id: 40, title: 'Siege', start: at, createdBy: P, rsvps: { 10: 'yes', 20: 'no' }, attended: [10, 20], parties: [{ name: 'Party 1', members: [10, 20], leader: 10, builds: { 10: '11' } }],
      pinEntries: { 10: { at, by: 'Zephyrine Quill' }, 20: { at, by: 'Bystander Bob' } }, loaOverride: [P, Q], remindersSent: {},
      reminderLog: [{ number: 'manual', manual: true, by: 'Officer Olga', at, sent: 1, failed: [{ id: P, name: 'Zephyrine Quill', error: 'closed DMs' }] }],
      voiceTracking: { seen: { [P]: { memberId: 10, memberName: 'Moonvale', credited: true }, [Q]: { memberId: 20, memberName: 'Bobsword', credited: true } }, sessionSeen: [10, 20], channels: [] },
      attendanceUndo: { attended: [10], savedBy: 'Officer Olga', savedAt: at }, partyPosts: [{ at, by: 'Officer Olga', ok: true }],
    }],
    points: [{ id: 50, memberId: 10, delta: 5, reason: 'Attended: Siege', eventId: 40, by: 'system', at }, { id: 51, memberId: 20, delta: 3, reason: 'Manual', by: 'Officer Olga', at }],
    duties: [{ id: 52, memberId: 10, text: 'Organize raid', status: 'todo', by: 'Zephyrine Quill', at }],
    loot: [{ id: 60, memberId: 10, item: 'Sword of Dawn', type: 'Item', amount: 0, date: '2026-11-15', by: 'Officer Olga', at }, { id: 61, memberId: 20, item: 'Shield', type: 'Item', amount: 0, date: '2026-11-15', by: 'Zephyrine Quill', at }],
    presets: [{ id: 70, name: 'Default', parties: [{ name: 'P1', members: [10, 20], leader: 10, builds: {} }], createdBy: 'Officer Olga', at }],
    presetRules: [],
    series: [{ id: 71, createdBy: P, at, skipped: [] }],
    changes: [{ id: 80, kind: 'profile', ownerKey: P, status: 'pending', by: 'Zephyrine Quill', byKey: P, at, changes: { bio: 'I love raids' } }],
    requests: [{ id: 81, memberId: 10, kind: 'Item', item: 'Bow', status: 'open', by: 'Zephyrine Quill', byKey: P, at }, { id: 82, memberId: 20, kind: 'Item', item: 'Staff', status: 'approved', by: 'Bystander Bob', byKey: Q, decidedBy: 'Zephyrine Quill', at }],
    tags: [{ id: 83, name: 'Reliable' }],
    playerTags: { [P]: [83], [Q]: [83] },
    prefs: { [P]: { theme: 'dark' } },
    profiles: { [P]: { bio: 'Raider from Moonvale', updatedAt: at } },
    notices: [{ id: 84, title: 'Rules', active: true, createdBy: 'Officer Olga', at }],
    noticeAcks: { 84: { [P]: { name: 'Zephyrine Quill', at }, [Q]: { name: 'Bystander Bob', at } } },
    leaves: [{ id: 85, ownerKey: P, name: 'Zephyrine Quill', from: '2026-11-01', to: '2026-11-03', reason: 'medical', status: 'approved', by: 'Zephyrine Quill', at }],
    warnings: [{ id: 86, ownerKey: P, name: 'Zephyrine Quill', kind: 'noshow', reason: 'no-show', status: 'active', by: 'system', at }, { id: 87, ownerKey: Q, name: 'Bystander Bob', kind: 'noshow', reason: 'x', status: 'removed', endedBy: 'Zephyrine Quill', at }],
    explanations: [{ id: 88, ownerKey: P, name: 'Zephyrine Quill', reason: 'was ill', status: 'pending', at }],
    applications: [{ id: 89, userKey: P, name: 'Zephyrine Quill', username: 'zephy_q', character: { name: 'Moonvale' }, about: 'Hello, I am Zephyrine', status: 'accepted', decidedBy: 'Officer Olga', at }],
    auditLog: [
      { id: 90, at, byKey: O, byName: 'Officer Olga', action: 'member.delete', targetType: 'member', targetId: '12', targetName: 'Sunvale', description: `Officer Olga removed the character "Sunvale" (owner: ${P}).`, before: null, after: null },
      { id: 91, at, byKey: P, byName: 'Zephyrine Quill', action: 'loot.create', targetType: 'member', targetId: '20', targetName: 'Bobsword', description: 'Zephyrine Quill gave Shield to Bobsword.', before: null, after: { item: 'Shield' } },
      { id: 92, at, byKey: O, byName: 'Officer Olga', action: 'player.kick', targetType: 'player', targetId: P, targetName: 'Zephyrine Quill', description: 'Officer Olga kicked Zephyrine Quill (spam).', before: { name: 'Zephyrine Quill' }, after: null },
      { id: 93, at, byKey: O, byName: 'Officer Olga', action: 'coach.link', targetType: 'player', targetId: P, targetName: 'Zephyrine Quill', description: 'Officer Olga made Zephyrine Quill a coach for Tank.', before: null, after: null },
      { id: 94, at, byKey: Q, byName: 'Bystander Bob', action: 'event.rsvp', targetType: 'event', targetId: '40', targetName: 'Siege', description: 'Bystander Bob answered Going for Siege.', before: null, after: null },
    ],
    coachLinks: [{ id: 95, coach: P, class: 'Tank', linkedAt: at }],
    vods: [
      { id: 96, owner: P, postedBy: P, url: 'https://youtu.be/x', videoId: 'x', title: 'My siege', note: 'Moonvale pov', reviews: [], visibility: 'private' },
      { id: 97, owner: Q, postedBy: P, url: 'https://youtu.be/y', videoId: 'y', title: 'Bob siege', note: '', reviews: [{ id: 98, by: P, at, note: 'Rotate earlier' }], visibility: 'private' },
    ],
    vodScreenshots: [],
    vodMarkers: [{ id: 99, vodId: 96, createdBy: P, createdAt: at, t: 3 }, { id: 100, vodId: 97, createdBy: P, createdAt: at, t: 9 }],
    guestCoaches: [{ id: 101, discordId: P, name: 'Zephyrine Quill', avatar: '', addedAt: at, via: 'invite', invitedBy: O, invitedByName: 'Officer Olga' }],
    guestCoachInvites: [{ id: 102, class: 'Tank', createdBy: O, createdByName: 'Officer Olga', status: 'redeemed', redeemedBy: P, redeemedByName: 'Zephyrine Quill' }],
    gearChat: [{ id: 103, memberId: 10, buildKey: 'main', by: P, byName: 'Zephyrine Quill', at, text: 'my gear' }, { id: 104, memberId: 20, buildKey: 'main', by: P, byName: 'Zephyrine Quill', at, text: 'nice build' }],
    gearScreens: [{ id: 105, memberId: 10, buildKey: 'main', sectionId: 1, images: ['gearshot-aaaaaaaaaaaa.png'], previews: { 'gearshot-aaaaaaaaaaaa.png': 'gearthumb-bbbbbbbbbbbb.png' }, image: 'gearshot-aaaaaaaaaaaa.png', note: '', updatedByName: 'Zephyrine Quill' }],
    gearFolder: [{ id: 106, memberId: 10, buildKey: 'main', postedBy: P, postedByName: 'Zephyrine Quill', at, kind: 'image', text: '', url: '', image: 'gearfolder-cccccccccccc.png' }],
    gearSectionTypes: [{ id: 1, label: 'Gear' }],
    gearSkills: { '10:main': { active: ['a'], owned: ['a'] }, '20:main': { active: [], owned: [] } },
    gearLinks: { '10:11': [{ label: 'x', url: 'https://x' }] },
    gearPotentials: { '10:main': { assignments: {} } },
    gearSkillOwnership: { [P]: ['a'] },
    attendanceStarting: { [P]: { pct: 50, events: 3, days: 10, fromDate: '2026-11-01' } },
    infoBoard: { title: 'Info', categories: [] },
    settings: { officerUserIds: [O], coachUserIds: [P], shotcaller: { candidateUserIds: [P, O], defaultCallerId: P }, allianceAccess: { enabled: true, officerRoleIds: [], officerUserIds: [P, O] } },
  };
}

// The strings that must not survive an erasure of P (key, names, free text written about/by P only).
const P_SECRETS = [P, ...P_NAMES, 'zephy', 'Raider from Moonvale', 'was ill', 'medical', 'Hello, I am Zephyrine', 'I love raids', 'gearshot-aaaaaaaaaaaa', 'gearfolder-cccccccccccc'];
const leftovers = (db) => { const s = JSON.stringify(db); return P_SECRETS.filter((x) => s.includes(x)); };

// PRIVACY_TEST_STORE=real runs the same tests on A2's privacy-store.js over a real Security Ledger (tmp dir). The
// wrapper only adds the stub's test knobs (__faults per method / stepOp:<step>, __setStatus); every call goes to A2.
function realStore(dir, now) {
  const { openLedger } = require('../../security-ledger');
  const { extract } = require('../../security-state');
  const real = require('../../privacy-store');
  const ldir = path.join(dir, 'ledger'); fs.mkdirSync(ldir, { recursive: true, mode: 0o700 });
  const ledger = openLedger({ dir: ldir, binding: path.join(dir, 'binding.json'), allowBootstrap: true, initial: { policy: extract({ users: {}, members: [], settings: {} }), sessions: { revoked: {}, notBefore: {} }, burned: {}, support: { pending: null, session: null } } });
  const inner = real.openPrivacyStore({ dir: ldir, ledger, now, log: { error() {}, warn() {}, log() {} } });
  const faults = {}; let forced = null;
  const fault = (name) => { if (faults[name]) throw Object.assign(new Error('injected fault: ' + name), { injected: true }); };
  const w = { __faults: faults, __setStatus(ok, code = 'state-missing', message = 'forced recovery (test)') { forced = ok ? null : { ok: false, code, message }; }, __ledger: ledger };
  for (const m of Object.keys(inner)) w[m] = (...a) => {
    if (m === 'status') return forced ? { ...forced } : inner.status();
    if (forced && m !== 'ref') throw Object.assign(new Error('Privacy state is unavailable (test).'), { status: 503, code: forced.code });
    fault(m === 'stepOp' ? 'stepOp:' + a[1] : m);
    return inner[m](...a);
  };
  return w;
}

// policy (v1 grace hours) is accepted for old call sites and ignored; retention/maintenance are the frozen 3.2/3.3 stubs.
function harness({ policy, dir, db, store, hooksList, retention = { get: () => 14 }, maintenance = null } = {}) {
  void policy;
  let t = T0;
  const tmp = dir || fs.mkdtempSync(path.join(os.tmpdir(), 'gh-privacy-'));
  const st = store || (process.env.PRIVACY_TEST_STORE === 'real' ? realStore(tmp, () => t) : openPrivacyStore({ dir: tmp, now: () => t }));
  const state = { db: db || fixtureDb(), disk: null, saves: 0, revoked: [], audits: [], hookCalls: [], removedUploads: [], authChanges: [] };
  state.disk = JSON.stringify(state.db);
  const hooks = { identityErased: hooksList || [async (p) => { state.hookCalls.push(JSON.parse(JSON.stringify(p))); }], authorizationChanged: [(p) => state.authChanges.push(p)] };
  const make = () => createPrivacyLifecycle({
    getDb: () => state.db, save: () => { state.saves++; }, saveNow: async () => { state.disk = JSON.stringify(state.db); }, store: st, hooks,
    revokeUserSessions: (k, why) => state.revoked.push([k, why]),
    audit: (user, action, target, description) => { state.db.auditLog.push({ id: state.db.nextId++, at: new Date(t).toISOString(), byKey: user ? user.key : '', byName: user ? user.name : 'System', action, targetType: target.type, targetId: String(target.id ?? ''), targetName: target.name || '', description }); state.audits.push({ action, description }); },
    now: () => t, log: { log() {}, warn() {}, error() {} }, retention, maintenance, journalFile: path.join(tmp, 'privacy-journal.json'),
    isOfficerKey: (k) => !!(state.db.users[k] && state.db.users[k].role === 'officer'),
    removeUpload: (n) => state.removedUploads.push(n),
  });
  const ctx = { store: st, state, hooks, dir: tmp, lc: make(), advance: (ms) => { t += ms; }, now: () => t };
  // "Crash and restart": in-memory db is lost, the last durable db.json comes back, same store, same journal file.
  ctx.restart = () => { state.db = JSON.parse(state.disk); ctx.lc = make(); return ctx.lc; };
  return ctx;
}

module.exports = { P, Q, O, P_NAMES, P_SECRETS, T0, DAY, fixtureDb, leftovers, harness };
