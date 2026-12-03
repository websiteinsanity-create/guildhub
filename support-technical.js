'use strict';
// Remediation r10 item 2 (O9 + INS-026 Option A, O11): SupportAI is an external AI service, so everything it can read must
// be FULLY ANONYMIZED TECHNICAL content. Pseudonymization (the alias IDs of support-redaction.js) is not enough.
//
// Design: deny by default (support-read-policy.js lists the few paths below), then per path an ALLOW-LIST PROJECTION of
// technical, non-personal fields (structure, counts, flags, timings, versions, error codes), then the fail-closed
// detector (ai-detector.js) over every remaining string and key. Any residue blocks the whole response (409); nothing is
// partially redacted and shipped. Paths where no anonymized technical view is meaningful were removed from the policy.
//
// Resulting SupportAI capability set (GET only, read-only, no mutation, no Safe Mode access):
//   /api/state                 technical state: the support user's flags, counts per collection, technical settings
//                              (booleans / numbers / section keys only), empty collections (no people, no content)
//   /api/config                game configuration (roles, classes, weapons, event types, ...), versions and switches;
//                              guild name, tagline and branding are withheld
//   /api/admin/diagnostics     process metrics, API timings per route pattern, counts, tracking job states (no titles,
//                              no run ids, error text only as a flag)
//   /api/admin/audit/actions   the distinct audit action names (no entries)
//   /api/admin/discord-check   configuration flags, key fingerprint, error codes, channel/role COUNTS, role-refresh stats
// Removed (no meaningful anonymized view): audit entries, attendance statistics, duplicate characters, gear sections,
// skill-core catalog, Discord channel and role lists, DM/voice test state, Shotcaller status and voice channels, event
// tracking state and live voice tracking, gear threads and chat, mercenary event pages.
const { detect, nameTokens } = require('./ai-detector');

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const isPlain = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const num = (v) => (typeof v === 'number' && Number.isFinite(v) && Math.abs(v) < 1e12 ? v : null);
const bool = (v) => v === true;
const iso = (v) => (typeof v === 'string' && ISO.test(v) ? v : null);
const pick = (o, keys, f) => Object.fromEntries(keys.map((k) => [k, f(o && o[k])]));

// Settings: booleans and small numbers only (recursively), plus the enumerated section keys. Strings (names, texts, ids,
// channel/role ids, URLs, branding) never pass.
// `ref` (the server's SETTING_DEFAULTS) limits the keys to those defined in code: an imported backup cannot add keys.
function technicalSettings(v, depth = 0, ref = null) {
  if (depth > 4 || !isPlain(v)) return {};
  const out = {};
  for (const [k, x] of Object.entries(v)) {
    if (ref && !(isPlain(ref) && Object.prototype.hasOwnProperty.call(ref, k))) continue;
    if (/id$|ids$|key$|keys$|user|name|text|note|url|webhook|token|secret|message|reason|branding|announcement|allianceAccess/i.test(k)) continue;
    if (typeof x === 'boolean') out[k] = x;
    else if (num(x) !== null) out[k] = x;
    else if (Array.isArray(x) && x.every((y) => num(y) !== null)) out[k] = x.slice(0, 50);
    else if (k === 'hiddenSections' && Array.isArray(x)) out[k] = x.filter((y) => typeof y === 'string' && /^[a-z]{2,20}$/.test(y));
    else if (isPlain(x)) out[k] = technicalSettings(x, depth + 1, ref ? ref[k] : null);
  }
  return out;
}
function technicalState(data, opts = {}) {
  const out = {}, counts = {};
  for (const [k, v] of Object.entries(isPlain(data) ? data : {})) {
    if (k === 'user' || k === 'settings') continue;
    if (Array.isArray(v)) { out[k] = []; counts[k] = v.length; }
    else if (isPlain(v)) { out[k] = {}; counts[k] = Object.keys(v).length; }
    else if (typeof v === 'boolean') out[k] = v;
    else if (num(v) !== null) out[k] = v;
    else out[k] = null;
  }
  const u = isPlain(data && data.user) ? data.user : {};
  out.user = { key: 'support', name: 'SupportAI', username: '', avatar: '', role: 'officer', support: true, readOnly: true, canViewLeadership: true, canManageAlliance: false, isAdmin: false };
  void u;
  out.settings = technicalSettings(data && data.settings, 0, opts.settingsRef || null);
  out.supportView = 'technical';
  out.counts = counts;
  out.infoBoard = { title: '', categories: [] };
  return out;
}
const CONFIG_GAME_KEYS = ['guildCap', 'leadershipRanks', 'defaultTimezone', 'timezones', 'recurrenceHorizonDays', 'lootWindowDays', 'lootThresholdPercent', 'lootBands', 'lootItemDays', 'lootTypes',
  'lootDefaultType', 'buildModes', 'requestKinds', 'approvalGroups', 'sections', 'partySize', 'weekStartsOn', 'roles', 'weapons', 'classes', 'ranks', 'eventTypes', 'pointReasons',
  'lootReasons', 'lootPurposes', 'defaultRank', 'vodTypes', 'vodTypesWithEnemy'];
function technicalConfig(c) {
  const out = {};
  for (const k of CONFIG_GAME_KEYS) if (c && c[k] !== undefined) out[k] = c[k];
  Object.assign(out, pick(c, ['supportLogin', 'botOn', 'shotcallerOn', 'applicationsOpen'], bool));
  out.version = typeof c?.version === 'string' ? c.version : '';
  out.authMode = c?.authMode === 'discord' ? 'discord' : 'passcode';
  out.guildName = ''; out.tagline = '';
  out.branding = { name: '', tagline: '', accent: '', bgDim: num(c?.branding?.bgDim) ?? 82, announcement: '', iconUrl: '', bgUrl: '' };
  return out;
}
function technicalDiagnostics(d) {
  const api = isPlain(d && d.api) ? d.api : {};
  return {
    at: iso(d?.at), version: typeof d?.version === 'string' ? d.version : '', uptimeSeconds: num(d?.uptimeSeconds),
    memoryMiB: pick(d?.memoryMiB, ['rss', 'heap'], num), eventLoopMs: pick(d?.eventLoopMs, ['mean', 'max'], num),
    api: { total: num(api.total), serverErrors: num(api.serverErrors),
      recent: (Array.isArray(api.recent) ? api.recent : []).slice(0, 200).map((r) => ({ at: iso(r && r.at), method: /^[A-Z]{3,7}$/.test(r?.method) ? r.method : '', route: typeof r?.route === 'string' ? r.route.slice(0, 200) : '', status: num(r?.status), ms: num(r?.ms) })) },
    counts: pick(d?.counts, ['members', 'events'], num),
    tracks: (Array.isArray(d?.tracks) ? d.tracks : []).slice(0, 50).map((t) => ({ active: bool(t?.active), incomplete: bool(t?.incomplete), checksDone: num(t?.checksDone), checksTotal: num(t?.checksTotal),
      checkPhase: typeof t?.checkPhase === 'string' && /^[a-z-]{1,30}$/.test(t.checkPhase) ? t.checkPhase : null, lastAttemptAt: iso(t?.lastAttemptAt), lastSuccessfulCheckAt: iso(t?.lastSuccessfulCheckAt),
      checkErrors: num(t?.checkErrors), hasError: !!(t && t.lastError), recorded: num(t?.recorded) })),
    limitations: Array.isArray(d?.limitations) ? d.limitations.filter((x) => typeof x === 'string').slice(0, 10) : [],
  };
}
const errCode = (v) => (typeof v === 'string' && v ? (v.length <= 120 ? v : v.slice(0, 120)) : '');
function technicalDiscordCheck(d) {
  return {
    ...pick(d, ['login', 'bot', 'guildIdSet', 'memberRole', 'publicKeySet'], bool),
    publicKeyFingerprint: typeof d?.publicKeyFingerprint === 'string' && /^[a-f0-9]{16}$/.test(d.publicKeyFingerprint) ? 'set' : null,
    botUser: d?.botUser ? 'ok' : null, guild: d?.guild ? 'ok' : null,
    botError: errCode(d?.botError), guildError: errCode(d?.guildError), channelsError: errCode(d?.channelsError), rolesError: errCode(d?.rolesError),
    channelCount: Array.isArray(d?.channels) ? d.channels.length : 0, roleCount: Array.isArray(d?.roles) ? d.roles.length : 0,
    selectedChannelSet: !!d?.selected, selectedRoleCount: Array.isArray(d?.selectedRoles) ? d.selectedRoles.length : 0,
    allianceBot: isPlain(d?.allianceBot) ? { ok: bool(d.allianceBot.ok), reason: typeof d.allianceBot.reason === 'string' && /^[a-z-]{1,40}$/.test(d.allianceBot.reason) ? d.allianceBot.reason : null } : null,
    roleRefresh: isPlain(d?.roleRefresh) ? technicalSettings(d.roleRefresh) : null,
  };
}
const VIEWS = {
  '/api/state': technicalState,
  '/api/config': technicalConfig,
  '/api/admin/diagnostics': technicalDiagnostics,
  '/api/admin/audit/actions': (a) => (Array.isArray(a) ? a.filter((x) => typeof x === 'string' && /^[a-z0-9][a-z0-9._-]{0,59}$/i.test(x)) : []),
  '/api/admin/discord-check': technicalDiscordCheck,
  '/api/logout': () => ({ ok: true }),
  '/api/support/login': () => ({ ok: true }),
};

function createSupportView({ names = () => [], vocabulary = null, settingsRef = null } = {}) {
  // Every string and every key of the projection passes the detector; any finding blocks the whole response.
  function residue(value) {
    let tokens; try { tokens = nameTokens(names()); } catch { return [{ path: '*', kind: 'known names could not be read (anonymization cannot be ensured)' }]; }
    const found = [];
    const walk = (v, p, d) => {
      if (found.length >= 20) return;
      if (d > 12) { found.push({ path: p, kind: 'structure too deep to verify' }); return; }
      if (typeof v === 'string') { if (!(ISO.test(v))) for (const kind of detect(v, { tokens, maxLength: 4000, vocabulary })) found.push({ path: p, kind }); return; }
      if (typeof v === 'number' && Math.abs(v) >= 1e12) { found.push({ path: p, kind: 'identifier-sized number' }); return; }
      if (Array.isArray(v)) { v.forEach((x, i) => walk(x, p + '[' + i + ']', d + 1)); return; }
      // keys of a projection come from code (projection fields, state/settings keys defined by the server); a key that is
      // not a plain identifier cannot be such a key and is residue
      if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) { if (!/^[A-Za-z_][A-Za-z0-9_]{0,60}$/.test(k)) { found.push({ path: p + '.?', kind: 'unexpected key' }); continue; } walk(x, p + '.' + k, d + 1); }
    };
    walk(value, '', 0);
    return found;
  }
  // -> { status, body }. Error responses keep their status; their message passes the detector too.
  function view(pathname, status, data) {
    if (status >= 400) {
      const msg = isPlain(data) && typeof data.error === 'string' ? data.error : 'Request failed.';
      return { status, body: { error: residue(msg).length ? 'Request failed.' : msg } };
    }
    const f = Object.prototype.hasOwnProperty.call(VIEWS, pathname) ? VIEWS[pathname] : null;
    if (!f) return { status: 403, body: { error: 'Support access is read-only and limited to anonymized technical views. This view is not available to SupportAI.' } };
    let projected; try { projected = f(data, { settingsRef }); } catch { return { status: 409, body: { error: 'SupportAI view blocked (INS-026): the technical view could not be built.', blocked: true, reasons: [] } }; }
    const reasons = residue(projected);
    if (reasons.length) return { status: 409, body: { error: 'SupportAI view blocked (INS-026): the technical view still contains content that may identify a person or a secret, so it is not shown to the external AI.', blocked: true, reasons } };
    return { status, body: projected };
  }
  return { view, residue, paths: Object.keys(VIEWS) };
}

module.exports = { createSupportView, VIEWS: Object.keys(VIEWS), technicalSettings };
