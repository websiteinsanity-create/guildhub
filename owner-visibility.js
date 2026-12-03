'use strict';
// Remediation r10 item 1 (Q5 / D14 / O6 / O9 / O11): ONE owner-visibility predicate for every per-owner collection and
// every per-owner route.
//
// restriction(ownerKey) (server.js, the single source of truth) answers:
//   'restricted'  unverified restored data (db restore mark, store reconciliation restriction), erased leftovers, or a
//                 privacy-marked owner while the store is unreadable: visible to verified ADMINISTRATORS only (Backup
//                 Reconciliation decides about it). Non-admins cannot read it, and cannot mutate or delete it (409).
//   'locked'      locked / banned accounts (Decision 11/13): officers keep the Hotfix 5 kick view, everyone else does not
//                 see them.
//   null          unrestricted.
//
// Three uses, all driven by the same predicate:
//   hiddenSet({officer})  every owner key and character id hidden for that kind of viewer;
//   scrub(value, set)     removes every hidden owner's records and references from a response (deep, field-aware):
//                         objects owned by a hidden key or hidden character are dropped from their arrays, hidden ids are
//                         removed from id lists and id-keyed maps, map entries keyed by a hidden key are dropped and a
//                         hidden key inside any other string is withheld;
//   ownersOf(route, params, body)  the owner keys a per-owner route addresses (path parameters and body fields), so the
//                         dispatcher can refuse reads (404) and mutations (409) by non-admins before the handler runs.
// Fails closed: an error while deciding counts as restricted.

const SNOWFLAKE = /^\d{15,25}$/;
const own = (o, k) => !!o && typeof o === 'object' && Object.prototype.hasOwnProperty.call(o, k);
// Fields that name the OWNER of a record (an account key). A record whose owner is hidden is dropped as a whole.
const OWNER_FIELDS = ['owner', 'ownerKey', 'userKey', 'key', 'byKey', 'discordId', 'coach', 'postedBy', 'userId', 'student', 'by', 'id', 'accountKey'];
// Fields that name the CHARACTER a record belongs to (a member id). A record of a hidden character is dropped as a whole.
const MEMBER_FIELDS = ['memberId', 'characterId'];
// Arrays of character ids / owner keys, and maps keyed by character id: hidden entries are removed, the container stays.
const MEMBER_ID_ARRAYS = new Set(['attended', 'members', 'memberIds', 'scopeMemberIds', 'present', 'absent', 'excused', 'late', 'mercenaries']);
const MEMBER_ID_MAPS = new Set(['rsvps', 'builds', 'attendanceStatus', 'statuses', 'pinEntries']);
const MEMBER_REF_FIELDS = new Set(['leader']);   // a single character reference inside a container that stays (party leader)

function createOwnerVisibility({ getDb, restriction }) {
  if (typeof getDb !== 'function' || typeof restriction !== 'function') throw new TypeError('createOwnerVisibility needs getDb and restriction');
  const decide = (key) => { try { return restriction(String(key)); } catch { return 'restricted'; } };
  const hiddenFor = (r, officer) => r === 'restricted' || (r === 'locked' && !officer);

  // Every account key that can own data (snowflakes only: passcode/demo keys have no privacy lifecycle).
  function candidates(D) {
    const out = new Set();
    const add = (k) => { if (typeof k === 'string' && SNOWFLAKE.test(k)) out.add(k); };
    for (const k of Object.keys(D.users || {})) add(k);
    const m = D.restoreReconcile; if (m && typeof m === 'object' && m.keys && typeof m.keys === 'object') for (const k of Object.keys(m.keys)) add(k);
    for (const k of Object.keys(D.profiles || {})) add(k);
    for (const k of Object.keys(D.playerTags || {})) add(k);
    for (const k of Object.keys(D.prefs || {})) add(k);
    for (const list of ['members', 'leaves', 'warnings', 'explanations', 'changes', 'requests', 'applications', 'vods', 'coachLinks', 'guestCoaches', 'gearChat', 'vodMarkers', 'vodScreenshots']) {
      for (const x of Array.isArray(D[list]) ? D[list] : []) if (x && typeof x === 'object') for (const f of OWNER_FIELDS) add(x[f]);
    }
    return out;
  }
  // self: the viewer's own key. A LOCKED account (kick/departure) still sees its own data (re-application path, Hotfix 5);
  // a RESTRICTED one does not (only an env-allowlisted administrator can have a session then, and the roster design hides
  // unverified restored data from administrators too).
  function hiddenSet({ officer = false, self = null } = {}) {
    const D = getDb();
    const keys = new Set(), ids = new Set();
    for (const k of candidates(D)) { const r = decide(k); if (hiddenFor(r, officer) && !(r === 'locked' && self !== null && k === String(self))) keys.add(k); }
    if (keys.size) for (const c of Array.isArray(D.members) ? D.members : []) if (c && keys.has(String(c.owner))) ids.add(Number(c.id));
    return { keys, ids, empty: keys.size === 0 };
  }

  // ---------------------------------------------------------------- response scrub
  function scrub(value, set) {
    if (!set || set.empty) return value;
    const { keys, ids } = set;
    const keyRe = new RegExp('(?<!\\d)(?:' + [...keys].join('|') + ')(?!\\d)', 'g');
    const isKey = (v) => typeof v === 'string' && keys.has(v);
    const isId = (v) => (typeof v === 'number' || (typeof v === 'string' && /^\d{1,14}$/.test(v))) && ids.has(Number(v));
    const ownedByHidden = (o) => {
      for (const f of OWNER_FIELDS) if (own(o, f) && isKey(o[f])) return true;
      for (const f of MEMBER_FIELDS) if (own(o, f) && isId(o[f])) return true;
      return false;
    };
    const DROP = Symbol('drop');
    const walk = (v, field, depth) => {
      if (depth > 64) return DROP;                                     // fail closed on absurd nesting
      if (typeof v === 'string') { if (isKey(v)) return DROP; return /\d{15}/.test(v) ? v.replace(keyRe, '[restricted]') : v; }
      if (Array.isArray(v)) {
        const out = [];
        for (const x of v) {
          if (MEMBER_ID_ARRAYS.has(field) && isId(x)) continue;
          const w = walk(x, field, depth + 1);
          if (w !== DROP) out.push(w);
        }
        return out;
      }
      if (v && typeof v === 'object') {
        if (depth > 0 && ownedByHidden(v)) return DROP;
        const out = {};
        for (const [k, x] of Object.entries(v)) {
          if (keys.has(k)) continue;                                    // map entry of a hidden account (profiles, playerTags, seen, ...)
          if (MEMBER_ID_MAPS.has(field) && isId(k)) continue;         // map entry of a hidden character (rsvps, party builds, ...)
          if (MEMBER_REF_FIELDS.has(k) && isId(x)) { out[k] = null; continue; }
          const w = walk(x, k, depth + 1);
          if (w === DROP) { if (Array.isArray(x) || (x && typeof x === 'object')) out[k] = Array.isArray(x) ? [] : null; else out[k] = typeof x === 'string' ? '' : null; continue; }
          out[k] = w;
        }
        return out;
      }
      return v;
    };
    const r = walk(value, '', 0);
    return r === DROP ? null : r;
  }

  // ---------------------------------------------------------------- per-owner routes
  const D = () => getDb();
  const findIn = (list, id) => (Array.isArray(D()[list]) ? D()[list] : []).find((x) => x && String(x.id) === String(id)) || null;
  const memberOwner = (id) => { const m = findIn('members', id); return m ? String(m.owner || '') : null; };
  const ownersOfRecord = (rec) => {
    if (!rec) return [];
    const out = [];
    for (const f of OWNER_FIELDS) if (f !== 'id' && typeof rec[f] === 'string') out.push(rec[f]);
    for (const f of MEMBER_FIELDS) if (rec[f] !== undefined && rec[f] !== null) { const o = memberOwner(rec[f]); if (o) out.push(o); }
    return out;
  };
  // [pattern RegExp over the route pattern, resolver(params) -> owner keys]
  const PARAM_RESOLVERS = [
    [/^\/api\/members\/:id(?:\/|$)/, (p) => [memberOwner(p.id)]],
    [/^\/api\/gearthreads\/:id(?:\/|$)/, (p) => [memberOwner(p.id)]],
    [/^\/api\/points\/:id$/, (p) => ownersOfRecord(findIn('points', p.id))],
    [/^\/api\/loot\/:id(?:\/|$)/, (p) => ownersOfRecord(findIn('loot', p.id))],
    [/^\/api\/requests\/:id$/, (p) => ownersOfRecord(findIn('requests', p.id))],
    [/^\/api\/duties\/:id$/, (p) => ownersOfRecord(findIn('duties', p.id))],
    [/^\/api\/changes\/:id(?:\/|$)/, (p) => ownersOfRecord(findIn('changes', p.id))],
    [/^\/api\/leaves\/:id(?:\/|$)/, (p) => ownersOfRecord(findIn('leaves', p.id))],   // C05: incl. /reason sub-routes
    [/^\/api\/warnings\/:id\/review(?:-request)?$/, (p) => ownersOfRecord(findIn('warnings', p.id))],   // C05
    [/^\/api\/admin\/kick-review\/:owner$/, (p) => [p.owner]],   // C05
    [/^\/api\/explanations\/:id$/, (p) => ownersOfRecord(findIn('explanations', p.id))],
    [/^\/api\/warnings\/:id$/, (p) => ownersOfRecord(findIn('warnings', p.id))],
    [/^\/api\/applications\/:id$/, (p) => ownersOfRecord(findIn('applications', p.id))],
    [/^\/api\/vods\/:id(?:\/|$)/, (p) => ownersOfRecord(findIn('vods', p.id))],
    [/^\/api\/admin\/coach-links\/:id$/, (p) => ownersOfRecord(findIn('coachLinks', p.id))],
    [/^\/api\/profile\/:key$/, (p) => [p.key]],
    [/^\/api\/avatars\/:key$/, (p) => [p.key]],   // C04
    [/^\/api\/player-tags\/:key$/, (p) => [p.key]],
    [/^\/api\/warnings\/clear\/:owner$/, (p) => [p.owner]],
    [/^\/api\/guest-coaches\/:discordId(?:\/|$)/, (p) => [p.discordId]],
    [/^\/api\/events\/:id\/merc-dm\/:memberId$/, (p) => [memberOwner(p.memberId)]],
  ];
  // Body fields of mutations that address an owner or a character.
  function bodyOwners(body) {
    const out = [];
    if (!body || typeof body !== 'object') return out;
    for (const f of ['owner', 'ownerKey', 'userKey', 'coach', 'discordId', 'student']) if (typeof body[f] === 'string') out.push(body[f]);
    for (const f of MEMBER_FIELDS) if (body[f] !== undefined && body[f] !== null && !Array.isArray(body[f])) { const o = memberOwner(body[f]); if (o) out.push(o); }
    for (const f of ['memberIds', 'scopeMemberIds']) if (Array.isArray(body[f])) for (const id of body[f].slice(0, 5000)) { const o = memberOwner(id); if (o) out.push(o); }
    if (Array.isArray(body.parties)) for (const p of body.parties.slice(0, 500)) {
      if (!p || typeof p !== 'object') continue;
      for (const id of Array.isArray(p.members) ? p.members.slice(0, 500) : []) { const o = memberOwner(id); if (o) out.push(o); }
      if (p.leader !== undefined && p.leader !== null) { const o = memberOwner(p.leader); if (o) out.push(o); }
    }
    return out;
  }
  function ownersOf({ pattern, method, params = {}, body = null }) {
    const out = new Set();
    for (const [re, fn] of PARAM_RESOLVERS) if (re.test(pattern)) { try { for (const k of fn(params) || []) if (k) out.add(String(k)); } catch { out.add('\u0000unresolvable'); } }
    if (method !== 'GET' && method !== 'DELETE') { try { for (const k of bodyOwners(body)) if (k) out.add(String(k)); } catch { out.add('\u0000unresolvable'); } }
    return [...out];
  }
  // 'restricted' | 'locked' | null for the strongest restriction among the owners.
  function strongest(owners) {
    let best = null;
    for (const k of owners) {
      if (k === '\u0000unresolvable') return 'restricted';
      const r = decide(k);
      if (r === 'restricted') return 'restricted';
      if (r === 'locked') best = 'locked';
    }
    return best;
  }
  return { hiddenSet, scrub, ownersOf, strongest, restriction: decide, hiddenFor };
}

module.exports = { createOwnerVisibility, OWNER_FIELDS, MEMBER_FIELDS };
