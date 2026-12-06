'use strict';
// Ticket Center: anonymization of former officers.
//
// Trigger (decided by server-tickets.js from GuildHub's authoritative identity data, see identityState below):
//   kicked      - db.users[key].kicked (set by an officer's kick; kept in the Security Ledger policy, so a restored
//                 db.json cannot undo it)
//   departed    - db.users[key].inGuild === false, which only an authoritative Discord answer ("unknown member")
//                 or a sign-in sets; Discord errors never change it (role-refresh.js)
//   gone        - no account record at all
// Never a trigger: being offline, a leave of absence, a stale Discord role check (role-based officer rights are
// only suspended then) or losing the officer role while staying a member.
// Since Decision 16 the attribution window is retention.get('officerAttribution') days (default 14), fixed at the
// time of the loss; a confirmed demotion (hooks.authorizationChanged) counts too, and regaining the officer role
// within the window cancels it. After that the person is replaced by "Not Available Officer" everywhere in the Ticket Center,
// irreversibly.
//
// What anonymization changes in a ticket:
//   - author / assignee / note author / history author / uploader: {key, name} -> {key: null, name: ANON}
//   - their name snapshots, Discord username and Discord ID (also <@id> mentions) inside free text, notes,
//     history entries, attachment names and stored log files
//   - screenshots of affected tickets are marked for a privacy review and withheld from exports until an
//     officer reviews them (pixels cannot be checked automatically)
// Everything else - descriptions, steps, findings, discussion - stays.
const crypto = require('node:crypto');

const ANON = 'Not Available Officer';
const anonPerson = () => ({ key: null, name: ANON, anonymized: true });
const SYSTEM = Object.freeze({ key: null, name: 'System', system: true });
// One-way marker of an anonymized identity, kept so restored older data is anonymized again. Not reversible
// without already knowing the ID.
const hashKey = (key) => crypto.createHash('sha256').update('guildhub-ticket-erasure:v1:' + String(key)).digest('hex');
const TEXT_FIELDS = ['title', 'description', 'steps', 'expected', 'actual', 'notes', 'diagnostics', 'module', 'shotcallerVersion'];
// Words that are never treated as a person's name in free text (ticket vocabulary and generic roles).
const STOP = new Set(['officer', 'officers', 'admin', 'admins', 'system', 'guild', 'member', 'members', 'unknown', 'test', 'live', 'guildhub',
  'shotcaller', 'alliance', 'bridge', 'open', 'closed', 'planned', 'resolved', 'rejected', 'reopened', 'hold', 'review', 'progress', 'low', 'medium',
  'high', 'critical', 'bug', 'report', 'feature', 'request', 'improvement', 'feedback', 'general', 'discord', 'user', 'player', 'leader', 'lead',
  // Game and GuildHub vocabulary that character names supplied by the identity lifecycle may collide with.
  'tank', 'healer', 'dps', 'support', 'ranged', 'melee', 'party', 'raid', 'event', 'events', 'points', 'loot', 'coach', 'guest', 'applicant', 'none', 'null']);
const IMG = 'Profile image removed';
const WORD = /[\p{L}\p{N}_]/u;
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Authoritative state of one Discord identity, from server.js's identity(key). null = passcode mode (unmanaged).
 * access: the privacy lifecycle's accessState(key) ('active'|'locked'|'banned'|'erased'|'unknown'). A locked or
 * banned account has lost every permission (D11/D13) and counts as an officer loss (D16); 'erased' is a lawful or
 * expired erasure and applies at once. 'unknown' (store or Discord unavailable) never counts.
 */
function identityState(id, access) {
  if (!id) return 'unmanaged';
  if (access === 'erased') return 'erased';
  if (access === 'locked' || access === 'banned') return access;
  if (!id.exists) return 'gone';
  if (id.officer) return 'officer';
  if (id.kicked) return 'kicked';
  if (id.inGuild === false) return 'departed';
  // Still in the guild without officer rights: a demotion OR a stale role check during an outage. Never a loss by
  // itself - only a confirmed demotion (hooks.authorizationChanged, authoritative) starts the attribution window.
  return 'member';
}
// Confirmed permanent loss of officer access, observed from GuildHub's own authoritative data (D16).
const LOST = new Set(['kicked', 'departed', 'gone', 'locked', 'banned']);

/**
 * Replacement rules for one identity. names: every known name of the person; protectedNames: names of people who
 * must not be touched (current officers, other participants) - a shared name is left alone rather than guessed.
 */
function rules(key, names, protectedNames = []) {
  const prot = new Set(protectedNames.filter(Boolean).map((n) => String(n).trim().toLowerCase()));
  const out = [], ambiguous = [];
  const uniq = [...new Set(names.filter((n) => typeof n === 'string').map((n) => n.trim()).filter(Boolean))].sort((a, b) => b.length - a.length);
  const wordRe = (n) => new RegExp('(?<![\\p{L}\\p{N}_])' + escapeRe(n) + '(?![\\p{L}\\p{N}_])', n.length >= 4 ? 'giu' : 'gu');
  for (const n of uniq) {
    if (n.length < 3 || n === ANON || STOP.has(n.toLowerCase())) continue;
    // A name another participant or current officer also carries is never replaced (it may mean them); the
    // caller can still flag screenshots of tickets that mention it (r.ambiguous).
    if (prot.has(n.toLowerCase())) { ambiguous.push(wordRe(n)); continue; }
    out.push(wordRe(n));
  }
  const img = [];
  if (/^\d{15,25}$/.test(String(key))) {
    // Discord CDN profile-image URLs of this account (avatar hash included) are removed as a whole.
    img.push(new RegExp('https?://(?:cdn|media)\\.discordapp\\.(?:com|net)/(?:avatars/|guilds/\\d+/users/)' + key + '(?:/[^\\s"\'<>)\\]]*)?', 'gi'));
    out.unshift(new RegExp('<@!?' + key + '>|(?<!\\d)' + key + '(?!\\d)', 'g'));
  }
  return { re: out, img, ambiguous, names: uniq.filter((n) => !prot.has(n.toLowerCase())) };
}
function scrub(s, r, counter) {
  if (typeof s !== 'string' || !s) return s;
  let out = s;
  for (const re of r.img || []) out = out.replace(re, () => { counter.n++; return IMG; });
  for (const re of r.re) out = out.replace(re, () => { counter.n++; return ANON; });
  return out;
}
/** True when any text of the ticket (dated at or before `before`) matches one of the regexes. */
function mentions(t, res, before = Infinity) {
  if (!res.length) return false;
  const due = (at) => { const ms = Date.parse(at); return !Number.isFinite(ms) || ms <= before; };
  const texts = [...(due(t.created) ? TEXT_FIELDS.map((f) => t[f]) : []), ...t.comments.filter((c) => due(c.at)).map((c) => c.text),
    ...t.history.filter((h) => due(h.at)).map((h) => h.action), ...t.attachments.filter((a) => due(a.at)).map((a) => a.name)];
  return texts.some((s) => typeof s === 'string' && res.some((re) => { re.lastIndex = 0; const hit = re.test(s); re.lastIndex = 0; return hit; }));
}

// ---------------------------------------------------------------- name markers (identity-lifecycle erasures)
// The identity lifecycle supplies the names of an erased person once. To anonymize them again when an older
// ticket backup is restored, ticket-privacy.json keeps a keyed hash (HMAC-SHA256, key stored only in that file)
// of every name plus its length - never the name. Names of 3 characters are matched case-sensitively (as in
// rules()), longer ones case-insensitively.
function nameMarker(secret, name) {
  const n = String(name).trim();
  const cs = n.length < 4 || n.toLowerCase().length !== n.length;
  const v = cs ? n : n.toLowerCase();
  return { hash: crypto.createHmac('sha256', Buffer.from(secret, 'hex')).update((cs ? 'cs:' : 'ci:') + v).digest('hex'), len: v.length, cs };
}
/**
 * Find stored name markers in a text without knowing the names: every substring that starts and ends on a word
 * boundary and has the length of a marker is hashed and compared. Returns [{ name, hash }] (name as found).
 */
function discoverNames(s, marks, secret) {
  if (typeof s !== 'string' || !s || !secret) return [];
  const shapes = new Map();
  for (const [hash, m] of Object.entries(marks)) { const k = m.len + (m.cs ? 'c' : 'i'); if (!shapes.has(k)) shapes.set(k, { len: m.len, cs: m.cs }); }
  if (!shapes.size) return [];
  const key = Buffer.from(secret, 'hex'), lower = s.toLowerCase(), ci = lower.length === s.length, out = [], seen = new Set();
  for (let i = 0; i < s.length; i++) {
    if (/\s/.test(s[i]) || (i > 0 && WORD.test(s[i - 1]) && WORD.test(s[i]))) continue;
    for (const { len, cs } of shapes.values()) {
      const end = i + len;
      if (end > s.length || (end < s.length && WORD.test(s[end - 1]) && WORD.test(s[end])) || /\s/.test(s[end - 1])) continue;
      if (!cs && !ci) continue;
      const cand = (cs ? s : lower).slice(i, end);
      const hash = crypto.createHmac('sha256', key).update((cs ? 'cs:' : 'ci:') + cand).digest('hex');
      if (marks[hash] && !seen.has(cand)) { seen.add(cand); out.push({ name: cand, hash }); }
    }
  }
  return out;
}

/**
 * Anonymize one identity inside one ticket (mutates t). before: only contributions made at or before this time
 * (ms) are touched - Infinity for a current departure, the erasure time when older data was restored, so a
 * person who later came back keeps their new contributions.
 * Returns { changed, persons, mentions, logs: [attachment] } - logs whose stored file must be rewritten.
 */
function anonymizeTicket(t, key, r, before = Infinity) {
  const counter = { n: 0 };
  let persons = 0;
  const due = (at) => { const ms = Date.parse(at); return !Number.isFinite(ms) || ms <= before; };
  const hit = (p) => p && p.key != null && String(p.key) === String(key);
  if (hit(t.createdBy) && due(t.created)) { t.createdBy = anonPerson(); persons++; }
  if (hit(t.assignee)) {
    const lastAssign = [...t.history].reverse().find((h) => /(^|; )Assigned to /.test(h.action || ''));
    if (due(lastAssign ? lastAssign.at : t.created)) { t.assignee = anonPerson(); persons++; }
  }
  for (const c of t.comments) if (hit(c.author) && due(c.at)) { c.author = anonPerson(); persons++; }
  for (const h of t.history) if (hit(h.author) && due(h.at)) { h.author = anonPerson(); persons++; }
  for (const a of t.attachments) if (hit(a.by) && due(a.at)) { a.by = anonPerson(); persons++; }
  // Free text. Ticket fields only when the ticket itself is old enough; notes and history entry by entry.
  if (due(t.created)) for (const f of TEXT_FIELDS) if (typeof t[f] === 'string') t[f] = scrub(t[f], r, counter);
  for (const c of t.comments) if (due(c.at)) c.text = scrub(c.text, r, counter);
  for (const h of t.history) if (due(h.at)) {
    let a = h.action || '';
    for (const n of r.names) a = a.split('; ').map((seg) => (seg === 'Assigned to ' + n ? (counter.n++, 'Assigned to ' + ANON) : seg)).join('; ');
    h.action = scrub(a, r, counter);
  }
  const logs = [];
  for (const a of t.attachments) if (due(a.at)) {
    const name = scrub(a.name, r, counter);
    if (name !== a.name) a.name = name;
    if (a.kind === 'log') logs.push(a);
  }
  return { changed: persons > 0 || counter.n > 0, persons, mentions: counter.n, logs };
}

/** People (Discord keys) referenced by a ticket store, with every name snapshot seen for them. */
function participants(store) {
  const out = new Map();
  const add = (p) => { if (!p || p.key == null || p.anonymized || p.system) return; const k = String(p.key); if (!out.has(k)) out.set(k, { names: new Set(), tickets: new Set(), last: '', first: '\uffff' }); return out.get(k); };
  for (const t of store.tickets) {
    const refs = [[t.createdBy, t.created], [t.assignee, t.updated], ...t.comments.map((c) => [c.author, c.at]), ...t.history.map((h) => [h.author, h.at]), ...t.attachments.map((a) => [a.by, a.at])];
    for (const [p, at] of refs) {
      const e = add(p); if (!e) continue;
      if (typeof p.name === 'string' && p.name.trim()) e.names.add(p.name.trim());
      e.tickets.add(t.id);
      if (String(at || '') > e.last) { e.last = String(at); e.name = p.name; }
      if (String(at || '') < e.first) e.first = String(at || '');
    }
  }
  return out;
}

module.exports = { ANON, IMG, SYSTEM, anonPerson, hashKey, identityState, LOST, rules, scrub, mentions, anonymizeTicket, participants, nameMarker, discoverNames, TEXT_FIELDS, STOP };
