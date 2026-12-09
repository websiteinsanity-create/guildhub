// Guild Hall - a tiny self-hosted guild manager.
// No dependencies. Needs Node 18+.
//
//   MEMBER_PASSCODE=xxx OFFICER_PASSCODE=yyy node server.js
//
// Data is stored in ./data/db.json. Back it up (or use the Export button in Admin).

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { createDiscord } = require('./discord');
const eventAttendanceSummary = require('./event-attendance-summary');
const pkg = require('./package.json');   // app version only - shown to officers in Admin, so they can tell at a glance which code a deployment is actually running

// Optional .env file next to server.js (one KEY=value per line). Real environment variables always win.
try {
  for (const line of fs.readFileSync(path.join(__dirname, '.env'), 'utf8').split(/\r?\n/)) {
    const m = /^\s*([A-Za-z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line);
    if (m && !line.trim().startsWith('#') && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2');
  }
} catch { /* no .env file: fine */ }

// Safety net: the HTTP server below is `const server = http.createServer(async (req, res) => {...})` - Node never awaits the
// listener's own returned promise, so any exception that escapes it (anything outside the try/catch around
// `/api/*` routes - static files, uploads, the Discord OAuth callback, etc) becomes an unhandled promise
// rejection, and Node's default behaviour for one of those is to crash the entire process. With dozens of
// players hitting the server at once (typing an attendance PIN in during the same minute, say), a rare edge
// case that would normally just be one failed request instead takes the whole server down for everyone still
// connected. Logging it and carrying on is strictly better than that, every time.
process.on('unhandledRejection', (e) => console.error('Unhandled rejection (server kept running):', e));
process.on('uncaughtException', (e) => console.error('Uncaught exception (server kept running):', e));

const PORT = process.env.PORT || 3000;
const HOST = process.env.LISTEN_HOST || '';                  // empty = listen on every network address; 127.0.0.1 = only through a reverse proxy on this machine
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const DB_FILE = path.join(DATA_DIR, 'db.json');
const SECRET_FILE = path.join(DATA_DIR, 'secret.txt');
const PUBLIC_DIR = path.join(__dirname, 'public');
const UPLOAD_DIR = path.join(DATA_DIR, 'uploads');
const config = JSON.parse(fs.readFileSync(path.join(__dirname, 'config.json'), 'utf8'));

const discord = createDiscord();


// Shotcaller: a separate self-hosted Discord bot (live voice-session control). Both are empty by default, which
// keeps the whole integration switched off - see server-shotcaller.js. The bot's own Discord server is read off
// DISCORD_GUILD_ID above, not a second variable, since Guild Hall already knows it.
const SHOTCALLER_URL = (process.env.SHOTCALLER_URL || '').replace(/\/+$/, '');
const SHOTCALLER_API_KEY = process.env.SHOTCALLER_API_KEY || '';

// Without Discord settings the app falls back to shared passcodes. That is meant for trying it out on your own PC.
const MEMBER_PASSCODE = process.env.MEMBER_PASSCODE || 'guild';
const OFFICER_PASSCODE = process.env.OFFICER_PASSCODE || 'officer';
if (!discord.loginEnabled && (!process.env.MEMBER_PASSCODE || !process.env.OFFICER_PASSCODE)) {
  console.warn('WARNING: Discord sign-in is not set up, so the app uses shared passcodes ("guild" / "officer"). Fine for a demo on your own PC; NEVER put this on the internet. For real use set the DISCORD_* variables (see README).');
}

fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(UPLOAD_DIR, { recursive: true });
{ const dataReal=fs.realpathSync(DATA_DIR),publicReal=fs.realpathSync(PUBLIC_DIR);if(dataReal===publicReal || dataReal.startsWith(publicReal+path.sep)){console.error('FATAL: DATA_DIR must not be publicly served.');process.exit(1);} }

// ---------- storage ----------
// Guild-wide settings. Officers change them in the app; config.json supplies the starting values.
const SETTING_DEFAULTS = {
  lootFrom: '',                                           // day the loot window counts back from ('' = today)
  lootThreshold: config.lootThresholdPercent ?? 60,       // attendance % needed to qualify
  lootRedMax: config.lootBands?.redMax ?? 59,             // red is 0..redMax
  lootOrangeMax: config.lootBands?.orangeMax ?? 80,       // orange is redMax+1..orangeMax, green above
  lootItemDays: config.lootItemDays ?? 7,                 // "items received in the last N days"
  pointsEnabled: false,                                   // award points for attending events (off unless the leadership switches it on)
  signupCloseDefault: 30,                                 // sign-ups close this many minutes before an event starts
  pinOffsetMinutes: 0,                                    // the attendance PIN is created this many minutes after the event starts
  pinWindowDefault: 15,                                   // players have this many minutes to type the PIN in
  // How attendance gets confirmed, guild-wide by default. 'pin' is the original flow (the whole PIN system
  // above). 'voice' replaces it with automatic tracking from Shotcaller: once an officer starts a session for
  // an event (see server-community.js's post-parties route), a player showing up in Shotcaller's voice gets
  // marked attended on their own - no PIN sent, no PIN window, nothing for them to type in. This is the
  // guild-wide default, not a hard rule: any event can override it the other way (ev.attendanceModeOverride,
  // see pickEvent and effectiveAttendanceMode below) - changing this setting only ever changes events still
  // left on "guild default", exactly like pinEnabled already defaults to (but can independently override)
  // Mandatory. Either mode, this only ever matters for events where Shotcaller actually gets started -
  // anything else still has nobody confirming attendance but an officer's own hand, same as always.
  attendanceMode: 'pin',                                  // 'pin' | 'voice'
  // Channels besides the Shotcaller session's own party channels that always count toward voice attendance -
  // a standing "Main"/"Raid Comms" channel some of the roster sits in instead of their assigned party's own
  // channel, say. Checked through the bot's channel-agnostic /voice-presence endpoint (needs bot v4.3.0+),
  // not the session status, since these channels are never part of the session itself. Admin-picked (Admin >
  // Events), a list of Discord voice channel ids.
  voiceTrackExtraChannelIds: [],
  // Delay, in minutes, after an event's own start time before voice attendance starts actually crediting
  // sightings for it - 0 means "from the moment the event starts". An officer and early arrivals setting up
  // Shotcaller a few minutes before the event's listed start time shouldn't already count as having attended
  // it; this is the voice-mode equivalent of pinOffsetMinutes above. Can be negative (tracking opens before
  // the listed start), same range as pinOffsetMinutes.
  voiceTrackStartOffsetMinutes: 0,
  // Two independent switches, each off by default (simply being connected is enough, as it always was before
  // these settings existed). voiceAttendanceIgnoreMuted excludes anyone mic-muted; voiceAttendanceIgnoreDeafened
  // excludes anyone deafened. Turning both on is how to get the old "fully cut off from the conversation in
  // both directions" behavior back - each used to only ever apply together, as a single combined setting.
  voiceAttendanceIgnoreMuted: false,
  voiceAttendanceIgnoreDeafened: false,
  reminderMinutes: [300, 120],                            // "you have not answered" reminders, minutes before the event
  remindersEnabled: true,
  // Attendance rules: who gets asked for a reason, who gets warnings, and when a warning goes away. 0 switches a limit off.
  // People who are not in the Discord server can sign in and apply. Off by default: then outsiders are turned away as before.
  applications: { enabled: false, intro: 'Tell us a bit about yourself and the character you play. The leadership reads every application.', inviteUrl: '' },
  // "Post to Discord" next to the parties of an event: which channel, and the text that goes with the picture.
  partyPost: {
    channelId: '', channelName: '', text: '📋 **{event}**: parties for {date} at {time} ({parties} parties)\n{link}',
    mentionRoleIds: [],           // Discord roles to @-mention on every party announcement (empty = none, as before)
    deletePrevious: false,        // delete the last party announcement message before posting the new one
    lastMessage: null,            // { channelId, messageId } of the most recent one, so it can be found again to delete
  },
  // One shared message per guild "day" (the same 4am-cutover game day the Daily Schedule dashboard panel
  // uses) listing every one of that day's events with its own pair of RSVP buttons - an automatic post each
  // day plus a manual "post now" button (see dailyScheduleTick/ensureScheduleMessage below). Unlike partyPost,
  // this channel is dedicated: a guild may well want party-picture announcements and the daily schedule in
  // two different channels.
  dailySchedulePost: {
    channelId: '', channelName: '', mentionRoleIds: [],
    enabled: false,          // off until an officer picks a channel and switches it on
    postHour: 8,             // the guild-day hour (0-23, in config.defaultTimezone) the automatic post goes out
    lastPostedDay: '',       // the game-day (YYYY-MM-DD) last automatically posted/ensured, so a restart or a
                             // slow tick never posts the same day twice
    current: null,           // { gameDay, channelId, bannerMessageId, events: { [eventId]: messageId } } for
                             // the live block of messages being kept up to date - null until the first post.
                             // The banner message is never edited again once posted; each event's own message
                             // is the one kept fresh with counts after every button click on that event.
  },
  // "Get mercenaries": which channel and Discord role to ping when an officer asks for outside help for one event.
  mercenaries: { channelId: '', channelName: '', roleId: '', roleName: '' },
  // Shotcaller: who can be picked as the dedicated or extra caller(s) when running a live voice session - a
  // shortlist the leadership curates in Admin, not the whole roster. candidateUserIds are Discord user ids.
  shotcaller: { candidateUserIds: [], defaultCallerId: '' },
  // Extra ways to become an officer, on top of DISCORD_OFFICER_ROLE_IDS / DISCORD_OFFICER_USER_IDS in .env -
  // editable here instead of needing a server restart. Checked at sign-in, same as the .env ones.
  officerRoleIds: [], officerUserIds: [],
  // Class coaches: a narrower role than officer, granted the same way (a Discord role and/or specific players).
  // A coach does not get officer permissions from this alone - it only ever matters for VOD review.
  coachRoleIds: [], coachUserIds: [],
  compliance: {
    enabled: true,
    pausedUntil: null,      // a temporary pause on top of "enabled" (Admin can set one for a number of hours),
                             // resuming on its own once that time passes rather than needing to be switched back on by hand
    finalAfterMinutes: 60,  // an event's attendance (and no-shows) is only judged once this long after it started,
                             // not as soon as one single person checks in - the PIN window itself is unaffected
    windowDays: 30,         // how far back attendance is looked at
    mandatoryOnly: true,    // only mandatory events count
    minEvents: 3,           // fewer events than this: no judgement on the attendance percentage
    minAttendance: 40,      // below this % the player is asked for a reason
    noShowLimit: 3,         // said Going but did not come this many times: reason + warning
    noReplyLimit: 4,        // never answered this many events: reason + warning
    expiryDays: 60,         // every warning disappears after this many days
    quietDays: 0,           // ...or: after this many days without a new warning...
    quietRemove: 0,         // ...this many of the oldest warnings vanish (0 = all of them)
    disqualifyAt: 3,        // at this many active warnings the player is disqualified from loot
    loaNeedsApproval: true, // leave of absence has to be approved by the leadership
  },
  approvals: Object.fromEntries((config.approvalGroups || []).map((g) => [g.key, !!g.default])),   // which player changes need leadership approval
  hiddenSections: [],                                     // sections normal members do not see
  // Order the dashboard's class columns list each column's members in, grouped by their weapon-pair
  // "class" (subclass) rather than one flat alphabetical list - e.g. in Tanks, every Crusader listed
  // before every Warden, or the other way round, admin's choice. [] means "use config.json's own
  // class order", same as the names simply being declared in that order with no override.
  classOrder: [],
  branding: { name: '', tagline: '', accent: '', bgDim: 82, announcement: '', iconFile: '', bgFile: '' },
  // An alternative to the single announcement above: a list of quotes an officer types in Admin, with one
  // shown on the dashboard banner at a time - the same banner, the same spot, just a different source of
  // text when switched on. Off by default, so nothing changes until an officer opts in. Which quote shows
  // is picked purely client-side from gameDay() (the same 4am-cutover "today" the Daily Schedule panel
  // uses) hashed against the list, so every visitor sees the same one all guild-day and it rolls over to a
  // new one the next guild-day - no server-side tick or stored "current pick" needed for that.
  quotes: { enabled: false, list: [] },
};
let securityLedger = null;
// A2 privacy store (tombstones, bans, erasure ops; anchored in the Security Ledger, outside DATA_DIR) and the A1 privacy
// lifecycle on top of it. Always set after the ledger bootstrap; a broken store yields safe mode, never a lifecycle-less server.
let privacyStore = null, privacy = null;
// ARCHITECTURE-FREEZE-R 3.1-3.3 (S1): admin-auth.js (K2 Option C), retention-settings.js (D18/K3), maintenance.js (D19).
let retention = null, maintenance = null, admin = null, backupReconcile = null, membershipReconcile = null;
let startupScrubSkipped = false;   // r8 item 8a: Safe Mode at boot - privacy.reconcile (restored erased data) did not run
let restoreDetected = false;   // DATA_DIR application-data restore: the ledger binding (DATA_DIR) is older than the ledger head
const securityState = require('./security-state');
let db = { nextId: 1, members: [], events: [], points: [], duties: [], presets: [], presetRules: [], loot: [], users: {}, series: [], profiles: {}, changes: [], requests: [], tags: [], playerTags: {}, prefs: {}, notices: [], noticeAcks: {}, leaves: [], warnings: [], explanations: [], applications: [], auditLog: [], infoBoard: { title: 'Info', categories: [] }, settings: { ...SETTING_DEFAULTS } };
if (fs.existsSync(DB_FILE)) db = { ...db, ...JSON.parse(fs.readFileSync(DB_FILE, 'utf8')) };
db.users=Object.assign(Object.create(null),db.users); // account keys never resolve through Object.prototype

// Writing the whole db to disk on every single change used to be synchronous - fine one at a time, but with
// dozens of players all doing something at once (everyone typing an attendance PIN in during the same minute,
// say) each of those blocking disk writes queues up behind the last, and the single-threaded server cannot even
// start answering the next request until the current write (stringify + write + rename, all synchronous) is
// done - that pile-up is what "nearly crashed the server". Fixed by only ever marking the data dirty here and
// actually writing it out a short moment later, asynchronously, so a whole burst of changes within that window
// collapses into one disk write instead of one per request, and no request ever blocks on disk I/O at all.
let afterPersist = () => {};
let dirty = false, writing = false, flushTimer = null, flushInFlight = null, shuttingDown = false;
const SAVE_DEBOUNCE_MS = Number(process.env.SAVE_DEBOUNCE_MS || 200);
function scheduleFlush() {
  if (shuttingDown || flushTimer || writing) return; // shutdown performs its own final save after the current write
  flushTimer = setTimeout(flush, SAVE_DEBOUNCE_MS);
  flushTimer.unref?.();                         // a pending save should never be the reason the process stays alive
}
// Compact, not pretty-printed: JSON.stringify(db, null, 2) is a synchronous CPU operation - it still runs on
// the main thread and blocks every other request for however long it takes, even though the actual disk write
// after it is async. Indenting adds real work for no functional benefit (nothing here ever reads db.json back
// pretty-printed - it's fully reparsed on the next boot either way), and makes the file itself noticeably
// bigger on top of that. At a guild's data size after a year or two of real use (hundreds of events, many
// thousands of points/audit-log rows - the two lists that only ever grow) this was measured at ~35ms indented
// vs ~21ms compact, a real, if secondary, contributor to the lag during a burst of saves (voice-attendance
// crediting several people within the same poll tick, say). To read the file by hand (debugging, a backup
// check), copy it out and run it through `python3 -m json.tool` or `jq .` - that re-indents a copy without
// costing anything on every single save the server itself makes.
const dbJson = () => JSON.stringify(db);
function flush() {
  // One writer owns db.json.tmp; explicit schedule persistence may overlap a timer.
  if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
  if (writing) return flushInFlight;
  if (!dirty || shuttingDown) return;
  dirty = false;
  writing = true;
  flushInFlight = (async () => {
  try {
    const tmp = DB_FILE + '.tmp';
    const revision=dataRevision,source=db;
    const snapshot=(db.events?.length || 0)>=100 ? await require('./json-snapshot')(source) : dbJson();
    if(revision!==dataRevision || source!==db){dirty=true;return;}
    await fs.promises.writeFile(tmp,snapshot);
    await fs.promises.rename(tmp, DB_FILE);
    if (!dirty) afterPersist();
  } catch (e) {
    saveFailures++;
    console.error('save failed, will retry:', e);
    dirty = true;                                // don't silently lose the change - try again on the next flush
  } finally {
    writing = false;
    if (dirty) scheduleFlush();                   // more changes arrived while this write was in flight
  }
  })();
  return flushInFlight;
}
let dataRevision = 0, saveFailures = 0;
function save() { if (typeof securityLedger !== 'undefined' && securityLedger) securityLedger.syncPolicy(securityState.extract(db)); dataRevision++; dirty = true; scheduleFlush(); }
// Only used right before the process actually exits (see shutdown() below), where "a moment later" is too late -
// this finishes the write before Node is given the chance to quit, so a deploy/restart never drops the last
// few changes that were still waiting out their debounce window.
function saveSync() {
  if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
  if (!dirty) return;
  dirty = false;
  const tmp = DB_FILE + '.tmp';
  fs.writeFileSync(tmp, dbJson());
  fs.renameSync(tmp, DB_FILE);
}
// A1 privacy: durable write of the current db now (erasure 'persist' step). Waits for an in-flight async flush so the
// two writers never share db.json.tmp, then writes synchronously.
async function saveNow() {
  save();
  if (flushInFlight) await flushInFlight;
  dirty = true;
  saveSync();
}
async function shutdown(code) {
  if (shuttingDown) return;
  shuttingDown = true;
  if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
  // An in-flight flush has already cleared dirty but may not have renamed its file yet.
  // Let it finish before the final synchronous save, so it cannot overwrite newer data.
  if (flushInFlight) await flushInFlight;
  try { saveSync(); } catch (e) { console.error('final save failed:', e); }
  if (typeof securityLedger !== 'undefined' && securityLedger) securityLedger.close();
  process.exit(code);
}
process.on('SIGTERM', () => shutdown(0));
process.on('SIGINT', () => shutdown(0));
const newId = () => db.nextId++;

// ---------- auth (stateless signed tokens, survive restarts) ----------
let SECRET = process.env.SECRET;
if (!SECRET) {
  if (fs.existsSync(SECRET_FILE)) SECRET = fs.readFileSync(SECRET_FILE, 'utf8').trim();
  else {
    SECRET = crypto.randomBytes(32).toString('hex');
    fs.writeFileSync(SECRET_FILE, SECRET, { mode: 0o600 });       // hotfix 1.46.2.2: new key files are owner-only (an existing file is never touched)
  }
}
const sign = (s) => crypto.createHmac('sha256', SECRET).update(s).digest('base64url');
// C04: same-origin Discord avatar cache (avatar-cache.js). In memory only: regenerable, outside every backup/restore payload.
// DISCORD_CDN_BASE exists for test doubles only (an https origin, or http on localhost); a malformed value stops the server.
let avatarCache;
try { avatarCache = require('./avatar-cache').createAvatarCache({ cdnBase: process.env.DISCORD_CDN_BASE || 'https://cdn.discordapp.com' }); }
catch (e) { console.error('FATAL: ' + e.message); process.exit(1); }

// SEC-06: bootstrap/migration succeeds before any authenticated operation can run.
try {
  const configured = process.env.GUILDHUB_LEDGER_DIR;
  if(process.env.NODE_ENV==='production' && (!configured || !configured.trim()))throw Error('GUILDHUB_LEDGER_DIR is required in production.');
  if(configured && (!path.isAbsolute(configured) || configured!==configured.trim()))throw Error('GUILDHUB_LEDGER_DIR must be an explicit absolute path.');
  const ledgerDir = path.resolve(configured || path.join(DATA_DIR,'security-ledger'));
  const publicReal = fs.realpathSync(PUBLIC_DIR);
  if (ledgerDir === publicReal || ledgerDir.startsWith(publicReal+path.sep) || path.resolve(DATA_DIR).startsWith(publicReal+path.sep)) throw Error('Security files cannot be inside the HTTP public directory.');
  if (!configured) { fs.mkdirSync(ledgerDir,{recursive:true,mode:0o700}); console.warn('[security-ledger] local DATA_DIR fallback; externally persisted GUILDHUB_LEDGER_DIR is mandatory for production.'); }
  const ledgerReal=fs.realpathSync(ledgerDir);if(ledgerReal===publicReal || ledgerReal.startsWith(publicReal+path.sep))throw Error('Ledger must not be publicly served.');
  const mirror=path.join(DATA_DIR,'session-revocations.json');
  const exists=fs.existsSync(path.join(ledgerDir,'key.json'));
  const sessions=exists?{revoked:{},notBefore:{}}:securityState.legacySessions(mirror);
  const supportFile=path.join(DATA_DIR,'support-grants.json');
  const support=exists?{pending:null,session:null}:fs.existsSync(supportFile)?JSON.parse(fs.readFileSync(supportFile,'utf8')):{pending:null,session:null};
  // Decision 14 trigger: a DATA_DIR restore brings back an older binding (it is rewritten after every ledger append). Read
  // both checkpoints BEFORE openLedger re-signs them. K4: a coherent full snapshot (ledger + DATA_DIR) is NOT detected.
  try { const seqOf = (f) => { const x = JSON.parse(fs.readFileSync(f, 'utf8')); return Number(x && (x.seq ?? (x.data && x.data.seq) ?? (x.body && x.body.seq))); };
    const hb = seqOf(path.join(DATA_DIR, 'security-ledger-binding.json')), hh = seqOf(path.join(ledgerDir, 'head.json'));
    restoreDetected = Number.isSafeInteger(hb) && Number.isSafeInteger(hh) && hb < hh; } catch { restoreDetected = false; }
  securityLedger=require('./security-ledger').openLedger({dir:ledgerDir,binding:path.join(DATA_DIR,'security-ledger-binding.json'),allowBootstrap:!configured || process.env.GUILDHUB_LEDGER_BOOTSTRAP==='acknowledge-current-state',recoverInitialization:process.env.GUILDHUB_LEDGER_RECOVER_INITIALIZATION==='acknowledge-never-initialized',migrateLegacyLock:process.env.GUILDHUB_LEDGER_MIGRATE_LOCK==='acknowledge-rc2-stopped',initial:{sessions,policy:securityState.extract(db),support,burned:{},migration:{kind:'observed-current-state',historicalCompleteness:'unknown'}}});
  securityLedger.recoverImport(fs.existsSync(DB_FILE)?fs.readFileSync(DB_FILE):Buffer.alloc(0));
  const ledgerAccounts=Object.keys(securityLedger.policy().users || {});   // authoritative current accounts, before this boot's sync
  securityState.reconcile(db,securityLedger.policy());
  // A1: erased identities must not come back through a restored DATA_DIR. Scrub before the ledger sync below,
  // so restored names/reasons are never re-mirrored into the ledger policy.
  // Mandatory: a missing or unopenable privacy store is not "privacy off" - it is safe mode (no personal data served).
  const { createPrivacyLifecycle, unavailableStore } = require('./privacy-lifecycle');
  if (process.env.PRIVACY_DEPARTURE_GRACE_HOURS !== undefined && String(process.env.PRIVACY_DEPARTURE_GRACE_HOURS).trim() !== '') console.warn('[privacy] PRIVACY_DEPARTURE_GRACE_HOURS is superseded by the memberData retention setting and is ignored.');
  retention = require('./retention-settings').createRetentionSettings({ getDb: () => db, save, audit: (...a) => audit.log(...a), now: Date.now });
  try { privacyStore=require('./privacy-store').openPrivacyStore({dir:ledgerDir,ledger:securityLedger,log:console,lockDays:()=>retention.get('memberData')}); }
  catch(error) { console.error('[privacy] privacy store could not be opened:', error.code || error.message); privacyStore=unavailableStore('privacy-store-unavailable','privacy-store.js could not be loaded or opened: '+(error.code || error.message)); }
  {
    // Safe Mode comes from the privacy store health only (never from Discord availability, Q5). Before the lifecycle
    // exists the store status decides directly (fail closed).
    maintenance = require('./maintenance').createMaintenance({
      privacyStatus: () => (privacy ? privacy.safeMode() : (() => { const s = privacyStore.status(); return s && s.ok === true ? null : { code: (s && s.code) || 'privacy_store_unavailable', message: (s && s.message) || '' }; })()),
      audit: (...a) => audit.log(...a), now: Date.now, log: console, overrideLogFile: path.join(DATA_DIR, 'maintenance-override.log'),
      // r8 item 8a: no override while a detected application-data restore is unreconciled: the startup scrub was skipped
      // (Safe Mode at boot), the store cannot be read, or Backup Reconciliation is still pending.
      overrideBlock: () => {
        // r9 item 1 (O4/Q5): also while ANY import/restore reconciliation is pending - in-app POST /api/import included.
        // While the store is unreadable only the db-level mark (server-reconcile.js) can tell; a malformed mark blocks.
        let marked = false; try { marked = require('./server-reconcile').restorePendingMarked(db); } catch { marked = true; }
        let storePending = false;
        try { if (privacyStore && privacyStore.status().ok === true && backupReconcile) storePending = backupReconcile.pending() === true; } catch { storePending = true; }
        if (marked || storePending) return { code: 'restore-reconciliation-pending', message: 'A backup import or application-data restore is still being reconciled: restored personal data is unverified and restricted to administrators. The emergency override is not available until Backup Reconciliation is complete. Recover the privacy store files so Safe Mode ends, then complete Backup Reconciliation.' };
        if (!restoreDetected) return null;
        let pending = true;
        if (!startupScrubSkipped && privacyStore && privacyStore.status().ok === true) { try { pending = !backupReconcile || backupReconcile.pending() === true; } catch { pending = true; } }
        return pending ? { code: 'restore-reconciliation-pending', message: 'An application-data restore was detected at startup and its reconciliation is pending: restored personal data has not been scrubbed against known erasures or verified. The emergency override is not available. Recover the privacy store files so Safe Mode ends, then complete Backup Reconciliation.' } : null;
      } });
    privacy = createPrivacyLifecycle({
      getDb: () => db, save, saveNow, store: privacyStore,
      hooks: { get identityErased() { return hooks.identityErased; }, get authorizationChanged() { return hooks.authorizationChanged; } },
      revokeUserSessions: (key, reason) => revokeUserSessions(key, reason),
      audit: (...a) => audit.log(...a), isOfficerKey: (key) => access.isOfficerKey(key), decide: (key) => access.decide(key),
      hasAlternativeAccess: require('./membership-reconcile').defaultAlternativeAccess(() => db),   // r8 item 5: role-refresh departures
      retention, maintenance, journalFile: path.join(DATA_DIR, 'privacy-journal.json'),
      removeUpload: (name) => { if (/^[a-z]+-[a-f0-9]{12}\.(png|jpg|gif|webp)$/.test(name)) fs.rmSync(path.join(UPLOAD_DIR, name), { force: true }); },
    });
    const sm = privacy.safeMode();
    if (sm) { startupScrubSkipped = true; console.error(`[privacy] SAFE MODE (${sm.code}): personal-data routes answer 503 until the privacy store is recovered.`); }
    else if (privacy.reconcile(db, { currentAccounts: ledgerAccounts }).scrubbed) { dirty = true; saveSync(); }   // restored erased data leaves db.json before anything is served
  }
  securityLedger.syncPolicy(securityState.extract(db));
  if (!exists && fs.existsSync(mirror)) fs.copyFileSync(mirror,path.join(DATA_DIR,'session-revocations.pre-ledger.json'),fs.constants.COPYFILE_EXCL);
  if(fs.existsSync(mirror))fs.chmodSync(mirror,0o600);
  if (fs.existsSync(path.join(DATA_DIR,'session-revocations.pre-ledger.json'))) fs.chmodSync(path.join(DATA_DIR,'session-revocations.pre-ledger.json'),0o600);
  process.on('exit',()=>securityLedger?.close());
} catch(error) { console.error('FATAL: '+error.message); process.exit(1); }
const supportAccess=require('./support-grants')(path.join(DATA_DIR,'support-grants.json'),()=>Date.now(),{ledger:securityLedger});
// Retired support password hashes have no role in one-time-code authentication.
fs.rmSync(path.join(DATA_DIR,'support-access.json'),{force:true});
// Hotfix 1.46.2.2 (F-A, F-B, F-D): a session token proves identity and session only (key, sid, iat). What the
// person may do is decided live per request by access.js; sessions can be revoked server-side (session-guard.js);
// malformed tokens are rejected by a strict format check before any crypto, and nothing in here can throw.
const { createSessionGuard, parseTokenString, parseValidAfter } = require('./session-guard');
let sessionGuard;
try { sessionGuard = createSessionGuard({ ledger: securityLedger, file: path.join(DATA_DIR, 'session-revocations.json'), validAfter: parseValidAfter(process.env.SESSIONS_VALID_AFTER) }); }
catch (e) { console.error(`FATAL: ${e.message}`); process.exit(1); }   // a session-security misconfiguration must stop the server, not be swallowed by the handler above
function makeToken(user, days = 30) {
  const { coach, allianceRoles, ...claims } = user;              // live-decided values are never put into a token any more
  const key = claims.key || claims.name;
  const body = Buffer.from(JSON.stringify({ ...claims, sid: crypto.randomBytes(16).toString('base64url'), iat: sessionGuard.nextIat(key), exp: Date.now() + days * 864e5 })).toString('base64url');
  return `${body}.${sign(body)}`;
}
const SESSION_COOKIE = 'gh_session';
const cookieOf = (req, name) => (String(req.headers.cookie || '').split(';').map((s) => s.trim()).find((s) => s.startsWith(name + '=')) || '').slice(name.length + 1);
const cookieHeader = (name, value, maxAgeSec) => `${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}${discord.cfg.publicUrl.startsWith('https') ? '; Secure' : ''}`;
// C03 (owner decision 2026-11-29, YouTube session consent Option B): consent to load external YouTube resources is a
// browser-session cookie (no Max-Age/Expires: gone when the browser session ends) whose value is bound to the account key
// AND the session id of the current sign-in, so it never carries over to a new sign-in, another account, a logout or a
// revoked session (the value simply stops matching). Nothing is stored server-side and nothing is logged; the value is a
// keyed hash of data the session token already carries (no new tracking identifier). Fails closed: no session id = no consent.
const YT_CONSENT_COOKIE = 'gh_ytc';
const ytConsentValue = (u) => (u && u.sid && u.key !== undefined && u.key !== null && u.key !== '' ? sign('youtube-consent|' + String(u.key) + '|' + String(u.sid)) : '');
function ytConsentGiven(req, u) {
  try { const want = ytConsentValue(u), got = cookieOf(req, YT_CONSENT_COOKIE); return !!want && got.length === want.length && crypto.timingSafeEqual(Buffer.from(got, 'latin1'), Buffer.from(want, 'latin1')); }
  catch { return false; }
}
const ytConsentCookie = (value) => `${YT_CONSENT_COOKIE}=${value}; Path=/; HttpOnly; SameSite=Strict${value ? '' : '; Max-Age=0'}${discord.cfg.publicUrl.startsWith('https') ? '; Secure' : ''}`;
const tokenOf = (req) => { const b = String(req.headers.authorization || ''); return b.startsWith('Bearer ') ? b.slice(7) : cookieOf(req, SESSION_COOKIE); };
// Signature, expiry and revocation only: { payload, sig } or null. Never throws.
function verifyToken(token) {
  try {
    const t = parseTokenString(token);
    if (!t) return null;
    const expected = sign(t.body);
    if (!crypto.timingSafeEqual(Buffer.from(t.sig, 'latin1'), Buffer.from(expected, 'latin1'))) return null;   // both exactly 43 ASCII chars (checked above)
    const u = JSON.parse(Buffer.from(t.body, 'base64url').toString());
    if (!u || typeof u !== 'object' || Array.isArray(u)) return null;
    if (!(u.exp > Date.now())) return null;
    if (discord.loginEnabled && !u.discord && !u.supportGrant) return null;      // old passcode sessions stop working once Discord is switched on
    if (u.support && !supportAccess.valid(u)) return null;
    if (sessionGuard.isRevoked(u, t.sig)) return null;
    return { payload: u, sig: t.sig };
  } catch { return null; }
}
// r8 item 8b: owners whose data the privacy lifecycle restricted (locked/banned or restored-and-unverified: characters
// hidden with the privacyLocked marker). Used only while accessState is 'unknown' (store unreadable, Safe Mode).
// r9 item 1: plus every unverified restored account marked at backupReconcile.begin (db-level, independent of characters).
const restoreMarkedOwner = (key) => { try { return require('./server-reconcile').restoreMarked(db, String(key || '')); } catch { return true; } };
const privacyMarkedOwner = (key) => { try { const k = String(key || ''); return restoreMarkedOwner(k) || (db.members || []).some((m) => m && m.owner === k && m.privacyLocked === true); } catch { return true; } };
const safeAccessState = (key) => { try { return privacy ? privacy.accessState(String(key)) : 'active'; } catch { return 'unknown'; } };
// r10 item 1 (Q5/D14/O6/O9/O11): THE owner-visibility predicate. Every per-owner collection in /api/state, every
// per-owner route (dispatcher guard) and every response scrub decides through this one function (owner-visibility.js).
//   'restricted' = unverified restored data (db restore mark or the store's reconciliation restriction), erased leftovers,
//                  or a privacy-marked owner while the store is unreadable (locked and restored cannot be told apart):
//                  administrators only; non-admin reads 404, non-admin mutations 409.
//   'locked'     = locked/banned (Decision 11/13): officers keep the Hotfix 5 kick view; hidden from everyone else.
//   null         = unrestricted. Errors count as 'restricted' (fail closed).
function ownerRestriction(owner) {
  try {
    if (!privacy) return null;
    const k = String(owner || '');
    if (!k) return null;
    if (restoreMarkedOwner(k)) return 'restricted';
    const st = privacy.accessState(k);
    if (st === 'unknown') return privacyMarkedOwner(k) ? 'restricted' : null;
    if (st === 'erased' || privacy.isRestoreRestricted(k)) return 'restricted';
    if (st === 'locked' || st === 'banned') return 'locked';
    return null;
  } catch { return 'restricted'; }
}
// r10 item 3: every name of a person or character that GuildHub knows (INS-026 detectors for the AI export and SupportAI).
function knownPersonNames() {
  const out = [];
  const push = (...v) => { for (const x of v) if (typeof x === 'string' && x.trim()) out.push(x); };
  for (const u of Object.values(db.users || {})) if (u && typeof u === 'object') push(u.name, u.username, u.globalName, u.displayName, u.nick);
  for (const m of db.members || []) if (m) { push(m.name, m.discord); for (const b of Array.isArray(m.builds) ? m.builds : []) if (b) push(b.name); }
  for (const c of db.guestCoaches || []) if (c) push(c.name, c.username, c.invitedByName);
  for (const p of Object.values(db.profiles || {})) if (p && typeof p === 'object') push(p.discord, p.name, p.nickname);
  for (const a of db.applications || []) if (a) push(a.name, a.username, a.character && a.character.name, a.character && a.character.discord);
  for (const list of ['warnings', 'leaves', 'explanations', 'requests', 'changes', 'loot']) for (const x of db[list] || []) if (x) push(x.name, x.by, x.decidedBy);
  for (const x of db.gearChat || []) if (x) push(x.byName);
  for (const v of db.vods || []) if (v) for (const r of Array.isArray(v.reviews) ? v.reviews : []) if (r) push(r.byName);
  return [...new Set(out)];
}
const ownerVisibility = require('./owner-visibility').createOwnerVisibility({ getDb: () => db, restriction: (k) => ownerRestriction(k) });
// r9 item 3: ONE per-recipient privacy gate for every Discord DM the server sends (PINs, reminders, party pictures,
// application/leave/warning/request/VOD notifications, ...): only accounts whose accessState is 'active' and that carry
// no restore-reconciliation mark. 'unknown' (store unreadable) is not 'active' (fail closed). Exception: the decision
// about a person's OWN re-application may reach a kick/departure-locked applicant (Hotfix 5 readmission path), never a
// banned, erased, restore-restricted or unknown account. Non-snowflake keys (passcode/demo) have no Discord DMs anyway.
const dmRecipientOk = (id, opts = null) => {
  try {
    const k = String(id || '');
    if (!/^\d{15,25}$/.test(k)) return true;
    if (restoreMarkedOwner(k)) return false;
    const st = safeAccessState(k);
    if (st === 'active') return true;
    // r10 item 5 (O10): the exception needs a lock whose EVERY recorded reason is 'kick' or 'departure' (privacy.lockReasons:
    // never 'review', 'unbanned', 'ban' or unknown), and never applies to a banned (ban list), erasing or restore-restricted
    // account. It lets the applicant receive the decision on their OWN application only - it grants no profile access.
    if (st === 'locked' && opts && opts.purpose === 'application' && privacy && typeof privacy.lockReasons === 'function') {
      const rs = privacy.lockReasons(k);
      if (!Array.isArray(rs) || !rs.length || !rs.every((x) => x === 'kick' || x === 'departure')) return false;
      if (privacy.isRestoreRestricted(k) !== false) return false;
      if (typeof privacy.isErasing === 'function' && privacy.isErasing(k)) return false;
      if (safeBanned(k)) return false;                                   // ban list (unreadable = banned, fail closed)
      return true;
    }
    return false;
  } catch { return false; }
};
{ const rawSendDM = discord.sendDM;
  discord.sendDM = (userId, content, file, components, opts) => (dmRecipientOk(userId, opts)
    ? rawSendDM(userId, content, file, components)
    : Promise.resolve({ ok: false, skipped: true, error: 'Recipient is not eligible for messages (privacy state).' })); }
// The request user, decided live (access.js), or null. Never throws.
function readToken(token) {
  const v = verifyToken(token);
  if (!v) return null;
  try {
    const u = access.resolve(v.payload);
    // LIVE defect 2026-12-03 (YouTube consent, reported on 1.47.0): tokens minted before Hotfix 1.46.2.2 carry no `sid` but stay valid for their
    // 30 days, and C03 binds YouTube consent to the session id - so such a sign-in could never grant consent (403).
    // Give it a stable per-token session id instead: a one-way hash of this token's signature (never the signature
    // itself, which together with the public token body is the credential). Consent stays bound to exactly this sign-in;
    // withdrawal, logout and revocation work as before. Tokens with their own sid are unchanged.
    if (u && !v.payload.sid && !u.sid) u.sid = 'legacy.' + crypto.createHash('sha256').update('gh-legacy-session|' + v.sig).digest('base64url').slice(0, 22);
    // Lifecycle v2 (GH-X02): every existing session is checked against the privacy lock/ban/erasure state at commit,
    // independent of whether the follow-up session revocation already ran.
    // r8 item 6: a reconciliation-pending restriction alone never refuses the env-allowlisted emergency administrator
    // (admin.restoreRestrictedOnly: allowlisted AND privacy.isRestoreRestricted - no lock, ban or erasure behind it).
    if (u && u.discord && privacy && !u.support && u.role !== 'alliance' && !privacy.sessionAllowed(u.key, sessionGuard.issuedAt(v.payload)) && !(admin && admin.restoreRestrictedOnly(u.key))) return null;
    // r8 item 8b (Q5 under O1): while the privacy store is unreadable (accessState 'unknown') a lock or a restored-account
    // restriction cannot be read from the store, but its effect is in the data: the lifecycle hid those characters
    // (privacyLocked). Such an owner's session is refused (fail closed), except the env-allowlisted emergency admin.
    if (u && u.discord && privacy && !u.support && u.role !== 'alliance' && privacyMarkedOwner(u.key) && safeAccessState(u.key) === 'unknown' && !(admin && admin.isAllowlisted(String(u.key)))) return null;
    return u;
  } catch { return null; }
}
// r9 item 1 (O4): may a NON-admin session use the app while the emergency override is effective? Only when its
// eligibility can be reliably determined - never faked. A Discord account needs a readable privacy store (it is not
// readable in Safe Mode, so this is false for every Discord account there), accessState 'active' and no restriction
// mark. Passcode/demo keys have no Discord privacy lifecycle (db-decided, K2: never admins). Support and Alliance
// sessions: never. Fails closed.
function overrideSessionDeterminable(u) {
  try {
    if (!u || typeof u !== 'object' || u.support || u.supportGrant || u.readOnly) return false;
    if (u.role === 'alliance' || u.allianceGuildId) return false;
    const key = String(u.key || '');
    if (privacyMarkedOwner(key)) return false;
    if (!/^\d{15,25}$/.test(key)) return !discord.loginEnabled && !u.discord;
    if (!privacyStore || privacyStore.status().ok !== true) return false;
    return safeAccessState(key) === 'active';
  } catch { return false; }
}
// C04: whenever the lifecycle or an officer ends someone's sessions (lock, ban, erasure, kick, departure), their cached
// avatar goes too - before anything else can serve it.
const revokeUserSessions = (key, reason) => { try { avatarCache.purge(String(key)); } catch {} return sessionGuard.revokeUser(key, reason); };
// B04 (hotfix.3): single-use, class-bound guest-coach invitations (guest-invites.js).
const guestInvites = require('./guest-invites').createGuestInvites({ getDb: () => db, ledger: securityLedger, validAfter: sessionGuard.stats().validAfter || 0 });
const inviteFailures = new Map();           // per-IP count of unusable invitation tokens (10 min window)
const inviteAttemptsBlocked = (ip) => { const t = Date.now(), l = (inviteFailures.get(ip) || []).filter((x) => t - x < 10 * 60e3); inviteFailures.set(ip, l); if (inviteFailures.size > 5000) inviteFailures.clear(); return l.length >= 200; };   // a flood guard only: 256-bit tokens cannot be guessed, and a tight per-IP limit behind an untrusted proxy would let one person lock out every invitee
const noteInviteFailure = (ip) => { const l = inviteFailures.get(ip) || []; l.push(Date.now()); inviteFailures.set(ip, l); };
const usedOauthStates = new Map();          // OAuth state -> time first used (states live 10 min in the cookie)
const INVITE_INVALID = 'This invitation link is not valid any more (it may have expired, been used or been revoked). Please ask an officer for a new one.';
// Discord RSVP buttons act for a Discord account without a GuildHub session, so they get the same live decision: a
// kicked player or someone no longer a member (left the Discord server, lost the member role) cannot answer. Accounts
// that never signed in (no record) keep the previous behaviour: their active character decides.
const buttonAccessOk = (clickerId) => { try { const d = access.decide(String(clickerId || '')); return !d || d.role !== 'applicant'; } catch { return false; } };
// INS-030: the stored record can be stale for members who have not signed in for a while (role-refresh only covers the
// last 30 days of sign-ins), which refused real members. Before refusing a non-kicked account that has a record, ask
// Discord once (authoritative 200 / 404-10007 only; errors, 429 and timeouts change nothing and stay refused). Bounded
// by a short timeout so the interaction is still answered inside Discord's 3-second window.
const safeBanned = (key) => { try { return bans.isBanned(key); } catch { return true; } };   // recovery state => treat as banned (fail closed)
async function buttonAccessLive(clickerId) {
  if (safeBanned(String(clickerId || ''))) return false;
  if (privacy && !['active'].includes(privacy.accessState(String(clickerId || '')))) return false;   // locked/erased/unknown: no RSVP
  if (buttonAccessOk(clickerId)) return true;
  try {
    const key = String(clickerId || ''), d = access.decide(key);
    if (!d || d.kicked || (typeof bans !== 'undefined' && safeBanned(key)) || !roleRefresh || typeof roleRefresh.refreshOne !== 'function') return false;
    const configured = Number(process.env.DISCORD_BUTTON_MEMBER_TIMEOUT_MS);
    const r = await roleRefresh.refreshOne(key, { timeoutMs: Math.min(2000, configured > 0 ? configured : 1500) });   // clamped to the interaction budget
    // Recheck at the point of action: a ban, lock, erasure or kick may have landed while the lookup was awaited.
    if (safeBanned(key) || (privacy && privacy.accessState(key) !== 'active') || access.decide(key)?.kicked) return false;
    return r.changed ? buttonAccessOk(clickerId) : false;
  } catch { return false; }
}
// Hotfix 1.46.2.2 (F-F, SA-09..SA-11): full-origin CSRF check against PUBLIC_URL and proxy-aware client IPs that only
// believe forwarding headers from an explicitly trusted proxy (TRUSTED_PROXIES). See request-guard.js.
const requestGuard = require('./request-guard');
const TRUSTED_PROXIES = requestGuard.parseTrusted(process.env.TRUSTED_PROXIES || '');
const CLIENT_IP_HEADER = String(process.env.CLIENT_IP_HEADER || '').trim().toLowerCase();
const sameOrigin = (req, publicUrl) => requestGuard.sameOrigin(req, publicUrl);
// Exactly application/json (parameters such as charset allowed). A browser can send text/plain cross-site without a
// preflight, and the old substring test also accepted "text/plain; x=application/json".
const isJsonRequest = (req) => String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase() === 'application/json';
// Hotfix 1.46.2.1 (GH-01): private gear-thread uploads need the same session and the same rights as
// GET /api/gearthreads/:id - signed in (401 otherwise), not an applicant or Alliance session, and allowed to open the
// build the image belongs to (403 otherwise; 404 when no thread references the file). Mirrors the /api/ checks below.
// Since 1.46.2.2 the user comes from the same live resolver as the API, so kicks, revocations and demotions apply here too.
const PRIVATE_UPLOAD = /^(gearshot|gearthumb|gearfolder)-/;
function privateUploadStatus(req, name) {
  const user = readToken(tokenOf(req));
  if (!user) return 401;
  if (user.role === 'alliance') return 403;                       // Alliance sessions never reach gear threads
  if (user.role === 'applicant') return 403;
  if (user.support || user.supportGrant) return 403;              // r10 item 2 (O9/INS-026): screenshots are identifiable; never for SupportAI
  return typeof featuresCtx.gearMediaAccess === 'function' ? featuresCtx.gearMediaAccess(user, name) : 403;
}
function safeEqual(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

const failures = new Map(); // ip -> [timestamps]
function tooManyFailures(ip) {
  const now = Date.now();
  const list = (failures.get(ip) || []).filter((t) => now - t < 10 * 60e3);
  failures.set(ip, list);
  return list.length >= 10;
}

// ---------- helpers ----------
const isOfficer = (u) => u.role === 'officer';
const ROLE_MAX_STALE_MS = (Number(process.env.ROLE_MAX_STALE_MINUTES) > 0 ? Number(process.env.ROLE_MAX_STALE_MINUTES) : 60) * 60e3;
let roleRefresh = null;                                 // set up further down (role-refresh.js) when the Discord bot can read the guild
const rolesFresh = (key) => {
  if (roleRefresh) return roleRefresh.isFresh(key);
  const last = Date.parse(db.users[key]?.lastLogin || '');            // no refresh running: only as fresh as the last sign-in
  return Number.isFinite(last) && Date.now() - last <= ROLE_MAX_STALE_MS;
};
const access = require('./access').createAccess({ getDb: () => db, discord, isFresh: (key) => rolesFresh(key) });
// LOA fix (1.46.2-hotfix.4): `active` on a character is the ACTIVITY classification ("Inactive" in the roster - set by
// the player or an officer for a break, a leave of absence, or someone who left). Attendance, reminders and events use
// it; a player's own content must not. The character that stands for a player's VODs, Gear Thread and coaching class
// is their active one or else - while the live resolver still counts them as a guild member (not kicked, not gone) -
// their approved, non-mercenary character. Removed players (kicked, or no longer a member) and mercenaries never
// qualify - whatever their Active checkbox says.
function isCurrentGuildMember(owner) {
  if (!discord.loginEnabled) return true;                 // passcode/demo mode has no removal other than deleting the character
  const d = access.decide(String(owner || ''));
  return !!d && !d.kicked && d.role !== 'applicant';
}
function contentCharacterOf(owner) {
  if (!isCurrentGuildMember(owner)) return null;        // kicked or departed: no character carries content any more, Active or not
  const chars = db.members.filter((m) => m.owner === owner && !m.securityQuarantined && !m.mercenary && !m.pendingApproval);
  return chars.find((m) => m.active) || chars[0] || null;
}
const isContentCharacter = (m) => !!m && contentCharacterOf(m.owner) === m;
// Keeps the stored display fields (role/applicant/coach in db.users, used for rosters and officer notifications)
// in line with the live decision. Authorization itself never reads them.
function syncStoredRole(key) {
  const rec = db.users[key], d = access.decide(key);
  if (!rec || !d) return false;
  const changed = rec.role !== d.role || !!rec.coach !== !!d.coach || !!rec.applicant !== (d.role === 'applicant');
  if (changed) { rec.role = d.role; rec.coach = d.coach; rec.applicant = d.role === 'applicant'; }
  return changed;
}
const alliancePolicy=require('./alliance-policy')({getDb:()=>db,discord,isOfficerKey:(key)=>access.isOfficerKey(key)});   // hotfix 1.46.2.2: live officer status, never the session's
// Hotfix 1.46.2.2 (F-A2, SA-02): Discord roles of everyone who signed in within the last 30 days are re-read about
// every 10 minutes by the bot. Losing officer status this way ends all of that person's sessions (D-2). Discord
// errors never change stored roles; role-derived privileges lapse after ROLE_MAX_STALE_MINUTES without a successful
// check (see access.js) and come back with the next success.
if (discord.loginEnabled && discord.botEnabled && discord.cfg.guildId) {
  const officerRoleSet = () => new Set([...(discord.cfg.officerRoleIds || []), ...((db.settings && db.settings.officerRoleIds) || []).map(String)]);
  roleRefresh = require('./role-refresh').createRoleRefresh({
    discord, getDb: () => db, save, maxStaleMs: ROLE_MAX_STALE_MS,
    intervalMs: Math.max(250, Number(process.env.ROLE_REFRESH_INTERVAL_MS || 600000)),
    // r8 item 4 (D19): the periodic sweep is a personal-data job and pauses in Safe Mode (unless the override is
    // effective). refreshOne - the bounded live check used by admin-auth and the RSVP buttons - is not gated.
    allowed: () => { try { return !!maintenance && maintenance.allows('personal-data-job') === true; } catch { return false; } },
    onChange: (key, before, after) => {
      const wasOfficer = !db.users[key]?.kicked && (access.officerById(key) || (before.discordRoles || []).some((r) => officerRoleSet().has(String(r))));
      const changed = syncStoredRole(key);
      const isOfficerNow = access.isOfficerKey(key);
      if (wasOfficer && !isOfficerNow) revokeUserSessions(key, 'officer role removed in Discord');
      if (wasOfficer !== isOfficerNow) for (const h of hooks.authorizationChanged) { try { h({ key, wasOfficer, isOfficer: isOfficerNow, authoritative: true, at: Date.now() }); } catch {} }
      if (changed) save();
      if (privacy) privacy.observeMembership(key, before, after);   // A1: only an authoritative 10007 transition queues a departure
    },
  });
  roleRefresh.start();
  // First pass shortly after start-up, so role-based officers are not suspended for a whole interval after a restart.
  const first = setTimeout(() => roleRefresh.tick(), Math.min(5000, Number(process.env.ROLE_REFRESH_INTERVAL_MS || 600000)));
  if (first.unref) first.unref();
}
alliancePolicy.diagnose().then((d) => { if (d.reason !== 'not_configured') console.log(`Alliance partner check: ${d.reason}${d.reason === 'bot_no_access' ? ' - the bot cannot read members of the Alliance Discord server, so every Alliance partner request is refused (fail-closed). Add the bot to that server.' : ''}`); }).catch(() => {});
const isCoach = (u) => !!u.coach || isOfficer(u);   // officers can do anything a coach can
const LEADERSHIP = config.leadershipRanks || ['Guild Master', 'Officer'];
const DUTY_STATUSES = ['todo', 'doing', 'done'];
const LOOT_TYPES = config.lootTypes || ['Skillcore', 'Item', 'Shard'];
const LOOT_DEFAULT_TYPE = config.lootDefaultType || (LOOT_TYPES.includes('Item') ? 'Item' : LOOT_TYPES[0]);
const DEFAULT_RANK = config.ranks.includes(config.defaultRank) ? config.defaultRank : config.ranks[config.ranks.length - 1];   // the rank a new character gets until an officer changes it
const LOOT_REASONS = config.lootReasons || [];     // how it was decided: loot council, attendance win, donation, buyout...
const LOOT_PURPOSES = config.lootPurposes || [];   // what it is for: PvE, PvP, an alt build...
const clean = (v, max = 200) => String(v ?? '').trim().slice(0, max);
const num = (v, d = 0) => (Number.isFinite(Number(v)) ? Number(v) : d);

class HttpError extends Error {
  constructor(status, msg) { super(msg); this.status = status; }
}
const need = (cond, status, msg) => { if (!cond) throw new HttpError(status, msg); };
const findMember = (id) => db.members.find((m) => m.id === Number(id));
const findEvent = (id) => db.events.find((e) => e.id === Number(id));
const hooks = { memberDeleted: [], skipReminder: [], identityErased: [], authorizationChanged: [] };   // features register cleanup here (identityErased: privacy lifecycle, ARCHITECTURE-FREEZE 4.2)
const tickHooks = [];                               // and periodic jobs here
const canEditMember = (u, m) => isOfficer(u) || (!m.securityQuarantined && m.owner === u.key);   // owner = Discord user id (or the display name in demo mode)

// r10 item 1: a whole-array parties save comes from a client that cannot see restricted restored characters (every roster
// hides them), so it must not silently remove them: each one is put back into the party it was in (same name, else same
// position, else its old party is kept), with its build choice and, if that party has no leader now, its leader role.
function keepRestrictedInParties(oldParties, next) {
  try {
    const restricted = (id) => { const m = findMember(id); return !!m && ownerRestriction(m.owner) === 'restricted'; };
    const placed = new Set(next.flatMap((p) => p.members));
    (Array.isArray(oldParties) ? oldParties : []).forEach((op, i) => {
      const keep = (op && Array.isArray(op.members) ? op.members : []).filter((id) => restricted(id) && !placed.has(id));
      if (!keep.length) return;
      let target = next.find((p) => p.name === op.name) || next[i];
      if (!target) { target = { ...op, members: [], builds: {}, leader: null }; next.push(target); }
      target.members = [...target.members, ...keep];
      target.builds = { ...(target.builds || {}) };
      for (const id of keep) { placed.add(id); if (op.builds && op.builds[id] !== undefined) target.builds[id] = op.builds[id]; }
      if ((target.leader === null || target.leader === undefined) && keep.includes(op.leader)) target.leader = op.leader;
    });
    return next;
  } catch { return next; }
}
// Parties are stored as [{ name, members: [memberId] }]. Older data stored bare id arrays; convert on load.
const dropFromParty = (p, id) => { const builds = { ...(p.builds || {}) }; delete builds[id]; return { ...p, members: p.members.filter((x) => x !== id), leader: p.leader === id ? null : p.leader, builds }; };
function normParties(arr, source = db) {
  const findMember = id => source.members.find(m => m.id === Number(id));
  if (!Array.isArray(arr)) return [];
  const seen = new Set(),voiceKeys=new Set();
  return arr.slice(0, 20).map((p, i) => {
    const list = Array.isArray(p) ? p : p && Array.isArray(p.members) ? p.members : [];
    let members = [];
    for (const raw of list) {
      const id = Number(raw);
      if (findMember(id) && !seen.has(id)) { seen.add(id); members.push(id); }
    }
    // Every party is kept auto-sorted on every save - tanks first, then healers, then DPS (config.roles order),
    // each group alphabetical by character name - so there's nothing an officer has to do by hand after
    // dragging someone in, loading a preset, or anything else that changes a party's line-up.
    members = members.slice().sort((a, b) => {
      const ma = findMember(a), mb = findMember(b);
      const ra = ma ? config.roles.indexOf(ma.role) : config.roles.length, rb = mb ? config.roles.indexOf(mb.role) : config.roles.length;
      return (ra - rb) || (ma ? ma.name : '').localeCompare(mb ? mb.name : '');
    });
    const name = (!Array.isArray(p) && p && clean(p.name, 40)) || `Party ${i + 1}`;
    const leader = !Array.isArray(p) && p && members.includes(Number(p.leader)) ? Number(p.leader) : null;
    // builds: { memberId: buildId } only for players who use one of their extra builds in this party (everybody else plays their main)
    const builds = {};
    if (!Array.isArray(p) && p && p.builds && typeof p.builds === 'object') {
      for (const id of members) {
        const k = String(p.builds[id] ?? 'main'), m = findMember(id);
        if (k !== 'main' && m && (m.builds || []).some((b) => String(b.id) === k)) builds[id] = k;
      }
    }
    // placeholder / placeholderOverride: whether this party is a real line-up yet. Left alone
    // (placeholderOverride: false), a party counts as a placeholder automatically only once it has ZERO
    // members - see partyIsPlaceholder() below. A party with even one real person in it is never silently
    // treated as empty: that person could be in voice, on time, unmuted, and still get skipped from Shotcaller
    // entirely (no channel created, so never checked for voice attendance) under an older, broader "3 or fewer
    // members" version of this rule - fixed because a small-but-real party (often exactly the kind with nobody
    // bothered to assign as leader) was being silently excluded from tracking with nothing on screen to explain
    // why. placeholderOverride: true means an officer explicitly toggled it (party menu > "Mark/Unmark as
    // placeholder"), and placeholder then says which way, overriding the automatic rule either direction -
    // including forcing an empty party to still count as a real one, or a populated party to be skipped on
    // purpose. Used by the "post to Discord + start Shotcaller" leader check (server-community.js) and by
    // Shotcaller itself to decide which parties get skipped entirely (no voice channel, not counted toward its
    // 12-party cap) - see server-community.js's post-parties route and public/shotcaller.js's Start dialog.
    const placeholder = !Array.isArray(p) && !!(p && p.placeholder);
    // Back-compat: data saved before placeholderOverride existed only ever stored a bare `placeholder`
    // boolean, and the only way it could be `true` was an officer's explicit "Mark as placeholder" click (the
    // default was always false) - so treat that old `true` as an override too, or it would silently stop being
    // a placeholder the moment this ran (falling through to the automatic ≤3-member rule instead) and get
    // counted into a Shotcaller session again, shifting every party name after it by one. An old `false` was
    // always just the untouched default and already behaved exactly like the automatic rule, so it implies no
    // override. A request that explicitly sends placeholderOverride (true or false) - from the current party
    // menu toggle, or anything else written after this version - is honored as-is instead of reinterpreted.
    const placeholderOverride = !Array.isArray(p) && p && p.placeholderOverride !== undefined ? !!p.placeholderOverride : placeholder;
    let voiceKey=typeof p?.voiceKey==='string' && /^[a-f0-9-]{36}$/i.test(p.voiceKey) && !voiceKeys.has(p.voiceKey)?p.voiceKey:crypto.randomUUID();voiceKeys.add(voiceKey);
    return { name, members, leader, builds, placeholder, placeholderOverride,voiceKey };
  });
}
// Single source of truth for "is this party a placeholder right now" - mirrored in public/app.js's copy of the
// same function (keep both in sync; each is commented to point at the other).
function partyIsPlaceholder(p) { return p.placeholderOverride ? p.placeholder : p.members.length === 0; }
const normalizeBackupParties = normParties;
// O18 (owner decision 2026-11-30): free-text kick reasons are no longer kept anywhere. Pre-O18 data held them in
// users{K}.kickReason and in the `player.kick` audit description ("<officer> kicked <name> (<reason>). They can ...").
// This removes both: the field is deleted; an affected audit description is rebuilt from the entry's own (already
// minimized/anonymized) byName/targetName fields with the fixed reason-free text. Reason-free rows and every other action
// stay byte-identical. Idempotent (a second pass finds nothing). Returns counts only - never names or text.
const KICK_AUDIT_SUFFIX = '. They can no longer sign in normally and will be sent to re-apply.';
function scrubKickReasons(target) {
  let users = 0, auditEntries = 0;
  for (const u of Object.values(target && target.users && typeof target.users === 'object' ? target.users : {})) {
    if (u && typeof u === 'object' && Object.hasOwn(u, 'kickReason')) { delete u.kickReason; users++; }
  }
  for (const e of Array.isArray(target && target.auditLog) ? target.auditLog : []) {
    if (!e || typeof e !== 'object' || e.action !== 'player.kick' || typeof e.description !== 'string') continue;
    const d = e.description;
    if (d.endsWith(KICK_AUDIT_SUFFIX) && !d.slice(0, -KICK_AUDIT_SUFFIX.length).endsWith(')')) continue;   // no reason part
    const by = typeof e.byName === 'string' && e.byName ? e.byName : 'Someone';
    const who = typeof e.targetName === 'string' && e.targetName ? e.targetName : 'a player';
    const next = `${by} kicked ${who}${KICK_AUDIT_SUFFIX}`;
    if (next !== d) { e.description = next; auditEntries++; }
  }
  return { users, auditEntries };
}
// Brings data written by older versions up to date. Runs on start and after a backup is restored.
function migrate(target = db) {
  const db = target;
  const newId = () => db.nextId++;
  const normParties = arr => normalizeBackupParties(arr, db);
  db.duties = db.duties || [];
  db.presets = db.presets || [];
  db.loot = db.loot || [];
  db.users = db.users || {};
  db.presetRules = db.presetRules || [];
  for (const k of ['series', 'changes', 'requests', 'tags', 'notices', 'leaves', 'warnings', 'explanations', 'applications', 'auditLog', 'coachLinks', 'vods', 'vodScreenshots', 'vodMarkers', 'guestCoaches', 'gearChat', 'gearScreens', 'gearFolder', 'guestCoachInvites']) db[k] = db[k] || [];
  // B04 (hotfix.3): guest coaches from the old public self-enrolment link keep their access (owner decision) and are
  // marked so officers can review them in Admin. Idempotent; nothing else about the record changes.
  for (const g of db.guestCoaches) if (g && typeof g === 'object' && !g.via) g.via = 'legacy';
  for (const k of ['profiles', 'playerTags', 'prefs', 'noticeAcks', 'gearSkills', 'gearLinks', 'gearPotentials']) db[k] = db[k] || {};
  // Gear Threads' screenshot topics: officer-managed from here on (Admin > Gear Threads), but seeded once
  // with these four so a freshly-installed guild starts with something sensible already in place.
  if (!db.gearSectionTypes) db.gearSectionTypes = ['Gear', 'Damage & Defense', 'Main Stats', 'CC Stats'].map((label) => ({ id: newId(), label }));
  db.partyBuilderNote = typeof db.partyBuilderNote === 'string' ? db.partyBuilderNote : '';
  // { pct, events, days, fromDate } per player - a linearly-decaying starting baseline, not a flat number
  // (see /api/admin/attendance-starting). An older save from before this had just a plain number per player;
  // there is no sound way to guess the events/days/fromDate it never had, so those entries are dropped here
  // rather than carried over as something misleading.
  db.attendanceStarting = (db.attendanceStarting && typeof db.attendanceStarting === 'object') ? db.attendanceStarting : {};
  for (const [k, v] of Object.entries(db.attendanceStarting)) if (typeof v !== 'object' || v === null) delete db.attendanceStarting[k];
  db.infoBoard = db.infoBoard && Array.isArray(db.infoBoard.categories) ? db.infoBoard : { categories: [] };
  db.infoBoard.title = db.infoBoard.title || 'Info';
  db.settings.compliance = { ...SETTING_DEFAULTS.compliance, ...(db.settings.compliance || {}) };
  db.settings.applications = { ...SETTING_DEFAULTS.applications, ...(db.settings.applications || {}) };
  db.settings.partyPost = { ...SETTING_DEFAULTS.partyPost, ...(db.settings.partyPost || {}) };
  db.settings.dailySchedulePost = { ...SETTING_DEFAULTS.dailySchedulePost, ...(db.settings.dailySchedulePost || {}) };
  db.settings.mercenaries = { ...SETTING_DEFAULTS.mercenaries, ...(db.settings.mercenaries || {}) };
  db.settings.shotcaller = { ...SETTING_DEFAULTS.shotcaller, ...(db.settings.shotcaller || {}) };
  db.settings = { ...SETTING_DEFAULTS, ...(db.settings || {}) };
  db.settings.approvals = { ...SETTING_DEFAULTS.approvals, ...(db.settings.approvals || {}) };
  db.settings.branding = { ...SETTING_DEFAULTS.branding, ...(db.settings.branding || {}) };
  db.settings.quotes = { ...SETTING_DEFAULTS.quotes, ...(db.settings.quotes || {}) };
  for (const m of db.members) {
    if (typeof m.questlog === 'string') { m.questlogs = m.questlog ? [{ label: 'Questlog', url: m.questlog }] : []; delete m.questlog; }   // one link became a list
    m.questlogs = m.questlogs || [];
    m.builds = m.builds || [];
    m.mode = m.mode || config.buildModes?.[0] || 'PvE';
  }
  for (const se of db.series) {
    se.skipped = se.skipped || [];
    // Series from before per-event timing overrides existed: its template never got these two fields, so
    // every event materialize() generates from it keeps copying that same "undefined" forward (see the note
    // in applyTemplate below) - undefined * 60000 is NaN, and `new Date(NaN).toISOString()` throws, crashing
    // the moment anyone reads that event. Fixing this only in applyTemplate is not enough: it can only copy
    // whatever is already on the series, so the series record itself has to be backfilled too, same as every
    // existing event already is a few lines down.
    if (se.pinOffsetMinutes === undefined) se.pinOffsetMinutes = db.settings.pinOffsetMinutes;
    if (se.voiceTrackStartOffsetMinutes === undefined) se.voiceTrackStartOffsetMinutes = db.settings.voiceTrackStartOffsetMinutes;
  }
  for (const l of db.loot) if (!l.type) l.type = LOOT_DEFAULT_TYPE;
  for (const p of db.presets) p.parties = normParties(p.parties);
  db.presetRules = db.presetRules.filter((r) => db.presets.some((p) => p.id === r.presetId));
  for (const v of db.vods) if (!Array.isArray(v.reviews)) v.reviews = [];
  for (const ev of db.events) {
    ev.parties = normParties(ev.parties);
    ev.rsvps = ev.rsvps || {};
    for (const [id, st] of Object.entries(ev.rsvps)) if (st !== 'yes' && st !== 'no') delete ev.rsvps[id];   // "maybe" no longer exists
    if (ev.pinWindowMinutes === undefined) {
      // Event from before PINs existed: never send a PIN for one that has already started.
      ev.pinSkip = Date.parse(ev.start) < Date.now();
      ev.pinWindowMinutes = db.settings.pinWindowDefault;
      ev.signupCloseMinutes = db.settings.signupCloseDefault;
      ev.reminders = true;
    }
    ev.pin = ev.pin || null;
    ev.pinEntries = ev.pinEntries || {};
    ev.remindersSent = ev.remindersSent || {};
    ev.reminderLog = ev.reminderLog || [];
    // Event from before the PIN could be switched off for a non-mandatory event on its own: it follows whatever
    // Mandatory already was, same as the default for a brand new event does.
    if (ev.pinEnabled === undefined) ev.pinEnabled = !!ev.mandatory;
    // Event from before attendanceTracked existed: reproduce exactly what rolled()'s old attended.length>0
    // heuristic would have said, so nothing flips state just from upgrading - a zero-attendee hand roll call
    // from before this field existed genuinely can't be told apart from "never tracked" after the fact, but
    // every event that already had ANY signal (a real attendee, a hand correction, a PIN entry, or a voice
    // track ever having run) keeps reading as tracked, same as it always has.
    if (ev.attendanceTracked === undefined) {
      ev.attendanceTracked = !!(ev.autoAttended || (ev.attended && ev.attended.length) || (ev.pinEntries && Object.keys(ev.pinEntries).length) || ev.voiceTracking);
    }
    // Event from before per-event timing overrides existed: inherit the guild default at migration time,
    // same as pinWindowMinutes/signupCloseMinutes already do a few lines up.
    if (ev.pinOffsetMinutes === undefined) ev.pinOffsetMinutes = db.settings.pinOffsetMinutes;
    if (ev.voiceTrackStartOffsetMinutes === undefined) ev.voiceTrackStartOffsetMinutes = db.settings.voiceTrackStartOffsetMinutes;
    // Event from before the leave-of-absence override existed: nobody has overridden anything yet.
    if (!Array.isArray(ev.loaOverride)) ev.loaOverride = [];
  }
  // O18: remove stored free-text kick reasons (startup and every restore/import). Audited by count only.
  const kr = scrubKickReasons(db);
  if (kr.users || kr.auditEntries) {
    db.auditLog.push({ id: newId(), at: new Date().toISOString(), byKey: '', byName: 'System', action: 'privacy.kick-reason-scrub', targetType: 'system', targetId: 'kickReason', targetName: 'Kick reasons',
      description: `Removed stored free-text kick reasons (owner decision O18): ${kr.users} account record(s), ${kr.auditEntries} audit entr${kr.auditEntries === 1 ? 'y' : 'ies'}.`, before: null, after: { users: kr.users, auditEntries: kr.auditEntries } });
  }
  return kr;
}
// O18: a startup scrub leaves db.json before anything is served (same pattern as the privacy startup scrub).
{ const kr = migrate(); if (kr.users || kr.auditEntries) { dirty = true; saveSync(); console.log(`[privacy] O18: removed ${kr.users + kr.auditEntries} stored free-text kick reason(s).`); } }

// Only plain http(s) links are kept, so a pasted "javascript:" link can never end up clickable.
function cleanUrl(v) {
  const u = clean(v, 300);
  if (!u) return '';
  need(/^https?:\/\/[^\s<>"']+$/i.test(u), 400, 'Links must start with http:// or https://');
  return u;
}
function cleanLinks(list) {
  const arr = Array.isArray(list) ? list : [];
  need(arr.length <= 6, 400, 'You can add up to 6 Questlog links.');
  return arr.map((l) => ({ label: clean(l && l.label, 30), url: cleanUrl(l && l.url) })).filter((l) => l.url);
}

// With Discord sign-in an owner must be somebody who has signed in; in demo mode any name is fine.
function pickOwner(v) {
  const o = clean(v, 40);
  need(!discord.loginEnabled || db.users[o], 400, 'Pick a player who has signed in with Discord.');
  return o;
}

function pickMember(b, existing) {
  const m = existing || {};
  const roles = config.roles, weapons = config.weapons, ranks = config.ranks;
  const out = {
    name: clean(b.name, 40),
    role: roles.includes(b.role) ? b.role : roles[0],
    primaryWeapon: weapons.includes(b.primaryWeapon) ? b.primaryWeapon : '',
    secondaryWeapon: weapons.includes(b.secondaryWeapon) ? b.secondaryWeapon : '',
    gearScore: Math.max(0, Math.min(99999, Math.round(num(b.gearScore)))),
    level: Math.max(0, Math.min(99, Math.round(num(b.level)))),
    specialization: clean(b.specialization, 40),
    questlogs: b.questlogs !== undefined ? cleanLinks(b.questlogs) : b.questlog !== undefined ? cleanLinks([{ label: 'Questlog', url: b.questlog }]) : (m.questlogs || []),
    mode: (config.buildModes || ['PvE']).includes(b.mode) ? b.mode : (m.mode || config.buildModes?.[0] || 'PvE'),
    discord: clean(b.discord, 40),
    timezone: clean(b.timezone, 40),
    notes: clean(b.notes, 500),
    active: b.active !== false,
  };
  need(out.name.length >= 2, 400, 'Character name is required (2+ characters).');
  // Only officers may change ranks.
  out.rank = m.rank || DEFAULT_RANK;
  return out;
}

function syncAttendancePoints(ev) {
  // Keep ledger entries for this event in step with the attendance list. This runs once per player every time
  // a PIN entry (or a manual attendance edit) adds them to ev.attended, so with dozens of players typing the
  // PIN in within the same minute or two, it can run dozens of times in a short burst - and db.points only ever
  // grows over a guild's lifetime (every event, every attendee, forever), so a full O(points.length) rescan for
  // EACH attended member here (the old `.some()` below) turned into O(attended x points) synchronous work per
  // burst once that ledger got into the thousands - enough to visibly stall the single-threaded server for
  // everyone, not just the player who triggered it. One pass over db.points now covers both the cleanup and
  // building the "who already has one" lookup, so this is O(points + attended) instead.
  const attended = new Set(ev.attended || []);
  const existing = new Set();                   // memberIds that already have a point entry for this event
  db.points = db.points.filter((p) => {
    if (p.eventId !== ev.id) return true;
    if (!attended.has(p.memberId) || ev.points<=0 || existing.has(p.memberId)) return false;
    if(db.settings.pointsEnabled){p.delta=ev.points;p.reason=`Attended: ${ev.title}`;}
    existing.add(p.memberId);
    return true;
  });
  if (ev.points > 0 && db.settings.pointsEnabled) {
    for (const memberId of attended) {
      if (!existing.has(memberId)) {
        db.points.push({
          id: newId(), memberId, delta: ev.points,
          reason: `Attended: ${ev.title}`, eventId: ev.id, at: new Date().toISOString(), by: 'system',
        });
      }
    }
  }
}

// The single place every attendance write goes through - roster-save, a PIN entry, a voice-tracking sighting,
// tick()'s no-PIN auto-attend fallback, and the Attendance page's owner-level correction all used to mutate
// ev.attended directly, each with its own slightly different bookkeeping (some set autoAttended, some didn't;
// only one of them ever re-checked whether an existing warning was still justified afterward). This is that
// bookkeeping, done once, the same way, for every one of them:
//   - mode: 'replace' (roster-save, the Attendance-page correction) fully replaces ev.attended and marks the
//     event as hand-corrected (autoAttended=true), so tick()'s automatic fallback never touches it again.
//   - mode: 'add' (a PIN entry, a voice sighting, the fallback itself) only ever grows the list, exactly as
//     each of those always did on their own - autoAttended is left alone.
//   - ev.attendanceTracked is always set true, even if the resulting list is empty - a deliberate, hand-taken
//     "nobody came" roll call is still "tracked," which attended.length>0 alone could never represent (see
//     rolled() client-side, which used to have no other way to tell the two apart).
//   - the one-shot "before this event was EVER tracked" snapshot (attendanceUndo, used by "Undo all saved
//     attendance" and voice tracking's "Track again") is taken here too, by whichever writer gets here FIRST
//     in a tracking pass - not just roster-save any more - so both of those restore actions always have
//     something real to go back to, no matter which source (voice, PIN, or a hand-typed roll call) started
//     this pass. savedAt/savedBy keep refreshing on every call after that, same as before.
//   - every owner whose attendance actually changed this call gets reevaluateWarnings() - a correction from
//     ANY source can now withdraw a no-longer-justified automatic warning, not just the Attendance page's own
//     dedicated correction route.
// Deliberately does not call audit.log or save() itself: the audit message text differs meaningfully per
// source, and PIN/voice already batch several members' state into one save() at the end of a loop rather
// than one per member - keeping those at the call site keeps this function a pure, easily-testable mutation
// of ev with no side effects beyond that.
function setAttended(ev, characterIds, { mode, by, skipReevaluate = false }) {
  if(mode==='replace')shotcallerApi.cancelVoiceTracking(ev);
  const next = [...new Set(characterIds)];
  const before = ev.attended || [];
  const changed = before.length !== next.length || !before.every((id) => next.includes(id)) || !next.every((id) => before.includes(id));
  if (!ev.attendanceUndo) {
    ev.attendanceUndo = { attended: [...before], autoAttended: ev.autoAttended, attendanceTracked: ev.attendanceTracked, savedAt: new Date().toISOString(), savedBy: by };
  } else {
    ev.attendanceUndo.savedAt = new Date().toISOString();
    ev.attendanceUndo.savedBy = by;
  }
  ev.attended = next;
  ev.attendanceTracked = true;
  if (mode === 'replace') ev.autoAttended = true;
  // A roster-save (mode 'replace') is a deliberate, infrequent, human action - always re-sync its points, even
  // when the id list happens to come out the same as before, because points can also depend on settings that
  // changed in between two saves (pointsEnabled toggled off and back on with the same roster resubmitted, say)
  // which the "did the attended set change" check below has no way to see. The additive writers (PIN, the voice
  // poller's own 10s tick, the no-PIN fallback) are the ones this guard exists for - they call setAttended far
  // more often, usually with nothing new to report, and syncing/reevaluating on every single poll regardless
  // is the performance risk flagged for pin-load/mega-stress.
  if (changed || mode === 'replace') {
    syncAttendancePoints(ev);
    // skipReevaluate: for a caller that needs the withdrawn-warnings LIST (not just a reevaluation side effect) -
    // e.g. attendance-status in server-features.js also changes rsvps, which reevaluateWarnings cares about just
    // as much as attended does, so that route calls reevaluateWarnings itself, once, after everything (rsvp AND
    // attended) has been mutated, and reports what it returns. Calling it a second time here would find nothing
    // left to withdraw (reevaluateWarnings is idempotent) and silently zero out that route's own return value.
    if (!skipReevaluate) {
      const changedIds = [...before.filter((id) => !next.includes(id)), ...next.filter((id) => !before.includes(id))];
      const owners = new Set();
      for (const id of changedIds) { const m = findMember(id); if (m) owners.add(m.owner); }
      if (mode === 'replace') for (const id of next) { const m = findMember(id); if (m) owners.add(m.owner); }   // a same-roster resave can still need reevaluating, same reasoning as the points re-sync above
      for (const owner of owners) { try { featuresCtx.reevaluateWarnings && featuresCtx.reevaluateWarnings(owner); } catch { /* a warnings glitch must never block an attendance save */ } }
    }
  }
  return changed;
}

// ---------- routes ----------
const routes = [];
// admin: true = GuildHub administrators only (admin-auth.js, K2 Option C), decided by admin.needAdmin alone - independent
// of the officer/member role (an officer is not an admin; an admin needs no officer role for these routes).
// officerOrAdmin: true = officers (normal rules) OR GuildHub administrators (admin.needAdmin) - P2 (2026-11-26, r8 item 11).
const route = (method, pattern, handler, { auth = true, officer = false, applicant = false, alliance=false, allianceAdmin=false, admin: adminOnly = false, officerOrAdmin = false } = {}) => {
  const keys = [];
  const re = new RegExp('^' + pattern.replace(/:(\w+)/g, (_, k) => (keys.push(k), '([^/]+)')) + '$');
  routes.push({ method, pattern, re, keys, handler, auth: auth || adminOnly || officerOrAdmin, officer, applicant,alliance,allianceAdmin, admin: adminOnly, officerOrAdmin });
};

// ---------- audit log: records who changed what, across this file and the feature modules ----------
// r9 item 8 (O6): which audit entries reference an unverified restored (restricted) account. Accounts: the db-level
// restore marks (reliable without the store) plus the store's restricted items while it is readable. An entry is
// restricted when its actor or target key is such an account, its target is one of their characters, or any of their
// keys, account/user names or character names appears in its names, description or before/after values.
// r10 item 4 (O11: a text match is not enough): while ANY reconciliation is pending or any restore mark / restricted
// restored account exists, every audit entry that came with restored data is withheld from non-admins - tagged at
// backupReconcile.begin (`restored`), or older than the start of the pending reconciliation (`pending.since`), or with an
// unreadable time. Only entries written after the restore that do not reference a restricted account stay visible.
// When the start time cannot be established while something is pending, every entry is withheld (fail closed).
function restrictedAuditPredicate() {
  const keys = new Set();
  const m = db.restoreReconcile;
  if (m !== undefined && m !== null) { if (!m || typeof m !== 'object' || !m.keys || typeof m.keys !== 'object') return () => true; for (const k of Object.keys(m.keys)) keys.add(k); }
  let storePending = false;
  if (privacy && privacyStore && privacyStore.status().ok === true) {
    try { storePending = !!backupReconcile && backupReconcile.pending() === true; } catch { storePending = true; }
    const cand = new Set([...Object.keys(db.users || {}), ...(db.members || []).map((x) => x && String(x.owner || ''))]);
    for (const k of cand) { if (/^\d{15,25}$/.test(k)) { let r = true; try { r = privacy.isRestoreRestricted(k) === true; } catch { r = true; } if (r) keys.add(k); } }
  }
  let marked = false; try { marked = require('./server-reconcile').restorePendingMarked(db); } catch { marked = true; }
  const restoreActive = marked || storePending || keys.size > 0;
  if (!restoreActive) return null;
  const since = m && m.pending && Number.isFinite(Number(m.pending.since)) ? Number(m.pending.since) : null;
  if (since === null) return () => true;                                  // pending, but its start is unknown: withhold everything
  const restoredEntry = (e) => { if (e.restored !== undefined && e.restored !== null && e.restored !== false) return true; const t = Date.parse(e.at); return !Number.isFinite(t) || t < since; };
  if (!keys.size) return (e) => !e || typeof e !== 'object' || restoredEntry(e);
  const charIds = new Set(), needles = new Set([...keys]);
  for (const k of keys) {
    const u = Object.prototype.hasOwnProperty.call(db.users, k) ? db.users[k] : null;
    for (const n of [u && u.name, u && u.username]) if (typeof n === 'string' && n.trim().length >= 2) needles.add(n.trim().toLowerCase());
  }
  for (const c of db.members || []) if (c && keys.has(String(c.owner))) { charIds.add(Number(c.id)); if (typeof c.name === 'string' && c.name.trim().length >= 2) needles.add(c.name.trim().toLowerCase()); }
  const foldText = require('./ai-detector').fold;
  const folded = new Set([...needles].filter((n) => !/^\d+$/.test(n)).map((n) => foldText(n)).filter((n) => n.length >= 3));
  return (e) => {
    if (!e || typeof e !== 'object') return true;
    if (restoredEntry(e)) return true;
    if (keys.has(String(e.byKey || '')) || keys.has(String(e.targetId || ''))) return true;
    if (['member', 'character'].includes(e.targetType) && charIds.has(Number(e.targetId))) return true;
    const hay = [e.byName, e.targetName, e.targetId, e.description, e.before ? JSON.stringify(e.before) : '', e.after ? JSON.stringify(e.after) : ''].join('\n').toLowerCase();
    for (const n of needles) if (hay.includes(n)) return true;
    // r10 item 4: also folded (NFKC, zero-width removed, confusables/leet mapped, separators stripped), as in the AI detector
    const fh = foldText(hay);
    for (const n of folded) if (fh.includes(n)) return true;
    return false;
  };
}
const audit = require('./server-audit')({ securityLedger, route, need, clean, newId, save, isOfficer, get db() { return db; },
  restrictedAudit: () => restrictedAuditPredicate(), isAdmin: async (user) => (await admin.check(user, { live: inSafeMode() })).admin === true });
// A2: Ban Ledger routes + enforcement helper. requestErasure is attached by the privacy lifecycle (A1) at integration.
// Lifecycle v2: read-only Ban Ledger (Discord is the only ban interface, K1/D13); GET is administrators only.
// K2 Option C (admin-auth.js): Discord admin role (live-verified) or the env-only emergency allowlist. Officers are never
// admins automatically. Works in Safe Mode without the privacy store (accessState 'unknown' decides nothing there).
admin = require('./admin-auth').createAdminAuth({ env: process.env, discord, roleRefresh: () => roleRefresh, access, getDb: () => db, now: Date.now,
  privacy: () => privacy, isBanned: (key) => bans.isBanned(key), HttpError });
const inSafeMode = () => { try { return !!(privacy && privacy.safeMode()); } catch { return true; } };
// O1 (r8 item 8b): the override is active AND effective (Safe Mode in readable recovery). Fails closed.
const overrideOpen = () => { try { return !!maintenance && maintenance.state().overrideEffective === true; } catch { return false; } };
const banCtx = { route, need, store: privacyStore, needAdmin: (user, o) => admin.needAdmin(user, o), syncStatus: () => (membershipReconcile ? membershipReconcile.stats() : null) };
const bans = require('./server-bans')(banCtx);

route('GET','/api/admin/support-access',({user})=>{need(!user.support,403,'A regular administrator must manage support access.');return supportAccess.status();},{officer:true});
// P3 (2026-11-26, r8 item 11): SupportAI access generation and revocation are ADMINISTRATOR-only (admin.needAdmin); the
// status view above stays an officer route.
route('POST','/api/admin/support-access/generate',async({user})=>{
 need(!user.support,403,'A regular administrator must manage support access.');
 const result=await supportAccess.generate();audit.log(user,'support.code.generate',{type:'system'},'Generated a one-time support code; previous support access revoked.');return result;
},{admin:true});
route('POST','/api/admin/support-access/revoke',async({user})=>{
 need(!user.support,403,'A regular administrator must manage support access.');
 const result=await supportAccess.revoke();audit.log(user,'support.access.revoke',{type:'system'},'Revoked the pending support code and active support session.');return result;
},{admin:true});
route('POST','/api/support/login',async({body,ip})=>{
 const user=await supportAccess.login(body.username,body.code,ip);
 audit.log(user,'support.login',{type:'system'},'SupportAI signed in.');
 return {supportLoginUser:user};
},{auth:false});
route('POST', '/api/login', ({ body, ip }) => {
  need(!discord.loginEnabled, 400, 'This server uses Discord sign-in.');
  need(!tooManyFailures(ip), 429, 'Too many failed attempts. Try again in a few minutes.');
  const name = clean(body.name, 24);
  need(name.length >= 2, 400, 'Enter a display name (2+ characters).');
  const code = String(body.passcode || '');
  let role = null;
  if (safeEqual(code, OFFICER_PASSCODE)) role = 'officer';
  else if (safeEqual(code, MEMBER_PASSCODE)) role = 'member';
  if (!role) {
    failures.get(ip).push(Date.now());
    throw new HttpError(401, 'Wrong passcode.');
  }
  // Passcode mode has no Discord roles to check, only the specific-player list - and no persisted db.users
  // record either (unlike Discord sign-in), so this is re-checked fresh on every request below rather than
  // relying on what the token says, the same way Discord-mode coach status now works.
  const user = { key: name, name, role, coach: db.settings.coachUserIds.includes(name) };
  return { token: makeToken(user), user };
}, { auth: false });

const publicBranding = () => {
  const b = db.settings.branding;
  return { name: b.name, tagline: b.tagline, accent: b.accent, bgDim: b.bgDim, icon: b.iconFile ? '/uploads/' + b.iconFile : '', bg: b.bgFile ? '/uploads/' + b.bgFile : '' };
};
route('GET', '/api/config', () => ({ ...config, version: pkg.version, supportLogin: true, authMode: discord.loginEnabled ? 'discord' : 'passcode', botOn: discord.botEnabled, shotcallerOn: !!(SHOTCALLER_URL && SHOTCALLER_API_KEY && discord.cfg.guildId), applicationsOpen: discord.loginEnabled && !!db.settings.applications.enabled, branding: publicBranding() }), { auth: false });

const closeAt = (ev) => Date.parse(ev.start) - (ev.signupCloseMinutes ?? db.settings.signupCloseDefault) * 60000;
function pinInfo(ev) {
  const start = Date.parse(ev.start), win = ev.pinWindowMinutes * 60000;
  const scheduledAt = new Date(start + ev.pinOffsetMinutes * 60000).toISOString();
  // enabled: true unless an officer switched the PIN off for this specific event - tells the client there is no
  // point waiting for one here, rather than showing "not activated yet" until enough time has passed to give up.
  if (!ev.pin) return { state: 'pending', scheduledAt, windowMinutes: ev.pinWindowMinutes, enabled: !!ev.pinEnabled };
  const opens = Date.parse(ev.pin.at);
  return { state: Date.now() <= opens + win ? 'open' : 'closed', scheduledAt, opensAt: ev.pin.at, closesAt: new Date(opens + win).toISOString(), windowMinutes: ev.pinWindowMinutes, enabled: !!ev.pinEnabled };
}
// Officers get the whole event. Everybody else gets it without the PIN itself.
function eventFor(ev, user) {
  // Computed once, here, so no client surface has to reimplement effectiveAttendanceMode()'s
  // override-vs-guild-default logic itself (part of the attendance-tracking consolidation).
  const out = { ...ev, pinInfo: pinInfo(ev), signupClosesAt: new Date(closeAt(ev)).toISOString(), effectiveAttendanceMode: effectiveAttendanceMode(ev) };
  out.attendanceSummary = eventAttendanceSummary(ev, db.members, db.leaves || [], guildDate(Date.parse(ev.start)), out.pinInfo.state === 'open');
  if (!isOfficer(user)) { delete out.pin; delete out.pinEntries; delete out.reminderLog; delete out.remindersSent; delete out.partyPosts; delete out.voiceTracking; delete out.attendanceUndo; }
  else {
    // Officers get just enough to show "Undo all saved attendance (last touched 2 minutes ago by Ash)" - the
    // raw snapshot (which member ids it would restore) is bookkeeping for the undo route itself, not something
    // the UI needs.
    out.attendanceUndoAvailable = !!ev.attendanceUndo;
    out.attendanceUndoSavedAt = ev.attendanceUndo ? ev.attendanceUndo.savedAt : null;
    out.attendanceUndoSavedBy = ev.attendanceUndo ? ev.attendanceUndo.savedBy : null;
    delete out.attendanceUndo;
  }
  return out;
}

// GET /api/state is built per person in server-features.js (members only get their own loot, attendance and requests).

// Characters: created and edited in server-features.js (some changes can need leadership approval).
// The full cleanup for removing one character: every place a member id is referenced elsewhere in the data.
// Shared by the single-character delete route and the "one character per player" cleanup tool, so both stay
// in sync - there is exactly one place that knows everything a character touches.
function deleteMemberCascade(m) {
  db.members = db.members.filter((x) => x.id !== m.id);
  db.points = db.points.filter((p) => p.memberId !== m.id);
  db.duties = db.duties.filter((d) => d.memberId !== m.id);
  db.loot = db.loot.filter((l) => l.memberId !== m.id);
  for (const ev of db.events) {
    delete ev.rsvps[m.id];
    ev.attended = ev.attended.filter((id) => id !== m.id);
    if (ev.parties.some((p) => p.members.includes(m.id))) ev.partiesVersion = (ev.partiesVersion || 0) + 1;
    ev.parties = ev.parties.map((p) => dropFromParty(p, m.id));
  }
  for (const p of db.presets) {
    if (p.parties.some((q) => q.members.includes(m.id))) p.partiesVersion = (p.partiesVersion || 0) + 1;
    p.parties = p.parties.map((q) => dropFromParty(q, m.id));
  }
  for (const h of hooks.memberDeleted) h(m);
}
// A kick is not a delete: history (loot, points, attendance) stays exactly as it is, and the character is just
// deactivated, same as if they had left on their own. What makes it a kick rather than that is the Discord
// account itself gets flagged, checked at the top of every future sign-in (see the OAuth callback below) -
// instead of landing in the guild normally (even if they still have the Discord role, even if they were
// accepted before), they are sent to the application page to ask to come back, same as anyone new. Accepting
// a fresh application from them clears the flag - see /api/applications/:id.
// C05 (owner decision 2026-11-28 "Automated compliance Option C"): a guild exclusion is never automatic - only this
// officer route excludes anyone (warnings, loot eligibility and attendance calculations never do). The UI shows the
// evidence below before the decision and records a minimal decision basis. O13 (owner decision 2026-11-30): the server
// itself requires the basis and the review confirmation (no longer optional). This route is the ONLY path that creates
// a kick decision (test/o13-kick-review-server.test.js pins the inventory). Kept: confirmed Discord bans and the
// automatic privacy/security lifecycle.
const KICK_BASIS = ['conduct', 'attendance', 'rules', 'security', 'other'];
route('GET', '/api/admin/kick-review/:owner', ({ params }) => {
  const owner = String(params.owner || '');
  need(/^\d{15,25}$/.test(owner) && Object.hasOwn(db.users, owner) && db.users[owner] && typeof db.users[owner] === 'object', 404, 'Player not found.');
  need(typeof featuresCtx.sanctionEvidence === 'function', 503, 'Review evidence is unavailable.');
  return { ...featuresCtx.sanctionEvidence(owner), kicked: !!db.users[owner].kicked, bases: KICK_BASIS };
}, { officer: true });
route('POST', '/api/admin/kick', ({ body, user }) => {
  need(discord.loginEnabled, 400, 'Kicking a specific player only makes sense with Discord sign-in, which this server is not using.');
  const owner = body.ownerKey;
  need(typeof owner==='string' && /^\d{15,25}$/.test(owner), 400, 'Pick a valid Discord player ID.');
  need(Object.hasOwn(db.users,owner) && db.users[owner] && typeof db.users[owner]==='object', 404, 'That player has never signed in with Discord.');
  need(owner !== user.key, 400, 'You cannot kick yourself.');
  // O13 (owner decision 2026-11-30): basis and the explicit post-review confirmation are MANDATORY here. The basis is a
  // short enum value (bounded: checked as a string of at most 32 characters before the exact enum match - no trimming,
  // no case folding, no free text); the confirmation must be the literal boolean true. Refusals echo no input and
  // happen before any change (no flag, no deactivation, no revocation, no erasure, no audit entry).
  need(typeof body.basis === 'string' && body.basis.length > 0 && body.basis.length <= 32 && KICK_BASIS.includes(body.basis), 400, 'Pick the basis of the decision.');
  need(body.reviewed === true, 400, 'Confirm that you reviewed the evidence before kicking.');
  // O18 (owner decision 2026-11-30): the optional free-text reason is gone. Whatever arrives in a `reason` property (or any other
  // free-text field) is ignored: never stored, audited, logged, echoed or sent anywhere. Only basis + confirmation stay.
  const chars = db.members.filter((m) => m.owner === owner && m.active);
  for (const m of chars) m.active = false;
  db.users[owner].kicked = true;
  db.users[owner].kickedAt = new Date().toISOString();
  db.users[owner].kickedBy = user.name;
  delete db.users[owner].kickReason;                                     // O18: never kept (also clears a pre-O18 value)
  db.users[owner].kickDecision = { reviewed: true, basis: body.basis };   // C05: minimal decision record (who/when: kickedBy/kickedAt, anonymized by the lifecycle as before)
  save();
  revokeUserSessions(owner, 'kick');            // hotfix 1.46.2.2 (SA-01, SA-03): every existing session of the kicked player ends now
  if (privacy) privacy.requestErasure(owner, { trigger: 'kick', actor: { key: user.key } }).catch((e) => console.error('[privacy] kick erasure not queued:', e.code || e.status || 'error'));
  audit.log(user, 'player.kick', { type: 'player', id: owner, name: db.users[owner].name }, `${user.name} kicked ${db.users[owner].name}${KICK_AUDIT_SUFFIX}`);
  return { ok: true };
}, { officer: true });
route('DELETE', '/api/members/:id', ({ user, params }) => {
  const m = findMember(params.id);
  need(m, 404, 'Character not found.');
  need(canEditMember(user, m), 403, 'You can only remove your own characters.');
  deleteMemberCascade(m);
  audit.log(user, 'member.delete', { type: 'member', id: m.id, name: m.name }, `${user.name} removed the character "${m.name}" (owner: ${m.owner}).`);
  save();
  return { ok: true };
});

// One character per player: who currently has more than one, and a tool to clean that up (keeps the oldest,
// removes the rest the same safe way a normal delete does). Going forward, POST /api/members itself refuses to
// create a second one - this is only for data that predates that rule.
function duplicateGroups() {
  const byOwner = new Map();
  for (const m of db.members) { if (!byOwner.has(m.owner)) byOwner.set(m.owner, []); byOwner.get(m.owner).push(m); }
  return [...byOwner.entries()].filter(([, ms]) => ms.length > 1).map(([owner, ms]) => {
    const sorted = ms.slice().sort((a, b) => a.id - b.id);
    return { owner, name: nameOfOwner(owner), keep: sorted[0], remove: sorted.slice(1) };
  });
}
// r8 item 2: restored personal data restricted to administrators (Decision 14, Q5) and erased leftovers never reach a
// non-admin officer through this inspection view either (same rule as the roster: featuresCtx.hiddenOwner).
route('GET', '/api/admin/duplicate-characters', async ({ user }) => { let isAdmin = false; try { isAdmin = (await admin.check(user, { live: inSafeMode() })).admin === true; } catch { isAdmin = false; }
  return duplicateGroups().filter((g) => isAdmin || !featuresCtx.hiddenOwner(g.owner, { officer: true })).map((g) => ({
  owner: g.owner, name: g.name,
  keep: { id: g.keep.id, name: g.keep.name, role: g.keep.role },
  remove: g.remove.map((m) => ({ id: m.id, name: m.name, role: m.role })),
})); }, { officer: true });
// P5 (2026-11-26, r8 item 11): a system-wide destructive repair - officers inspect it (GET /api/admin/duplicate-characters),
// only administrators execute it.
route('POST', '/api/admin/enforce-one-character', ({ user }) => {
  const groups = duplicateGroups();
  let removed = 0;
  for (const g of groups) for (const m of g.remove) { deleteMemberCascade(m); removed++; }
  if (removed) audit.log(user, 'member.cleanup', { type: 'settings' }, `${user.name} cleaned up extra characters: kept 1 per player for ${groups.length} ${groups.length === 1 ? 'player' : 'players'}, removed ${removed}.`);
  save();
  return { players: groups.length, removed };
}, { admin: true });

// Events
function pickEvent(b, ex) {
  const type = config.eventTypes.find((t) => t.name === b.type) || config.eventTypes[config.eventTypes.length - 1];
  const start = new Date(b.start);
  need(!isNaN(start), 400, 'Pick a valid date and time.');
  const title = clean(b.title, 80) || type.name;                 // no title typed: the type becomes the title
  const int = (v, dflt, lo, hi) => { const n = Math.round(Number(v)); return v === undefined || v === '' || v === null || !Number.isFinite(n) ? dflt : Math.min(hi, Math.max(lo, n)); };
  const mandatory = b.mandatory === undefined ? !!type.mandatory : b.mandatory === true || b.mandatory === 'true';
  const imageFile = b.imageFile === undefined ? (ex && ex.imageFile || '') : String(b.imageFile || '');
  need(!imageFile || (/^event-[a-f0-9]{12}\.(png|jpg|gif|webp)$/.test(imageFile) && fs.existsSync(path.join(UPLOAD_DIR, imageFile))), 400, 'Choose an uploaded event image.');
  const artworkPreset = b.artworkPreset === undefined ? (ex && ex.artworkPreset || 'auto') : String(b.artworkPreset);
  need(['auto','siege','stone','boss','raid','training','insanity'].includes(artworkPreset), 400, 'Choose a valid event artwork preset.');
  return {
    title, type: type.name, start: start.toISOString(), imageFile, artworkPreset,
    description: clean(b.description, 1500),
    points: Math.max(0, Math.round(num(b.points, type.points))),
    mandatory,
    // The attendance PIN defaults to following "Mandatory" (on for a mandatory event, off for an optional one -
    // nobody needs to prove they showed up to something optional), but is its own switch: pick it independently
    // of Mandatory, in either direction, same as Mandatory itself can be picked independently of the event type.
    pinEnabled: b.pinEnabled === undefined ? mandatory : b.pinEnabled === true || b.pinEnabled === 'true',
    maxSignups: Math.max(0, Math.round(num(b.maxSignups))),
    signupCloseMinutes: int(b.signupCloseMinutes, ex ? ex.signupCloseMinutes : db.settings.signupCloseDefault, 0, 10080),
    pinWindowMinutes: int(b.pinWindowMinutes, ex ? ex.pinWindowMinutes : db.settings.pinWindowDefault, 1, 720),
    reminders: b.reminders === undefined ? (ex ? ex.reminders !== false : true) : b.reminders === true || b.reminders === 'true',
    // Pre-ticks the "also start Shotcaller" checkbox in the Post-to-Discord dialog for this event (or, via a
    // series, every event it generates) - that checkbox can still be switched either way at post time, this is
    // only the default. Meaningless (and simply ignored) while Shotcaller itself isn't configured.
    shotcallerAutoStart: b.shotcallerAutoStart === undefined ? !!(ex && ex.shotcallerAutoStart) : b.shotcallerAutoStart === true || b.shotcallerAutoStart === 'true',
    // Overrides the guild-wide attendanceMode setting for just this event - 'default' (the normal case)
    // follows whatever Admin > Events currently has picked, and flips automatically if that ever changes.
    // 'pin' or 'voice' pins this one event to that mode regardless of the guild default, for the rare event
    // that genuinely needs the other kind (no Shotcaller access this one night, say, or a one-off trial of
    // voice tracking before switching the whole guild over). See effectiveAttendanceMode below.
    attendanceModeOverride: ['default', 'pin', 'voice'].includes(b.attendanceModeOverride) ? b.attendanceModeOverride : (ex ? ex.attendanceModeOverride || 'default' : 'default'),
    // Only meaningful in voice mode (see "Voice channel tracking and Reminders" on the event page). On by
    // default: tracking begins the moment Shotcaller actually starts for this event (posting its parties with
    // "Also start Shotcaller" ticked), exactly as it always has. Switched off, that no longer happens on its
    // own - an officer has to hit "Start tracking now" by hand once they're ready, so early arrivals getting
    // Shotcaller running ahead of time never silently starts the clock on attendance too.
    voiceTrackAuto: b.voiceTrackAuto === undefined ? (ex ? ex.voiceTrackAuto !== false : true) : b.voiceTrackAuto === true || b.voiceTrackAuto === 'true',
    // Switching automatic tracking back on after an automatic failure re-arms it (see checkAutomaticAttendance).
    voiceTrackAutoChangedAt: ex && ex.voiceTrackAuto === false && (b.voiceTrackAuto === true || b.voiceTrackAuto === 'true') ? Date.now() : (ex ? ex.voiceTrackAutoChangedAt : undefined),
    // Extra voice channels (besides whatever Shotcaller creates for THIS event) that count toward its own
    // attendance - same idea as the guild-wide Admin > Events list, but scoped to one event, for a channel that
    // only matters for this particular night rather than always.
    voiceTrackExtraChannelIds: Array.isArray(b.voiceTrackExtraChannelIds)
      ? [...new Set(b.voiceTrackExtraChannelIds.map((x) => String(x)))].filter((id) => /^\d{15,25}$/.test(id))
      : (ex ? ex.voiceTrackExtraChannelIds || [] : []),
    // Per-event timing, same pattern as pinWindowMinutes above: copied from the guild default the first time
    // this event is saved, then independently editable from then on - NOT a live-following sentinel like
    // attendanceModeOverride's 'default'. Lets one event's PIN open earlier/later, or voice tracking's
    // crediting window open earlier/later, without moving every other event's timing too.
    pinOffsetMinutes: int(b.pinOffsetMinutes, ex ? ex.pinOffsetMinutes : db.settings.pinOffsetMinutes, -1440, 1440),
    voiceTrackStartOffsetMinutes: int(b.voiceTrackStartOffsetMinutes, ex ? ex.voiceTrackStartOffsetMinutes : db.settings.voiceTrackStartOffsetMinutes, -1440, 1440),
  };
}
// What actually governs this one event: its own override if it has one, otherwise the guild-wide default.
// Shared by tick()'s auto-PIN gate, server-shotcaller.js's beginVoiceTracking/runCheck, and the
// client (eventFor exposes attendanceModeOverride so public/app.js can compute the same thing from
// S.settings.attendanceMode without a round trip).
function effectiveAttendanceMode(ev) {
  return ev.attendanceModeOverride && ev.attendanceModeOverride !== 'default' ? ev.attendanceModeOverride : db.settings.attendanceMode;
}
const clone = (x) => JSON.parse(JSON.stringify(x));
// A party preset can be tied to an event type ("use it for every Wargames"). New events of that type get it automatically.
function applyPresetRule(ev) {
  if (ev.parties.length) return;
  const rule = db.presetRules.find((r) => r.type === ev.type);
  const p = rule && db.presets.find((x) => x.id === rule.presetId);
  if (p) ev.parties = normParties(clone(p.parties));
}
route('POST', '/api/events', ({ body, user }) => {
  const ev = { id: newId(), createdAt: Date.now(), createdBy: user.key, rsvps: {}, attended: [], autoAttended: false, attendanceTracked: false, attendanceUndo: null, parties: [], pin: null, pinEntries: {}, remindersSent: {}, reminderLog: [], loaOverride: [], ...pickEvent(body) };
  applyPresetRule(ev);
  db.events.push(ev);
  audit.log(user, 'event.create', { type: 'event', id: ev.id, name: ev.title }, `${user.name} created the event "${ev.title}" (${ev.type}, ${ev.start}).`);
  save();
  return eventFor(ev, user);
}, { officer: true });
route('PUT', '/api/events/:id', ({ body, params, user }) => {
  const ev = findEvent(params.id);
  need(ev, 404, 'Event not found.');
  const oldStart = ev.start, oldType = ev.type, oldTitle = ev.title;
  Object.assign(ev, pickEvent(body, ev));
  if (ev.start !== oldStart) ev.remindersSent = {};               // moved to another time: reminders start over
  if (ev.type !== oldType) applyPresetRule(ev);
  syncAttendancePoints(ev);
  if (ev.start !== oldStart || ev.type !== oldType || ev.title !== oldTitle) audit.log(user, 'event.update', { type: 'event', id: ev.id, name: ev.title }, `${user.name} edited the event "${oldTitle}".`, { title: oldTitle, type: oldType, start: oldStart }, { title: ev.title, type: ev.type, start: ev.start });
  save();
  return eventFor(ev, user);
}, { officer: true });
route('DELETE', '/api/events/:id', ({ params, user }) => {
  const ev = findEvent(params.id);
  need(ev, 404, 'Event not found.');
  const series = ev.seriesId && db.series.find((x) => x.id === ev.seriesId);   // deleting one date of a recurring event skips just that date
  if (series && ev.seriesDate && !series.skipped.includes(ev.seriesDate)) series.skipped.push(ev.seriesDate);
  db.events = db.events.filter((e) => e.id !== ev.id);
  db.points = db.points.filter((p) => p.eventId !== ev.id);
  audit.log(user, 'event.delete', { type: 'event', id: ev.id, name: ev.title }, `${user.name} deleted the event "${ev.title}".`);
  save();
  return { ok: true };
}, { officer: true });

route('POST', '/api/events/:id/rsvp', ({ body, user, params }) => {
  const ev = findEvent(params.id);
  need(ev, 404, 'Event not found.');
  const m = findMember(body.memberId);
  need(m, 404, 'Character not found.');
  need(canEditMember(user, m), 403, 'You can only sign up your own characters.');
  need(isOfficer(user) || Date.now() < closeAt(ev), 409, 'Sign-ups for this event are closed.');
  if (body.status === 'none') delete ev.rsvps[m.id];
  else {
    need(['yes', 'no'].includes(body.status), 400, 'Bad status.');
    // The cap is a sign-up-time limit on how many people PLAN to come, not a rule about the historical
    // record - an officer correcting a player's RSVP to match what actually happened (most often as part of
    // fixing up attendance after the fact, see the roster's 6-state editor) must never be blocked by a cap
    // that has nothing to do with rewriting the past, same as they're already exempt from sign-ups being
    // closed right above. Without this, "This event is full" could silently swallow an officer's whole
    // attendance correction along with it (see ACTIONS['roster-save'] in app.js, which saves the RSVP change
    // and the attendance fix as one batch).
    if (body.status === 'yes' && ev.maxSignups && !isOfficer(user)) {
      const going = Object.entries(ev.rsvps).filter(([id, s]) => s === 'yes' && Number(id) !== m.id).length;
      need(going < ev.maxSignups, 409, 'This event is full.');
    }
    ev.rsvps[m.id] = body.status;
  }
  // Confirming "Going" can push an already-assigned party over its size cap - most often a preset's placeholder
  // slot who only now actually confirms, after the real line-up around them had already filled the party up to
  // the cap on its own. Rather than silently overflowing that party to one more than it's meant to hold, send
  // this member back out to the pool automatically - same as anyone else sitting unplaced, an officer still has
  // to manually make room and place them somewhere. Only the member who JUST confirmed is affected; this never
  // retroactively reshuffles a party that was already over capacity for some other reason.
  if (body.status === 'yes') {
    const idx = ev.parties.findIndex((p) => p.members.includes(m.id));
    if (idx !== -1) {
      const attendingCount = ev.parties[idx].members.filter((id) => { const x = findMember(id); return x && (x.mercenary || ev.rsvps[id] === 'yes'); }).length;
      if (attendingCount > config.partySize) { ev.parties[idx] = dropFromParty(ev.parties[idx], m.id); ev.partiesVersion = (ev.partiesVersion || 0) + 1; }
    }
  }
  save();
  return eventFor(ev, user);
});

// Someone on an approved leave of absence that covers this event's date is normally left out of the "Going"
// list and shown dimmed in the party builder - this is how they (or an officer acting for them) say "I'm
// coming to this one anyway" without having to cancel the leave itself. Scoped per-event, per-owner (not
// per-character: a leave is already per-owner, see server-compliance.js's isOnLeave), and purely a display/
// party-placement switch - it does not touch the leave record, and does not change how compliance's own
// attendance-percentage accounting treats the event (resolveOutcome still reads it as a leave either way).
route('POST', '/api/events/:id/loa-override', ({ body, user, params }) => {
  const ev = findEvent(params.id);
  need(ev, 404, 'Event not found.');
  const owner = clean(body.owner, 40);
  need(owner, 400, 'Pick a player.');
  need(isOfficer(user) || owner === user.key, 403, 'You can only do this for yourself.');
  ev.loaOverride = ev.loaOverride || [];
  if (body.override) { if (!ev.loaOverride.includes(owner)) ev.loaOverride.push(owner); }
  else ev.loaOverride = ev.loaOverride.filter((o) => o !== owner);
  save();
  return eventFor(ev, user);
});

route('POST', '/api/events/:id/attendance', ({ body, params, user }) => {
  const ev = findEvent(params.id);
  need(ev, 404, 'Event not found.');
  let ids = (Array.isArray(body.memberIds) ? body.memberIds : []).map(Number).filter((id) => findMember(id));
  if(Array.isArray(body.scopeMemberIds)){
    const scope=new Set(body.scopeMemberIds.map(Number));
    ids=[...ev.attended.filter(id=>!scope.has(id)),...ids.filter(id=>scope.has(id))];
  }
  // r10 item 1: restricted restored characters are invisible in every roster, so a "replace" save can never contain them;
  // their recorded attendance is kept (only Backup Reconciliation decides about restored data).
  const keepRestricted = ev.attended.filter((id) => { const m = findMember(id); return !!m && ownerRestriction(m.owner) === 'restricted'; });
  if (keepRestricted.length) ids = [...new Set([...ids, ...keepRestricted])];
  setAttended(ev, ids, { mode: 'replace', by: user.name });
  audit.log(user, 'attendance.record', { type: 'event', id: ev.id, name: ev.title }, `${user.name} recorded attendance for "${ev.title}": ${ev.attended.length} ${ev.attended.length === 1 ? 'character' : 'characters'}.`);
  save();
  return eventFor(ev, user);
}, { officer: true });

// Puts this event's attendance all the way back to how it was before it was ever tracked (see the snapshot
// comment above) - for an officer who is not sure the roll is right any more and wants to start clean, rather
// than untangle however many corrections happened since. Never fires on its own and never changes once set
// except by another undo (a save in between only refreshes who/when, not what it restores to - see above), so
// it is always safe to leave a save unactioned.
route('POST', '/api/events/:id/attendance/undo', ({ params, user }) => {
  const ev = findEvent(params.id);
  need(ev, 404, 'Event not found.');
  const undo = ev.attendanceUndo;
  need(undo, 400, 'Nothing to undo - this event\'s attendance has not been saved since it was last opened, or was already undone.');
  shotcallerApi.cancelVoiceTracking(ev,'attendance-undone');
  const before = ev.attended;
  ev.attended = [...undo.attended];
  ev.autoAttended = undo.autoAttended;
  // Snapshots taken before this field existed (see migrate()) won't have it - treat those as "untracked"
  // rather than leaving the pill stuck on whatever it happened to read before the undo.
  ev.attendanceTracked = undo.attendanceTracked === undefined ? false : undo.attendanceTracked;
  ev.attendanceUndo = null;
  syncAttendancePoints(ev);
  // Same reevaluation setAttended() does for every other writer - an undo can just as easily make a warning
  // newly justified again (restoring a no-show) as withdraw one (restoring an attendee), so every owner whose
  // credit actually changed gets checked, not just the ones who lost it.
  const changedIds = [...before.filter((id) => !ev.attended.includes(id)), ...ev.attended.filter((id) => !before.includes(id))];
  const changedOwners = new Set();
  for (const id of changedIds) { const m = findMember(id); if (m) changedOwners.add(m.owner); }
  for (const owner of changedOwners) { try { featuresCtx.reevaluateWarnings && featuresCtx.reevaluateWarnings(owner); } catch { /* never block the undo over this */ } }
  audit.log(user, 'attendance.undo', { type: 'event', id: ev.id, name: ev.title }, `${user.name} undid all saved attendance for "${ev.title}" back to before it was tracked (last touched by ${undo.savedBy}), back to ${ev.attended.length} ${ev.attended.length === 1 ? 'character' : 'characters'}.`);
  save();
  return eventFor(ev, user);
}, { officer: true });

route('POST', '/api/events/:id/parties', ({ body, params, user }) => {
  const ev = findEvent(params.id);
  need(ev, 404, 'Event not found.');
  // Optimistic concurrency: several officers can be dragging players into the same event's parties within the
  // same few seconds, and this route always replaces the WHOLE parties array, so two saves based on the same
  // stale snapshot would otherwise silently clobber one another (whoever saves second wins, the first officer's
  // change vanishes with no error). A client that sends baseVersion is asserting "this is the version I built my
  // change on top of" - if someone else's save has already moved it past that, this one is refused (409) instead
  // of overwriting it, and the client re-reads the fresh parties, re-applies its own intended change on top of
  // THAT, and retries - see public/app.js's commitParties(). Omitting baseVersion keeps the old blind-overwrite
  // behavior, for any caller that does not know about this yet.
  if (body.baseVersion !== undefined) need(Number(body.baseVersion) === (ev.partiesVersion || 0), 409, "Someone else just changed this event's parties - using the latest version.");
  ev.parties = keepRestrictedInParties(ev.parties, normParties(body.parties));   // r10 item 1
  ev.partiesVersion = (ev.partiesVersion || 0) + 1;
  audit.log(user, 'party.update', { type: 'event', id: ev.id, name: ev.title }, `${user.name} set the parties for "${ev.title}": ${ev.parties.length} ${ev.parties.length === 1 ? 'party' : 'parties'}.`);
  save();
  return eventFor(ev, user);
}, { officer: true });

// Points ledger
route('POST', '/api/points', ({ body, user }) => {
  need(db.settings.pointsEnabled, 400, 'Points are turned off in Admin.');
  const m = findMember(body.memberId);
  need(m, 404, 'Character not found.');
  const delta = Math.round(num(body.delta));
  need(delta !== 0, 400, 'Enter a non-zero amount.');
  const entry = {
    id: newId(), memberId: m.id, delta, reason: clean(body.reason, 100) || 'Manual adjustment',
    at: new Date().toISOString(), by: user.name,
  };
  db.points.push(entry);
  audit.log(user, 'points.adjust', { type: 'member', id: m.id, name: m.name }, `${user.name} ${delta > 0 ? 'gave' : 'took'} ${Math.abs(delta)} points ${delta > 0 ? 'to' : 'from'} ${m.name}: ${entry.reason}.`);
  save();
  return entry;
}, { officer: true });
route('DELETE', '/api/points/:id', ({ params, user }) => {
  const entry = db.points.find((p) => p.id === Number(params.id));
  db.points = db.points.filter((p) => p.id !== Number(params.id));
  if (entry) { const m = findMember(entry.memberId); audit.log(user, 'points.delete', { type: 'member', id: entry.memberId, name: m ? m.name : '' }, `${user.name} deleted a points entry${m ? ' for ' + m.name : ''}: ${entry.delta > 0 ? '+' : ''}${entry.delta} (${entry.reason}).`); }
  save();
  return { ok: true };
}, { officer: true });

// Guild-wide settings (officers only).
// A one-off migration aid for a guild moving its whole history onto Guild Hall: lets the leadership give a
// player a starting baseline - "50% over their last 30 events across 14 days, starting Oct 1" - instead of
// everyone showing a blank "-" until real event history builds up, and instead of one flat number that would
// let a single real event swing someone from 5% to 100% overnight. See virtualAttendanceFor() in
// server-compliance.js for how this baseline actually decays away, linearly, day by day, back to nothing.
route('PUT', '/api/admin/attendance-starting', ({ body, user }) => {
  const values = body.values && typeof body.values === 'object' ? body.values : {};
  let changed = 0;
  for (const [owner, raw] of Object.entries(values)) {
    if (raw === null || (typeof raw === 'object' && raw.pct === '')) { if (owner in db.attendanceStarting) { delete db.attendanceStarting[owner]; changed++; } continue; }
    need(raw && typeof raw === 'object', 400, 'Each player needs a percentage, event count, day count and start date, or none at all.');
    const pct = Math.round(Number(raw.pct)), events = Math.round(Number(raw.events)), days = Math.round(Number(raw.days));
    need(Number.isFinite(pct) && pct >= 0 && pct <= 100, 400, `${raw.pct} is not a percentage between 0 and 100.`);
    need(Number.isFinite(events) && events >= 1 && events <= 1000, 400, `${raw.events} is not a sensible number of events.`);
    need(Number.isFinite(days) && days >= 1 && days <= 1000, 400, `${raw.days} is not a sensible number of days.`);
    const fromDate = String(raw.fromDate || '').trim();
    need(/^\d{4}-\d{2}-\d{2}$/.test(fromDate) && !isNaN(new Date(fromDate + 'T00:00:00Z')), 400, 'Pick a valid start date.');
    const next = { pct, events, days, fromDate };
    if (JSON.stringify(db.attendanceStarting[owner] || null) !== JSON.stringify(next)) { db.attendanceStarting[owner] = next; changed++; }
  }
  if (changed) { save(); audit.log(user, 'attendance.starting', { type: 'settings' }, `${user.name} set a starting attendance baseline for ${changed} ${changed === 1 ? 'player' : 'players'}.`); }
  return db.attendanceStarting;
}, { officer: true });
route('PUT', '/api/party-builder-note', ({ body }) => {
  db.partyBuilderNote = clean(body.note, 2000);
  save();
  return { note: db.partyBuilderNote };
}, { officer: true });
route('PUT', '/api/settings', ({ body, user }) => {
  const st = db.settings, int = (v) => Math.round(Number(v));
  const touchedKeys = Object.keys(body).filter((k) => st[k] !== undefined);
  if (body.lootFrom !== undefined) {
    const v = String(body.lootFrom || '');
    need(v === '' || (/^\d{4}-\d{2}-\d{2}$/.test(v) && !isNaN(new Date(v + 'T00:00:00'))), 400, 'Pick a valid date.');
    st.lootFrom = v;
  }
  if (body.lootThreshold !== undefined) {
    const v = int(body.lootThreshold);
    need(v >= 1 && v <= 100, 400, 'Attendance needed must be between 1 and 100.');
    st.lootThreshold = v;
  }
  if (body.lootRedMax !== undefined || body.lootOrangeMax !== undefined) {
    const r = int(body.lootRedMax ?? st.lootRedMax), o = int(body.lootOrangeMax ?? st.lootOrangeMax);
    need(r >= 0 && r < o && o <= 99, 400, 'Colour ranges need: red up to a lower number than orange, and orange up to at most 99 so green has a range.');
    st.lootRedMax = r; st.lootOrangeMax = o;
  }
  if (body.lootItemDays !== undefined) {
    const v = int(body.lootItemDays);
    need(v >= 1 && v <= 365, 400, 'The item period must be between 1 and 365 days.');
    st.lootItemDays = v;
  }
  if (body.pointsEnabled !== undefined) st.pointsEnabled = body.pointsEnabled === true || body.pointsEnabled === 'true';
  if (body.signupCloseDefault !== undefined) {
    const v = int(body.signupCloseDefault);
    need(v >= 0 && v <= 10080, 400, 'Sign-ups can close between 0 minutes and 7 days before the event.');
    st.signupCloseDefault = v;
  }
  if (body.pinOffsetMinutes !== undefined) {
    const v = int(body.pinOffsetMinutes);
    need(v >= -1440 && v <= 1440, 400, 'The PIN can be created between 24 hours before and 24 hours after the start.');
    st.pinOffsetMinutes = v;
  }
  if (body.pinWindowDefault !== undefined) {
    const v = int(body.pinWindowDefault);
    need(v >= 1 && v <= 720, 400, 'The PIN window must be between 1 and 720 minutes.');
    st.pinWindowDefault = v;
  }
  if (body.attendanceMode !== undefined) {
    const v = String(body.attendanceMode);
    need(v === 'pin' || v === 'voice', 400, 'Attendance mode must be "pin" or "voice".');
    st.attendanceMode = v;
  }
  if (body.voiceTrackExtraChannelIds !== undefined) {
    const list = Array.isArray(body.voiceTrackExtraChannelIds) ? body.voiceTrackExtraChannelIds : [];
    const ids = [...new Set(list.map((x) => String(x)))];
    need(ids.every((id) => /^\d{15,25}$/.test(id)), 400, 'Those don\'t all look like real Discord channel ids.');
    st.voiceTrackExtraChannelIds = ids;
  }
  if (body.voiceTrackStartOffsetMinutes !== undefined) {
    const v = int(body.voiceTrackStartOffsetMinutes);
    need(v >= -1440 && v <= 1440, 400, 'Voice tracking can start between 24 hours before and 24 hours after the event begins.');
    st.voiceTrackStartOffsetMinutes = v;
  }
  if (body.voiceAttendanceIgnoreMuted !== undefined) st.voiceAttendanceIgnoreMuted = body.voiceAttendanceIgnoreMuted === true || body.voiceAttendanceIgnoreMuted === 'true';
  if (body.voiceAttendanceIgnoreDeafened !== undefined) st.voiceAttendanceIgnoreDeafened = body.voiceAttendanceIgnoreDeafened === true || body.voiceAttendanceIgnoreDeafened === 'true';
  if (body.reminderMinutes !== undefined) {
    const list = (Array.isArray(body.reminderMinutes) ? body.reminderMinutes : []).map(int);
    need(list.every((v) => v >= 1 && v <= 10080) && list.length <= 6, 400, 'Reminders: up to 6 times, each between 1 minute and 7 days before the event.');
    st.reminderMinutes = [...new Set(list)].sort((a, b) => b - a);
  }
  if (body.remindersEnabled !== undefined) st.remindersEnabled = body.remindersEnabled === true || body.remindersEnabled === 'true';
  if (touchedKeys.length) audit.log(user, 'settings.update', { type: 'settings' }, `${user.name} changed guild settings: ${touchedKeys.join(', ')}.`);
  save();
  return st;
}, { officer: true });

// Loot log: which item a player received, and on which day it was handed out.
const findLoot = (id) => db.loot.find((l) => l.id === Number(id));
function pickLoot(b, existing) {
  const m = findMember(b.memberId ?? existing?.memberId);
  need(m, 404, 'Pick a player.');
  const type = String(b.type ?? existing?.type ?? LOOT_DEFAULT_TYPE);
  need(LOOT_TYPES.includes(type), 400, 'Pick a loot type: ' + LOOT_TYPES.join(', ') + '.');
  // Lucent is an amount, everything else is a named item.
  const item = type === 'Lucent' ? '' : clean(b.item ?? existing?.item, 120);
  const amount = type === 'Lucent' ? Math.round(num(b.amount ?? existing?.amount)) : 0;
  if (type === 'Lucent') need(amount >= 1 && amount <= 1e9, 400, 'Enter how much Lucent was given out.');
  else need(item, 400, 'Type the item that was given out.');
  const date = String(b.date ?? existing?.date ?? '').trim() || new Date().toISOString().slice(0, 10);
  need(/^\d{4}-\d{2}-\d{2}$/.test(date) && !isNaN(new Date(date + 'T00:00:00')), 400, 'Pick a valid date.');
  // Both optional - how it was decided, and what it is for. Blank is a valid choice for either.
  const reason = clean(b.reason ?? existing?.reason, 40);
  need(!reason || LOOT_REASONS.includes(reason), 400, 'Pick one of the listed reasons, or leave it blank.');
  const purpose = clean(b.purpose ?? existing?.purpose, 40);
  need(!purpose || LOOT_PURPOSES.includes(purpose), 400, 'Pick one of the listed purposes, or leave it blank.');
  return { memberId: m.id, item, date, type, amount, reason, purpose };
}
route('POST', '/api/loot', ({ body, user }) => {
  const l = { id: newId(), ...pickLoot(body), by: user.name, at: new Date().toISOString() };
  db.loot.push(l);
  save();
  return l;
}, { officer: true });
route('PUT', '/api/loot/:id', ({ body, params }) => {
  const l = findLoot(params.id);
  need(l, 404, 'Entry not found.');
  Object.assign(l, pickLoot(body, l));
  save();
  return l;
}, { officer: true });
route('PUT', '/api/loot/:id/proof', ({ body, user, params }) => {
  const l = findLoot(params.id);
  need(l, 404, 'Entry not found.');
  const want = !!body.confirmed;
  if (want === !!l.proofConfirmed) return l;   // no-op, nothing to log
  l.proofConfirmed = want;
  l.proofConfirmedBy = want ? user.name : null;
  l.proofConfirmedAt = want ? new Date().toISOString() : null;
  save();
  const owner = findMember(l.memberId);
  audit.log(user, 'loot.proof', { type: 'loot', id: l.id, name: l.item || l.type }, `${user.name} ${want ? 'confirmed' : 'removed the confirmation of'} proof of use for "${l.item || l.type}" given to ${owner ? owner.name : '(removed)'}.`);
  return l;
}, { officer: true });
route('DELETE', '/api/loot/:id', ({ params }) => {
  const l = findLoot(params.id);
  need(l, 404, 'Entry not found.');
  db.loot = db.loot.filter((x) => x.id !== l.id);
  save();
  return { ok: true };
}, { officer: true });

// Party presets: saved line-ups (a set of named parties) that can be loaded into any event.
const findPreset = (id) => db.presets.find((p) => p.id === Number(id));
route('POST', '/api/presets', ({ body, user }) => {
  const name = clean(body.name, 60);
  need(name, 400, 'Give the preset a name.');
  const p = { id: newId(), name, description: clean(body.description, 200), parties: normParties(body.parties), createdBy: user.name, at: new Date().toISOString() };
  db.presets.push(p);
  audit.log(user, 'party.preset.create', { type: 'preset', id: p.id, name: p.name }, `${user.name} created the party preset "${p.name}".`);
  save();
  return p;
}, { officer: true });
route('PUT', '/api/presets/:id', ({ body, params, user }) => {
  const p = findPreset(params.id);
  need(p, 404, 'Preset not found.');
  if (body.name !== undefined) { p.name = clean(body.name, 60); need(p.name, 400, 'Give the preset a name.'); }
  if (body.description !== undefined) p.description = clean(body.description, 200);
  if (body.parties !== undefined) {
    // Same optimistic-concurrency check as the event parties route above - see its comment.
    if (body.baseVersion !== undefined) need(Number(body.baseVersion) === (p.partiesVersion || 0), 409, "Someone else just changed this preset's parties - using the latest version.");
    p.parties = keepRestrictedInParties(p.parties, normParties(body.parties));   // r10 item 1
    p.partiesVersion = (p.partiesVersion || 0) + 1;
  }
  if (body.hidden !== undefined) p.hidden = body.hidden === true || body.hidden === 'true';
  audit.log(user, 'party.preset.update', { type: 'preset', id: p.id, name: p.name }, `${user.name} edited the party preset "${p.name}".`);
  save();
  return p;
}, { officer: true });
// Use a preset for every upcoming event of one type, and for future ones of that type too.
route('POST', '/api/presets/:id/use-for-type', ({ body, params }) => {
  const p = findPreset(params.id);
  need(p, 404, 'Preset not found.');
  const type = config.eventTypes.find((t) => t.name === body.type);
  need(type, 400, 'Pick an event type.');
  db.presetRules = db.presetRules.filter((r) => r.type !== type.name);
  db.presetRules.push({ type: type.name, presetId: p.id, at: new Date().toISOString() });
  let applied = 0, skipped = 0;
  for (const ev of db.events) {
    if (ev.type !== type.name || Date.parse(ev.start) <= Date.now()) continue;      // only events that have not started
    if (ev.parties.length && body.overwrite !== true) { skipped++; continue; }
    ev.parties = normParties(clone(p.parties));
    ev.partiesVersion = (ev.partiesVersion || 0) + 1;
    applied++;
  }
  save();
  return { applied, skipped, rules: db.presetRules };
}, { officer: true });
route('DELETE', '/api/preset-rules/:type', ({ params }) => {
  db.presetRules = db.presetRules.filter((r) => r.type !== params.type);
  save();
  return { ok: true };
}, { officer: true });

route('DELETE', '/api/presets/:id', ({ params, user }) => {
  const p = findPreset(params.id);
  need(p, 404, 'Preset not found.');
  db.presetRules = db.presetRules.filter((r) => r.presetId !== p.id);
  db.presets = db.presets.filter((x) => x.id !== p.id);
  audit.log(user, 'party.preset.delete', { type: 'preset', id: p.id, name: p.name }, `${user.name} deleted the party preset "${p.name}".`);
  save();
  return { ok: true };
}, { officer: true });

// Leadership tasks: what each leader is working on.
const findDuty = (id) => db.duties.find((d) => d.id === Number(id));
route('POST', '/api/duties', ({ body, user }) => {
  const m = findMember(body.memberId);
  need(m, 404, 'Character not found.');
  need(canEditMember(user, m), 403, 'You can only add tasks for your own characters.');
  need(LEADERSHIP.includes(m.rank), 400, 'Tasks can only be added to leadership ranks.');
  const text = clean(body.text, 140);
  need(text, 400, 'Write what the task is.');
  const d = { id: newId(), memberId: m.id, text, status: 'todo', at: new Date().toISOString(), by: user.name };
  db.duties.push(d);
  save();
  return d;
});
route('PUT', '/api/duties/:id', ({ body, user, params }) => {
  const d = findDuty(params.id);
  need(d, 404, 'Task not found.');
  need(canEditMember(user, findMember(d.memberId) || {}), 403, 'You can only edit tasks for your own characters.');
  if (body.text !== undefined) { d.text = clean(body.text, 140); need(d.text, 400, 'Write what the task is.'); }
  if (body.status !== undefined) { need(DUTY_STATUSES.includes(body.status), 400, 'Bad status.'); d.status = body.status; }
  d.at = new Date().toISOString();
  save();
  return d;
});
route('DELETE', '/api/duties/:id', ({ user, params }) => {
  const d = findDuty(params.id);
  need(d, 404, 'Task not found.');
  need(canEditMember(user, findMember(d.memberId) || {}), 403, 'You can only remove tasks for your own characters.');
  db.duties = db.duties.filter((x) => x.id !== d.id);
  save();
  return { ok: true };
});

// Backup / restore: validate and migrate off to the side; publish only after durable replacement.
// Owner decision P4 (2026-11-26, remediation r8 item 2): full backup export, import and restoration are ADMINISTRATOR-only
// (admin.needAdmin, K2). The full export is protected operator data: it contains restored personal data that Decision 14
// restricts to administrators while a reconciliation is pending. Officers keep the per-ticket export (Ticket Center).
const backup = require('./backup');
route('GET', '/api/export', () => backup.exportDatabase(db, pkg.version), { admin: true });
route('GET','/api/admin/security-ledger',({user})=>{need(!user.support,403,'A regular administrator is required.');return securityLedger.capacity();},{officer:true});
route('POST', '/api/import', async ({ body, user, reauthorize }) => {
  const candidate = backup.prepareDatabase(body, SETTING_DEFAULTS, migrate);
  candidate.users=Object.assign(Object.create(null),candidate.users);
  // Drain the single existing writer before the synchronous commit. Recheck authority
  // after the await, including logout/kick/support restrictions that changed meanwhile.
  if (flushInFlight) await flushInFlight;
  await reauthorize();
  need(!shuttingDown, 409, 'The server is shutting down. Retry after restart.');
  const reconciliation=securityState.prepareImport(candidate,securityLedger);
  if (privacy) {   // A1: erased identities in an older backup are scrubbed from the candidate before it is committed
    need(!privacy.safeMode(), 503, 'The privacy state is in recovery; a backup cannot be imported until it is resolved.');
    // Decision 14: reconciliation-pending is durable in the privacy store BEFORE the candidate is published.
    if (backupReconcile) backupReconcile.begin(candidate, { trigger: 'import', liveUsers: db.users });
    privacy.reconcile(candidate, { currentAccounts: Object.keys(securityLedger.policy().users || {}), liveUsers: db.users });
  }
  const operationId=crypto.randomUUID();
  const item={id:candidate.nextId++,at:new Date().toISOString(),byKey:user.key,byName:user.name,action:'security.backup.import',targetType:'guild',targetId:'',targetName:'Database',description:'Restored application data; authoritative ledger grants retained; pending invitations invalidated.',before:null,after:{pendingInvalidated:reconciliation.invalidated}};
  candidate.auditLog.push(item);
  const restrictivePolicy=securityLedger.policy();
  for(const inv of restrictivePolicy.guestCoachInvites || [])if(inv.status==='pending'){delete inv.tokenHash;inv.status='revoked';inv.revokedAt=new Date().toISOString();inv.invalidationReason='backup import';}
  securityLedger.append('import.prepare',{policy:securityState.extract(candidate),restrictivePolicy,burned:reconciliation.burned,operationId,databaseDigest:require('./security-ledger').digest(JSON.stringify(candidate)),actor:user.key,pendingInvalidated:reconciliation.invalidated});
  try { backup.commitDatabase(DB_FILE, candidate); }
  catch(error) { securityLedger.append('import.abort',{operationId});securityLedger.append('audit',{operationId,action:'backup.import.failed',actor:user.key});throw error; }
  db = candidate;
  securityLedger.append('import.commit',{operationId});
  securityLedger.append('audit',{operationId,action:'backup.import.completed',actor:user.key});
  dataRevision++;
  dirty = false;
  if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
  try { afterPersist(); } catch (error) { console.error('Backup committed; background synchronization needs retry:', error.message); }
  if (backupReconcile) { try { backupReconcile.afterCommit(); } catch (e) { console.error('[reconcile] after import:', e.code || e.message); } backupReconcile.check({ force: true }).catch((e) => console.error('[reconcile] check:', e.code || e.message)); }
  return { ok: true, reconciliation: backupReconcile ? backupReconcile.pending() : false };
}, { admin: true });

// ---------- attendance PIN, reminders and Discord messages ----------
const PIN_LENGTH = 4;
const unix = (iso) => Math.floor(new Date(iso).getTime() / 1000);
const appUrl = () => discord.cfg.publicUrl || `http://localhost:${PORT}`;
const nameOfOwner = (id) => (db.users[id] && db.users[id].name) || id;

// The guild's own calendar day and hour, in its configured reference time zone (not each visitor's/each
// server's local one) - the exact same rule the client's Daily Schedule panel already uses (guildDate/gameDay
// in public/app.js): the "day" flips at 4am, not local midnight, matching the game's own daily reset, so
// everyone sees the same "today" for the shared Discord schedule post regardless of time zone.
const dateFormatter = new Intl.DateTimeFormat('en-CA',{timeZone:config.defaultTimezone || 'Europe/Berlin',year:'numeric',month:'2-digit',day:'2-digit'});
const guildDate = ms => dateFormatter.format(new Date(ms));
// RC2.3: the game day flips at 04:00 LOCAL guild time on every day, DST transitions included. The guild-local calendar
// date and hour are read directly (before 04:00 = the previous calendar date); subtracting 4 elapsed hours instead moved
// the flip to 05:00 on the spring-forward day and to 03:00 on the fall-back day. Same rule as public/app.js gameDay.
const gameDayFormatter = new Intl.DateTimeFormat('en-CA',{timeZone:config.defaultTimezone || 'Europe/Berlin',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',hourCycle:'h23'});
const gameDay = (ms) => {
  const p = Object.fromEntries(gameDayFormatter.formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  if (Number(p.hour) >= 4) return `${p.year}-${p.month}-${p.day}`;
  return new Date(Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day) - 1)).toISOString().slice(0, 10);   // previous calendar date, host-TZ independent
};
const guildHour = (ms) => Number(new Intl.DateTimeFormat('en-GB', { timeZone: config.defaultTimezone || 'Europe/Berlin', hour: '2-digit', hourCycle: 'h23' }).format(new Date(ms)));

// Who receives the PIN: the leader of every party, everybody with a leadership rank, and Discord officers.
function pinRecipients(ev) {
  const out = new Map();
  const add = (id, why) => {
    if (!id || !dmRecipientOk(id)) return;          // r9 item 3: same per-recipient gate as reminderRecipients
    if (!out.has(id)) out.set(id, { id, name: nameOfOwner(id), reasons: [] });
    if (!out.get(id).reasons.includes(why)) out.get(id).reasons.push(why);
  };
  for (const p of ev.parties) { const m = p.leader && findMember(p.leader); if (m && m.active) add(m.owner, `leader of ${p.name}`); }   // r9: active character, active owner
  for (const m of db.members) if (m.active && LEADERSHIP.includes(m.rank)) add(m.owner, 'leadership');
  for (const u of Object.values(db.users)) if (u.role === 'officer') add(u.id, 'leadership');
  return [...out.values()];
}

// Players who have not answered (Going or Can't) with any of their characters.
// r8 item 8a: per recipient, only accounts whose privacy accessState is 'active' (not locked/banned/erased/restricted
// restored, and not 'unknown' while the privacy store is unreadable - e.g. under the emergency override).
function reminderRecipients(ev) {
  const byOwner = new Map();
  for (const m of db.members) if (m.active && safeAccessState(m.owner) === 'active') (byOwner.get(m.owner) || byOwner.set(m.owner, []).get(m.owner)).push(m);
  const out = [];
  for (const [owner, chars] of byOwner) if (!chars.some((m) => ev.rsvps[m.id] === 'yes' || ev.rsvps[m.id] === 'no') && !hooks.skipReminder.some((h) => h(owner, ev))) out.push({ id: owner, name: nameOfOwner(owner) });
  return out;
}

async function sendPinDMs(ev) {
  const results = [];
  for (const r of pinRecipients(ev)) {
    const end = unix(ev.pin.at) + ev.pinWindowMinutes * 60;
    const text = [
      `🔑 **Attendance PIN for ${ev.title}: ${ev.pin.code}**`,
      `The event starts <t:${unix(ev.start)}:F>. Players can type the PIN in on the event page from <t:${unix(ev.pin.at)}:t> until <t:${end}:t>.`,
      `You are getting this as ${r.reasons.join(' and ')}. Please tell it to your party. ${appUrl()}/#/events/${ev.id}`,
    ].join('\n');
    const res = await discord.sendDM(r.id, text);
    results.push({ id: r.id, name: r.name, why: r.reasons.join(', '), ok: !!res.ok, error: res.error || '' });
  }
  ev.pin.sent = results;
  ev.pin.sentAt = new Date().toISOString();
  save();
  console.log(`[pin] ${ev.title}: sent to ${results.filter((x) => x.ok).length}/${results.length} people`);
}

async function generatePin(ev, by) {
  const code = String(crypto.randomInt(0, 10 ** PIN_LENGTH)).padStart(PIN_LENGTH, '0');
  ev.pin = { code, at: new Date().toISOString(), by, sent: [] };
  for (const k of [...pinFails.keys()]) if (k.endsWith(':' + ev.id)) pinFails.delete(k);   // a new PIN starts with a clean slate
  save();                                                                                  // saved first, so a restart never makes a second PIN
  await sendPinDMs(ev);
}

// Shared by the automatic schedule and the officer's manual "Send reminder now" button: same recipients, same
// message shape, same buttons - just a different opening line and a different trigger. The buttons answer
// right inside Discord (see /discord/interactions above): no link, no token, no website hand-off.
async function sendReminderDMs(ev, opening) {
  const people = reminderRecipients(ev);
  const failed = [];
  const closeMs = closeAt(ev);
  const text = [
    opening,
    `It starts <t:${unix(ev.start)}:F> (<t:${unix(ev.start)}:R>). Sign-ups close <t:${Math.floor(closeMs / 1000)}:R>.`,
    `Tap a button below, or open the event here: ${appUrl()}/#/events/${ev.id}`,
  ].join('\n');
  const buttons = discord.rsvpButtons(ev.id);
  for (const r of people) {
    const res = await discord.sendDM(r.id, text, null, buttons);
    if (!res.ok) failed.push({ id: r.id, name: r.name, error: res.error });
  }
  return { people, failed };
}

async function runReminders(ev, now) {
  const st = db.settings;
  if (!st.remindersEnabled || ev.reminders === false) return;
  const start = Date.parse(ev.start);
  if (now >= start || now >= closeAt(ev)) return;                       // too late to answer anyway
  const offsets = [...st.reminderMinutes].sort((a, b) => b - a);
  const due = offsets.filter((m) => now >= start - m * 60000);
  if (!due.length) return;
  const latest = due[due.length - 1];                                   // if several are overdue (server was off) only send the newest
  const fresh = !ev.remindersSent[latest];
  for (const m of due) ev.remindersSent[m] = ev.remindersSent[m] || new Date().toISOString();
  save();
  if (!fresh) return;
  const number = offsets.indexOf(latest) + 1;
  const { people, failed } = await sendReminderDMs(ev, `⏰ **Reminder ${number}/${offsets.length}:** you have not answered for **${ev.title}** yet.`);
  ev.reminderLog.push({ number, minutesBefore: latest, at: new Date().toISOString(), sent: people.length - failed.length, failed });
  save();
  console.log(`[reminder ${number}/${offsets.length}] ${ev.title}: ${people.length - failed.length}/${people.length} delivered`);
}

// An officer's own "Send reminder now" button - the same DM as the automatic schedule above (same recipients,
// same one-tap buttons), just triggered by hand instead of waiting on reminderMinutes/remindersEnabled. Useful
// for an event with reminders switched off, or just to nudge stragglers again before sign-ups close. Logged
// alongside the automatic entries (see automationPanel client-side), marked manual so the two read differently.
async function sendManualReminders(ev, by) {
  const { people, failed } = await sendReminderDMs(ev, `⏰ **Reminder:** you have not answered for **${ev.title}** yet.`);
  ev.reminderLog.push({ number: 'manual', manual: true, by, at: new Date().toISOString(), sent: people.length - failed.length, failed });
  save();
  console.log(`[reminder manual, by ${by}] ${ev.title}: ${people.length - failed.length}/${people.length} delivered`);
  return { sent: people.length - failed.length, total: people.length, failed };
}

// ---------- daily schedule post: one shared Discord message per game day, with live RSVP buttons ----------
// All of a game day's events in one message (own buttons per event), kept up to date as players answer -
// see discordAdmin's "Daily schedule" panel (public/features.js) for the settings, and the schedrsvp: branch
// of /discord/interactions below for what happens when someone taps a button.
// A purely decorative banner (just the "Daily Schedule" title, cropped from the top of the dashboard panel's
// own full banner - see public/img/schedule-banner-discord.png, a separate file so the dashboard's original
// full-height image is never touched) attached once, on the first post of the day. It never changes, so later
// edits (ensureScheduleMessage on refresh, below) only ever PATCH the text/buttons and leave it alone - Discord
// keeps a message's existing attachments on an edit that doesn't mention "attachments" at all.
let DAILY_SCHEDULE_BANNER = null;
// D19 / GH-X04: the one gate for automatic background work (maintenance.js). `maintenance` is always set before the
// scheduler starts (a failed start exits the process); the typeof branch only serves unit harnesses that evaluate this
// section of server.js on its own (test/daily-schedule-sync.test.js) and never applies to the running server.
const jobAllowed = (kind) => (typeof maintenance === 'undefined' ? true : !!maintenance && maintenance.allows(kind) === true);
try { DAILY_SCHEDULE_BANNER = fs.readFileSync(path.join(PUBLIC_DIR, 'img', 'schedule-banner-discord.png')); } catch { /* fine without it - the post just has no banner */ }
const scheduleDayEvents = (day) => db.events.filter((e) => gameDay(Date.parse(e.start)) === day).sort((a, b) => new Date(a.start) - new Date(b.start));
// Same owner-grouping sendReminderDMs/reminderRecipients already use: a player with several characters only
// ever counts once per event, as whichever of their characters actually has the RSVP recorded.
function eventRsvpCounts(ev) {
  const byOwner = new Map();
  for (const m of db.members) if (m.active) (byOwner.get(m.owner) || byOwner.set(m.owner, []).get(m.owner)).push(m);
  let yes = 0, no = 0, noreply = 0;
  for (const [, chars] of byOwner) {
    if (chars.some((m) => ev.rsvps[m.id] === 'yes')) yes++;
    else if (chars.some((m) => ev.rsvps[m.id] === 'no')) no++;
    else noreply++;
  }
  return { yes, no, noreply };
}
// Discord always renders a message's buttons after ALL of that message's own text (and after any attached
// picture) - never interleaved partway through a longer message. So "every event has its own buttons directly
// below its own text, and the banner sits on top of everything" can only be done with SEVERAL messages, not
// one combined post: a banner message (posted first, so it lands above everything that follows), then one
// message per event, each carrying just that event's own text and its own button row - which Discord then
// naturally renders text-then-buttons, same as any other bot message. The trade-off is a guild with several
// events on the same day gets several bot messages instead of one, not one tidy post.
const dayLabel = (day) => new Date(day + 'T00:00:00Z').toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric' });
function buildEventMessage(ev) {
  const c = eventRsvpCounts(ev);
  const content = [
    `**${ev.title}**${ev.mandatory ? ' 🔒 Mandatory' : ''} — <t:${unix(ev.start)}:t> (<t:${unix(ev.start)}:R>)`,
    `✅ ${c.yes} going · ❌ ${c.no} can't · ❔ ${c.noreply} no reply`,
  ].join('\n').slice(0, 1900);
  // discord.actionButtons already returns a one-row action-row array, exactly the shape Discord's own
  // "components" field wants for a single message's one row of buttons - no slicing/plucking needed here,
  // unlike the old single-combined-message version which had to pick one row out of several per message.
  const components = discord.actionButtons([
    { label: `✅ ${ev.title}`.slice(0, 80), style: 3, customId: `schedrsvp:${ev.id}:yes` },
    { label: "❌ Can't", style: 4, customId: `schedrsvp:${ev.id}:no` },
  ]);
  return { content, components };
}
// Deletes every message of a previous day's block (the banner plus every event message) before a new day's
// block replaces it, so the channel only ever shows one day's schedule at a time instead of a new banner and
// a new set of event messages piling up on top of yesterday's forever. A message already gone by hand (an
// officer deleted it manually) is not an error - deleteMessage treats "not found" as success, same as the
// party-picture "delete previous" feature already relies on.
async function deletePreviousScheduleMessages(old) {
  const ids = [old.bannerMessageId, ...Object.values(old.events || {})].filter(Boolean);
  for (const id of ids) {
    const r = await discord.deleteMessage(old.channelId, id);
    if (!r.ok) console.error("[daily schedule] could not delete yesterday's message:", r.error);
  }
}
// Creates or catches up the game day's whole block of messages: the banner (once, never edited again - purely
// decorative) plus one message per event (posted once, then edited in place as RSVPs come in; a newly-added
// event for a day that has already started posting just gets its own additional message, appended after the
// ones already there). Used by both the automatic daily tick and the officer's manual "Post now" button, so
// pressing "Post now" after the automatic post already went out catches up rather than duplicating anything.
// All publication and refresh work shares one queue. Post-now, scheduler and event changes
// cannot race each other into duplicate messages or overwrite a newer edit with old data.
let scheduleQueue=Promise.resolve(),scheduleSyncTimer=null;
const compareScheduleMessageIds=(a,b)=>/^\d+$/.test(a) && /^\d+$/.test(b)?(BigInt(a)<BigInt(b)?-1:BigInt(a)>BigInt(b)?1:0):a.localeCompare(b,undefined,{numeric:true});
const scheduleNonce=(cur,key)=>crypto.createHash('sha256').update(cur.gameDay+':'+cur.channelId+':'+key).digest('hex').slice(0,24);
function scheduleLocked(fn){const work=scheduleQueue.then(fn);scheduleQueue=work.catch(()=>{});return work;}
function scheduleFingerprint(day){return JSON.stringify(scheduleDayEvents(day).map(ev=>[ev.id,buildEventMessage(ev)]));}
async function persistScheduleState(){
  save();
  if(flushTimer){clearTimeout(flushTimer);flushTimer=null;}
  if(flushInFlight)await flushInFlight;
  // A successful write can become dirty again when another request saves. That is
  // not an I/O failure: drain the next revision rather than losing the sync job.
  for(let attempts=0;dirty && !shuttingDown;attempts++){
    const failures=saveFailures;await flush();
    if(saveFailures!==failures || attempts>=50)throw Error('Could not persist Daily Schedule state; Discord update deferred.');
  }
}
function ensureScheduleMessage(day){return scheduleLocked(()=>updateScheduleBlock(day,false));}
async function updateScheduleBlock(day,existingOnly){
  const st=db.settings.dailySchedulePost;
  if(day!==gameDay(Date.now()))return {ok:true};
  if(!st.channelId)return {ok:false,error:'Pick a channel first.'};
  const same=st.current && st.current.gameDay===day && st.current.channelId===st.channelId;
  if(existingOnly && !same)return {ok:true}; // mutations never publish an unposted day
  if(!same && st.current?.channelId===st.channelId)await deletePreviousScheduleMessages(st.current);
  const cur=same?st.current:{gameDay:day,channelId:st.channelId,bannerMessageId:null,events:{}};
  st.current=cur;cur.events ||= {};cur.eventFingerprints ||= {};cur.replacements ||= {};
  const fingerprint=scheduleFingerprint(day);
  const events=scheduleDayEvents(day).map(ev=>({id:ev.id,...buildEventMessage(ev)}));
  const current=()=>db.settings.dailySchedulePost===st && st.current===cur && st.channelId===cur.channelId && day===gameDay(Date.now());
  // Persist identity/nonce context BEFORE sends so restart recovery reuses it.
  let bannerError=null;
  try{
    await persistScheduleState();
    if(cur.bannerMessageId && current()){
      const roles=(st.mentionRoleIds || []).filter(discord.isSnowflake || (()=>true));
      const content=(roles.length?roles.map(id=>'<@&'+id+'>').join(' ')+'\n':'')+`📅 **Today's schedule — ${dayLabel(day)}**`;
      const r=await discord.editMessage(cur.channelId,cur.bannerMessageId,{content});
      if(!r.ok){
        if(!r.missingMessage)bannerError=r.error;
        else {cur.bannerMessageId=null;cur.bannerReplacement=(cur.bannerReplacement || 0)+1;await persistScheduleState();}
      }
    }
    if(!cur.bannerMessageId && current()){
      const r=await discord.postMessage(cur.channelId,{content:`📅 **Today's schedule — ${dayLabel(day)}**`,mentionRoleIds:cur.bannerReplacement?[]:st.mentionRoleIds,
        nonce:scheduleNonce(cur,'banner:'+(cur.bannerReplacement || 0)),...(DAILY_SCHEDULE_BANNER?{file:{name:'daily-schedule.png',type:'image/png',buffer:DAILY_SCHEDULE_BANNER}}:{})});
      if(!r.ok)bannerError=r.error;else {cur.bannerMessageId=r.id;await persistScheduleState();}
    }
    const wanted=new Set(events.map(ev=>String(ev.id)));
    for(const [id,messageId] of Object.entries(cur.events)){
      if(!current())return {ok:true};
      if(wanted.has(id))continue;
      const r=await discord.deleteMessage(cur.channelId,messageId);
      if(!r.ok)throw Error(r.error);
      delete cur.messageFingerprints?.[messageId];delete cur.events[id];delete cur.eventFingerprints[id];cur.replacements[id]=(cur.replacements[id] || 0)+1;await persistScheduleState();
    }
    cur.messageFingerprints ||= Object.fromEntries(Object.entries(cur.events).map(([id,messageId])=>[messageId,cur.eventFingerprints[id]]));
    // Keep the existing per-event message format, but reuse the chronological message
    // slots when event times/order change. Discord cannot move a message in-place.
    // Adding an event appends only the missing slot; deleting removes only its slot.
    for(const ev of events){
      if(!current())return {ok:true};
      if(cur.events[ev.id])continue;
      const payload={content:ev.content,components:ev.components};
      const r=await discord.postMessage(cur.channelId,{...payload,nonce:scheduleNonce(cur,'event:'+ev.id+':'+(cur.replacements[ev.id] || 0))});
      if(!r.ok)throw Error(r.error);cur.events[ev.id]=r.id;cur.messageFingerprints[r.id]=JSON.stringify(payload);await persistScheduleState();
    }
    const slots=Object.values(cur.events).sort(compareScheduleMessageIds);
    cur.events=Object.fromEntries(events.map((ev,i)=>[ev.id,slots[i]]));
    await persistScheduleState();
    for(const ev of events){
      if(!current())return {ok:true};
      const payload={content:ev.content,components:ev.components},key=JSON.stringify(payload),messageId=cur.events[ev.id];
      if(cur.messageFingerprints[messageId]===key){cur.eventFingerprints[ev.id]=key;continue;}
      const r=await discord.editMessage(cur.channelId,messageId,payload);
      if(r.ok){cur.messageFingerprints[messageId]=key;cur.eventFingerprints[ev.id]=key;continue;}
      if(!r.missingMessage)throw Error(r.error);
      // Replace only a confirmed deleted message, never a timeout/403/5xx.
      delete cur.events[ev.id];delete cur.messageFingerprints[messageId];cur.replacements[ev.id]=(cur.replacements[ev.id] || 0)+1;
      await persistScheduleState();
      const replacement=await discord.postMessage(cur.channelId,{...payload,nonce:scheduleNonce(cur,'event:'+ev.id+':'+cur.replacements[ev.id])});
      if(!replacement.ok)throw Error(replacement.error);
      cur.events[ev.id]=replacement.id;cur.messageFingerprints[replacement.id]=key;cur.eventFingerprints[ev.id]=key;await persistScheduleState();
      // A replacement is appended by Discord; reconcile the order again next pass.
      cur.syncFingerprint=null;
    }
    if(bannerError)throw Error(bannerError); // retain event updates even if only the decorative banner failed
    if(current()){
      cur.syncFingerprint=JSON.stringify(events.map(e=>cur.events[e.id]))===JSON.stringify(events.map(e=>cur.events[e.id]).sort(compareScheduleMessageIds))?fingerprint:null;cur.syncError=null;cur.syncRetryAt=null;cur.syncFailures=0;
      st.lastPostedDay=day;save();
    }
    return {ok:true};
  }catch(error){
    if(current()){cur.syncError=String(error.message || error);cur.syncFailures=(cur.syncFailures || 0)+1;
      cur.syncRetryAt=Date.now()+Math.min(30000,1000*2**Math.min(cur.syncFailures-1,5));save();}
    console.error('[daily schedule] synchronization failed:',error.message || error);
    return {ok:false,error:String(error.message || error)};
  }
}
function queueScheduleSync(){
  const st=db.settings.dailySchedulePost,cur=st.current,day=gameDay(Date.now());
  if(shuttingDown || !cur || cur.gameDay!==day || cur.channelId!==st.channelId)return;
  if(!cur.syncError && cur.syncFingerprint===scheduleFingerprint(day))return;
  if(scheduleSyncTimer)return;
  const delay=Math.max(Number(process.env.DAILY_SCHEDULE_SYNC_MS || 250),(cur.syncRetryAt || 0)-Date.now());
  scheduleSyncTimer=setTimeout(()=>{scheduleSyncTimer=null;
    if(!jobAllowed('discord-notify'))return;   // D19: Safe Mode began after this was queued
    scheduleLocked(()=>{
      const current=db.settings.dailySchedulePost.current;
      if(!current || current.gameDay!==day || !current.syncError && current.syncFingerprint===scheduleFingerprint(day))return;
      return updateScheduleBlock(day,true);
    }).catch(e=>console.error('[daily schedule] synchronization:',e));
  },delay);scheduleSyncTimer.unref?.();
}
// Every persisted mutation path is covered, including recurring-event materialization,
// deletes, imports, RSVP and edits. The stored published fingerprint is a durable outbox:
// on restart a mismatch is rediscovered even if an in-memory debounce was lost.
afterPersist=()=>{if(jobAllowed('discord-notify'))queueScheduleSync();};   // D19: no automatic Discord posts in Safe Mode (the durable outbox catches up later)
// After a button click updates ev.rsvps, only THAT event's own message needs to change - every other event
// already has its own separate message, untouched by this. A click on a stale button from a past day's post
// (today's post has since replaced it in `current`) is a no-op here: the RSVP itself was already saved by the
// caller either way, just without a live refresh of that old, no-longer-"current" message.
async function refreshScheduleMessage(day, eventId) {
  if(day!==gameDay(Date.now()))return;
  // Caller has persisted the RSVP. Use the same serialized latest-state sync path.
  if(flushTimer){clearTimeout(flushTimer);flushTimer=null;}
  if(dirty)await flush();
  return scheduleLocked(()=>updateScheduleBlock(day,true));
}
async function dailyScheduleTick() {
  queueScheduleSync(); // also recover pending work while automatic publication is disabled
  const st = db.settings.dailySchedulePost;
  if (!st.enabled || !st.channelId) return;
  const now = Date.now(), day = gameDay(now);
  if (st.lastPostedDay === day) return;                 // already posted/ensured for today - don't double-post
  if (guildHour(now) < st.postHour) return;              // not time yet
  try { await ensureScheduleMessage(day); } catch (e) { console.error('[daily schedule] auto-post failed:', e); }
}
dailyScheduleTick.maintenanceKind = 'discord-notify';
tickHooks.push(dailyScheduleTick);
// The officer's own "Post today's schedule now" button (Admin > Discord) - works whether or not the
// automatic post already went out today (see ensureScheduleMessage), and ignores the enabled switch and
// postHour entirely, same as sendManualReminders ignores remindersEnabled/reminderMinutes for its button.
route('POST', '/api/admin/discord/daily-schedule/post-now', async ({ user }) => {
  need(db.settings.dailySchedulePost.channelId, 400, 'Pick a channel for the daily schedule post first.');
  const day = gameDay(Date.now());
  const r = await ensureScheduleMessage(day);
  need(r.ok, 502, r.error || 'Discord did not accept the message.');
  audit.log(user, 'discord.dailyschedule.post', { type: 'guild' }, `${user.name} posted today's schedule to Discord by hand.`);
  return { ok: true };
}, { officer: true });

// r8 item 3: who the "no PIN, RSVP fallback" may credit - the voice-commit rules of server-shotcaller.js commitAttendance
// (S4, Decision 20, Q3): the character exists, is active and is not a mercenary, privacy.eligibility(owner) is
// 'eligible', and privacy.accessState(owner) is 'active' at the moment of the write (r8 item 8a: per recipient).
// Any 'unknown' eligibility => { deferred: true } (retried next tick, never a partial finalize).
function rsvpFallbackCredit(ev) {
  const going = Object.entries(ev.rsvps || {}).filter(([, s]) => s === 'yes').map(([id]) => Number(id));
  const ids = [];
  for (const id of going) {
    const m = findMember(id);
    if (!m || !m.active || m.mercenary) continue;
    if (!privacy) { ids.push(id); continue; }
    let e; try { e = privacy.eligibility(String(m.owner)); } catch { e = 'unknown'; }
    if (e === 'unknown') return { deferred: true, ids: [] };
    if (e === 'eligible') ids.push(id);
  }
  const final = ids.filter((id) => { const m = findMember(id); if (!m || !m.active || m.mercenary) return false; if (!privacy) return true; try { return privacy.accessState(String(m.owner)) === 'active'; } catch { return false; } });
  return { deferred: false, ids: final };
}

let ticking = false;
async function tick() {
  if (ticking) return;
  ticking = true;
  try {
    for (const ev of [...db.events]) {
      const now = Date.now(), start = Date.parse(ev.start);
      if (start < now - 24 * 36e5) continue;
      // Follows this event's own PIN switch, not Mandatory directly - it defaults to match Mandatory, but an
      // officer can turn it on for an optional event (or off for a mandatory one) independently; see pickEvent.
      // Either way, an officer can still always create and send one by hand ("Create and send PIN now" on the
      // event), which has no check of its own, so this only changes what happens with nobody touching it.
      // In 'voice' mode attendance comes from Shotcaller instead (see pollVoiceAttendance in
      // server-shotcaller.js) - the PIN system stays fully intact underneath (an officer can still send one by
      // hand any time), but nothing auto-sends one, so a player never sees a PIN window open for an event this
      // guild isn't using the PIN for any more.
      if (!ev.pin && !ev.pinSkip && ev.pinEnabled && effectiveAttendanceMode(ev) !== 'voice' && now >= start + ev.pinOffsetMinutes * 60000 && jobAllowed('discord-notify')) await generatePin(ev, 'automatic');   // D19: paused in Safe Mode
      // An event that does not use the attendance PIN has nobody confirming they actually showed up unless an
      // officer remembers to tick the Attendance box by hand - which leaves everyone who said "Going" wrongly
      // looking like a no-show. Once the event is comfortably over (the same delay compliance uses to judge
      // no-shows), count them as attended automatically instead. This runs once per event (autoAttended) and
      // never again once an officer has recorded attendance by hand, so a deliberate correction always sticks.
      // Voice tracking is this same kind of "something is actually confirming it" system, just like the PIN -
      // same as the auto-PIN gate right above skips voice-mode events entirely, this fallback has to as well.
      // Without that, a player who said Going but was never actually seen in voice could get silently waved
      // through the moment the compliance delay passes, simply because this particular event has no PIN -
      // regardless of whether Shotcaller has even been started for it yet. If a voice-mode event genuinely never
      // gets tracked at all, it is left exactly where a PIN-mode event with no PIN sent and nobody hand-ticking
      // attendance is: unconfirmed, for an officer to resolve by hand, not quietly decided by this fallback.
      if (!ev.pinEnabled && effectiveAttendanceMode(ev) !== 'voice' && !ev.autoAttended && now >= start + db.settings.compliance.finalAfterMinutes * 60000 && jobAllowed('attendance-write')) {   // D19
        // r8 item 3 (Decision 20, Q3): the same eligibility rules as the voice commit. Unknown eligibility for any
        // candidate defers the whole event to the next tick: nothing is credited and autoAttended stays false.
        const credit = rsvpFallbackCredit(ev);
        if (!credit.deferred) {
        setAttended(ev, [...ev.attended, ...credit.ids], { mode: 'add', by: 'Automatic (no PIN, RSVP fallback)' });
        // This fallback's own "never run twice" guard, same as before - mode:'add' alone leaves autoAttended
        // untouched (PIN/voice sightings must stay free to keep layering on afterward), but this particular
        // writer is a one-shot catch-all, not an ongoing source, so it still claims autoAttended for itself.
        // Harmless here specifically: pinEnabled===false and mode!=='voice' both already gate this whole
        // block, so neither of the other two additive writers can ever fire for this same event anyway.
        ev.autoAttended = true;
        save();
        }
      }
      if (jobAllowed('discord-notify')) await runReminders(ev, Date.now());   // D19: reminders paused in Safe Mode
    }
    // D19 / GH-X04: every periodic job is gated by maintenance.allows(kind). Untagged hooks count as personal-data jobs;
    // 'self-gated' hooks (privacy lifecycle, backup reconciliation) apply the gate per step themselves because their
    // protective steps (lock effects) must never pause.
    for (const h of tickHooks) {
      const kind = h.maintenanceKind || 'personal-data-job';
      if (kind !== 'self-gated' && !jobAllowed(kind)) continue;
      await h();
    }
  } catch (e) { console.error('scheduler:', e); }
  maintenance.noteTick();   // diagnostics (Admin > Privacy & Recovery > Safe Mode)
  ticking = false;
}
const SCHEDULER_MS = Number(process.env.SCHEDULER_INTERVAL_MS || 30000);
setInterval(tick, SCHEDULER_MS);
setTimeout(tick, Math.min(5000, SCHEDULER_MS));

// Players type the PIN in during the window; a correct PIN marks that character as having attended.
const pinFails = new Map();
route('POST', '/api/events/:id/pin', ({ body, user, params }) => {
  const ev = findEvent(params.id);
  need(ev, 404, 'Event not found.');
  const m = findMember(body.memberId);
  need(m, 404, 'Pick one of your characters.');
  need(canEditMember(user, m), 403, 'You can only enter the PIN for your own characters.');
  need(ev.pin, 409, 'The PIN has not been sent out yet.');
  const opens = Date.parse(ev.pin.at), closes = opens + ev.pinWindowMinutes * 60000;
  need(Date.now() <= closes, 409, 'The PIN window is closed. Ask an officer to mark your attendance.');
  const fk = `${user.key}:${ev.id}`, fails = pinFails.get(fk) || 0;
  need(fails < 5, 429, 'Too many wrong PINs. Ask an officer to mark your attendance.');
  if (!safeEqual(String(body.pin ?? '').trim(), ev.pin.code)) {
    pinFails.set(fk, fails + 1);
    throw new HttpError(400, `Wrong PIN. ${4 - fails} ${4 - fails === 1 ? 'try' : 'tries'} left.`);
  }
  if (!ev.attended.includes(m.id)) setAttended(ev, [...ev.attended, m.id], { mode: 'add', by: user.name });
  ev.pinEntries[m.id] = { at: new Date().toISOString(), by: user.name };
  save();
  return { ok: true };
});
route('POST', '/api/events/:id/pin/send', async ({ body, params, user }) => {
  const ev = findEvent(params.id);
  need(ev, 404, 'Event not found.');
  // "Reopen" restarts the same window (and clears anyone's wrong-PIN strikes) without handing out a new code -
  // for when the window simply closed too soon (people arrived late, say) and party leaders already have the
  // code written down, so there is no need to make them relay a fresh one. Checked first, and strictly: it must
  // never fall through to creating a brand new PIN just because none exists yet.
  if (body.mode === 'reopen') {
    need(ev.pin, 409, 'There is no PIN for this event yet.');
    ev.pin.at = new Date().toISOString();
    for (const k of [...pinFails.keys()]) if (k.endsWith(':' + ev.id)) pinFails.delete(k);
    audit.log(user, 'event.pin.reopen', { type: 'event', id: ev.id, name: ev.title }, `${user.name} reopened the attendance PIN window for "${ev.title}".`);
    save();
  }
  else if (!ev.pin || body.mode === 'new') await generatePin(ev, user.name);
  else await sendPinDMs(ev);
  return eventFor(ev, user);
}, { officer: true });

// Lets an officer nudge stragglers on demand - does not wait on the configured schedule or care whether
// reminders are switched off for this event, and can be used as many times as wanted.
route('POST', '/api/events/:id/reminders/send', async ({ params, user }) => {
  const ev = findEvent(params.id);
  need(ev, 404, 'Event not found.');
  need(Date.now() < Date.parse(ev.start), 409, 'This event has already started.');
  const result = await sendManualReminders(ev, user.name);
  audit.log(user, 'event.reminder.send', { type: 'event', id: ev.id, name: ev.title }, `${user.name} manually sent a reminder for "${ev.title}" to ${result.sent}/${result.total} player(s).`);
  return eventFor(ev, user);
}, { officer: true });

// The "send reminders for all of today's events" button - the client works out which events share a calendar
// day (in the viewer's own time zone) and are still upcoming, and hands over just those ids; the server only
// has to trust that list and re-check each one is still actually upcoming before nudging it, same as the
// single-event button above.
route('POST', '/api/events/reminders/send-many', async ({ body, user }) => {
  const ids = Array.isArray(body.ids) ? body.ids : [];
  const events = ids.map((id) => findEvent(id)).filter((ev) => ev && Date.now() < Date.parse(ev.start));
  need(events.length, 409, 'None of those events can be reminded any more (already started).');
  let sent = 0, total = 0;
  for (const ev of events) {
    const result = await sendManualReminders(ev, user.name);
    sent += result.sent; total += result.total;
    audit.log(user, 'event.reminder.send', { type: 'event', id: ev.id, name: ev.title }, `${user.name} manually sent a reminder for "${ev.title}" to ${result.sent}/${result.total} player(s) (sent together with ${events.length - 1} other event${events.length === 2 ? '' : 's'} that day).`);
  }
  return { events: events.length, sent, total };
}, { officer: true });

// Admin helpers
route('POST', '/api/admin/test-dm', async ({ user }) => {
  const res = await discord.sendDM(user.key, '✅ Guild Hall can send you direct messages. PINs and reminders will arrive like this.');
  return { ok: !!res.ok, error: res.error || '', bot: discord.botEnabled };
}, { officer: true });

// Admin > Testing: send a real DM with two live buttons to one or more picked players, so an officer can watch
// end-to-end that DMs and button interactions actually work (the same mechanism reminders use - see
// sendReminderDMs above and the dmtest: branch in the /discord/interactions handler below) before relying on
// it for real. Single in-memory slot, never saved - a restart just loses it, same as the voice-attendance test.
let dmTest = null;
route('GET', '/api/admin/dm-test', () => dmTest || { id: null, players: [], results: {} }, { officer: true });
route('POST', '/api/admin/dm-test/start', async ({ body, user }) => {
  const keys = [...new Set((Array.isArray(body.playerKeys) ? body.playerKeys : []).map(String))].filter(Boolean);
  need(keys.length, 400, 'Pick at least one player.');
  const id = crypto.randomUUID();
  dmTest = { id, startedAt: Date.now(), players: keys.map((k) => ({ key: k, name: nameOfOwner(k) })), results: {} };
  const buttons = discord.actionButtons([{ label: 'Yes', style: 3, customId: `dmtest:${id}:yes` }, { label: 'No', style: 4, customId: `dmtest:${id}:no` }]);
  for (const k of keys) {
    const res = await discord.sendDM(k, 'This is a test, press any button to go further.', null, buttons);
    if (!res.ok) dmTest.results[k] = { answer: null, error: res.error };
  }
  audit.log(user, 'dmtest.start', { type: 'guild' }, `${user.name} started a DM button test with ${keys.length} player(s).`);
  return dmTest;
}, { officer: true });
route('POST', '/api/admin/dm-test/stop', ({ user }) => {
  if (dmTest) audit.log(user, 'dmtest.stop', { type: 'guild' }, `${user.name} stopped the DM button test.`);
  dmTest = null;
  return { ok: true };
}, { officer: true });
// Characters created before Discord sign-in belong to a display name. This links them to a Discord player.
// O5 (owner 2026-11-27, r9 item 7): stays an officer action (targeted correction, P6), but never bypasses an account lock,
// erasure, tombstone, ban or restore restriction: refused (409) when the source or the target owner key is restricted or
// its state cannot be reliably determined (fail closed). No data moves into or out of a restricted account.
const ownerKeyRestricted = (key) => {
  try {
    const k = String(key || '');
    if (!k) return true;
    if (restoreMarkedOwner(k) || privacyMarkedOwner(k)) return true;                     // restore mark / hidden (locked) characters
    const rec = Object.prototype.hasOwnProperty.call(db.users, k) ? db.users[k] : null;
    if (rec && rec.kicked) return true;
    if (!/^\d{15,25}$/.test(k)) return false;                                            // a pre-Discord display name: no lifecycle
    if (!privacy || !privacyStore || privacyStore.status().ok !== true) return true;      // not reliably determinable
    if (safeAccessState(k) !== 'active') return true;                                     // locked / banned / erased (tombstone) / restricted / unknown
    if (privacy.isRestoreRestricted(k) === true) return true;
    if (typeof privacy.isErasing === 'function' && privacy.isErasing(k)) return true;
    if (safeBanned(k)) return true;
    return false;
  } catch { return true; }
};
route('POST', '/api/admin/link-owner', ({ body, user }) => {
  const from = clean(body.from, 40), to = clean(body.to, 40);
  need(from && db.users[to], 400, 'Pick the old name and a player who has signed in with Discord.');
  need(!ownerKeyRestricted(from) && !ownerKeyRestricted(to), 409, 'This correction would move data into or out of an account that is locked, erased, banned or awaiting backup reconciliation (or whose state cannot be checked right now). Resolve that first; ownership corrections never bypass these restrictions.');
  let n = 0;
  for (const m of db.members) if (m.owner === from) { m.owner = to; n++; }
  for (const ev of db.events) if (ev.createdBy === from) ev.createdBy = to;
  audit.log(user, 'owner.link', { type: 'player', id: to, name: db.users[to].name }, `${user.name} linked ${n} character(s) owned by "${from}" to the Discord player ${db.users[to].name}.`);
  save();
  return { moved: n };
}, { officer: true });

require('./server-alliance')({route,need,shotcaller:{url:SHOTCALLER_URL,apiKey:SHOTCALLER_API_KEY,guildId:discord.cfg.guildId},allianceGuildId:process.env.ALLIANCE_GUILD_ID,audit:audit.log,canAdmin:alliancePolicy.canAdmin,access:alliancePolicy.access,getDb:()=>db,save,verifyPartner:alliancePolicy.verifyPartner,partnerMessage:alliancePolicy.partnerMessage});
// ---------- Ticket Center (officers only; own files in DATA_DIR, see server-tickets.js) ----------
const ticketCenter = require('./server-tickets');
const tickets = ticketCenter({ route, need, dataDir: DATA_DIR, version: pkg.version, audit: audit.log, officerKeys: access.officerKeys,
  userName: (key) => (Object.prototype.hasOwnProperty.call(db.users, key) && db.users[key]?.name) || null, loginEnabled: () => discord.loginEnabled,
  // Authoritative identity state for former-officer anonymization (read only; kicked/inGuild are kept in the Security Ledger policy).
  identity: (key) => {
    if (!discord.loginEnabled) return null;
    const rec = Object.prototype.hasOwnProperty.call(db.users, key) && db.users[key] && typeof db.users[key] === 'object' ? db.users[key] : null;
    if (!rec) return { exists: false, officer: false, names: [] };
    return { exists: true, officer: access.isOfficerKey(key), kicked: !!rec.kicked, kickedAt: rec.kickedAt || null, inGuild: rec.inGuild, names: [rec.name, rec.username].filter((n) => typeof n === 'string') };
  },
  anonymizeGraceHours: process.env.TICKET_ANONYMIZE_GRACE_HOURS,
  // r9 item 10 (INS-026 Option A): every known person/character name for the external-AI export detectors.
  // r10 item 3: plus Discord handles and profile names (profiles.discord), applicants and their characters, every name copied
  // into per-person records (warnings, leaves, explanations, requests, change requests, gear chat, VOD reviews).
  knownNames: () => knownPersonNames(),
  // Integration (CHANGES-b.md §4): tombstones from the privacy store re-anonymize restored tickets even when
  // ticket-privacy.json was lost. Everything before the latest erasure/rejoin boundary of that person is anonymized.
  erasedAt: (key) => { if (!privacyStore || !privacyStore.status().ok) return null; const tb = privacyStore.tombstone(privacyStore.ref(String(key))); return tb ? new Date(Math.max(tb.createdAt, tb.rejoinedAt || 0)).toISOString() : null; },
  // S3 (Decisions 16-18, frozen interfaces 3.1-3.4): late-bound, so S1's modules replace S2's fallbacks without a change here.
  accessState: (key) => (privacy ? privacy.accessState(String(key)) : 'unknown'),
  retentionSettings: { get: (c) => retention.get(c) },
  admin: { needAdmin: (user, o) => admin.needAdmin(user, o) },
  maintenance: { allows: (kind) => (maintenance ? maintenance.allows(kind) : false) },
  // GH-X07: tombstone times for verifying restored ticket data; null while the store is unavailable.
  erasureLog: () => { if (!privacyStore || !privacyStore.status().ok) return null; return privacyStore.listTombstones().map((t) => new Date(t.createdAt).toISOString()); },
  // D16: the privacy-store lock time of an account (outside DATA_DIR) keeps a recomputed attribution window's start.
  lossAt: (key) => { if (!privacyStore || !privacyStore.status().ok || typeof privacyStore.lockOf !== 'function') return null; const l = privacyStore.lockOf(privacyStore.ref(String(key))); return l ? l.lockedAt : null; } });
// Identity lifecycle: an erasure anonymizes the person in every ticket at once (names come from the payload).
hooks.identityErased.push((payload) => tickets.identityErased(payload));
// D16/Q4: an authoritative officer loss (demotion) starts the ticket attribution window; regaining the role cancels it.
hooks.authorizationChanged.push((payload) => tickets.authorizationChanged(payload));
// ---------- Shotcaller control panel (officer-only proxy to the separate Shotcaller bot's HTTP API) ----------
// Required before server-features/server-community below, which need its returned helpers (shotcallerApi) to
// let "Post to Discord" also start a session - see server-community.js's post-parties route.
const shotcallerHooksFrom = tickHooks.length;
const shotcallerApi = require('./server-shotcaller')({
  route, need, HttpError, save, isOfficer, audit: audit.log, findMember, findEvent, eventFor, syncAttendancePoints, setAttended, effectiveAttendanceMode, partyIsPlaceholder, tickHooks, maintenance,
  shotcaller: { url: SHOTCALLER_URL, apiKey: SHOTCALLER_API_KEY, get guildId() { return discord.cfg.guildId; } },
  get db() { return db; },
  // S4 (ARCHITECTURE-FREEZE-R §3.6): Decision 20 final reconciliation uses S2's lifecycle (accessState/eligibility),
  // the §3.3 maintenance gate ('attendance-write', 'discord-notify'), the identityErased hook, retention (deferred
  // evidence bound) and the existing Discord DM mechanism for the Decision 04 lockout notice to administrators.
  get privacy() { return privacy; }, get maintenance() { return maintenance; }, get retention() { return retention; }, hooks,
  notifyAdmins: async (text) => {
    if (!discord.botEnabled) return 'unavailable';
    const roleIds = String(process.env.DISCORD_ADMIN_ROLE_ID || '').split(',').map((x) => x.trim()).filter((x) => /^\d{15,25}$/.test(x));
    const ids = new Set(String(process.env.DISCORD_ADMIN_USER_IDS || '').split(',').map((x) => x.trim()).filter((x) => /^\d{15,25}$/.test(x)));
    for (const [k, u] of Object.entries(db.users || {})) if (roleIds.length && Array.isArray(u && u.discordRoles) && u.discordRoles.some((r) => roleIds.includes(String(r)))) ids.add(k);
    let sent = 0;
    for (const k of ids) { if (privacy && privacy.accessState(k) !== 'active') continue; const r = await discord.sendDM(k, text).catch(() => null); if (r && r.ok !== false) sent++; }
    return sent ? 'sent' : 'unavailable';
  },
});
for (const h of tickHooks.slice(shotcallerHooksFrom)) h.maintenanceKind = h.maintenanceKind || 'attendance-write';   // D19: automatic tracking start + check watchdog

// ---------- more features (approvals, profiles, builds, requests, tags, recurring events, branding) ----------
// Kept as a named object (not an inline literal passed straight to require(...)) specifically so server.js
// can read back ctx.reevaluateWarnings after install - server-features.js attaches it there once
// server-compliance.js is up, the same late-binding trick it already uses for ctx.coaching, and setAttended
// (defined above, long before this runs) needs that reference at call time, not at parse time.
const featuresCtx = {
 get revision() { return dataRevision; },
  canManageAlliance:alliancePolicy.canAdmin, route, need, HttpError, clean, num, newId, save, config, discord, isOfficer, isCoach, canEditMember, findMember, findEvent, normParties, applyPresetRule,
  eventFor, safeEqual, pickMember, pickEvent, pickOwner, cleanUrl, cleanLinks, syncAttendancePoints, setAttended, dropFromParty, hooks, tickHooks, clone, appUrl, nameOfOwner,
  LOOT_TYPES, LOOT_DEFAULT_TYPE, SETTING_DEFAULTS, UPLOAD_DIR, publicBranding, audit: audit.log, shotcallerApi, partyIsPlaceholder,
  // hotfix 1.46.2.2: live authorization helpers (access.js) and session revocation (session-guard.js)
  isActiveCoach: access.isActiveCoach, isOfficerKey: access.isOfficerKey, officerKeys: access.officerKeys, revokeUserSessions, syncStoredRole,
  guestInvites, saveSync, publicUrl: () => discord.cfg.publicUrl,
  contentCharacterOf, isContentCharacter, isCurrentGuildMember, isBanned: bans.isBanned,
  // Roster visibility (lifecycle v2): restricted restored data (D14, admin-only) and erased leftovers are hidden from everyone;
  // locked/banned characters stay visible to officers as inactive (Hotfix 5 kick view) and leave everyone else's roster.
  // r8 item 8b (O1): during an effective override the store is unreadable ('unknown'), so locked and restricted restored
  // owners cannot be told apart: both are recognised by their hidden (privacyLocked) characters and hidden from everyone.
  // r9 item 1: an unverified restored account marked in the db (server-reconcile.js) is hidden in every mode until reconciled.
  // r10 item 1: the same decision as every other per-owner surface (ownerRestriction / owner-visibility.js).
  hiddenOwner: (owner, { officer = false } = {}) => ownerVisibility.hiddenFor(ownerRestriction(owner), officer),
  // C05: live administrator decision (admin-auth.js) for the LOA reason privacy review; fails closed.
  isAdmin: async (u) => { try { return (await admin.check(u, { live: inSafeMode() })).admin === true; } catch { return false; } },
  allianceDiagnose: () => alliancePolicy.diagnose(), roleRefreshStats: () => (roleRefresh ? { running: true, maxStaleMinutes: ROLE_MAX_STALE_MS / 60e3, ...roleRefresh.stats() } : { running: false }),
  get db() { return db; },
};
require('./server-features')(featuresCtx);

// ---------- A1 privacy: data-subject routes, scheduled departures, resume of interrupted erasures ----------
const privacyRoutes = require('./server-privacy');
privacyRoutes.installPrivacyRoutes({ route, need, audit: audit.log, getPrivacy: () => privacy, loginEnabled: () => discord.loginEnabled });
// S1: Admin > Privacy & Recovery - Retention settings and Safe Mode / emergency override (admins only, K2).
require('./server-admin-privacy').installAdminPrivacyRoutes({ route, need, retention, maintenance, admin, privacyStatus: () => (privacy ? privacy.safeMode() : null) });
// /api/state: `user.isAdmin` (UI visibility only - every admin route enforces on the server) and, for administrators,
// the maintenance state for the integrity banner. Same live rule as the routes (live in Safe Mode).
{ const stateRoute = routes.find((r) => r.method === 'GET' && r.re.test('/api/state'));
  if (stateRoute) { const inner = stateRoute.handler;
    stateRoute.handler = async (c) => {
      const out = await inner(c);
      if (out && typeof out === 'object' && out.user && c.user) {
        let isAdmin = false; try { isAdmin = (await admin.check(c.user, { live: inSafeMode() })).admin === true; } catch { isAdmin = false; }
        out.user.isAdmin = isAdmin;
        out.isAdmin = isAdmin;
        out.user.youtubeConsent = !!c.req && ytConsentGiven(c.req, c.user);   // C03: session-only YouTube consent (default: none)
        if (isAdmin) out.maintenance = maintenance.state();
        // O1 (r8 item 8b): everyone using the app during an effective override sees the persistent warning (no code,
        // reason or administrator key for non-admins).
        else if (overrideOpen()) out.maintenance = { safeMode: true, override: { active: true }, overrideEffective: true, limited: true };
      }
      return out;
    }; } }
// C04: GET /api/avatars/:key - the cached Discord avatar of a known account, same-origin, for callers who may already see
// that person: themself; members, officers and coaches for accounts in the /api/state roster list (non-applicant,
// non-support); officers also for applicants (application review). Never for Alliance or SupportAI sessions, never for a
// kicked, locked, banned, erased or restore-restricted account (the dispatcher's owner check runs first, and avatarMeta
// fails closed). The hash comes only from the stored Discord metadata (db.users[key].avatar), never from the request.
// No image (unauthorized, no metadata, CDN failure, overload) = 404 and the page shows its local initials fallback.
const AVATAR_BINARY = Symbol('avatar-binary');
function avatarMeta(key) {
  try {
    const k = String(key || '');
    if (!/^\d{15,25}$/.test(k) || !Object.hasOwn(db.users || {}, k)) return null;
    const rec = db.users[k];
    if (!rec || typeof rec !== 'object' || rec.kicked || rec.support) return null;
    const hash = typeof rec.avatar === 'string' && require('./avatar-cache').AVATAR_HASH.test(rec.avatar) ? rec.avatar : null;
    if (!hash || ownerRestriction(k) !== null) return null;
    if (privacy && safeAccessState(k) !== 'active') return null;
    return { hash, applicant: !!rec.applicant || rec.role === 'applicant' };
  } catch { return null; }
}
route('GET', '/api/avatars/:key', async ({ user, params }) => {
  const key = String(params.key || '');
  const meta = avatarMeta(key);
  if (!meta) { avatarCache.purge(key); need(false, 404, 'Not found.'); }   // gone, changed to none, or restricted: drop any cached copy
  const self = String(user.key) === key;
  const allowed = !user.support && !user.supportGrant && user.role !== 'alliance'
    && (self || (user.role !== 'applicant' && (!meta.applicant || isOfficer(user))));
  need(allowed, 404, 'Not found.');
  const body = await avatarCache.get(key, meta.hash);
  if (avatarMeta(key)?.hash !== meta.hash) { avatarCache.purge(key); need(false, 404, 'Not found.'); }   // changed while fetching
  return { [AVATAR_BINARY]: true, body };
}, { applicant: true });
// Bounded retention: once a minute every cached avatar whose account, avatar hash or lifecycle state no longer allows it
// (or that is older than the cache's maximum age) is removed.
{ let lastSweep = 0;
  // protective (only ever deletes): runs in Safe Mode too, where every entry fails avatarMeta and is dropped (fail closed)
  tickHooks.push(Object.assign(async function avatarCacheSweep() { const t = Date.now(); if (t - lastSweep < 60e3) return; lastSweep = t; try { avatarCache.sweep((id, hash) => avatarMeta(id)?.hash === hash); } catch {} }, { maintenanceKind: 'self-gated' })); }
hooks.identityErased.push((payload) => { try { avatarCache.purge(String(payload && payload.key)); } catch {} });

// r8 item 7 (K3 / Decision 18): minimized audit logs are kept retention.get('auditLogs') days (30-180, default 90). The
// application audit log and S1's emergency-override log are pruned by an 'erasure-job' (paused in Safe Mode); the
// pruning itself is audited with counts only. The Security Ledger's immutable audit mirror is not touched (integrity).
{ const { pruneAuditLog, pruneOverrideLog } = require('./audit-retention');
  const overrideLogFile = path.join(DATA_DIR, 'maintenance-override.log');
  tickHooks.push(Object.assign(async function auditRetentionTick() {
    const days = retention.get('auditLogs');
    let entries = 0, lines = 0;
    try { entries = pruneAuditLog(db, { days }); } catch (e) { console.error('[audit retention] audit log:', e.code || e.message); }
    try { lines = pruneOverrideLog(overrideLogFile, { days }); } catch (e) { console.error('[audit retention] override log:', e.code || e.message); }
    if (!entries && !lines) return;
    if (entries) save();
    audit.log(null, 'privacy.retention.audit-prune', { type: 'system', id: 'auditLogs', name: 'Audit log' },
      `Retention (${days} days): removed ${entries} audit log ${entries === 1 ? 'entry' : 'entries'} and ${lines} emergency-override log ${lines === 1 ? 'line' : 'lines'}.`, null, { days, entries, overrideLines: lines });
  }, { maintenanceKind: 'erasure-job' })); }
if (privacy) {
  tickHooks.push(Object.assign(async () => { try { await privacy.tick(); } catch (e) { console.error('[privacy] tick:', e.code || e.message); } }, { maintenanceKind: 'self-gated' }));   // erasure/personal-data steps gated inside
  privacy.resumePending().catch((e) => console.error('[privacy] resume:', e.code || e.message));
  // Decision 12: membership + ban reconciliation of every registered Discord-linked account (>= every 24 h).
  if (discord.botEnabled && discord.cfg.guildId) {
    membershipReconcile = require('./membership-reconcile').createMembershipReconcile({ discord, getDb: () => db, save, privacy, decide: (k) => access.decide(k), isOfficerKey: (k) => access.isOfficerKey(k),
      maintenance, hooks, intervalMs: Number(process.env.MEMBERSHIP_RECONCILE_HOURS) > 0 ? Number(process.env.MEMBERSHIP_RECONCILE_HOURS) * 3600e3 : undefined, pageDelayMs: Number(process.env.MEMBERSHIP_PAGE_DELAY_MS ?? 250) });
    membershipReconcile.start({ everyMs: Number(process.env.MEMBERSHIP_TICK_MS) > 0 ? Number(process.env.MEMBERSHIP_TICK_MS) : 3600e3, firstDelayMs: Number(process.env.MEMBERSHIP_FIRST_DELAY_MS ?? 60000) });
  }
  // Decision 14: Backup Reconciliation (admin-only routes; pending state lives in the privacy store).
  const { createBackupReconciliation, installReconcileRoutes } = require('./server-reconcile');
  if (!privacy.safeMode()) backupReconcile = createBackupReconciliation({ store: privacyStore, privacy, membership: membershipReconcile, getDb: () => db, save, saveNow, audit: audit.log, decide: (k) => access.decide(k),
    hasAlternativeAccess: require('./membership-reconcile').defaultAlternativeAccess(() => db), maintenance });
  installReconcileRoutes({ route, need, getEngine: () => backupReconcile, needAdmin: (user, o) => admin.needAdmin(user, o) });
  if (backupReconcile) {
    if (restoreDetected) { try { backupReconcile.begin(db, { trigger: 'restore', liveUsers: null }); save(); console.warn('[reconcile] application-data restore detected (DATA_DIR binding older than the ledger head): restored personal data is restricted until reconciled.'); } catch (e) { console.error('[reconcile] restore begin:', e.code || e.message); } }
    try { backupReconcile.syncMarks(); } catch (e) { console.error('[reconcile] mark sync:', e.code || e.message); }   // r9 item 1
    tickHooks.push(Object.assign(async () => { try { await backupReconcile.tick(); } catch (e) { console.error('[reconcile] tick:', e.code || e.message); } }, { maintenanceKind: 'self-gated' }));
  }
}

// ---------- server ----------
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css',
  '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon',
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp',
  // C03: locally hosted, licensed web fonts (no Google Fonts requests) and their licence texts.
  '.otf': 'font/otf', '.ttf': 'font/ttf', '.woff2': 'font/woff2', '.txt': 'text/plain; charset=utf-8',
};

function readBody(req, limit = 2e6) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(new HttpError(413, 'Request too large.')); req.destroy(); }
      else chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString())); }
      catch { reject(new HttpError(400, 'Invalid JSON.')); }
    });
  });
}

const diagnostics=require('./server-diagnostics')();
route('GET','/api/admin/diagnostics',()=>diagnostics.snapshot(db,pkg.version),{officer:true});
const supportRedact=require('./support-redaction')(SECRET,Object.entries(process.env).filter(([key])=>/password|passcode|token|secret|api.?key/i.test(key)).map(([,value])=>value));
const zlib=require('node:zlib');
// r10 item 2 (O9/INS-026): every SupportAI response is an allow-list projection checked by the fail-closed detector
// (support-technical.js); residue blocks it (409). The alias/secret redaction stays as a second layer.
const supportView=require('./support-technical').createSupportView({ names: () => knownPersonNames(), vocabulary: require('./ai-detector').vocabularyOf({ ...config, guildName: '', tagline: '' }), settingsRef: SETTING_DEFAULTS });
const send = (res, status, data, headers = {}) => {
  if(res.supportRead){
    const v=supportView.view(res.supportPath||'',status,data);status=v.status;data=v.body;
    const safe=supportRedact(data);
    // Public protocol constants are not credential text. Project them only for the
    // authenticated support account's state; route authorization remains server-side.
    if(res.supportState && data?.user?.support && safe?.user){
      safe.user.role='officer';safe.user.support=true;safe.user.readOnly=true;safe.user.canViewLeadership=true;
    }
    data=safe;
  }
  const body = typeof data === 'string' ? data : JSON.stringify(data);
  const h={'Content-Type':'application/json','Cache-Control':'private, no-store',...headers};
  if(res.guildGzip && Buffer.byteLength(body)>2048){zlib.gzip(body,{level:4},(err,bytes)=>{if(res.destroyed)return;res.writeHead(status,err?h:{...h,'Content-Encoding':'gzip',Vary:'Accept-Encoding'});res.end(err?body:bytes);});}
  else{res.writeHead(status,h);res.end(body);}
};

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  try { securityLedger.check(); } catch { res.writeHead(503,{'Content-Type':'application/json','Cache-Control':'no-store'});res.end(JSON.stringify({error:'Security state is unavailable. Contact an administrator.'}));return; }
  res.supportState=url.pathname==='/api/state';res.supportPath=url.pathname;
  const requestStart=performance.now();let diagnosticRoute=null;
  res.once('finish',()=>{if(diagnosticRoute)diagnostics.record(req.method,diagnosticRoute,res.statusCode,performance.now()-requestStart);});
  try{res.supportRead=!!readToken(tokenOf(req))?.support;}catch{res.supportRead=false;}
  res.guildGzip=(req.headers['accept-encoding'] || '').split(',').some(s=>{const [name,...opts]=s.trim().split(';');return name==='gzip' && !opts.some(o=>/^\s*q=0(?:\.0*)?\s*$/.test(o));});
  const ip = requestGuard.clientIp(req, { trustedProxies: TRUSTED_PROXIES, header: CLIENT_IP_HEADER });   // SA-11: X-Forwarded-For only from TRUSTED_PROXIES
  // A1 safe mode: the privacy store cannot vouch for its tombstones, so nothing that may contain a restored erased
  // identity is served. /health, static files, logout and the diagnostic routes keep working.
  // D19 protected maintenance mode: verified administrators (admin-auth.js, LIVE check, independent of the privacy store)
  // keep full access to every area; everyone else gets the 503 diagnostic. The OAuth callback stays reachable so an
  // administrator can sign in; it issues a session in Safe Mode to administrators only (see the callback).
  // O1 (owner clarification 2026-11-27, remediation r8 item 8b): while the emergency override is EFFECTIVE (verified admin,
  // reason, confirmation, audited, process-local, readable recovery only) officers and members get normal app access
  // again: the request goes on to the normal authentication and authorization. Restricted restored data stays restricted
  // (readToken refuses privacy-marked owners while the store is unreadable; hiddenOwner hides them), locks/bans/erasures
  // stay, and Safe Mode sign-in stays administrator-only (the callback below) - the override never bypasses authentication.
  // r9 item 1 (owner clarification O4, which makes O1 precise): during the override a NON-admin session (new or existing)
  // gets through only if its eligibility can still be reliably determined (overrideSessionDeterminable). For Discord
  // accounts that needs the privacy store (locks, bans, erasures, restore restrictions), which is unreadable in Safe Mode
  // by definition - so in practice only verified administrators (and passcode/demo sessions, which have no Discord
  // lifecycle) get in; everyone else keeps the 503 diagnostic. Anonymous requests go on to the normal authentication.
  // r9 item 2: SupportAI sign-in and SupportAI sessions stay refused in Safe Mode, also during the override.
  // r9 item 4: admin.check only asks Discord live for keys that can be administrators (admin-auth.js).
  { const sm = privacy && privacy.safeMode();
    if (sm && privacyRoutes.safeModeBlocks(req.method, url.pathname) && url.pathname !== '/auth/discord/callback') {
      const open = overrideOpen();
      let u = null; try { u = readToken(tokenOf(req)); } catch { u = null; }
      let ok = false;
      if (url.pathname === '/api/support/login' || (u && (u.support || u.supportGrant))) ok = false;
      else if (u) {
        try { ok = (await admin.check(u, { live: true })).admin === true; } catch { ok = false; }
        if (!ok && open) ok = overrideSessionDeterminable(u);
      } else ok = open;
      if (!ok) { res.writeHead(503, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); return res.end(JSON.stringify(privacyRoutes.safeModeBody(sm))); }
    }
    // r10 item 7 (O8: in Safe Mode only administrators have access, no officer view - not even read-only): the Safe Mode
    // allowed ADMIN paths (privacy status, security ledger capacity, diagnostics) get the same refusal - a session must be
    // a live-verified administrator; SupportAI and every other session keep the 503 diagnostic. Anonymous requests go on
    // to the normal authentication (401). /api/config and logout stay open.
    else if (sm && url.pathname.startsWith('/api/admin/')) {
      let u = null; try { u = readToken(tokenOf(req)); } catch { u = null; }
      if (u) {
        let ok = false;
        if (!(u.support || u.supportGrant)) { try { ok = (await admin.check(u, { live: true })).admin === true; } catch { ok = false; } }
        if (!ok) { res.writeHead(503, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); return res.end(JSON.stringify(privacyRoutes.safeModeBody(sm))); }
      }
    } }

  // Health check for Docker / a load balancer: no auth, no DB access, just "the process is alive and serving".
  if (url.pathname === '/health' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ ok: true }));
  }

  // Sign in with Discord
  if (url.pathname === '/auth/discord' && req.method === 'GET') {
    if (!discord.loginEnabled) { res.writeHead(302, { Location: '/?loginError=' + encodeURIComponent('Discord sign-in is not set up on this server.') }); return res.end(); }
    const state = crypto.randomBytes(16).toString('hex');
    // ?merc=1 (from a mercenary-signup link) is remembered the same way the CSRF state is, across the trip to
    // Discord and back, so the callback below can let this one sign-in through even if general guild
    // applications are switched off - joining for one event as a mercenary is a different thing from applying.
    // B04 (hotfix.3): the old public ?guestcoach=1 link is ignored - becoming a guest coach needs a single-use
    // invitation (POST /auth/discord/invite below). An existing guest coach simply signs in here.
    const cookies = [cookieHeader('gh_oauth', state, 600), cookieHeader('gh_guestcoach', '', 0)];
    if (url.searchParams.get('merc') === '1') cookies.push(cookieHeader('gh_merc', '1', 600));
    cookies.push(cookieHeader('gh_alliance',url.searchParams.get('alliance')==='1'?'1':'',url.searchParams.get('alliance')==='1'?600:0));
    res.writeHead(302, { Location: discord.authorizeUrl(state), 'Set-Cookie': cookies });
    return res.end();
  }
  // B04 (hotfix.3): start a Discord sign-in through a guest-coach invitation. The token comes from the page's URL
  // fragment in a same-origin JSON POST (never in a URL); it is checked and bound to a fresh OAuth state on the server.
  // Nothing is consumed here - only the callback, after Discord has proven who signs in, redeems it.
  if (url.pathname === '/auth/discord/invite' && req.method === 'POST') {
    try {
      if (!discord.loginEnabled) return send(res, 400, { error: 'Discord sign-in is not set up on this server.' });
      if (!isJsonRequest(req) || !sameOrigin(req, discord.cfg.publicUrl)) return send(res, 403, { error: 'Cross-site request blocked.' });
      if (inviteAttemptsBlocked(ip)) return send(res, 429, { error: 'Too many attempts. Try again in a few minutes.' });
      const body = await readBody(req).catch(() => null);        // same limit as every route; the strict token format refuses anything else with a clean 400
      const token = body && typeof body.token === 'string' ? body.token : '';
      const state = crypto.randomBytes(16).toString('hex');
      if (!guestInvites.begin(token, state)) { noteInviteFailure(ip); return send(res, 400, { error: INVITE_INVALID }); }
      return send(res, 200, { location: discord.authorizeUrl(state) }, { 'Set-Cookie': [cookieHeader('gh_oauth', state, 600), cookieHeader('gh_merc', '', 0), cookieHeader('gh_alliance', '', 0), cookieHeader('gh_guestcoach', '', 0)] });
    } catch { return send(res, 400, { error: INVITE_INVALID }); }
  }
  if (url.pathname === '/auth/discord/callback' && req.method === 'GET') {
    const fail = (msg) => { res.writeHead(302, { Location: '/?loginError=' + encodeURIComponent(msg), 'Set-Cookie': [cookieHeader('gh_oauth', '', 0), cookieHeader('gh_merc', '', 0), cookieHeader('gh_guestcoach', '', 0),cookieHeader('gh_alliance','',0)] }); res.end(); };
    try {
      if (!discord.loginEnabled) return fail('Discord sign-in is not set up on this server.');
      const state = url.searchParams.get('state'), code = url.searchParams.get('code');
      // B04 hardening: every OAuth state is good for exactly one callback - including a cancelled one - and any
      // invitation bound to it is taken now, before any early return (a replay of the state then gets nothing).
      const stateMatches = !!state && safeEqual(state, cookieOf(req, 'gh_oauth'));
      const firstUse = stateMatches && !usedOauthStates.has(state);
      if (stateMatches) usedOauthStates.set(state, Date.now());
      if (usedOauthStates.size > 5000) { const cut = Date.now() - 15 * 60e3; for (const [k, t] of usedOauthStates) if (t < cut) usedOauthStates.delete(k); }
      // B04: an invitation bound to this exact OAuth state (server side), taken exactly once - a replayed callback,
      // a second tab or a restart finds nothing here and is an ordinary sign-in.
      const pendingInvite = firstUse ? guestInvites.takePending(state) : null;
      if (url.searchParams.get('error')) return fail('Discord sign-in was cancelled.');
      if (!stateMatches || !code || !firstUse) return fail('The sign-in link expired. Please try again.');
      const merc = cookieOf(req, 'gh_merc') === '1';
      const alliance=cookieOf(req,'gh_alliance')==='1';
      const u = await discord.resolveUser(code,alliance,alliance?alliancePolicy.access():null);
      // D19 / K2 (S1): in Safe Mode only administrators can sign in - verified by THIS live Discord sign-in (admin role in
      // the roles Discord just returned) or by the env-only emergency allowlist. Nobody else gets a session, nothing else
      // is written. The privacy store is not needed: bans and kicks are enforced from whatever state is readable.
      if (privacy && privacy.safeMode()) {
        const unavailable = 'Sign-in is temporarily unavailable. Please try again later.';
        const via = !alliance && !pendingInvite ? admin.loginCandidate(u.id, u.roles, u.inGuild) : null;
        const known = Object.prototype.hasOwnProperty.call(db.users, u.id) ? db.users[u.id] : null;
        if (!via || (known && known.kicked) || (!known && via !== 'allowlist')) return fail(unavailable);
        try { if (bans.isBanned(String(u.id))) return fail('This Discord account cannot sign in here.'); } catch { /* ban list unreadable in recovery: Discord check below */ }
        if (u.inGuild !== true && discord.botEnabled && typeof discord.guildBan === 'function') {
          let bv; try { bv = await discord.guildBan(discord.cfg.guildId, String(u.id), { timeoutMs: 3000 }); } catch { bv = { ok: false }; }
          if (!bv || !bv.ok || bv.banned) return fail(bv && bv.ok && bv.banned ? 'This Discord account cannot sign in here.' : unavailable);
        }
        db.users[u.id] = { ...(known || { id: u.id, role: 'applicant', applicant: true, coach: false }), id: u.id, name: u.name, username: u.username, avatar: u.avatar, inGuild: u.inGuild,
          discordRoles: Array.isArray(u.roles) ? u.roles : (known?.discordRoles || []), lastLogin: new Date().toISOString() };
        save();
        audit.log({ key: u.id, name: 'Administrator' }, 'maintenance.admin.signin', { type: 'system', name: 'Safe Mode' }, `An administrator signed in during Safe Mode (${via === 'allowlist' ? 'emergency allowlist' : 'Discord admin role, live'}).`);
        const token = makeToken({ key: u.id, name: u.name, username: u.username, avatar: u.avatar, role: db.users[u.id].role, discord: true }, 30);
        res.writeHead(302, { Location: '/', 'Set-Cookie': [cookieHeader(SESSION_COOKIE, token, 30 * 86400), cookieHeader('gh_oauth', '', 0), cookieHeader('gh_merc', '', 0), cookieHeader('gh_guestcoach', '', 0), cookieHeader('gh_alliance', '', 0)] });
        return res.end();
      }
      if (bans.isBanned(String(u.id))) return fail('This Discord account cannot sign in here.');   // A2: Ban Ledger (throws -> fail closed in recovery state)
      // Owner clarification Q1 (2026-11-25): Discord is the authoritative ban system and GuildHub stores no ban records for
      // people it has never seen. A non-member signing in is checked live against the Discord ban list; a ban, or an
      // unverifiable ban status, refuses the sign-in before any profile or session exists (fail closed).
      if (u.inGuild !== true && discord.botEnabled && typeof discord.guildBan === 'function') {
        let bv; try { bv = await discord.guildBan(discord.cfg.guildId, String(u.id), { timeoutMs: 3000 }); } catch { bv = { ok: false }; }
        if (bv && bv.ok && bv.banned) return fail('This Discord account cannot sign in here.');
        if (!bv || !bv.ok) return fail('Discord could not confirm this account right now. Please try again in a few minutes.');
      }
      if(alliance){
        const token=makeToken({key:u.id,name:u.name,role:'alliance',allianceGuildId:u.guildId,discord:true},8/24);   // partner roles are re-checked live (alliance-policy.verifyPartner), never read from the token
        res.writeHead(302,{Location:'/alliance.html','Set-Cookie':[cookieHeader(SESSION_COOKIE,token,8*3600),cookieHeader('gh_alliance','',0),cookieHeader('gh_oauth','',0)]});return res.end();
      }
      const prior = Object.hasOwn(db.users, u.id) ? db.users[u.id] : null;   // acceptance counts as authorization for a verified member (as in access.js)
      const liveRole = u.role === 'applicant' && u.inGuild && prior && prior.accepted && !prior.kicked ? 'member' : u.role;
      const privacyGate = privacy ? privacy.loginGate(u.id, { inGuild: u.inGuild === true, role: liveRole, emergencyAdmin: !alliance && admin.isAllowlisted(String(u.id)) }) : {};   // r8 item 6      // refuse during erasure / safe mode / ban; live Discord data verifies readmission; drop stale restored data
      if (privacyGate.refuse) return fail(privacyGate.refuse);
      const known = db.users[u.id];
      // A guest coach is never a guild member, in any sense - whether they arrived just now via the invite
      // link or are signing back in afterwards, they always land as an applicant with nothing beyond coaching
      // access for their chosen class (picked once they land on the guest-coach page - see /api/guest-coaches).
      let isGuestCoach = db.guestCoaches.some((g) => g.discordId === u.id);
      // A kicked player is sent to the application page like anyone new, regardless of their Discord role or
      // having been accepted before - overrides everything else below. Accepting a fresh application from
      // them clears this (see /api/applications/:id), which is the only way back in.
      if ((known && known.kicked) || privacyGate.kicked) { u.role = 'applicant'; u.whyNot = 'You were removed from the guild. You can send a new application below.'; }
      else if (u.role === 'applicant' && u.inGuild && known && known.accepted) u.role = 'member'; // acceptance never overrides a confirmed Discord departure
      // Officer status can also be granted in Admin > Officers, without editing .env or restarting the server -
      // by a specific Discord role (on top of DISCORD_OFFICER_ROLE_IDS) or a specific player directly.
      const kicked = (known && known.kicked) || !!privacyGate.kicked;
      const { officerRoleIds: xRoles, officerUserIds: xUsers, coachRoleIds, coachUserIds } = db.settings;
      if (!kicked && u.role !== 'officer' && (xUsers.includes(u.id) || (u.roles || []).some((r) => xRoles.includes(r)))) u.role = 'officer';
      // A coach is a separate, narrower flag, not a role - someone can be a normal member and a coach, or an
      // officer and a coach, at the same time. Neither this nor officer status above can override a kick -
      // being in either list from before does not let a kicked player back in through the side door.
      // B04: redeem an invitation only now that Discord has proven the identity, for an eligible account: outside
      // the guild (applicant), not kicked, not already a guest coach. Check-and-set is synchronous; a refusal or a
      // lost race consumes nothing. The grant is bound to u.id from Discord, never to anything the client sent.
      let redeemed = null;
      if (pendingInvite) {
        if (kicked) return fail('This invitation cannot be used with this Discord account.');
        if (isGuestCoach) return fail('You are already a guest coach. The invitation was not used - an officer can change your class.');
        if (u.role !== 'applicant') return fail('You are already a member of the guild, so the guest-coach invitation was not used.');
        const r = guestInvites.redeem(pendingInvite, { id: u.id, name: u.name });
        if (!r.ok) return fail(INVITE_INVALID);
        redeemed = r.invite;
        db.guestCoaches.push({ id: newId(), discordId: u.id, name: u.name, avatar: u.avatar || '', addedAt: new Date().toISOString(), via: 'invite', inviteId: redeemed.id, invitedBy: redeemed.createdBy, invitedByName: redeemed.createdByName || '' });
        db.coachLinks = db.coachLinks.filter((l) => l.coach !== u.id);
        db.coachLinks.push({ id: newId(), coach: u.id, class: redeemed.class, linkedAt: new Date().toISOString() });
        isGuestCoach = true;
      }
      const isCoach = !kicked && (coachUserIds.includes(u.id) || (u.roles || []).some((r) => coachRoleIds.includes(r)) || isGuestCoach);
      if (u.role === 'applicant' && !merc && !(isGuestCoach && !kicked) && !db.settings.applications.enabled) return fail(u.whyNot);   // a kicked guest coach is not let through
      db.users[u.id] = { ...(known || {}), id: u.id, name: u.name, username: u.username, avatar: u.avatar, role: u.role, inGuild: u.inGuild, applicant: u.role === 'applicant', coach: isCoach, discordRoles: Array.isArray(u.roles) ? u.roles : (known?.discordRoles || []), lastLogin: new Date().toISOString() };
      if (roleRefresh) roleRefresh.markFresh?.(u.id);
      if (privacy && privacyGate.tombstoned) privacy.admitAccount(u.id, { kicked: !!privacyGate.kicked });   // legitimate rejoin: new privacy epoch
      save();
      if (redeemed) {
        saveSync();                                     // the single use is on disk before the session is handed out
        audit.log({ key: u.id, name: u.name }, 'guestcoach.invite.redeem', { type: 'player', id: u.id, name: u.name }, `${u.name} (Discord ${u.id}) redeemed guest-coach invitation #${redeemed.id} from ${redeemed.createdByName || 'an officer'} and became a guest coach for ${redeemed.class} players.`);
      }
      // 30 days, matching passcode-mode sessions (makeToken's own default just below) - there is no reason a
      // Discord sign-in should need redoing 4x more often than a passcode one. A short-lived Discord session
      // was the actual cause of players having to re-authorize with Discord every time they opened the site on
      // the same device after as little as a week away.
      const token = makeToken({ key: u.id, name: u.name, username: u.username, avatar: u.avatar, role: u.role, discord: true }, 30);   // role kept for display only; never trusted
      res.writeHead(302, { Location: '/', 'Set-Cookie': [cookieHeader(SESSION_COOKIE, token, 30 * 86400), cookieHeader('gh_oauth', '', 0), cookieHeader('gh_merc', '', 0), cookieHeader('gh_guestcoach', '', 0),cookieHeader('gh_alliance','',0)] });
      return res.end();
    } catch (e) { return fail(e.message || 'Sign-in failed.'); }
  }

  // A tap on the "Can come" / "Can't come" buttons on a reminder DM. Discord POSTs the click here as an
  // "Interaction" (set as this app's Interactions Endpoint URL in the Discord Developer Portal - see
  // README.md "Discord setup") instead of opening anything in a browser; the reply below edits that same DM
  // message in place, so the player never leaves Discord. Needs the *raw* body for signature verification,
  // so this reads the request itself rather than going through readBody()'s JSON-eager parser.
  if (url.pathname === '/discord/interactions' && req.method === 'POST') {
    try {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const raw = Buffer.concat(chunks);
      const sig = req.headers['x-signature-ed25519'];
      const ts = req.headers['x-signature-timestamp'];
      if (!discord.verifyInteraction(sig, ts, raw)) { res.writeHead(401); res.end('bad signature'); return; }
      let interaction;
      try { interaction = JSON.parse(raw.toString()); } catch { res.writeHead(400); res.end('bad request'); return; }
      if (interaction.type === 1) { return send(res, 200, { type: 1 }); }                 // PING, sent once when the portal verifies the URL
      if (interaction.type === 3 && typeof interaction.data?.custom_id === 'string' && interaction.data.custom_id.startsWith('rsvp:')) {
        const [, eventId, answer] = interaction.data.custom_id.split(':');
        const update = (content) => send(res, 200, { type: 7, data: { content, components: [] } }); // edits the clicked DM message itself
        const ev = findEvent(eventId);
        if (!ev) return update('This event could not be found (it may have been deleted).');
        const clickerId = (interaction.user || interaction.member?.user || {}).id;
        if (!(await buttonAccessLive(clickerId))) return update('You are not a guild member right now, so you cannot answer this. Please open the site.');   // hotfix 1.46.2.2 (B05)
        const m = db.members.find((x) => x.owner === clickerId && x.active);
        if (!m) return update('We could not find your character for this. Please open the site to answer instead.');
        if (Date.now() >= closeAt(ev)) return update(`Sign-ups for **${ev.title}** are already closed.`);
        if (answer === 'yes' && ev.maxSignups) {
          const going = Object.entries(ev.rsvps).filter(([id, s]) => s === 'yes' && Number(id) !== m.id).length;
          if (going >= ev.maxSignups) return update(`**${ev.title}** has no open spots left. Open the site to see where you stand.`);
        }
        ev.rsvps[m.id] = answer === 'yes' ? 'yes' : 'no';
        save();
        return update(answer === 'yes' ? '✅ You have signed up for this event.' : '🚫 You have signed off for this event.');
      }
      // A tap on one of the shared daily-schedule post's per-event buttons. Unlike the single-event rsvp:
      // branch above (which UPDATE_MESSAGEs the clicked DM itself), this message has several events each
      // with their own still-live buttons, so a click must never replace or clear the whole thing: the reply
      // here is a private, ephemeral confirmation seen only by the clicker (type 4, flags 64), and the public
      // message's fresh counts are pushed out separately afterward via refreshScheduleMessage's own PATCH.
      if (interaction.type === 3 && typeof interaction.data?.custom_id === 'string' && interaction.data.custom_id.startsWith('schedrsvp:')) {
        const [, eventId, answer] = interaction.data.custom_id.split(':');
        const ephemeral = (content) => send(res, 200, { type: 4, data: { content, flags: 64 } });
        const ev = findEvent(eventId);
        if (!ev) return ephemeral('This event could not be found (it may have been deleted).');
        const clickerId = (interaction.user || interaction.member?.user || {}).id;
        if (!(await buttonAccessLive(clickerId))) return ephemeral('You are not a guild member right now, so you cannot answer this. Please open the site.');   // hotfix 1.46.2.2 (B05)
        const m = db.members.find((x) => x.owner === clickerId && x.active);
        if (!m) return ephemeral('We could not find your character for this. Please open the site to answer instead.');
        if (Date.now() >= closeAt(ev)) return ephemeral(`Sign-ups for **${ev.title}** are already closed.`);
        if (answer === 'yes' && ev.maxSignups) {
          const going = Object.entries(ev.rsvps).filter(([id, s]) => s === 'yes' && Number(id) !== m.id).length;
          if (going >= ev.maxSignups) return ephemeral(`**${ev.title}** has no open spots left. Open the site to see where you stand.`);
        }
        ev.rsvps[m.id] = answer === 'yes' ? 'yes' : 'no';
        save();
        ephemeral(answer === 'yes' ? `✅ You're in for **${ev.title}**.` : `🚫 You're marked as can't come to **${ev.title}**.`);
        // Fire-and-forget: the player's own RSVP is already saved above regardless of whether this refresh
        // succeeds, so a Discord hiccup here only means this one event's own message lags until the next one.
        refreshScheduleMessage(gameDay(Date.parse(ev.start)), ev.id).catch((e) => console.error('[daily schedule] refresh:', e));
        return;
      }
      if (interaction.type === 3 && typeof interaction.data?.custom_id === 'string' && interaction.data.custom_id.startsWith('dmtest:')) {
        const [, testId, answer] = interaction.data.custom_id.split(':');
        const update = (content) => send(res, 200, { type: 7, data: { content, components: [] } }); // edits the clicked DM message itself
        if (!dmTest || dmTest.id !== testId) return update('This test is no longer running.');
        const clickerId = (interaction.user || interaction.member?.user || {}).id;
        if (!dmTest.players.some((p) => p.key === clickerId)) return update('You were not part of this test.');
        dmTest.results[clickerId] = { answer, at: Date.now() };
        return update(`You clicked ${answer === 'yes' ? 'Yes' : 'No'}.`);
      }
      res.writeHead(400); res.end('unrecognized interaction');
    } catch (e) {
      console.error('discord interaction:', e);
      if (!res.headersSent) send(res, 200, { type: 4, data: { content: 'Something went wrong handling that. Please open the site instead.', flags: 64 } });
    }
    return;
  }
  // Hotfix 1.46.2.2 (SA-05, SA-09, D-2): logout is a same-origin JSON request and revokes this one session
  // server-side (only this device); other devices of the same person stay signed in.
  if (url.pathname === '/api/logout' && req.method === 'POST') {
    if (!isJsonRequest(req) || !sameOrigin(req, discord.cfg.publicUrl)) return send(res, 403, { error: 'Cross-site request blocked.' });
    const v = verifyToken(tokenOf(req));
    if (v) { try { sessionGuard.revokeToken(v.sig, v.payload.exp); } catch (e) { console.error('logout: could not record the revocation:', e.code || e.message); return send(res, 500, { error: 'Server error.' }); } }
    return send(res, 200, { ok: true }, { 'Set-Cookie': [cookieHeader(SESSION_COOKIE, '', 0), ytConsentCookie('')] });   // C03: logout also ends YouTube consent
  }
  // C03: grant (POST) or withdraw (DELETE) YouTube consent for this browser session and this sign-in only. Same-origin JSON
  // only. Withdrawal never needs a valid session. Alliance, SupportAI and read-only sessions cannot grant it (fail closed).
  if (url.pathname === '/api/privacy/youtube-consent' && (req.method === 'POST' || req.method === 'DELETE')) {
    if (!isJsonRequest(req) || !sameOrigin(req, discord.cfg.publicUrl)) return send(res, 403, { error: 'Cross-site request blocked.' });
    if (req.method === 'DELETE') return send(res, 200, { youtubeConsent: false }, { 'Set-Cookie': ytConsentCookie('') });
    let u = null; try { u = readToken(tokenOf(req)); } catch { u = null; }
    if (!u) return send(res, 401, { error: 'Please sign in.' });
    if (u.role === 'alliance' || u.support || u.supportGrant || u.readOnly || !ytConsentValue(u)) return send(res, 403, { error: 'YouTube videos cannot be enabled for this session.' });
    return send(res, 200, { youtubeConsent: true }, { 'Set-Cookie': ytConsentCookie(ytConsentValue(u)) });
  }

  if (url.pathname.startsWith('/api/')) {
    try {
      const r = routes.find((r) => r.method === req.method && r.re.test(url.pathname));
      need(r, 404, 'Not found.');
      diagnosticRoute=String(r.re); // route pattern only: no query strings, IDs, tokens or request bodies
      const m = url.pathname.match(r.re);
      const params = Object.fromEntries(r.keys.map((k, i) => [k, decodeURIComponent(m[i + 1])]));
      // Hotfix 1.46.2.2 (Phase D finding B06/B06b): the whole authorization decision runs once before the request body
      // is read (reject early) and again after it, right before the handler, so a request that was opened before a
      // kick, an officer removal or a logout cannot finish with the rights its session had back then.
      const authorize = async () => {
        const bearer = String(req.headers.authorization || '').startsWith('Bearer ') ? String(req.headers.authorization).slice(7) : '';
        const user = readToken(tokenOf(req));                   // live role/coach/kick decision (access.js) - never the token's own claims
        need(user, 401, 'Please sign in.');
        if(user.role==='alliance'){
          // Hotfix 1.46.2.2 (SA-07): route scope first (no Discord call for anything else), then a live check of the
          // partner's membership and roles in the partner Discord server against the current allowlist.
          need(r.alliance===true,403,'Alliance access is limited to Alliance voice controls.');
          const partnerCheck=await alliancePolicy.verifyPartner(user);
          need(alliancePolicy.canPartner(user,process.env.ALLIANCE_GUILD_ID,partnerCheck),403,alliancePolicy.partnerMessage(partnerCheck.reason));
        }
        if(user.support){need(supportAccess.valid(user),403,'Support access is disabled.');user.role='officer';}
        if(user.support)need(require('./support-read-policy')(req.method,url.pathname),403,'Support access is read-only. This operation is not permitted.');
        if(r.alliance)need(user.role==='alliance' || alliancePolicy.canAdmin(user),403,'Alliance officer or Insanity administrator access is required.');
        if(r.allianceAdmin)need(alliancePolicy.canAdmin(user),403,'Insanity administrator access is required.');
        // Role, coach status, kicks and accepted applications are already decided live by access.js (hotfix 1.46.2.2):
        // a kicked player stays an applicant even if accepted before (SA-04); an accepted applicant is a member at once.
        if (!bearer && req.method !== 'GET') {           // cookie sessions: block requests that other websites could trigger
          need(isJsonRequest(req), 415, 'Send JSON.');
          need(sameOrigin(req, discord.cfg.publicUrl), 403, 'Cross-site request blocked.');   // full scheme+host+port origin (SA-10)
        }
        if (r.admin) { await admin.needAdmin(user, { live: inSafeMode() }); return user; }   // K2: admin routes are decided by admin-auth only (live in Safe Mode)
        if (r.officerOrAdmin && !isOfficer(user)) { await admin.needAdmin(user, { live: inSafeMode() }); return user; }   // P2: officers or administrators
        need(!r.officer || isOfficer(user), 403, 'Officers only.');
        need(user.role !== 'applicant' || r.applicant, 403, 'Your application has to be accepted first.');       // applicants can reach nothing but the application
        return user;
      };
      let user = r.auth ? await authorize() : null;
      if(url.pathname==='/api/support/login'){need(isJsonRequest(req),415,'Send JSON.');need(sameOrigin(req, discord.cfg.publicUrl),403,'Cross-site request blocked.');}
      const body = req.method === 'GET' || req.method === 'DELETE' ? {} : await readBody(req, url.pathname === '/api/import' ? 32e6 : url.pathname === '/api/shotcaller/music/library' ? 13e6 : url.pathname === '/api/admin/upload' || url.pathname === '/api/events/artwork' || /\/post-parties$/.test(url.pathname) || /^\/api\/gearthreads\/[^/]+\/(screens\/[^/]+|folder)$/.test(url.pathname) ? 9e6 : /^\/api\/tickets\/[^/]+\/attachments$/.test(url.pathname) ? 3.2e6 : /^\/api\/tickets\/review\/[^/]+\/[a-f0-9]{16}$/.test(url.pathname) ? 9e6 : 2e6);
      if (r.auth) user = await authorize();             // re-decided after the body arrived (see authorize above)
      // r10 item 1: per-owner routes. A route that addresses a restricted owner (path parameter or body field) is refused
      // for non-admins before the handler runs: reads 404 (existence not revealed), mutations 409. Locked/banned owners stay
      // reachable for officers (Hotfix 5 kick view) and for the person themself (re-application path).
      let adminMemo = null;
      const viewerIsAdmin = async () => { if (adminMemo === null) { try { adminMemo = (await admin.check(user, { live: inSafeMode() })).admin === true; } catch { adminMemo = false; } } return adminMemo; };
      if (user && !r.admin && !url.pathname.startsWith('/api/tickets')) {
        const owners = ownerVisibility.ownersOf({ pattern: r.pattern, method: req.method, params, body });
        let blocked = false;
        for (const k of owners) { const rs = ownerVisibility.restriction(k); if (rs === 'restricted' || (rs === 'locked' && !isOfficer(user) && k !== String(user.key))) { blocked = true; break; } }
        if (blocked && !(await viewerIsAdmin())) {
          if (req.method === 'GET') need(false, 404, 'Not found.');
          need(false, 409, 'This data belongs to an account that is restricted (backup reconciliation pending, locked or erased). Only an administrator can act on it, through Backup Reconciliation.');
        }
      }
      let out = await r.handler({ body, user, params, ip, reauthorize: authorize, query: Object.fromEntries(url.searchParams), req });
      // C04: avatar images. Private to this signed-in viewer: never stored by a shared cache (Cloudflare/proxy) or the browser.
      if (out && out[AVATAR_BINARY] === true) {
        need(Buffer.isBuffer(out.body) && out.body.length > 0, 404, 'Not found.');
        res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': out.body.length, 'Cache-Control': 'private, no-store, max-age=0', Pragma: 'no-cache', Vary: 'Cookie, Authorization',
          'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'; sandbox", 'Cross-Origin-Resource-Policy': 'same-origin', 'Content-Disposition': 'inline' });
        return res.end(out.body);
      }
      // r10 item 1: response scrub with the same predicate. /api/state for every viewer (the roster hides restricted restored
      // data from administrators too; they review it in Backup Reconciliation); every other non-admin route for non-admins.
      if (user && !r.admin && out && typeof out === 'object' && !url.pathname.startsWith('/api/tickets') && !Buffer.isBuffer(out)) {
        const hs = ownerVisibility.hiddenSet({ officer: isOfficer(user) && !user.support, self: user.support ? null : String(user.key || '') });
        if (!hs.empty && (url.pathname === '/api/state' || !(await viewerIsAdmin()))) {
          if (url.pathname === '/api/state' && out.user) { const self = out.user; out = ownerVisibility.scrub(out, hs) || {}; out.user = self; }
          else out = ownerVisibility.scrub(out, hs);
        }
      }
      securityLedger.check();
      if(url.pathname==='/api/support/login')return send(res,200,{ok:true},{'Set-Cookie':cookieHeader(SESSION_COOKIE,makeToken(out.supportLoginUser,2/24),7200)});
      // Ticket Center files (attachments, export ZIPs, backups): binary, never cached, never rendered as a page.
      if (url.pathname.startsWith('/api/tickets') && out && out[ticketCenter.BINARY] === true && Buffer.isBuffer(out.body)) {
        res.writeHead(200, { 'Content-Type': out.type, 'Content-Length': out.body.length, 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff',
          'Content-Security-Policy': "default-src 'none'; sandbox", 'Cross-Origin-Resource-Policy': 'same-origin',
          'Content-Disposition': out.filename ? 'attachment; filename="' + out.filename.replace(/[^\w.-]/g, '_') + '"' : 'inline' });
        return res.end(out.body);
      }
      return send(res, 200, out, url.pathname === '/api/export'
        ? { 'Content-Disposition': 'attachment; filename="guild-backup.json"' }
        : url.pathname === privacyRoutes.EXPORT_PATH ? { 'Content-Disposition': 'attachment; filename="personal-data.json"' } : {});
    } catch (e) {
      if (!(e instanceof HttpError) && !(['/api/support/login','/api/admin/support-access'].includes(url.pathname) && e.status>=400 && e.status<500)) console.error(e);
      // Joint integration: a retryable upstream condition (Shotcaller 503 / auth hold) carries retryAfter seconds.
      const retry = e && e.status && e.retryable === true && Number.isFinite(e.retryAfter) ? { retryable: true, retryAfter: e.retryAfter } : null;
      return send(res, e.status || 500, { error: e.status ? e.message : 'Server error.', ...(retry || {}) }, retry ? { 'Retry-After': String(retry.retryAfter) } : {});
    }
  }

  // uploaded images. Guild icon, background and event artwork are public (the login screen shows them); file names
  // are content hashes, so those can be cached forever. Gear-thread images (gearshot-, gearthumb-, gearfolder-) are
  // private since hotfix 1.46.2.1: only for someone who may open that build's gear thread, never cached.
  const up = url.pathname.match(/^\/uploads\/([a-z]+-[a-f0-9]{12}\.(png|jpg|gif|webp))$/);
  if (up) {
    const priv = PRIVATE_UPLOAD.test(up[1]);
    if (priv) {
      const status = privateUploadStatus(req, up[1]);
      if (status !== 200) { res.writeHead(status, { 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' }); return res.end(); }
    }
    const f = path.join(UPLOAD_DIR, up[1]);
    if (!fs.existsSync(f)) { res.writeHead(404, priv ? { 'Cache-Control': 'private, no-store' } : {}); return res.end(); }
    res.writeHead(200, { 'Content-Type': { png: 'image/png', jpg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' }[up[2]], 'Cache-Control': priv ? 'private, no-store' : 'public, max-age=31536000, immutable', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'" });
    return fs.createReadStream(f).pipe(res);
  }

  // Dedicated support login page; existing SPA routes remain unchanged.
  if(url.pathname==='/support' || url.pathname==='/support/') {
    res.writeHead(200,{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff','Content-Security-Policy':"default-src 'self'; script-src 'self'; style-src 'self'; frame-ancestors 'none'; form-action 'self'; base-uri 'none'"});
    fs.createReadStream(path.join(PUBLIC_DIR,'support.html')).pipe(res);return;
  }
  // static files
  let file = path.normalize(path.join(PUBLIC_DIR, url.pathname === '/' ? 'index.html' : url.pathname));
  if (file.startsWith(PUBLIC_DIR) && !fs.existsSync(file) && /\.png$/i.test(file)) {
    // A size-reduced delivery package can ship a banner/tile image recompressed to .jpg under the same
    // basename, without updating every url('/img/x.png') in style.css to match - this is what makes that
    // still work: if the requested .png is not actually on disk, try the same name with a .jpg extension
    // before giving up and falling back to index.html below.
    const jpgAlt = file.replace(/\.png$/i, '.jpg');
    if (fs.existsSync(jpgAlt) && !fs.statSync(jpgAlt).isDirectory()) file = jpgAlt;
  }
  if (!file.startsWith(PUBLIC_DIR) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) file = path.join(PUBLIC_DIR, 'index.html');
  const stat=await fs.promises.stat(file),etag=`W/"${stat.size}-${Math.trunc(stat.mtimeMs)}"`;
  const headers={'Content-Type':MIME[path.extname(file)] || 'application/octet-stream','Cache-Control':'no-cache',ETag:etag,Vary:'Accept-Encoding','X-Content-Type-Options':'nosniff'};
  if((req.headers['if-none-match'] || '').split(/,\s*/).includes(etag)){res.writeHead(304,headers);return res.end();}
  const compress=res.guildGzip && /\.(js|css|html|json|svg)$/.test(file) && stat.size>1024;
  res.writeHead(200,compress?{...headers,'Content-Encoding':'gzip'}:headers);
  const stream=fs.createReadStream(file);stream.on('error',()=>res.destroy());res.on('close',()=>stream.destroy());
  if(compress){const zip=zlib.createGzip({level:4});zip.on('error',()=>res.destroy());res.on('close',()=>zip.destroy());stream.pipe(zip).pipe(res);}else stream.pipe(res);
}).listen(...(HOST ? [PORT, HOST] : [PORT]), () => {
  console.log(`Guild Hall running on http://${HOST || 'localhost'}:${server.address().port}`);
  console.log(discord.loginEnabled ? `Sign-in: Discord (redirect URI ${discord.redirectUri()})` : 'Sign-in: shared passcodes (demo mode)');
  console.log(discord.botEnabled ? 'Discord bot: on (PINs and reminders are sent as direct messages)' : 'Discord bot: off (PINs and reminders are only written to this log)');
});

// Optional auto-update: when AUTO_UPDATE_MINUTES is set and this folder is a git checkout, look for new
// commits on the remote. When there are some, exit with code 75; the start scripts then run `git pull`
// and start the server again. Only outgoing connections are used, so it works behind a home router.
const AUTO_UPDATE_MINUTES = Number(process.env.AUTO_UPDATE_MINUTES || 0);
if (AUTO_UPDATE_MINUTES > 0 && fs.existsSync(path.join(__dirname, '.git'))) {
  const { execFile } = require('child_process');
  const git = (args) => new Promise((resolve) => execFile('git', args, { cwd: __dirname, timeout: 60000 }, (err, out) => resolve(err ? null : String(out).trim())));
  const check = async () => {
    if ((await git(['fetch', '--quiet'])) === null) return;              // offline or no remote: try again later
    const behind = Number(await git(['rev-list', '--count', 'HEAD..@{u}']));
    if (behind > 0) { console.log(`Update found (${behind} new commit${behind === 1 ? '' : 's'}). Restarting to apply it...`); shutdown(75); }
  };
  setTimeout(check, 15000);
  setInterval(check, AUTO_UPDATE_MINUTES * 60e3);
  console.log(`Auto-update is on: checking for new code every ${AUTO_UPDATE_MINUTES} minute(s).`);
}
