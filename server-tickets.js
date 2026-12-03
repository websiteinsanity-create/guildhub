'use strict';
// Ticket Center (officers only): bug reports, improvements, feature requests and feedback for GuildHub,
// Shotcaller and the Alliance Bridge.
//
// Storage (DATA_DIR volume, separate from db.json so the existing backup/restore, Security Ledger and member
// rules are untouched):
//   DATA_DIR/tickets.json                      ticket metadata, notes and history (no file contents)
//   DATA_DIR/ticket-files/<TKT-id>/<att-id>.*  attachments as uploaded (0600), never served publicly
// tickets.json is written atomically (unique temp file, fsync, rename, directory fsync). An unreadable file is
// never overwritten: the Ticket Center reports itself unavailable and the rest of GuildHub keeps running.
//
// Authorization: every ticket route is an officer route of the main router (live role decision per request, support
// and read-only sessions refused here as well). The Attachment Privacy Review and the protected operator backup
// (Decision 17, K2) are administrator routes: admin.needAdmin (ARCHITECTURE-FREEZE-R 3.1) on every request; an admin
// is not automatically an officer and an officer is never automatically an admin.
//
// Former officers (Decision 16): officer loss - kick, departure, ban, lock (privacy.accessState) or a confirmed
// demotion (hooks.authorizationChanged, authoritative only) - ends Ticket Center access at once (live checks) and starts
// an attribution window of retention.get('officerAttribution') days, fixed at the time of the loss. Regaining the
// officer role within the window cancels it; at expiry the person becomes "Not Available Officer" (tickets-privacy.js),
// free text is queued for review and attachments are restricted until an administrator reviewed them. Outages never
// count. DATA_DIR/ticket-privacy.json keeps the windows and one-way markers of anonymized identities; it is not part of
// the ticket backup, so restoring older tickets cannot bring a name back.
//
// Identity lifecycle: install() returns identityErased(payload), registered by server.js on
// hooks.identityErased. An erasure decided by the general lifecycle (departure, kick, ban, data-subject request)
// anonymizes the person at once - no Ticket Center grace period - using the names in the payload, so it works
// when the account record is already gone. See TICKET-CENTER.md "Identity lifecycle".
//
// Retention: officer-triggered permanent ticket deletion and attachment deletion; unresolved restricted attachments
// are deleted at their review deadline (review start + retention.get('unreviewedAttachments') days, Decision 17/18)
// unless an administrator recorded an exception with a reason. Closed tickets and unreferenced files only when
// TICKET_CLOSED_RETENTION_DAYS or TICKET_UNREFERENCED_RETENTION_DAYS is set (technical tickets are policy-managed
// "while relevant"). Automatic personal-data jobs run only while maintenance.allows('personal-data-job').
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const exporter = require('./tickets-export');
const privacy = require('./tickets-privacy');

const STATUSES = ['Open', 'In Review', 'Planned', 'In Progress', 'Resolved', 'Closed', 'On Hold', 'Rejected', 'Reopened'];
const ACTIVE = ['Open', 'In Review', 'Planned', 'In Progress', 'On Hold', 'Reopened'];
// Allowed status changes. Finished tickets (Resolved/Rejected) can be closed or reopened; Closed only reopened.
const TRANSITIONS = Object.fromEntries([
  ...ACTIVE.map((s) => [s, ['In Review', 'Planned', 'In Progress', 'On Hold', 'Resolved', 'Rejected'].filter((x) => x !== s)]),
  ['Resolved', ['Closed', 'Reopened']], ['Rejected', ['Closed', 'Reopened']], ['Closed', ['Reopened']],
]);
const TYPES = ['Bug Report', 'Improvement', 'Feature Request', 'General Feedback'];
const PRIORITIES = ['Low', 'Medium', 'High', 'Critical'];
const PROJECTS = ['GuildHub', 'Shotcaller', 'Alliance Bridge'];
const ENVIRONMENTS = ['Unknown', 'LIVE', 'TEST'];
const TEXT = { title: 160, description: 8000, steps: 8000, expected: 4000, actual: 4000, notes: 8000, diagnostics: 16000, module: 120, shotcallerVersion: 60 };
// r8 item 12 (owner approval "Additional ticket privacy"): the free-text fields that can be flagged as personal content.
// The title, module and version fields are kept as technical identifiers (names in them are replaced automatically).
const PERSONAL_TEXT = ['description', 'steps', 'expected', 'actual', 'notes', 'diagnostics'];
const TEXT_WITHHELD = '[Withheld until an administrator completes the privacy review of this text]';
const TEXT_REMOVED = '[Removed: personal free text that was not reviewed before the privacy review deadline]';
const LIMITS = { tickets: 5000, attachments: 10, imageBytes: 2 * 1024 * 1024, logBytes: 512 * 1024, comments: 300, imageSide: 10000, file: 40e6 };
const ID = /^TKT-\d{4,6}$/, ATT = /^[a-f0-9]{16}$/, HASH = /^[a-f0-9]{64}$/;
// Decision 18 / K3 bounds of the two retention categories used here (the settings module enforces them as well).
const BOUNDS = { officerAttribution: [1, 14, 30], unreviewedAttachments: [1, 14, 30] };
const SWEEP_MS = 5 * 60e3;
const RETENTION_MS = 60 * 60e3;
const DAY = 86400e3;
const NAME_ONLY = '\u0000name:';         // pseudo key of a name-only anonymization target (never a real account key)

const now = () => new Date().toISOString();
const text = (v, max) => String(v ?? '').replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim().slice(0, max);
const person = (u) => ({ key: String(u.key ?? u.name ?? ''), name: text(u.name, 80) || 'Officer' });
const sameDir = (a, b) => path.resolve(a) === path.resolve(b);

function fsyncDir(dir) { try { const fd = fs.openSync(dir, 'r'); try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); } } catch { /* not supported on every platform */ } }
function writeAtomic(file, data) {
  const tmp = file + '.tmp-' + crypto.randomBytes(6).toString('hex');
  let fd;
  try {
    fd = fs.openSync(tmp, 'wx', 0o600);
    fs.writeFileSync(fd, data); fs.fsyncSync(fd); fs.closeSync(fd); fd = undefined;
    fs.renameSync(tmp, file);
    fsyncDir(path.dirname(file));
  } catch (e) {
    if (fd !== undefined) try { fs.closeSync(fd); } catch {}
    try { fs.unlinkSync(tmp); } catch {}
    throw e;
  }
}

// ---------------------------------------------------------------- upload validation
function pngInfo(b) {
  if (b.length < 33 || !b.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')) || b.toString('latin1', 12, 16) !== 'IHDR') return null;
  let off = 8, end = false;
  while (off + 12 <= b.length) { const len = b.readUInt32BE(off), type = b.toString('latin1', off + 4, off + 8); off += 12 + len; if (off > b.length) return null; if (type === 'IEND') { end = true; break; } }
  return end ? { w: b.readUInt32BE(16), h: b.readUInt32BE(20), ext: 'png' } : null;
}
function jpegInfo(b) {
  if (b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8 || b[b.length - 2] !== 0xff || b[b.length - 1] !== 0xd9) return null;
  let off = 2;
  while (off + 9 < b.length) {
    if (b[off] !== 0xff) return null;
    const m = b[off + 1], len = b.readUInt16BE(off + 2);
    if ((m >= 0xc0 && m <= 0xcf) && ![0xc4, 0xc8, 0xcc].includes(m)) return { w: b.readUInt16BE(off + 7), h: b.readUInt16BE(off + 5), ext: 'jpg' };
    if (len < 2) return null;
    off += 2 + len;
  }
  return null;
}
function classify(name, data) {
  const img = pngInfo(data) || jpegInfo(data);
  if (img) {
    if (data.length > LIMITS.imageBytes) return { error: 'Screenshots may be at most 2 MB.' };
    if (!img.w || !img.h || img.w > LIMITS.imageSide || img.h > LIMITS.imageSide) return { error: 'Screenshot dimensions are not supported.' };
    return { kind: 'image', ext: img.ext };
  }
  if (/\.(log|txt)$/i.test(name)) {
    if (data.length > LIMITS.logBytes) return { error: 'Log files may be at most 512 KB.' };
    if (data.includes(0)) return { error: 'Log files must be plain text.' };
    const s = data.toString('utf8');
    if (Buffer.from(s, 'utf8').length !== data.length || s.includes('�')) return { error: 'Log files must be UTF-8 text.' };
    return { kind: 'log', ext: 'log' };
  }
  return { error: 'Use PNG or JPEG screenshots, or .log/.txt text files.' };
}
// Display name only (never used as a path): last path segment, no control or reserved characters.
const displayName = (n, ext) => (text(String(n ?? '').split(/[\\/]/).pop(), 120).replace(/[<>:"|?*]/g, '_').replace(/^\.+/, '') || 'attachment.' + ext);

// Valid {hash: {at}} entries only (one-way markers of anonymized identities).
const erasedMap = (v) => Object.fromEntries(Object.entries(v && typeof v === 'object' && !Array.isArray(v) ? v : {})
  .filter(([h, e]) => HASH.test(h) && e && Number.isFinite(Date.parse(e.at))).map(([h, e]) => [h, { at: String(e.at) }]));
// Valid {hmac: {at, len, cs}} name markers.
const nameMap = (v) => Object.fromEntries(Object.entries(v && typeof v === 'object' && !Array.isArray(v) ? v : {})
  .filter(([h, e]) => HASH.test(h) && e && Number.isFinite(Date.parse(e.at)) && Number.isInteger(e.len) && e.len >= 3 && e.len <= 80)
  .map(([h, e]) => [h, { at: String(e.at), len: e.len, cs: !!e.cs }]));
// Retention periods: whole days 1-36500, or unset. Nothing is invented: unset or invalid = awaiting-policy (off).
function retentionDays(v, name) {
  if (v === undefined || v === null || v === '') return { state: 'awaiting-policy', days: null, env: name };
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1 || n > 36500) {
    console.warn(`[tickets] ${name} must be a whole number of days (1-36500); automatic clean-up stays off`);
    return { state: 'awaiting-policy', days: null, env: name, invalid: true };
  }
  return { state: 'configured', days: n, env: name };
}
// retention.get() is always within bounds by contract; checked again so a broken settings module fails safe (default).
function boundedDays(settings, category) {
  const [min, def, max] = BOUNDS[category];
  let v; try { v = settings.get(category); } catch { v = def; }
  return Number.isInteger(v) && v >= min && v <= max ? v : def;
}
const iso = (ms) => new Date(ms).toISOString();

module.exports = function install({ route, need, dataDir, version, audit, officerKeys = () => [], userName = () => null, loginEnabled = () => true, now: clock = now,
  identity = () => null, anonymizeGraceHours,
  knownNames = () => [],   // r9 item 10: names of known users and characters (INS-026 detection); a throw blocks the export
  // Frozen interfaces (ARCHITECTURE-FREEZE-R 3.1-3.4). Defaults fail closed for admin and never claim a lock.
  accessState = () => 'unknown',
  retentionSettings = { get: (c) => BOUNDS[c][1] },
  admin = { needAdmin: async () => { throw Object.assign(new Error('Administrator only.'), { status: 403 }); } },
  maintenance = { allows: () => true },
  // Optional: () => [ISO time of every deletion tombstone in the privacy store] or null when the store is unavailable.
  // Used to verify restored ticket data against the store (GH-X07).
  erasureLog = null,
  // Optional: (accountKey) => time (ms or ISO) of the privacy-store lock of this account, or null. The lock lives
  // outside DATA_DIR, so an attribution window recomputed after a ticket restore keeps its original start (D16/D18).
  lossAt = () => null,
  // Optional: (accountKey) => ISO time of a deletion tombstone held by the privacy store (outside DATA_DIR), or null.
  // Lets the Ticket Center re-anonymize restored tickets even if ticket-privacy.json was lost as well.
  erasedAt = () => null,
  retention = { closedDays: process.env.TICKET_CLOSED_RETENTION_DAYS, reviewScreenshotDays: process.env.TICKET_REVIEW_SCREENSHOT_RETENTION_DAYS,
    unreferencedDays: process.env.TICKET_UNREFERENCED_RETENTION_DAYS } }) {
  const file = path.join(dataDir, 'tickets.json');
  const filesDir = path.join(dataDir, 'ticket-files');
  const privacyFile = path.join(dataDir, 'ticket-privacy.json');
  if (anonymizeGraceHours !== undefined && anonymizeGraceHours !== null && String(anonymizeGraceHours).trim() !== '')
    console.warn('[tickets] TICKET_ANONYMIZE_GRACE_HOURS is superseded by the officerAttribution retention setting (Decision 16/18) and is ignored.');
  const attributionDays = () => boundedDays(retentionSettings, 'officerAttribution');
  const reviewDays = () => boundedDays(retentionSettings, 'unreviewedAttachments');
  const allowsJobs = () => { try { return maintenance.allows('personal-data-job') === true; } catch { return false; } };
  const accessOf = (key) => { try { return String(accessState(String(key)) || 'unknown'); } catch { return 'unknown'; } };
  let db = { format: 1, next: 1, enabled: true, tickets: [], erased: {} }, unavailable = null;

  // ------------------------------------------------------------ load (never overwrites unreadable data)
  function validStore(d) {
    if (!d || typeof d !== 'object' || !Array.isArray(d.tickets) || !Number.isSafeInteger(d.next) || d.next < 1) return false;
    const ids = new Set();
    for (const t of d.tickets) {
      if (!t || typeof t !== 'object' || !ID.test(t.id) || ids.has(t.id) || !Array.isArray(t.attachments) || !Array.isArray(t.comments) || !Array.isArray(t.history)) return false;
      if (t.attachments.some((a) => !a || !ATT.test(a.id) || !['image', 'log'].includes(a.kind) || !['png', 'jpg', 'log'].includes(a.ext))) return false;
      ids.add(t.id);
    }
    return true;
  }
  const attPath = (t, a) => path.join(filesDir, t.id, a.id + '.' + a.ext);
  try {
    if (fs.existsSync(file)) {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      // Files of the first, unreleased Ticket Center build (base64 inside the JSON) are refused, not converted.
      if (!validStore(parsed)) throw new Error('unsupported or damaged ticket data');
      db = { format: 1, enabled: parsed.enabled !== false, next: parsed.next, tickets: parsed.tickets, erased: erasedMap(parsed.erased),
        ...(typeof parsed.privacyApplied === 'string' ? { privacyApplied: parsed.privacyApplied } : {}),
        ...(parsed.privacyVerified && Number.isFinite(Date.parse(parsed.privacyVerified.latest)) ? { privacyVerified: { latest: String(parsed.privacyVerified.latest) } } : {}) };
      db.next = Math.max(db.next, ...db.tickets.map((t) => Number(t.id.slice(4)) + 1), 1);
    }
  } catch (e) {
    unavailable = 'Ticket data could not be read (' + (e.code || e.message) + '). The file was left untouched; restore it from a backup.';
    console.error('[tickets] ' + unavailable);
  }
  // Attachment files that no ticket references (an interrupted upload, or a tickets.json restored from an older
  // backup) are moved aside - never deleted - so a mismatched restore cannot destroy evidence.
  if (!unavailable) {
    try {
      fs.mkdirSync(filesDir, { recursive: true, mode: 0o700 });
      const referenced = new Set(db.tickets.flatMap((t) => t.attachments.map((a) => path.relative(filesDir, attPath(t, a)))));
      const stray = [];
      for (const d of fs.readdirSync(filesDir, { withFileTypes: true })) {
        if (!d.isDirectory() || !ID.test(d.name)) continue;
        for (const f of fs.readdirSync(path.join(filesDir, d.name))) if (!referenced.has(path.join(d.name, f))) stray.push(path.join(d.name, f));
      }
      if (stray.length) {
        const aside = path.join(filesDir, '.unreferenced', new Date().toISOString().replace(/[:.]/g, '-'));
        for (const rel of stray) { fs.mkdirSync(path.dirname(path.join(aside, rel)), { recursive: true, mode: 0o700 }); fs.renameSync(path.join(filesDir, rel), path.join(aside, rel)); }
        console.warn(`[tickets] ${stray.length} unreferenced attachment file(s) moved to ${path.relative(dataDir, aside)} (not deleted)`);
      }
    } catch (e) { console.error('[tickets] attachment folder check failed:', e.code || e.message); }
  }

  // ------------------------------------------------------------ former-officer registry (never overwritten if unreadable)
  // names/nameKey: keyed name markers of identity-lifecycle erasures (see tickets-privacy.js nameMarker).
  let reg = { format: 1, erased: {}, pending: {}, names: {}, nameKey: null }, regFile = 'missing';
  try {
    if (fs.existsSync(privacyFile)) {
      const r = JSON.parse(fs.readFileSync(privacyFile, 'utf8'));
      if (!r || typeof r !== 'object' || !r.erased || !r.pending) throw new Error('damaged');
      const nameKey = typeof r.nameKey === 'string' && HASH.test(r.nameKey) ? r.nameKey : null;
      reg = { format: 1, erased: erasedMap(r.erased), pending: Object.fromEntries(Object.entries(r.pending).filter(([h, p]) => HASH.test(h) && p && Number.isFinite(Date.parse(p.since)))
        .map(([h, p]) => [h, { since: String(p.since), reason: String(p.reason || ''), ...(Number.isFinite(Date.parse(p.until)) ? { until: String(p.until) } : {}) }])), names: nameKey ? nameMap(r.names) : {}, nameKey };
      regFile = 'ok';
    }
  } catch (e) {
    const aside = privacyFile + '.unreadable-' + new Date().toISOString().replace(/[:.]/g, '-');
    try { fs.renameSync(privacyFile, aside); } catch {}
    regFile = 'unreadable';
    console.error(`[tickets] ${path.basename(privacyFile)} could not be read (${e.code || e.message}); kept as ${path.basename(aside)}. Anonymization markers stored in tickets.json still apply.`);
  }
  // Markers live in both files: whichever survived a restore keeps the anonymization.
  const regMissing = Object.keys(db.erased).filter((h) => !reg.erased[h]).length;
  reg.erased = { ...db.erased, ...reg.erased };
  const saveReg = () => { try { writeAtomic(privacyFile, JSON.stringify(reg)); return true; } catch (e) { console.error('[tickets] ticket-privacy.json could not be saved:', e.code || e.message); return false; } };
  if (regMissing && !unavailable) saveReg();        // a lost or older ticket-privacy.json gets the markers back from tickets.json
  const markerDigest = () => (Object.keys(reg.names).length || Object.keys(reg.erased).length
    ? crypto.createHash('sha256').update(JSON.stringify([Object.keys(reg.erased).sort(), Object.keys(reg.names).sort()])).digest('hex') : null);
  function addNameMarker(name, at) {
    const n = String(name ?? '').trim();
    if (n.length < 3 || n.length > 80 || n === privacy.ANON || privacy.STOP.has(n.toLowerCase())) return false;
    if (!reg.nameKey) reg.nameKey = crypto.randomBytes(32).toString('hex');
    const m = privacy.nameMarker(reg.nameKey, n);
    if (reg.names[m.hash]) return false;
    reg.names[m.hash] = { at, len: m.len, cs: m.cs };
    return true;
  }

  function commit(next) {
    const json = JSON.stringify(next);
    need(Buffer.byteLength(json) <= LIMITS.file, 507, 'Ticket storage is full.');
    try { writeAtomic(file, json); } catch (e) { console.error('[tickets] save failed:', e.code || e.message); need(false, 503, 'The ticket could not be saved. Nothing was changed.'); }
    db = next;
  }
  const clone = () => structuredClone(db);
  const find = (d, id) => { need(typeof id === 'string' && ID.test(id), 404, 'Ticket not found.'); const t = d.tickets.find((x) => x.id === id); need(t, 404, 'Ticket not found.'); return t; };
  const record = (t, user, action, at = clock()) => { t.updated = at; t.rev = (t.rev || 0) + 1; t.history.push({ at, author: person(user), action: text(action, 500) }); };
  const checkRev = (t, rev) => need(rev === t.rev, 409, 'This ticket was changed by someone else meanwhile. Reload it and apply your change again.');

  // ------------------------------------------------------------ privacy review state (Decision 17)
  // a.review = { status: 'pending'|'reviewed'|'redacted', since, due, reason, exception?: { reason, at } }
  // a.rewrite = { status: 'pending', since }   (GH-X06: an erasure rewrite of the stored file is not complete)
  // Restricted = review pending or rewrite pending: no download, preview, export or ZIP; only the admin review.
  const restricted = (a) => a.review?.status === 'pending' || a.rewrite?.status === 'pending';
  // Starts the review obligation of one attachment. An open obligation keeps its start and its fixed deadline.
  function obligate(a, at, why) {
    if (a.review?.status === 'pending') return false;
    a.review = { status: 'pending', since: at, due: iso(Date.parse(at) + reviewDays() * DAY), reason: why };
    return true;
  }
  // r8 item 12: a text review covers the flagged personal items { fields, comments } and carries the same fixed deadline
  // as an attachment review (since + unreviewedAttachments days, never moved later). An open review keeps its start and
  // deadline; items flagged later are added to it.
  function obligateText(t, at, why, items = null) {
    const fields = [...new Set((items && items.fields) || [])].filter((f) => PERSONAL_TEXT.includes(f) && typeof t[f] === 'string' && t[f]);
    const comments = [...new Set((items && items.comments) || [])].filter((id) => t.comments.some((c) => c.id === id));
    if (t.textReview?.status === 'pending') {
      const r = t.textReview, cur = textItems(t);
      r.items = { fields: [...new Set([...cur.fields, ...fields])], comments: [...new Set([...cur.comments, ...comments])] };
      return false;
    }
    t.textReview = { status: 'pending', since: at, due: iso(Date.parse(at) + reviewDays() * DAY), reason: why, items: { fields, comments } };
    return true;
  }
  // The flagged items of a pending review. Reviews recorded before r8 carry no item list: then every personal field and
  // every note from before the review start counts as flagged (fail closed).
  function textItems(t) {
    const r = t.textReview;
    if (r && r.items && Array.isArray(r.items.fields) && Array.isArray(r.items.comments)) return { fields: r.items.fields.slice(), comments: r.items.comments.slice() };
    const since = r && Date.parse(r.since);
    return { fields: PERSONAL_TEXT.filter((f) => typeof t[f] === 'string' && t[f]), comments: t.comments.filter((c) => !Number.isFinite(since) || Date.parse(c.at) <= since).map((c) => c.id) };
  }
  // Restricted free text of a ticket (null when no review is pending): withheld from officer views, edits and exports.
  const textHold = (t) => { if (t.textReview?.status !== 'pending') return null; const it = textItems(t); return { fields: new Set(it.fields), comments: new Set(it.comments) }; };
  const exportable = (t) => {
    const H = textHold(t);
    if (!H) return t;
    const x = { ...t, comments: t.comments.map((c) => (H.comments.has(c.id) ? { ...c, text: TEXT_WITHHELD } : c)) };
    for (const f of H.fields) if (typeof x[f] === 'string') x[f] = TEXT_WITHHELD;
    return x;
  };

  // ------------------------------------------------------------ former officers
  // Run before every Ticket Center request, every few minutes and at start-up (so restored data is anonymized
  // before anything is served). Writes only when something changes; never throws.
  let partsCache = { of: null, map: null };
  const people = () => { if (partsCache.of !== db) partsCache = { of: db, map: privacy.participants(db) }; return partsCache.map; };
  function protectedNames(exceptKey) {
    const names = [];
    for (const k of officerKeys()) if (String(k) !== exceptKey) names.push(userName(k));
    for (const [k, p] of people()) if (k !== exceptKey) names.push(...p.names);
    return names;
  }
  // targets: [{ key, before, reason, manual, names?, hook?, opId?, nameOnly?, markAt? }].
  // opts: { strict } throws instead of logging when the result cannot be saved (identity-lifecycle hook, so the
  // lifecycle keeps its operation pending and retries); { applied } records the marker digest the data now reflects.
  // Returns the number of tickets changed. Idempotent: a repeated call that changes nothing writes nothing.
  //
  // GH-X06 (Decision 17): stored log files are rewritten with a durable pending-rewrite. Phase 1 commits the
  // anonymized ticket text together with `rewrite: pending` on every log that still has to be rewritten (such a file
  // is restricted: no download, preview, export or backup). Phase 2 writes the files; only the ones that were written
  // lose the flag, in a second commit. The completion (privacyApplied digest, erasure audit) is committed only when
  // every required write succeeded; otherwise the attachment stays restricted and pending, the sweep retries it, and in
  // strict mode the hook throws so the lifecycle keeps its operation pending.
  function anonymize(targets, actor, opts = {}) {
    const d = clone(), at = clock(), rewrites = [], changedTickets = new Set(), flagged = new Set(), touched = new Set();
    const reason = (g) => (g.hook ? 'erasure' : g.reason === 'restored' || g.reason === 'tombstone' ? 'restore' : g.manual ? 'manual' : 'officer-loss');
    for (const g of targets) {
      const id = g.nameOnly ? null : identity(g.key);
      g.first = !g.nameOnly && (g.before === Infinity || g.markAt) && !d.erased[privacy.hashKey(g.key)];
      const r = privacy.rules(g.key, [...(people().get(g.key)?.names || []), ...((id && id.names) || []), ...(g.names || [])], protectedNames(g.key));
      g.r = r;
      for (const t of d.tickets) {
        // r8 item 12: which free text of this ticket is the person's (written by them) or mentioned them (changed).
        const snapF = Object.fromEntries(PERSONAL_TEXT.map((f) => [f, t[f]])), snapC = new Map(t.comments.map((c) => [c.id, { text: c.text, key: c.author && c.author.key }]));
        const creator = t.createdBy && t.createdBy.key;
        const res = privacy.anonymizeTicket(t, g.key, r, g.before);
        for (const a of res.logs) rewrites.push({ t, a, r, before: g.before });
        if (!res.changed) {
          // A name shared with an active officer or another participant is not replaced (it may mean them), but
          // the attachments of tickets mentioning it are still put up for a privacy review - once, at the erasure.
          if (g.first && privacy.mentions(t, r.ambiguous, g.before)) {
            for (const a of t.attachments) if (obligate(a, at, 'ambiguous-name')) flagged.add(t);
          }
          continue;
        }
        changedTickets.add(t);
        // Screenshots and logs may still show the person (names, avatars, identifiers): restricted until an
        // administrator reviewed them (Decision 17). This includes files other officers uploaded to a ticket that
        // merely mentions the person. Free text is queued for a separate review (Decision 16).
        for (const a of t.attachments) if (Date.parse(a.at) <= g.before) obligate(a, at, reason(g));
        const dueAt = (x) => { const ms = Date.parse(x); return !Number.isFinite(ms) || ms <= g.before; };
        const own = creator != null && String(creator) === String(g.key) && dueAt(t.created);
        obligateText(t, at, reason(g), {
          fields: PERSONAL_TEXT.filter((f) => t[f] !== snapF[f] || own),
          comments: t.comments.filter((c) => { const b = snapC.get(c.id); return !!b && (b.text !== c.text || (b.key != null && String(b.key) === String(g.key) && dueAt(c.at))); }).map((c) => c.id) });
        g.tickets = (g.tickets || 0) + 1; g.mentions = (g.mentions || 0) + res.mentions;
      }
    }
    // Stored log files, grouped per file (several targets may apply to the same log).
    const byAtt = new Map();
    for (const x of rewrites) { const k = x.t.id + '/' + x.a.id; if (!byAtt.has(k)) byAtt.set(k, { t: x.t, a: x.a, rules: [] }); byAtt.get(k).rules.push(x.r); }
    const jobs = [];
    let rewriteFailed = 0;
    for (const j of byAtt.values()) {
      let before;
      try { before = fs.readFileSync(attPath(j.t, j.a), 'utf8'); }
      catch (e) {
        if (e.code === 'ENOENT') { if (j.a.rewrite) { delete j.a.rewrite; touched.add(j.t); } continue; }
        console.error('[tickets] log anonymization: file not readable, kept restricted:', e.code || e.message);
        if (!j.a.rewrite) { j.a.rewrite = { status: 'pending', since: at }; touched.add(j.t); }
        rewriteFailed++; continue;
      }
      let after = before;
      for (const r of j.rules) after = privacy.scrub(after, r, { n: 0 });
      if (after === before) { if (j.a.rewrite) { delete j.a.rewrite; touched.add(j.t); } continue; }
      if (!j.a.rewrite) { j.a.rewrite = { status: 'pending', since: at }; touched.add(j.t); }
      if (obligate(j.a, at, 'erasure-rewrite')) touched.add(j.t);
      j.buf = Buffer.from(after, 'utf8'); jobs.push(j);
    }
    const marking = targets.filter((g) => !g.nameOnly && (g.before === Infinity || g.markAt));
    const newMarkers = marking.filter((g) => g.first);
    // Keyed name markers for every marked identity, so a failed rewrite can be retried and an older restored backup is
    // found again even when the names were never in an identity-lifecycle payload.
    let regDirty = false;
    for (const g of marking) for (const n of g.r.names) if (addNameMarker(n, g.markAt || at)) regDirty = true;
    const applied = opts.applied !== undefined && d.privacyApplied !== opts.applied;
    const phase1 = !!(changedTickets.size || flagged.size || newMarkers.length || applied || touched.size || regDirty);
    if (!phase1 && !jobs.length) {
      if (rewriteFailed && opts.strict) throw new Error(`Ticket Center: ${rewriteFailed} attachment file(s) could not be read; kept restricted and pending`);
      return 0;
    }
    const hookRun = targets.some((g) => g.hook);
    for (const t of changedTickets) {
      t.rev = (t.rev || 0) + 1;      // open editors and reviewed exports of this ticket become stale (409)
      t.history.push({ at, author: { ...privacy.SYSTEM }, action: (hookRun ? 'A person was anonymized after a privacy erasure' : 'A former officer was anonymized' + (actor ? ' (requested by an officer)' : ''))
        + '. Screenshots need a privacy review before export.' });
    }
    for (const t of flagged) if (!changedTickets.has(t)) {
      t.rev = (t.rev || 0) + 1;
      t.history.push({ at, author: { ...privacy.SYSTEM }, action: 'A person with a name that also appears here was anonymized. Screenshots need a privacy review before export.' });
    }
    for (const t of touched) if (!changedTickets.has(t) && !flagged.has(t)) t.rev = (t.rev || 0) + 1;
    for (const g of marking) { const h = privacy.hashKey(g.key), m = { at: g.markAt || at }; d.erased[h] = m; reg.erased[h] = m; delete reg.pending[h]; }
    const complete = () => {
      if (opts.applied !== undefined) return opts.applied || null;
      if (hookRun || marking.length) return markerDigest() || undefined;
      return undefined;
    };
    const setApplied = (x) => { const v = complete(); if (v === null) delete x.privacyApplied; else if (v !== undefined) x.privacyApplied = v; };
    if (!jobs.length && !rewriteFailed) setApplied(d);
    else if (opts.applied !== undefined || hookRun || marking.length) delete d.privacyApplied;     // not complete yet: a later scan must run
    if (phase1) {
      try { commit(d); } catch (e) {
        console.error('[tickets] anonymization not saved, will retry:', e.message);
        if (opts.strict) throw e;
        return 0;
      }
      if (!saveReg() && opts.strict) throw new Error('ticket-privacy.json could not be saved');
    }
    // Phase 2: the files themselves.
    if (jobs.length) {
      const done = [];
      for (const j of jobs) {
        try { writeAtomic(attPath(j.t, j.a), j.buf); done.push(j); }
        catch (e) { rewriteFailed++; console.error('[tickets] log anonymization failed; the file stays restricted and pending:', e.code || e.message); }
      }
      if (done.length) {
        const d2 = clone();
        for (const j of done) {
          const a = d2.tickets.find((x) => x.id === j.t.id)?.attachments.find((x) => x.id === j.a.id);
          if (!a) continue;
          delete a.rewrite; a.size = j.buf.length; a.sha256 = crypto.createHash('sha256').update(j.buf).digest('hex');
        }
        if (!rewriteFailed) setApplied(d2);
        try { commit(d2); } catch (e) { console.error('[tickets] rewrite completion not saved; files stay restricted until the next sweep:', e.message); rewriteFailed++; }
      }
    }
    for (const g of marking) if (g.first || (g.before === Infinity && g.tickets)) {
      const pending = rewriteFailed ? `; ${rewriteFailed} attachment rewrite(s) failed - the files stay restricted and pending` : '';
      audit(actor || null, (g.hook ? 'ticket.privacy.erasure' : 'ticket.privacy.anonymize') + (rewriteFailed ? '.pending' : ''), { type: 'ticket', name: 'Ticket Center' }, g.hook
        ? `GuildHub applied an identity erasure in the Ticket Center (${g.reason}; ${g.tickets || 0} ticket(s)${g.opId ? '; operation ' + g.opId : ''}${pending}). Names and Discord ID were removed.`
        : `${actor ? actor.name : 'GuildHub'} anonymized a former officer in the Ticket Center (${g.manual ? 'manual' : g.reason}; ${g.tickets || 0} ticket(s)${pending}). Name and Discord ID were removed.`);
    }
    if (rewriteFailed && opts.strict) throw new Error(`Ticket Center: ${rewriteFailed} attachment rewrite(s) failed; kept restricted and pending`);
    return changedTickets.size + [...flagged].filter((t) => !changedTickets.has(t)).length;
  }

  // Restored older tickets (or log files) may still contain names or Discord IDs of people erased through the
  // identity lifecycle who never were ticket participants. When the marker set differs from the one tickets.json
  // was last brought in line with, every text is searched for the keyed name markers and ID markers.
  function restoreScan() {
    const digest = markerDigest();
    if ((db.privacyApplied || null) === digest) return 0;
    const names = new Map(), ids = new Map();
    const look = (s) => {
      if (typeof s !== 'string' || !s) return;
      for (const f of privacy.discoverNames(s, reg.names, reg.nameKey)) if (!names.has(f.name)) names.set(f.name, reg.names[f.hash].at);
      for (const m of s.matchAll(/(?<!\d)\d{15,25}(?!\d)/g)) { const e = reg.erased[privacy.hashKey(m[0])]; if (e && !ids.has(m[0])) ids.set(m[0], e.at); }
    };
    for (const t of db.tickets) {
      for (const f of privacy.TEXT_FIELDS) look(t[f]);
      for (const c of t.comments) look(c.text);
      for (const h of t.history) look(h.action);
      for (const a of t.attachments) {
        look(a.name);
        if (a.kind === 'log') { try { look(fs.readFileSync(attPath(t, a), 'utf8')); } catch {} }
      }
    }
    const targets = [...[...names].map(([n, at]) => ({ key: NAME_ONLY + n, names: [n], before: Date.parse(at), reason: 'restored', nameOnly: true })),
      ...[...ids].map(([k, at]) => ({ key: k, before: Date.parse(at), reason: 'restored' }))];
    return anonymize(targets, null, { applied: digest });
  }
  // Records a confirmed officer loss. The attribution window is fixed at the time of the loss and never extended:
  // a later loss of another kind keeps the earlier start and deadline (Decision 16/18).
  function recordLoss(h, sinceMs, why) {
    const p = reg.pending[h];
    if (p && p.until) { if (p.reason === why) return false; reg.pending[h] = { ...p, reason: why }; return true; }
    const since = p ? Math.min(sinceMs, Date.parse(p.since)) : sinceMs;
    reg.pending[h] = { since: iso(since), reason: why, until: iso(since + attributionDays() * DAY) };
    return true;
  }
  // Restricted attachments from data written before Decision 17 (no fixed deadline yet) get one now, once.
  function fixDeadlines() {
    let d = null;
    for (const t of db.tickets) for (const a of t.attachments) if (a.review?.status === 'pending' && !Number.isFinite(Date.parse(a.review.due))) {
      d = d || clone();
      const x = d.tickets.find((y) => y.id === t.id).attachments.find((y) => y.id === a.id);
      const since = Number.isFinite(Date.parse(x.review.since)) ? Date.parse(x.review.since) : Date.parse(clock());
      x.review = { ...x.review, since: iso(since), due: iso(since + reviewDays() * DAY), reason: x.review.reason || 'officer-loss' };
    }
    if (d) { try { commit(d); } catch (e) { console.error('[tickets] review deadlines not saved:', e.message); } }
  }
  // GH-X06 retry: logs whose erasure rewrite failed are scanned with the stored markers and rewritten. A file whose
  // content no longer matches any marker is released from the rewrite flag (it stays under privacy review).
  function retryRewrites() {
    const open = db.tickets.flatMap((t) => t.attachments.filter((a) => a.rewrite?.status === 'pending').map((a) => ({ t, a })));
    if (!open.length) return 0;
    const names = new Map(), ids = new Map();
    for (const { t, a } of open) {
      let s0; try { s0 = fs.readFileSync(attPath(t, a), 'utf8'); } catch { continue; }
      for (const f of privacy.discoverNames(s0, reg.names, reg.nameKey)) if (!names.has(f.name)) names.set(f.name, reg.names[f.hash].at);
      for (const m of s0.matchAll(/(?<!\d)\d{15,25}(?!\d)/g)) { const e = reg.erased[privacy.hashKey(m[0])]; if (e && !ids.has(m[0])) ids.set(m[0], e.at); }
    }
    const targets = [...[...names].map(([n]) => ({ key: NAME_ONLY + n, names: [n], before: Infinity, reason: 'restored', nameOnly: true })),
      ...[...ids].map(([k]) => ({ key: k, before: Infinity, reason: 'restored', nameOnly: true, names: [] }))];
    // Nothing found: a no-op target still runs the file check, which releases flags of files that are clean by now.
    if (!targets.length) targets.push({ key: NAME_ONLY + 'retry', names: [], before: Infinity, reason: 'restored', nameOnly: true });
    return anonymize(targets, null, {});
  }
  // GH-X07: restored ticket data is verified against the privacy store. Every tombstone of the store must be covered by
  // a marker of this Ticket Center (the lifecycle writes the tombstone before it calls the hook, so a marker is never
  // older than its tombstone). If the newest tombstone is newer than every marker the Ticket Center holds (both marker
  // copies lost or rolled back, or the hook never completed), text- and log-only mentions cannot be found by markers:
  // every ticket with content from before that tombstone is queued for review and its attachments are restricted.
  let verify = { state: 'not-wired', at: null };
  function verifyRestore() {
    if (typeof erasureLog !== 'function') return 0;
    let log = null;
    try { log = erasureLog(); } catch (e) { console.error('[tickets] privacy store check failed:', e.message); }
    if (log === null || log === undefined) { verify = { state: 'unavailable', at: clock() }; return 0; }
    const times = (Array.isArray(log) ? log : []).map((x) => Date.parse(x)).filter(Number.isFinite);
    if (!times.length) { verify = { state: 'verified', at: clock(), tombstones: 0 }; return 0; }
    const latest = Math.max(...times), known = db.privacyVerified ? Date.parse(db.privacyVerified.latest) : -Infinity;
    if (latest <= known) { if (verify.state !== 'queued') verify = { state: 'verified', at: clock(), tombstones: times.length }; return 0; }
    const marks = Object.values(reg.erased).map((e) => Date.parse(e.at)).filter(Number.isFinite);
    const covered = Math.max(-Infinity, ...marks);
    const d = clone(), at = clock();
    let queued = 0;
    // Heuristic (documented): every hook run leaves an identity marker no older than its tombstone, so both the newest
    // marker time and the marker count must reach the store's. Tombstone and marker keys cannot be matched one to one.
    if (covered < latest || marks.length < times.length) {
      const due = (x) => { const ms = Date.parse(x); return !Number.isFinite(ms) || ms <= latest; };
      for (const t of d.tickets) {
        const old = due(t.created) || t.comments.some((c) => due(c.at)) || t.history.some((h) => due(h.at)) || t.attachments.some((a) => due(a.at));
        if (!old) continue;
        let q = obligateText(t, at, 'restore-unverified', { fields: due(t.created) ? PERSONAL_TEXT : [], comments: t.comments.filter((c) => due(c.at)).map((c) => c.id) });
        for (const a of t.attachments) if (due(a.at) && obligate(a, at, 'restore-unverified')) q = true;
        if (q) { queued++; t.rev = (t.rev || 0) + 1; t.history.push({ at, author: { ...privacy.SYSTEM }, action: 'Restored data could not be verified against the privacy erasure records. Text and attachments wait for an administrator privacy review.' }); }
      }
    }
    d.privacyVerified = { latest: iso(latest) };
    try { commit(d); } catch (e) { console.error('[tickets] restore verification not saved:', e.message); return 0; }
    verify = { state: queued ? 'queued' : 'verified', at, tombstones: times.length, queued };
    if (queued) audit(null, 'ticket.privacy.restore-review', { type: 'ticket', name: 'Ticket Center' }, `Restored Ticket Center data predates ${times.length > 1 ? 'privacy erasures' : 'a privacy erasure'} without matching markers; ${queued} ticket(s) were queued for an administrator privacy review.`);
    return queued;
  }
  function sweep() {
    if (unavailable) return;
    try {
      const nowMs = Date.parse(clock()), targets = [], jobs = allowsJobs();
      let regChanged = false;
      for (const [key, info] of people()) {
        const h = privacy.hashKey(key), id = identity(key), state = privacy.identityState(id, id ? accessOf(key) : 'unknown');
        // 0. The privacy store holds a deletion tombstone the Ticket Center has no marker for (ticket-privacy.json
        // and the markers in tickets.json were both lost or rolled back): anonymize what predates the tombstone.
        if (!reg.erased[h]) {
          let tomb = null;
          try { tomb = erasedAt(key); } catch (e) { console.error('[tickets] tombstone lookup failed:', e.message); }
          if (tomb && Number.isFinite(Date.parse(tomb))) { targets.push({ key, before: Date.parse(tomb), markAt: iso(Date.parse(tomb)), reason: 'tombstone' }); continue; }
        }
        // 1. Restored older data: anonymized again, but only what dates from before the anonymization (someone who
        // came back keeps what they wrote since).
        if (reg.erased[h] && info.first <= reg.erased[h].at) targets.push({ key, before: Date.parse(reg.erased[h].at), reason: 'restored' });
        // 2. Lawful or expired erasure decided by the lifecycle: at once (the hook normally did this already).
        if (state === 'erased') { if (!reg.erased[h]) targets.push({ key, before: Infinity, reason: 'erasure' }); continue; }
        // 3. Officer again (regained within the window): attribution restored.
        if (state === 'officer') {
          if (reg.pending[h]) { delete reg.pending[h]; regChanged = true; audit(null, 'ticket.privacy.reinstated', { type: 'ticket', name: 'Ticket Center' }, 'A former officer regained officer access within the attribution window; ticket attribution was kept.'); }
          continue;
        }
        // 4. Confirmed permanent loss: kick (from its recorded time), departure, missing account, lock or ban.
        if (privacy.LOST.has(state)) {
          const kickedAt = id.kickedAt && (state === 'kicked' || id.kicked) ? Date.parse(id.kickedAt) : NaN;
          let locked = NaN;
          try { const v = lossAt(key); locked = typeof v === 'number' ? v : Date.parse(v); } catch {}
          if (recordLoss(h, Math.min(nowMs, ...[kickedAt, locked].filter(Number.isFinite)), state)) regChanged = true;
        }
        // A member without officer rights and without a confirmed loss: a stale role check (outage) or never an
        // officer. Nothing happens; only hooks.authorizationChanged can confirm a demotion.
        const p = reg.pending[h];
        if (!p) continue;
        if (!p.until) { p.until = iso(Date.parse(p.since) + attributionDays() * DAY); regChanged = true; }   // window from an older build: fixed now
        if (jobs && nowMs >= Date.parse(p.until)) targets.push({ key, before: Infinity, reason: p.reason });
      }
      const done = targets.length ? anonymize(targets.filter((g, i) => !(g.before !== Infinity && targets.some((x, j) => j !== i && x.key === g.key && x.before === Infinity))), null) : 0;
      if (regChanged && !done) saveReg();
      restoreScan();
      fixDeadlines();
      retryRewrites();
      verifyRestore();
    } catch (e) { console.error('[tickets] former-officer check failed:', e.message); }
  }

  // ------------------------------------------------------------ hooks.authorizationChanged (Decision 16, Q4)
  // payload { key, wasOfficer, isOfficer, authoritative, at }. Only an authoritative observation counts: Discord
  // errors, timeouts and stale roles never start a window. Officer loss while staying a member (demotion) starts the
  // attribution window; it never locks or erases member data (Q4). Regaining the officer role within the window
  // cancels it. Access itself is revoked by the router's live officer check on every request. Never throws.
  function authorizationChanged(payload) {
    try {
      if (!payload || typeof payload !== 'object' || payload.authoritative !== true) return { ignored: true };
      const key = typeof payload.key === 'string' || typeof payload.key === 'number' ? String(payload.key).trim() : '';
      if (!key || key.startsWith('\u0000')) return { ignored: true };
      const h = privacy.hashKey(key);
      const atMs = Number.isFinite(Number(payload.at)) && Number(payload.at) > 0 ? Number(payload.at) : Number.isFinite(Date.parse(payload.at)) ? Date.parse(payload.at) : Date.parse(clock());
      if (payload.isOfficer === true) {
        if (!reg.pending[h]) return { pending: false };
        delete reg.pending[h];
        saveReg();
        audit(null, 'ticket.privacy.reinstated', { type: 'ticket', name: 'Ticket Center' }, 'A former officer regained officer access within the attribution window; ticket attribution was kept.');
        return { pending: false, reinstated: true };
      }
      if (payload.wasOfficer !== true || payload.isOfficer !== false) return { ignored: true };
      if (!people().has(key) || reg.erased[h]) return { pending: false };        // nothing attributed in tickets
      if (recordLoss(h, Math.min(atMs, Date.parse(clock())), 'demoted')) saveReg();
      return { pending: true, until: reg.pending[h].until };
    } catch (e) { console.error('[tickets] authorization change not applied:', e.message); return { error: true }; }
  }

  // ------------------------------------------------------------ identity lifecycle (hooks.identityErased)
  // payload { key, ref, names: [displayName, characterNames...], trigger, opId }. Synchronous and idempotent.
  // Markers are made durable first; then every ticket is anonymized at once (no grace period). Throws when the
  // markers or the anonymized tickets cannot be saved, so the lifecycle keeps the operation pending and retries.
  // While tickets.json is unreadable only the markers are stored: { deferred: true }; the data is anonymized at the
  // first start that can read it.
  function identityErased(payload) {
    if (!payload || typeof payload !== 'object') throw new TypeError('identityErased: payload required');
    const key = typeof payload.key === 'string' || typeof payload.key === 'number' ? String(payload.key).trim() : '';
    if (!key || key.startsWith('\u0000')) throw new TypeError('identityErased: key required');
    const names = [...new Set((Array.isArray(payload.names) ? payload.names : []).filter((n) => typeof n === 'string').map((n) => text(n, 80)).filter(Boolean))];
    const trigger = typeof payload.trigger === 'string' && /^[a-z-]{1,20}$/.test(payload.trigger) ? payload.trigger : 'erasure';
    const opId = typeof payload.opId === 'string' && /^[\w.:-]{1,80}$/.test(payload.opId) ? payload.opId : '';
    const h = privacy.hashKey(key), at = clock();
    let dirty = false;
    if (!reg.erased[h]) { reg.erased[h] = { at }; dirty = true; }
    if (reg.pending[h]) { delete reg.pending[h]; dirty = true; }
    for (const n of names) if (addNameMarker(n, reg.erased[h].at)) dirty = true;
    if (dirty && !saveReg()) throw new Error('Ticket Center: erasure markers could not be saved');
    if (unavailable) return { deferred: true, tickets: 0 };
    const n = anonymize([{ key, names, before: Infinity, reason: trigger, hook: true, opId }], null, { strict: true });
    return { deferred: false, tickets: n };
  }

  // ------------------------------------------------------------ retention (mechanisms only; no default periods)
  if (retention.reviewScreenshotDays !== undefined && retention.reviewScreenshotDays !== null && String(retention.reviewScreenshotDays).trim() !== '')
    console.warn('[tickets] TICKET_REVIEW_SCREENSHOT_RETENTION_DAYS is superseded by the unreviewedAttachments retention setting (Decision 17/18) and is ignored.');
  const RET = { closed: retentionDays(retention.closedDays, 'TICKET_CLOSED_RETENTION_DAYS'),
    unreferenced: retentionDays(retention.unreferencedDays, 'TICKET_UNREFERENCED_RETENTION_DAYS') };
  // Unresolved restricted attachments: always configured (Decision 17/18); each attachment carries its own fixed deadline.
  const reviewPolicy = () => ({ state: 'configured', days: reviewDays(), env: null, source: "retention setting 'unreviewedAttachments'" });
  let lastRetention = null;
  const unrefDir = path.join(filesDir, '.unreferenced');
  // Removes a ticket's attachment folder. Only ever a TKT-id folder directly inside ticket-files/.
  function removeTicketFiles(id) {
    const dir = path.join(filesDir, id);
    if (!ID.test(id) || !sameDir(path.dirname(dir), filesDir)) return 0;
    let n = 0;
    try { n = fs.readdirSync(dir).length; } catch { return 0; }
    fs.rmSync(dir, { recursive: true, force: true });
    return n;
  }
  // Folders moved aside at start-up (ticket-files/.unreferenced/<ISO time>/...), with their age.
  function unreferencedFolders() {
    let list = [];
    try { list = fs.readdirSync(unrefDir, { withFileTypes: true }).filter((e) => e.isDirectory()); } catch { return []; }
    return list.map((e) => {
      const p = path.join(unrefDir, e.name);
      const m = /^(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z$/.exec(e.name);
      let at = m ? Date.parse(`${m[1]}T${m[2]}:${m[3]}:${m[4]}.${m[5]}Z`) : NaN;
      if (!Number.isFinite(at)) { try { at = fs.statSync(p).mtimeMs; } catch { at = Date.now(); } }
      let files = 0, bytes = 0;
      try { for (const f of fs.readdirSync(p, { recursive: true, withFileTypes: true })) if (f.isFile()) { files++; try { bytes += fs.statSync(path.join(f.parentPath || f.path, f.name)).size; } catch {} } } catch {}
      return { name: e.name, path: p, at, files, bytes };
    });
  }
  function purgeUnreferenced(olderThanDays) {
    const cut = Date.parse(clock()) - olderThanDays * DAY;
    let folders = 0, files = 0;
    for (const f of unreferencedFolders()) if (f.at <= cut && sameDir(path.dirname(f.path), unrefDir)) { fs.rmSync(f.path, { recursive: true, force: true }); folders++; files += f.files; }
    return { folders, files };
  }
  const closedDue = (nowMs) => (RET.closed.days ? db.tickets.filter((t) => t.status === 'Closed' && Number.isFinite(Date.parse(t.closedAt)) && nowMs - Date.parse(t.closedAt) >= RET.closed.days * DAY) : []);
  const reviewDue = (nowMs) => db.tickets.flatMap((t) => t.attachments.filter((a) => restricted(a) && a.review?.status === 'pending' && !a.review.exception
    && Number.isFinite(Date.parse(a.review.due)) && nowMs >= Date.parse(a.review.due)).map((a) => ({ t, a })));
  // Automatic clean-up: only the policies that are configured. Never throws.
  function runRetention() {
    if (unavailable) return null;
    const report = { at: clock(), closedTicketsDeleted: 0, reviewScreenshotsDeleted: 0, reviewTextsRemoved: 0, unreferencedFoldersPurged: 0 };
    if (!allowsJobs()) { report.skipped = 'maintenance'; lastRetention = report; return report; }   // Safe Mode: deadlines kept, run later
    try {
      const nowMs = Date.parse(report.at), closed = closedDue(nowMs), review = reviewDue(nowMs);
      if (closed.length || review.length) {
        const d = clone(), gone = new Set(closed.map((t) => t.id)), files = [];
        d.tickets = d.tickets.filter((t) => !gone.has(t.id));
        for (const { t: t0, a: a0 } of review) {
          if (gone.has(t0.id)) continue;
          const t = d.tickets.find((x) => x.id === t0.id);
          t.attachments = t.attachments.filter((a) => a.id !== a0.id);
          t.updated = report.at; t.rev = (t.rev || 0) + 1;
          t.history.push({ at: report.at, author: { ...privacy.SYSTEM }, action: `Retention: deleted a ${a0.kind === 'image' ? 'screenshot' : 'log'} whose privacy review was not completed by its deadline (${a0.review.due.slice(0, 10)})` });
          files.push(attPath(t, a0));
        }
        commit(d);
        for (const id of gone) removeTicketFiles(id);
        for (const f of files) { try { fs.unlinkSync(f); } catch (e) { if (e.code !== 'ENOENT') console.warn('[tickets] retention: file kept, moved aside at next start:', e.code); } }
        report.closedTicketsDeleted = gone.size; report.reviewScreenshotsDeleted = files.length;
        if (gone.size) audit(null, 'ticket.retention.delete', { type: 'ticket', name: 'Ticket Center' }, `Retention (${RET.closed.env}=${RET.closed.days}): deleted ${gone.size} closed ticket(s) with their attachments: ${[...gone].join(', ')}.`);
        if (files.length) audit(null, 'ticket.retention.screenshots', { type: 'ticket', name: 'Ticket Center' }, `Retention (unreviewedAttachments): deleted ${files.length} restricted attachment(s) whose privacy review was not completed by the deadline.`);
      }
      // r8 item 12: flagged free text shares the attachment review deadline. At the fixed deadline ONLY the flagged
      // personal items are removed (replaced by a neutral marker); title, type, versions, status, history and every
      // unflagged text stay. Reviews recorded before r8 get their item list and deadline once (from their start).
      {
        const d = clone(), removed = [];
        let normalized = false;
        for (const t of d.tickets) {
          const r = t.textReview;
          if (!r || r.status !== 'pending') continue;
          if (!r.due || !r.items) { r.items = textItems(t); if (!r.due) r.due = iso((Number.isFinite(Date.parse(r.since)) ? Date.parse(r.since) : nowMs) + reviewDays() * DAY); normalized = true; }
          if (nowMs < Date.parse(r.due)) continue;
          const it = textItems(t), ids = new Set(it.comments);
          let n = 0;
          for (const f of it.fields) if (typeof t[f] === 'string' && t[f]) { t[f] = TEXT_REMOVED; n++; }
          for (const c of t.comments) if (ids.has(c.id)) { c.text = TEXT_REMOVED; n++; }
          t.textReview = { status: 'expired', at: report.at, since: r.since, due: r.due };
          t.updated = report.at; t.rev = (t.rev || 0) + 1;
          t.history.push({ at: report.at, author: { ...privacy.SYSTEM }, action: `Retention: free text whose privacy review was not completed by its deadline (${String(r.due).slice(0, 10)}) was removed (${n} item(s)); technical details were kept` });
          removed.push(t.id);
        }
        if (normalized || removed.length) commit(d);
        report.reviewTextsRemoved = removed.length;
        if (removed.length) audit(null, 'ticket.retention.text', { type: 'ticket', name: 'Ticket Center' }, `Retention (unreviewedAttachments): removed the unreviewed personal free text of ${removed.length} ticket(s) at the privacy review deadline; technical details were kept: ${removed.join(', ')}.`);
      }
      if (RET.unreferenced.days) {
        const r = purgeUnreferenced(RET.unreferenced.days);
        report.unreferencedFoldersPurged = r.folders;
        if (r.folders) audit(null, 'ticket.retention.purge', { type: 'ticket', name: 'Ticket Center' }, `Retention (${RET.unreferenced.env}=${RET.unreferenced.days}): purged ${r.folders} unreferenced attachment folder(s) (${r.files} file(s)).`);
      }
    } catch (e) { console.error('[tickets] retention run failed:', e.message); report.error = 'failed'; }
    lastRetention = report;
    return report;
  }
  function retentionStatus() {
    const nowMs = Date.parse(clock()), unref = unreferencedFolders();
    const pol = (p, extra) => ({ state: p.state, env: p.env, days: p.days, ...(p.invalid ? { invalid: true } : {}), ...extra });
    return {
      policies: {
        closedTickets: pol(RET.closed, { closedTickets: db.tickets.filter((t) => t.status === 'Closed').length, due: closedDue(nowMs).length }),
        reviewScreenshots: pol(reviewPolicy(), { source: reviewPolicy().source, pending: db.tickets.reduce((n, t) => n + t.attachments.filter((a) => a.review?.status === 'pending').length, 0),
          exceptions: db.tickets.reduce((n, t) => n + t.attachments.filter((a) => a.review?.status === 'pending' && a.review.exception).length, 0), due: reviewDue(nowMs).length }),
        unreferencedFiles: pol(RET.unreferenced, { folders: unref.length, files: unref.reduce((n, f) => n + f.files, 0), bytes: unref.reduce((n, f) => n + f.bytes, 0),
          due: RET.unreferenced.days ? unref.filter((f) => nowMs - f.at >= RET.unreferenced.days * DAY).length : 0 }),
      },
      manual: { deleteTicket: true, deleteAttachment: true, purgeUnreferenced: true },
      lastRun: lastRetention,
      privacyMarkers: { file: regFile, identities: Object.keys(reg.erased).length, names: Object.keys(reg.names).length, restoreVerification: verify },
      personalDataJobs: allowsJobs() ? 'running' : 'paused (maintenance)',
    };
  }

  // ------------------------------------------------------------ views
  const counts = () => Object.fromEntries(STATUSES.map((s) => [s, db.tickets.filter((t) => t.status === s).length]));
  const summary = (t) => ({ id: t.id, title: t.title, type: t.type, priority: t.priority, status: t.status, project: t.project, created: t.created, updated: t.updated,
    assignee: t.assignee ? t.assignee.name : null, attachments: t.attachments.length, notes: t.comments.length });
  // r8 item 12: flagged free text of a pending text review is withheld here (officer view); administrators read it in the review.
  const detail = (t, user) => { const H = textHold(t), tx = (f, dflt = '') => (H && H.fields.has(f) ? TEXT_WITHHELD : (t[f] ?? dflt)); return {
    ...summary(t), rev: t.rev, environment: t.environment, guildhubVersion: t.guildhubVersion, shotcallerVersion: t.shotcallerVersion || '', module: t.module || '',
    description: tx('description', t.description), steps: tx('steps'), expected: tx('expected'), actual: tx('actual'), notes: tx('notes'), diagnostics: tx('diagnostics'),
    assignee: t.assignee || null, createdBy: t.createdBy?.name || '', resolvedAt: t.resolvedAt || null, closedAt: t.closedAt || null, reopenCount: t.reopenCount || 0,
    transitions: TRANSITIONS[t.status] || [],
    attachments: t.attachments.map((a) => ({ id: a.id, name: a.name, kind: a.kind, ext: a.ext, size: a.size, at: a.at, by: a.by?.name || '', missing: !fs.existsSync(attPath(t, a)), review: a.review?.status || null,
      restricted: restricted(a), ...(restricted(a) ? { reviewDue: a.review?.due || null, rewritePending: a.rewrite?.status === 'pending' } : {}) })),
    privacy: ticketPrivacy(t),
    comments: t.comments.map((c) => ({ id: c.id, at: c.at, author: c.author.name, anonymized: !!c.author.anonymized, text: H && H.comments.has(c.id) ? TEXT_WITHHELD : c.text, ...(H && H.comments.has(c.id) ? { withheld: true } : {}), edited: c.edited || null, mine: c.author.key != null && c.author.key === person(user).key })),
    history: t.history.map((h) => ({ at: h.at, author: h.author.name, action: h.action })),
  }; };
  // Officer anonymization state of one ticket (UI concept 12): who is still attributed during an attribution window,
  // whether attribution was removed, and what waits for the administrator privacy review. No IDs.
  function ticketPrivacy(t) {
    const refs = [[t.createdBy, 'created this ticket'], [t.assignee, 'assignee'], ...t.comments.map((c) => [c.author, 'notes']), ...t.history.map((h) => [h.author, 'history']), ...t.attachments.map((a) => [a.by, 'attachments'])];
    const windows = new Map();
    let anonymized = 0;
    for (const [p, role] of refs) {
      if (!p) continue;
      if (p.anonymized) { anonymized++; continue; }
      if (p.key == null || p.system) continue;
      const w = reg.pending[privacy.hashKey(String(p.key))];
      if (!w) continue;
      const e = windows.get(String(p.key)) || { name: p.name, reason: w.reason, since: w.since, until: w.until || null, roles: [] };
      if (!e.roles.includes(role)) e.roles.push(role);
      windows.set(String(p.key), e);
    }
    return { attributionDays: attributionDays(), reviewDays: reviewDays(), anonymizedReferences: anonymized, formerOfficers: [...windows.values()],
      textReview: t.textReview?.status === 'pending' ? { since: t.textReview.since, reason: t.textReview.reason, due: t.textReview.due || null, withheld: (() => { const it = textItems(t); return { fields: it.fields.length, notes: it.comments.length }; })() } : null,
      restrictedAttachments: t.attachments.filter(restricted).length };
  }
  // People who can be assigned: current officers, plus (passcode/demo mode, which has no officer records) officers
  // who have already worked on tickets.
  function assignable() {
    const out = new Map();
    for (const k of officerKeys()) out.set(String(k), userName(k) || String(k));
    if (!loginEnabled()) for (const t of db.tickets) for (const p of [t.createdBy, ...t.comments.map((c) => c.author)]) if (p?.key && !out.has(p.key)) out.set(p.key, p.name);
    return [...out].map(([key, name]) => ({ key, name })).sort((a, b) => a.name.localeCompare(b.name));
  }

  // ------------------------------------------------------------ routes
  // Locked, banned or erased accounts never reach the Ticket Center (the session layer refuses them as well).
  const blocked = (user) => ['locked', 'banned', 'erased'].includes(accessOf(user.key));
  const register = (method, suffix, fn) => route(method, '/api/tickets' + suffix, (ctx) => {
    need(!ctx.user.support && !ctx.user.readOnly, 403, 'Ticket access is restricted to officers.');
    need(!blocked(ctx.user), 403, 'Ticket access is restricted to officers.');
    need(!unavailable, 503, unavailable);
    sweep();
    return fn(ctx);
  }, { officer: true });
  // Administrator routes (Decision 17, K2): not officer routes - admin.needAdmin decides on every request.
  // r8 item 9: `applicant: true` only lifts the generic "applicants reach nothing but the application" gate for these
  // routes, so an env-allowlisted administrator who is not a guild member reaches them iff admin.needAdmin passes (an
  // ordinary applicant is refused by needAdmin). Officer routes (register) are unchanged.
  // r9 item 5: registered as `admin: true`, so the dispatcher runs admin.needAdmin BEFORE the request body is read (up to
  // 9 MB for review uploads) - a non-admin is refused without the server reading the body. `admin: true` returns before the
  // applicant gate, so the non-member allowlisted administrator keeps reaching these routes (r8 item 9).
  const registerAdmin = (method, suffix, fn, { live = false } = {}) => route(method, '/api/tickets' + suffix, async (ctx) => {
    need(!ctx.user.support && !ctx.user.readOnly, 403, 'Administrator only.');
    need(!blocked(ctx.user), 403, 'Administrator only.');
    await admin.needAdmin(ctx.user, live ? { live: true } : {});
    need(!unavailable, 503, unavailable);
    sweep();
    return fn(ctx);
  }, { admin: true });

  function applyFields(t, b, created) {
    const changed = [];
    for (const [k, max] of Object.entries(TEXT)) {
      if (!(k in b)) continue;
      need(typeof b[k] === 'string', 400, 'Invalid ' + k + '.');
      const v = text(b[k], max);
      if (v !== (t[k] || '')) { t[k] = v; changed.push(k); }
    }
    need(t.title && t.description, 400, 'Title and description are required.');
    for (const [k, values] of Object.entries({ type: TYPES, priority: PRIORITIES, project: PROJECTS, environment: ENVIRONMENTS })) {
      if (!(k in b)) continue;
      need(values.includes(b[k]), 400, 'Invalid ' + k + '.');
      if (b[k] !== t[k]) { if (!created) changed.push(k + ' ' + t[k] + ' → ' + b[k]); t[k] = b[k]; }
    }
    return changed;
  }

  register('GET', '', () => ({ tickets: [...db.tickets].sort((a, b) => b.updated.localeCompare(a.updated)).map(summary), counts: counts(), total: db.tickets.length,
    enabled: db.enabled, assignable: assignable(), options: { statuses: STATUSES, types: TYPES, priorities: PRIORITIES, projects: PROJECTS, environments: ENVIRONMENTS },
    limits: { attachments: LIMITS.attachments, imageBytes: LIMITS.imageBytes, logBytes: LIMITS.logBytes } }));

  // Protected operator backup (Decision 17): the raw Ticket Center (tickets.json + attachment files) for disaster
  // recovery - NOT a shareable export. Administrators only, with a live admin check, audited. Attachments under
  // privacy review are included as restricted originals (their review state travels in tickets.json, so a restore
  // keeps them restricted with the same deadline); files whose erasure rewrite is still pending are left out, so an
  // incomplete erasure never leaves the server through a backup. Sanitized sharing is the per-ticket export.
  registerAdmin('GET', '/backup', ({ user }) => {
    const entries = [{ name: 'guildhub-tickets/tickets.json', data: JSON.stringify(db, null, 1), compress: true }];
    let withheld = 0, restrictedIncluded = 0;
    for (const t of db.tickets) for (const a of t.attachments) {
      if (a.rewrite?.status === 'pending') { withheld++; continue; }
      const p = attPath(t, a);
      if (fs.existsSync(p)) { entries.push({ name: `guildhub-tickets/ticket-files/${t.id}/${a.id}.${a.ext}`, data: fs.readFileSync(p), compress: a.kind === 'log' }); if (restricted(a)) restrictedIncluded++; }
    }
    entries.push({ name: 'guildhub-tickets/OPERATOR-BACKUP.txt', compress: true, data: [
      'GuildHub Ticket Center - protected operator backup (raw, NOT sanitized).',
      'For disaster recovery by administrators only. Do not share, upload or attach it anywhere: use the per-ticket',
      'export (Download, sanitized and reviewed) for sharing.',
      `Restricted originals included (privacy review pending; they stay restricted after a restore): ${restrictedIncluded}.`,
      `Files left out because an erasure rewrite is still pending: ${withheld}.`,
      'Restore: stop GuildHub, put tickets.json and ticket-files/ into the data folder, keep ticket-privacy.json, start.', ''].join('\n') });
    audit(user, 'ticket.backup', { type: 'settings', name: 'Ticket Center' }, `${user.name} downloaded a protected Ticket Center operator backup (${db.tickets.length} tickets; ${restrictedIncluded} restricted original(s) included; ${withheld} pending-rewrite file(s) left out).`);
    const stamp = clock().slice(0, 10);
    return binary(exporter.zip(entries), 'application/zip', `guildhub-tickets-operator-backup-${stamp}.zip`);
  }, { live: true });

  register('PUT', '/settings', ({ user, body }) => {
    need(typeof body.enabled === 'boolean', 400, 'Expected enabled flag.');
    commit({ ...clone(), enabled: body.enabled });
    audit(user, 'ticket.settings', { type: 'settings', name: 'Ticket Center' }, `${user.name} ${body.enabled ? 'enabled' : 'disabled'} new tickets.`);
    return { enabled: db.enabled };
  });

  register('POST', '', ({ body, user }) => {
    need(db.enabled, 409, 'Creating tickets is currently disabled.');
    need(db.tickets.length < LIMITS.tickets, 507, 'The ticket limit has been reached.');
    const d = clone(), at = clock();
    const t = { id: 'TKT-' + String(d.next++).padStart(4, '0'), rev: 0, status: 'Open', priority: 'Medium', type: TYPES[0], project: PROJECTS[0], environment: 'Unknown',
      guildhubVersion: version, created: at, updated: at, createdBy: person(user), assignee: null, attachments: [], comments: [], history: [] };
    applyFields(t, body, true);
    record(t, user, 'Created ticket', at);
    d.tickets.push(t);
    commit(d);
    return detail(t, user);
  });

  // Former officers: who is waiting for anonymization (grace period) and who could be anonymized on request.
  // People are referred to by their one-way marker, never by Discord ID.
  register('GET', '/privacy', ({ user }) => {
    const rows = [];
    for (const [key, info] of people()) {
      if (key === person(user).key) continue;
      const id = identity(key), h = privacy.hashKey(key), state = privacy.identityState(id, id ? accessOf(key) : 'unknown');
      if (state === 'officer') continue;
      const w = reg.pending[h] || null;
      rows.push({ id: h, name: info.name || [...info.names][0] || '—', state: w && w.reason === 'demoted' && state === 'member' ? 'demoted' : state, since: w ? w.since : null,
        due: w ? (w.until || iso(Date.parse(w.since) + attributionDays() * DAY)) : null, tickets: info.tickets.size });
      // Show why a lock happened when GuildHub knows it (kick, departure) - the lock itself comes from the lifecycle.
      const base = privacy.identityState(id);
      if ((state === 'locked') && privacy.LOST.has(base)) rows[rows.length - 1].state = base;
    }
    return { managed: loginEnabled(), attributionDays: attributionDays(), graceHours: attributionDays() * 24, people: rows.sort((a, b) => a.name.localeCompare(b.name)), anonymized: Object.keys(reg.erased).length,
      reviewPending: db.tickets.reduce((n, t) => n + t.attachments.filter((a) => a.review?.status === 'pending').length, 0) };
  });
  register('POST', '/privacy/anonymize', ({ body, user }) => {
    need(typeof body.id === 'string' && HASH.test(body.id) && body.confirm === true, 400, 'Choose a person and confirm.');
    const key = [...people().keys()].find((k) => privacy.hashKey(k) === body.id);
    need(key, 404, 'That person no longer appears in any ticket.');
    need(key !== person(user).key, 400, 'You cannot anonymize yourself.');
    need(privacy.identityState(identity(key), accessOf(key)) !== 'officer', 409, 'This person is a current officer and cannot be anonymized.');
    const n = anonymize([{ key, before: Infinity, reason: 'manual', manual: true }], user);
    return { ok: true, tickets: n };
  });

  // Retention: current policy state (awaiting-policy when unset; officers may read it) and the clean-up of set-aside
  // (unreferenced) attachment files - ADMINISTRATOR-only since owner clarification O2 (2026-11-27, K2 "administrative
  // permanent deletion", P5; remediation r8 item 10).
  register('GET', '/retention', () => retentionStatus());
  registerAdmin('POST', '/retention/purge-unreferenced', ({ body, user }) => {
    need(body.confirm === true, 400, 'Confirm the purge.');
    let days = RET.unreferenced.days;
    if (body.olderThanDays !== undefined) { need(Number.isInteger(body.olderThanDays) && body.olderThanDays >= 0 && body.olderThanDays <= 36500, 400, 'olderThanDays must be a whole number of days.'); days = body.olderThanDays; }
    need(days !== null, 400, 'No retention period is configured. Give olderThanDays (0 purges every unreferenced file).');
    const r = purgeUnreferenced(days);
    audit(user, 'ticket.retention.purge', { type: 'ticket', name: 'Ticket Center' }, `${user.name} purged ${r.folders} unreferenced attachment folder(s) (${r.files} file(s)) older than ${days} day(s).`);
    return { ok: true, ...r, olderThanDays: days };
  });

  // ------------------------------------------------------------ Attachment Privacy Review (Decision 17, UI concept 13)
  // Administrators only. Queue of restricted attachments - including files other officers uploaded to tickets that
  // merely mention the person - and tickets whose free text waits for a review (Decision 16). Actions: Keep, Redact
  // (rectangle blackout for screenshots, line/pattern redaction for logs), Delete; plus a documented exception that
  // stops the automatic deletion at the deadline (reason required). Nothing here is reachable for officers.
  const reviewFind = (d, tid, aid) => { const t = find(d, tid); need(typeof aid === 'string' && ATT.test(aid), 404, 'Attachment not found.'); const a = t.attachments.find((x) => x.id === aid); need(a, 404, 'Attachment not found.'); return { t, a }; };
  const nameOf = (p) => (p ? (p.anonymized ? privacy.ANON : p.name || '') : '');
  registerAdmin('GET', '/review', () => {
    const nowMs = Date.parse(clock()), items = [], texts = [];
    let reviewed = 0;
    for (const t of db.tickets) {
      for (const a of t.attachments) {
        if (a.review && ['reviewed', 'redacted'].includes(a.review.status)) reviewed++;
        if (!restricted(a)) continue;
        items.push({ ticket: t.id, title: t.title, rev: t.rev, id: a.id, name: a.name, kind: a.kind, ext: a.ext, size: a.size, at: a.at, by: nameOf(a.by),
          reason: a.review?.reason || 'erasure-rewrite', since: a.review?.since || a.rewrite?.since || null, due: a.review?.due || null,
          overdue: !!(a.review?.due && nowMs >= Date.parse(a.review.due)), exception: a.review?.exception ? { reason: a.review.exception.reason, at: a.review.exception.at } : null,
          rewritePending: a.rewrite?.status === 'pending', missing: !fs.existsSync(attPath(t, a)) });
      }
      if (t.textReview?.status === 'pending') texts.push({ ticket: t.id, title: t.title, rev: t.rev, since: t.textReview.since, reason: t.textReview.reason, due: t.textReview.due || null, overdue: !!(t.textReview.due && nowMs >= Date.parse(t.textReview.due)) });
    }
    items.sort((x, y) => String(x.due).localeCompare(String(y.due)));
    return { reviewDays: reviewDays(), attributionDays: attributionDays(), personalDataJobs: allowsJobs() ? 'running' : 'paused (maintenance)',
      counts: { pending: items.length, reviewed, restricted: items.length, texts: texts.length, rewritePending: items.filter((i) => i.rewritePending).length },
      items, texts, restoreVerification: verify };
  });
  // The original bytes, for the administrator's review only (never cached, sandboxed like every ticket file). A file
  // whose erasure rewrite is pending is not shown: it can only be deleted (or the rewrite completes by itself).
  registerAdmin('GET', '/review/:tid/:aid/file', ({ params }) => {
    const { t, a } = reviewFind(db, params.tid, params.aid);
    need(a.rewrite?.status !== 'pending', 409, 'The erasure rewrite of this file is still pending. It cannot be viewed; delete it or wait for the retry.');
    let data;
    try { data = fs.readFileSync(attPath(t, a)); } catch { need(false, 404, 'The attachment file is missing.'); }
    return binary(data, a.kind === 'image' ? (a.ext === 'png' ? 'image/png' : 'image/jpeg') : 'text/plain; charset=utf-8', null);
  });
  // Writes a replacement file under a new attachment ID first, then commits tickets.json, then removes the old file:
  // a crash leaves either the old state (new file unreferenced, moved aside at start-up) or the new one.
  function replaceFile(d, t, a, buf, ext) {
    const nid = crypto.randomBytes(8).toString('hex'), np = path.join(filesDir, t.id, nid + '.' + ext), old = attPath(t, a);
    need(sameDir(path.dirname(np), path.join(filesDir, t.id)), 400, 'Invalid file.');
    try { writeAtomic(np, buf); } catch (e) { console.error('[tickets] redacted file not written:', e.code || e.message); need(false, 503, 'The redacted file could not be saved. Nothing was changed.'); }
    const oldExt = a.ext;
    a.id = nid; a.ext = ext; a.size = buf.length; a.sha256 = crypto.createHash('sha256').update(buf).digest('hex');
    if (oldExt !== ext) a.name = a.name.replace(/\.[^.]*$/, '') + '.' + ext;
    try { commit(d); } catch (e) { try { fs.unlinkSync(np); } catch {} throw e; }
    try { fs.unlinkSync(old); } catch (e) { if (e.code !== 'ENOENT') console.warn('[tickets] original kept after redaction, moved aside at next start:', e.code); }
  }
  const wholeInt = (v, max) => Number.isInteger(v) && v >= 0 && v <= max;
  // r8 item 12: the flagged (withheld) free text of one ticket, for the administrator's review only.
  registerAdmin('GET', '/review/:tid/text', ({ params }) => {
    const t = find(db, params.tid), r = t.textReview;
    need(r && r.status === 'pending', 404, 'This ticket has no pending text review.');
    const it = textItems(t), ids = new Set(it.comments);
    return { ticket: t.id, title: t.title, rev: t.rev, since: r.since, due: r.due || null, reason: r.reason,
      fields: Object.fromEntries(it.fields.filter((f) => typeof t[f] === 'string').map((f) => [f, t[f]])),
      comments: t.comments.filter((c) => ids.has(c.id)).map((c) => ({ id: c.id, at: c.at, author: c.author.name, text: c.text })) };
  });
  // Free-text review of a ticket (Decision 16): keep as is, or replace literal patterns everywhere in the ticket.
  registerAdmin('POST', '/review/:tid/text', ({ params, body, user }) => {
    const d = clone(), t = find(d, params.tid), at = clock();
    checkRev(t, body.rev);
    need(t.textReview?.status === 'pending', 409, 'This ticket has no pending text review.');
    need(['keep', 'redact'].includes(body.action), 400, 'Choose Keep or Redact.');
    let n = 0;
    if (body.action === 'redact') {
      const patterns = body.patterns;
      need(Array.isArray(patterns) && patterns.length >= 1 && patterns.length <= 20 && patterns.every((x) => typeof x === 'string' && x.trim().length >= 3 && x.length <= 200), 400, 'Enter 1 to 20 patterns of 3 to 200 characters.');
      const res = patterns.map((p0) => new RegExp(p0.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'));
      const sub = (v) => { if (typeof v !== 'string') return v; let o = v; for (const re of res) o = o.replace(re, () => { n++; return '[redacted]'; }); return o; };
      for (const f of privacy.TEXT_FIELDS) if (typeof t[f] === 'string') t[f] = sub(t[f]);
      for (const c of t.comments) c.text = sub(c.text);
      for (const h of t.history) h.action = sub(h.action);
      for (const a of t.attachments) a.name = sub(a.name);
      need(n > 0, 400, 'Nothing matched the patterns.');
    }
    t.textReview = { status: 'reviewed', at, since: t.textReview.since };
    record(t, user, body.action === 'keep' ? 'Privacy review: free text checked, nothing to change' : `Privacy review: free text redacted (${n} replacement(s))`, at);
    commit(d);
    audit(user, 'ticket.review.text', { type: 'ticket', id: t.id, name: t.id }, `${user.name} completed the free-text privacy review of ${t.id} (${body.action}).`);
    return { ok: true, replacements: n };
  });

  registerAdmin('POST', '/review/:tid/:aid', ({ params, body, user }) => {
    const d = clone(), { t, a } = reviewFind(d, params.tid, params.aid), at = clock();
    checkRev(t, body.rev);
    const action = body.action;
    need(['keep', 'redact', 'delete'].includes(action), 400, 'Choose Keep, Redact or Delete.');
    if (action === 'delete') {
      t.attachments = t.attachments.filter((x) => x !== a);
      record(t, user, `Privacy review: deleted ${a.kind === 'image' ? 'screenshot' : 'log'} "${a.name}"`, at);
      commit(d);
      try { fs.unlinkSync(attPath(t, a)); } catch (e) { if (e.code !== 'ENOENT') console.warn('[tickets] deleted attachment file kept, moved aside at next start:', e.code); }
      audit(user, 'ticket.review.delete', { type: 'ticket', id: t.id, name: t.id }, `${user.name} deleted an attachment of ${t.id} in the privacy review.`);
      return { ok: true, action, ticket: t.id };
    }
    need(a.rewrite?.status !== 'pending', 409, 'The erasure rewrite of this file is still pending. It can only be deleted.');
    need(a.review?.status === 'pending', 409, 'This attachment has no pending privacy review.');
    if (action === 'keep') {
      a.review = { status: 'reviewed', at, since: a.review.since };
      record(t, user, `Privacy review: kept ${a.kind === 'image' ? 'screenshot' : 'log'} "${a.name}" (no personal data visible)`, at);
      commit(d);
      audit(user, 'ticket.review.keep', { type: 'ticket', id: t.id, name: t.id }, `${user.name} kept an attachment of ${t.id} after the privacy review.`);
      return { ok: true, action, ticket: t.id };
    }
    // Redact.
    if (a.kind === 'image') {
      need(Array.isArray(body.rects) && body.rects.length >= 1 && body.rects.length <= 50, 400, 'Mark at least one area to black out.');
      need(typeof body.data === 'string' && body.data.length <= 8.4e6 && /^[A-Za-z0-9+/]*={0,2}$/.test(body.data) && body.data.length % 4 === 0, 400, 'Invalid redacted image.');
      let orig;
      try { const b = fs.readFileSync(attPath(t, a)); orig = pngInfo(b) || jpegInfo(b); } catch { orig = null; }
      need(orig, 404, 'The original file is missing or unreadable.');
      let img;
      try { img = exporter.decodePng(Buffer.from(body.data, 'base64')); } catch (e) { need(false, 400, 'The redacted image is not a valid PNG (' + e.message + ').'); }
      need(img.w === orig.w && img.h === orig.h, 400, 'The redacted image must keep the original size.');
      for (const r of body.rects) {
        need(r && wholeInt(r.x, img.w - 1) && wholeInt(r.y, img.h - 1) && Number.isInteger(r.w) && Number.isInteger(r.h) && r.w >= 1 && r.h >= 1 && r.x + r.w <= img.w && r.y + r.h <= img.h, 400, 'A marked area is outside the image.');
        for (let y = r.y; y < r.y + r.h; y++) for (let x = r.x; x < r.x + r.w; x++) {
          const o = (y * img.w + x) * 4;
          need(img.rgba[o] === 0 && img.rgba[o + 1] === 0 && img.rgba[o + 2] === 0 && img.rgba[o + 3] === 255, 400, 'A marked area is not completely blacked out.');
        }
      }
      const clean = exporter.encodePng(img.w, img.h, img.rgba);        // fresh file: pixels only, no metadata
      a.review = { status: 'redacted', at, since: a.review.since, areas: body.rects.length };
      record(t, user, `Privacy review: redacted screenshot "${a.name}" (${body.rects.length} area(s) blacked out)`, at);
      replaceFile(d, t, a, clean, 'png');
    } else {
      const lines = body.lines === undefined ? [] : body.lines, patterns = body.patterns === undefined ? [] : body.patterns;
      need(Array.isArray(lines) && lines.length <= 20000 && lines.every((n) => Number.isInteger(n) && n >= 0), 400, 'Invalid line selection.');
      need(Array.isArray(patterns) && patterns.length <= 20 && patterns.every((x) => typeof x === 'string' && x.trim().length >= 3 && x.length <= 200), 400, 'Patterns need 3 to 200 characters.');
      need(lines.length || patterns.length, 400, 'Select lines or enter a pattern to redact.');
      let textIn;
      try { textIn = fs.readFileSync(attPath(t, a), 'utf8'); } catch { need(false, 404, 'The original file is missing or unreadable.'); }
      const drop = new Set(lines);
      let n = 0;
      let out = textIn.split('\n').map((l, i) => (drop.has(i) ? (n++, '[redacted line]') : l)).join('\n');
      for (const p0 of patterns) { const re = new RegExp(p0.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'); out = out.replace(re, () => { n++; return '[redacted]'; }); }
      need(n > 0, 400, 'Nothing matched the selection.');
      a.review = { status: 'redacted', at, since: a.review.since, replacements: n };
      record(t, user, `Privacy review: redacted log "${a.name}" (${n} replacement(s))`, at);
      replaceFile(d, t, a, Buffer.from(out, 'utf8'), 'log');
    }
    audit(user, 'ticket.review.redact', { type: 'ticket', id: t.id, name: t.id }, `${user.name} redacted an attachment of ${t.id} in the privacy review.`);
    return { ok: true, action, ticket: t.id };
  });
  // Documented exception: the attachment stays restricted, but is not deleted automatically at its deadline.
  registerAdmin('POST', '/review/:tid/:aid/exception', ({ params, body, user }) => {
    const d = clone(), { t, a } = reviewFind(d, params.tid, params.aid), at = clock();
    checkRev(t, body.rev);
    need(a.review?.status === 'pending', 409, 'This attachment has no pending privacy review.');
    if (body.clear === true) {
      need(a.review.exception, 409, 'No exception is set.');
      delete a.review.exception;
      record(t, user, `Privacy review: exception removed for "${a.name}" (deleted at the deadline again)`, at);
      commit(d);
      audit(user, 'ticket.review.exception', { type: 'ticket', id: t.id, name: t.id }, `${user.name} removed the retention exception of an attachment of ${t.id}.`);
      return { ok: true };
    }
    const why = text(body.reason, 500);
    need(typeof body.reason === 'string' && why.length >= 10, 400, 'Give a reason of at least 10 characters for the exception.');
    a.review.exception = { reason: why, at };
    record(t, user, `Privacy review: exception recorded for "${a.name}" (kept restricted beyond the deadline)`, at);
    commit(d);
    audit(user, 'ticket.review.exception', { type: 'ticket', id: t.id, name: t.id }, `${user.name} recorded a retention exception for a restricted attachment of ${t.id}. Reason: ${why}`);
    return { ok: true };
  });
  register('GET', '/:id', ({ params, user }) => detail(find(db, params.id), user));

  // Permanent deletion of one ticket with all its attachment files (ADMINISTRATOR decision since O2, 2026-11-27; officers
  // close and archive through the status workflow), audited without content.
  // The request must name the reviewed revision and repeat the ticket ID. Older backups still contain the ticket.
  registerAdmin('DELETE', '/:id', ({ params, user, query }) => {
    const d = clone(), t = find(d, params.id);
    need(query.confirm === t.id, 400, 'Confirm the deletion by repeating the ticket ID.');
    checkRev(t, Number(query.rev));
    d.tickets = d.tickets.filter((x) => x !== t);
    commit(d);
    let files = 0;
    try { files = removeTicketFiles(t.id); } catch (e) { console.warn('[tickets] files of a deleted ticket kept, moved aside at next start:', e.code || e.message); }
    audit(user, 'ticket.delete', { type: 'ticket', id: t.id, name: t.id }, `${user.name} permanently deleted ${t.id} and ${files} attachment file(s).`);
    return { ok: true, id: t.id, files };
  });

  register('PUT', '/:id', ({ params, body, user }) => {
    const d = clone(), t = find(d, params.id), notes = [];
    checkRev(t, body.rev);
    // r8 item 12: withheld free text can be neither revealed nor overwritten; the unchanged placeholder is ignored.
    const H = textHold(t);
    if (H) for (const f of H.fields) if (body && f in body) { if (body[f] === TEXT_WITHHELD) delete body[f]; else need(false, 409, 'This text waits for an administrator privacy review and cannot be edited until the review is complete.'); }
    const fieldKeys = [...Object.keys(TEXT), 'type', 'priority', 'project', 'environment'].filter((k) => k in body);
    need(t.status !== 'Closed' || !fieldKeys.length, 409, 'Closed tickets are read-only. Reopen the ticket first.');
    const changed = applyFields(t, body, false);
    if (changed.length) notes.push('Edited ' + changed.join(', '));
    if (body.status !== undefined && body.status !== t.status) {
      need(STATUSES.includes(body.status), 400, 'Invalid status.');
      need((TRANSITIONS[t.status] || []).includes(body.status), 409, `A ticket cannot go from ${t.status} to ${body.status}.`);
      notes.push('Status ' + t.status + ' → ' + body.status);
      const at = clock();
      if (body.status === 'Resolved') t.resolvedAt = at;
      if (body.status === 'Closed') t.closedAt = at;
      if (body.status === 'Reopened') { t.reopenCount = (t.reopenCount || 0) + 1; t.closedAt = null; t.resolvedAt = null; }
      t.status = body.status;
    }
    if (body.assignee !== undefined) {
      need(t.status !== 'Closed', 409, 'Closed tickets are read-only. Reopen the ticket first.');
      const key = body.assignee === null || body.assignee === '' ? null : String(body.assignee);
      const who = key && assignable().find((p) => p.key === key);
      need(!key || who, 400, 'Tickets can only be assigned to officers.');
      if ((t.assignee ? t.assignee.key ?? '\u0000anonymized' : null) !== key) { notes.push(key ? 'Assigned to ' + who.name : 'Unassigned'); t.assignee = key ? { key, name: who.name } : null; }
    }
    if (!notes.length) return detail(find(db, params.id), user);
    record(t, user, notes.join('; '));
    commit(d);
    return detail(t, user);
  });

  register('POST', '/:id/comments', ({ params, body, user }) => {
    const d = clone(), t = find(d, params.id), v = text(body.text, 4000);
    need(typeof body.text === 'string' && v, 400, 'Enter a note.');
    need(t.comments.length < LIMITS.comments, 409, 'This ticket has reached the note limit.');
    const at = clock();
    t.comments.push({ id: crypto.randomBytes(8).toString('hex'), at, author: person(user), text: v });
    record(t, user, 'Added note', at);
    commit(d);
    return detail(t, user);
  });
  register('PUT', '/:id/comments/:cid', ({ params, body, user }) => {
    const d = clone(), t = find(d, params.id), c = t.comments.find((x) => x.id === params.cid), v = text(body.text, 4000);
    need(c, 404, 'Note not found.');
    const H = textHold(t);
    need(!(H && H.comments.has(c.id)), 409, 'This note waits for an administrator privacy review and cannot be edited until the review is complete.');   // r8 item 12
    need(c.author.key === person(user).key, 403, 'Only the author can edit a note.');
    need(typeof body.text === 'string' && v, 400, 'Enter a note.');
    if (v === c.text) return detail(t, user);
    c.text = v; c.edited = clock();
    record(t, user, 'Edited note from ' + c.at.slice(0, 16).replace('T', ' '), c.edited);
    commit(d);
    return detail(t, user);
  });

  register('POST', '/:id/attachments', ({ params, body, user }) => {
    const d = clone(), t = find(d, params.id);
    checkRev(t, body.rev);
    need(t.status !== 'Closed', 409, 'Closed tickets are read-only. Reopen the ticket first.');
    need(t.attachments.length < LIMITS.attachments, 409, `A ticket can have at most ${LIMITS.attachments} attachments.`);
    need(typeof body.data === 'string' && body.data.length <= 3e6 && /^[A-Za-z0-9+/]*={0,2}$/.test(body.data) && body.data.length % 4 === 0, 400, 'Invalid file.');
    const data = Buffer.from(body.data, 'base64');
    need(data.length > 0, 400, 'Empty file.');
    const kind = classify(String(body.name || ''), data);
    need(!kind.error, 400, kind.error);
    const a = { id: crypto.randomBytes(8).toString('hex'), kind: kind.kind, ext: kind.ext, name: displayName(body.name, kind.ext), size: data.length,
      sha256: crypto.createHash('sha256').update(data).digest('hex'), at: clock(), by: person(user) };
    const p = attPath(t, a);
    fs.mkdirSync(path.dirname(p), { recursive: true, mode: 0o700 });
    need(sameDir(path.dirname(p), path.join(filesDir, t.id)), 400, 'Invalid file.');
    try { writeAtomic(p, data); } catch (e) { console.error('[tickets] attachment write failed:', e.code || e.message); need(false, 503, 'The file could not be saved.'); }
    t.attachments.push(a);
    record(t, user, `Attached ${a.kind === 'image' ? 'screenshot' : 'log'} "${a.name}"`, a.at);
    try { commit(d); } catch (e) { try { fs.unlinkSync(p); } catch {} throw e; }
    return detail(t, user);
  });
  // r9 item 6 (O2 sibling, K2 "administrative permanent deletion", P5): deleting an attachment unlinks the file for
  // good (also one still under privacy review), so it is ADMINISTRATOR-only. Officers keep the non-destructive actions.
  registerAdmin('DELETE', '/:id/attachments/:aid', ({ params, user, query }) => {
    const d = clone(), t = find(d, params.id), a = t.attachments.find((x) => x.id === params.aid);
    need(a, 404, 'Attachment not found.');
    checkRev(t, Number(query.rev));
    need(t.status !== 'Closed', 409, 'Closed tickets are read-only. Reopen the ticket first.');
    t.attachments = t.attachments.filter((x) => x !== a);
    record(t, user, `Deleted attachment "${a.name}"`);
    commit(d);
    try { fs.unlinkSync(attPath(t, a)); } catch (e) { if (e.code !== 'ENOENT') console.warn('[tickets] attachment file kept, will be moved aside at next start:', e.code); }
    audit(user, 'ticket.attachment.delete', { type: 'ticket', id: t.id, name: t.title }, `${user.name} deleted the attachment "${a.name}" from ${t.id}.`);
    return detail(t, user);
  });
  register('GET', '/:id/attachments/:aid', ({ params }) => {
    const t = find(db, params.id), a = t.attachments.find((x) => x.id === params.aid);
    need(a, 404, 'Attachment not found.');
    need(!restricted(a), 403, 'This attachment is restricted until an administrator completes the privacy review.');
    let data;
    try { data = fs.readFileSync(attPath(t, a)); } catch { need(false, 404, 'The attachment file is missing.'); }
    return binary(data, a.kind === 'image' ? (a.ext === 'png' ? 'image/png' : 'image/jpeg') : 'text/plain; charset=utf-8', null);
  });

  // Privacy review "keep" of a screenshot (route of the first build). Since Decision 17 (K2) administrators only; the
  // full review (Keep / Redact / Delete, logs too) is /api/tickets/review. Reviewed screenshots are exported again.
  registerAdmin('POST', '/:id/attachments/:aid/review', ({ params, body, user }) => {
    const d = clone(), t = find(d, params.id), a = t.attachments.find((x) => x.id === params.aid);
    need(a && a.kind === 'image', 404, 'Screenshot not found.');
    checkRev(t, body.rev);
    need(a.rewrite?.status !== 'pending', 409, 'The erasure rewrite of this file is still pending. It can only be deleted.');
    need(a.review?.status === 'pending', 409, 'This screenshot has no pending privacy review.');
    a.review = { status: 'reviewed', at: clock(), since: a.review.since };
    record(t, user, `Privacy review: kept screenshot "${a.name}" (no personal data visible)`);
    commit(d);
    return detail(t, user);
  });

  // r9 item 10 (INS-026 Option A): the shareable export for external AI tools carries technical content only (allow-list,
  // tickets-export.buildAiExport) and is BLOCKED when any identifier or secret is still detected, when flagged text awaits
  // privacy review, or when the known-name list cannot be read. No attachments. The preview only reports the outcome; it
  // is not an override and there is no confirmation that could unlock a blocked export. The download still names the
  // reviewed revision (a ticket changed after the preview is never exported unseen).
  const aiExport = (t) => {
    let names = null; try { names = knownNames(); } catch { names = null; }
    if (!Array.isArray(names)) return { blocked: true, reasons: [{ field: '*', kind: 'known names could not be read (anonymization cannot be ensured)' }], excluded: {}, filename: t.id + '.zip' };
    return exporter.buildAiExport(exportable(t), { names, version, now: new Date(clock()), withheldMarker: TEXT_WITHHELD });
  };
  const BLOCKED = 'External AI export blocked (INS-026): the ticket still contains content that may identify a person or a secret, so it cannot be fully anonymized. Remove it from the technical fields and try again - there is no override.';
  register('GET', '/:id/export-preview', ({ params }) => {
    const t = find(db, params.id);
    const x = aiExport(t);
    return { rev: t.rev, filename: x.filename, bytes: x.zip ? x.zip.length : 0, blocked: x.blocked, reasons: x.reasons, excluded: x.excluded, screenshots: 0, logs: 0,
      withheld: t.attachments.filter((a) => restricted(a)).length, policy: 'INS-026 option A' };
  });
  register('GET', '/:id/download', ({ params, user, query }) => {
    const t = find(db, params.id);
    need(String(t.rev) === String(query.rev), 409, 'The ticket changed after your review. Review the export again.');
    const x = aiExport(t);
    if (x.blocked) {
      // r10 item 9: a blocked export never stores the title (it may hold the content that blocked it): ticket id only.
      audit(user, 'ticket.export.blocked', { type: 'ticket', id: t.id, name: t.id }, `${user.name}'s export of ${t.id} was blocked: ${[...new Set(x.reasons.map((r) => r.kind))].join(', ')}.`);
      need(false, 409, BLOCKED + ' Found: ' + x.reasons.map((r) => `${r.kind} (${r.field})`).join('; ') + '.');
    }
    audit(user, 'ticket.export', { type: 'ticket', id: t.id, name: t.title }, `${user.name} downloaded the technical export of ${t.id} (revision ${t.rev}).`);
    return binary(x.zip, 'application/zip', x.filename);
  });

  sweep();                                         // before the first request: restored data is anonymized again
  const timer = setInterval(sweep, SWEEP_MS);
  if (timer.unref) timer.unref();
  // Always scheduled: the review deadline of restricted attachments is a mandatory policy (Decision 17/18).
  runRetention();
  const rt = setInterval(runRetention, RETENTION_MS);
  if (rt.unref) rt.unref();
  return { file, filesDir, privacyFile, sweep, identityErased, authorizationChanged, runRetention, retentionStatus, get unavailable() { return unavailable; }, get data() { return db; } };
};

// Binary response marker understood by server.js (only for /api/tickets paths).
function binary(body, type, filename) {
  return { [module.exports.BINARY]: true, body, type, filename };
}
module.exports.BINARY = Symbol.for('guildhub.ticket.binary');
module.exports.TRANSITIONS = TRANSITIONS;
module.exports.LIMITS = LIMITS;
