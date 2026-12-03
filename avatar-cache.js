'use strict';
// C04 (owner decision 2026-11-29 "Discord avatar cache approved", Option A): same-origin, bounded, authorized avatar cache.
// The browser never contacts the Discord CDN: GuildHub fetches a known user's avatar itself (only from the fixed Discord
// CDN avatar path, built from a validated user id and a validated Discord-supplied avatar hash - never from request
// input or a URL), keeps it in process memory (regenerable, never written to disk, never part of a backup or restore)
// and serves it to callers who may already see that person (server.js decides; this module only fetches and caches).
//
// Limits (proposed by the implementation, not pre-existing settings; see CHANGES-c03-c06.md):
//   maxEntries 500 avatars, maxBytes 8 MiB in total, maxEntryBytes 128 KiB per image, maxAgeMs 24 h before a refetch,
//   failure back-off 10 min (a failed fetch is remembered as "no image" -> local fallback, no hammering), fetch timeout
//   5 s, at most 3 fetches at once (further requests queue, max 50 waiting, beyond that: fallback).
// Responses: HTTP 200 with Content-Type image/png and a PNG signature + IHDR <= 1024x1024 only; redirects are not
// followed; no cookies, credentials or user auth headers are ever sent. Anything else = no image (local fallback).
// purge(id) removes a cached image at once and bumps the id's generation, so a fetch that was already in flight for a
// purged id is dropped when it completes (no resurrection after a lock, erasure or avatar removal).

const SNOWFLAKE = /^\d{15,25}$/;
const AVATAR_HASH = /^(a_)?[0-9a-f]{32}$/;
const PNG_SIG = Buffer.from('89504e470d0a1a0a', 'hex');
const LIMITS = Object.freeze({ maxEntries: 500, maxBytes: 8 * 1024 * 1024, maxEntryBytes: 128 * 1024, maxAgeMs: 24 * 3600e3, failAgeMs: 10 * 60e3, timeoutMs: 5000, concurrency: 3, maxQueue: 50, maxDimension: 1024 });

function cdnOrigin(base) {
  const u = new URL(String(base || 'https://cdn.discordapp.com'));
  const local = u.protocol === 'http:' && (u.hostname === '127.0.0.1' || u.hostname === 'localhost');   // test doubles only
  if (u.protocol !== 'https:' && !local) throw new Error('DISCORD_CDN_BASE must be an https origin');
  if (u.username || u.password || (u.pathname !== '/' && u.pathname !== '') || u.search || u.hash) throw new Error('DISCORD_CDN_BASE must be a bare origin');
  return u.origin;
}

function createAvatarCache({ cdnBase, fetchImpl = (...a) => fetch(...a), now = Date.now, limits = {}, log = console } = {}) {
  const L = { ...LIMITS, ...limits };
  const origin = cdnOrigin(cdnBase);
  const entries = new Map();          // id -> { hash, body|null, at }  (Map order = LRU order, oldest first)
  const generation = new Map();       // id -> number, bumped by purge()
  const inflight = new Map();         // id|hash -> Promise
  let bytes = 0, active = 0;
  const queue = [];
  const counters = { fetched: 0, failed: 0, evicted: 0, purged: 0, refused: 0 };

  const valid = (id, hash) => typeof id === 'string' && SNOWFLAKE.test(id) && typeof hash === 'string' && AVATAR_HASH.test(hash);
  function drop(id) { const e = entries.get(id); if (!e) return; entries.delete(id); if (e.body) bytes -= e.body.length; }
  function store(id, hash, body) {
    drop(id);
    if (body) {
      while (entries.size && (entries.size >= L.maxEntries || bytes + body.length > L.maxBytes)) { const [oldest] = entries.keys(); drop(oldest); counters.evicted++; }
      bytes += body.length;
    } else {
      while (entries.size >= L.maxEntries) { const [oldest] = entries.keys(); drop(oldest); counters.evicted++; }
    }
    entries.set(id, { hash, body: body || null, at: now() });
  }
  function pngOk(buf) {
    if (!Buffer.isBuffer(buf) || buf.length < 33 || buf.length > L.maxEntryBytes) return false;
    if (!buf.subarray(0, 8).equals(PNG_SIG) || buf.toString('latin1', 12, 16) !== 'IHDR') return false;
    const w = buf.readUInt32BE(16), h = buf.readUInt32BE(20);
    return w > 0 && h > 0 && w <= L.maxDimension && h <= L.maxDimension;
  }
  async function readCapped(res) {
    const len = Number(res.headers.get('content-length'));
    if (Number.isFinite(len) && len > L.maxEntryBytes) return null;
    if (!res.body) return null;
    const reader = res.body.getReader(), chunks = []; let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > L.maxEntryBytes) { try { await reader.cancel(); } catch {} return null; }
      chunks.push(Buffer.from(value));
    }
    return Buffer.concat(chunks);
  }
  async function fetchOne(id, hash) {
    const url = `${origin}/avatars/${id}/${hash}.png?size=64`;   // fixed CDN avatar path; both parts validated above
    try {
      const res = await fetchImpl(url, { method: 'GET', redirect: 'manual', credentials: 'omit', headers: { Accept: 'image/png' }, signal: AbortSignal.timeout(L.timeoutMs) });
      if (res.status !== 200 || String(res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase() !== 'image/png') { try { await res.body?.cancel(); } catch {} return null; }
      const buf = await readCapped(res);
      return buf && pngOk(buf) ? buf : null;
    } catch { return null; }
  }
  function limited(fn) {
    return new Promise((resolve) => {
      const run = async () => { active++; try { resolve(await fn()); } catch { resolve(null); } finally { active--; const next = queue.shift(); if (next) next(); } };
      if (active < L.concurrency) run();
      else if (queue.length < L.maxQueue) queue.push(run);
      else { counters.refused++; resolve(undefined); }   // overloaded: fallback now, nothing cached
    });
  }

  // The cached PNG for this id at exactly this hash, or null (= use the local fallback). Never throws.
  async function get(id, hash) {
    try {
      if (!valid(id, hash)) return null;
      const e = entries.get(id);
      if (e && e.hash === hash && now() - e.at < (e.body ? L.maxAgeMs : L.failAgeMs)) { entries.delete(id); entries.set(id, e); return e.body; }
      if (e && e.hash !== hash) drop(id);                       // avatar changed or removed: the old image goes at once
      const k = id + '|' + hash;
      if (inflight.has(k)) return await inflight.get(k);
      const gen = generation.get(id) || 0;
      const p = limited(() => fetchOne(id, hash)).then((body) => {
        if (body === undefined) return null;                    // refused (overload): nothing remembered
        if ((generation.get(id) || 0) !== gen) return null;     // purged while in flight: never stored, never served
        if (body) counters.fetched++; else counters.failed++;
        store(id, hash, body);
        return body;
      }).finally(() => inflight.delete(k));
      inflight.set(k, p);
      return await p;
    } catch (err) { try { log.error('[avatar-cache] lookup failed:', err && (err.code || err.name)); } catch {} return null; }
  }
  const fetching = (k) => { for (const f of inflight.keys()) if (f.startsWith(k + '|')) return true; return false; };
  function purge(id) {
    const k = String(id || '');
    // R11 (C04): only a valid id with a cache entry or an in-flight fetch is tracked, so request-driven purges of malformed
    // or unknown keys can never grow or flush the generation map (a flush would make a purged in-flight result storable).
    if (!SNOWFLAKE.test(k) || (!entries.has(k) && !fetching(k))) return false;
    generation.set(k, (generation.get(k) || 0) + 1);
    if (generation.size > 10000) generation.clear();            // bounded; a cleared map only makes in-flight results storable again for ids not purged since
    if (entries.has(k)) { drop(k); counters.purged++; return true; }
    return false;
  }
  // Removes every entry whose current metadata no longer matches (keep(id, hash) === false) or that has expired.
  function sweep(keep) {
    let removed = 0;
    for (const [id, e] of [...entries]) {
      let ok = false;
      try { ok = keep(id, e.hash) === true && now() - e.at < (e.body ? L.maxAgeMs : L.failAgeMs); } catch { ok = false; }
      if (!ok) { purge(id); removed++; }
    }
    return removed;
  }
  const stats = () => ({ entries: entries.size, bytes, active, queued: queue.length, ...counters, limits: { ...L } });
  const has = (id) => entries.has(String(id)) && !!entries.get(String(id)).body;
  return { get, purge, sweep, stats, has, origin };
}

module.exports = { createAvatarCache, AVATAR_HASH, LIMITS, cdnOrigin };
