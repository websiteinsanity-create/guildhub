'use strict';
/* ================= state & helpers ================= */
const S = { cfg: null, user: null, members: [], events: [], points: [], duties: [], presets: [], loot: [], presetRules: [], users: [], applications: [], application: null, notices: [], leaves: [], warnings: [], explanations: [], alert: null, infoBoard: { title: 'Info', categories: [] }, requests: [], changes: [], profiles: {}, series: [], tags: [], playerTags: {}, prefs: {}, settings: { lootFrom: '', lootThreshold: 60, lootRedMax: 59, lootOrangeMax: 80, lootItemDays: 7, pointsEnabled: true, signupCloseDefault: 30, pinOffsetMinutes: 0, pinWindowDefault: 15, reminderMinutes: [300, 120], remindersEnabled: true, approvals: {}, hiddenSections: [], branding: {}, compliance: {} }, now: Date.now() };
// A phone has no room to spare, so the calendar opens straight to the single day instead of a whole week of
// scrolling - this only picks the starting view; "Week"/"Month" stay one tap away and stick for the rest of
// the session once chosen.
const isMobileViewport = () => window.matchMedia('(max-width: 860px)').matches;
const UI = { vodJump: null, vodRestore: null, lootCompare: [], lootCompareOpen: false, lootCompareQ: '', rosterQ: '', rosterRole: '', rosterWeapon: '', rosterInactive: false, rosterSort: 'name', pointsFocus: null, showPast: false, calView: isMobileViewport() ? 'day' : 'week', calRef: null, presetId: null, lootOnlyOk: false, lootOpen: {}, rulesOpen: false, lootQ: '', lootPlayer: '', lootType: '', lootFormType: '', lootMember: '', lootDate: '', gearThreadsQ: '', gearThreadsRole: '', gearThreadsClass: '' };
// Pages, click actions, change handlers and form handlers can be added from features.js.
const AFTER_RENDER = [];  // functions run after a page was drawn (page name as argument)
// Textareas marked data-autogrow (the coaching-point note and the VOD review note, both places you write a
// longer free-text note while deciding what you think) grow to fit what's typed instead of staying a fixed,
// tiny box that just scrolls internally - so pressing Enter (or Shift+Enter - both just insert a newline in a
// textarea, same as any plain text box) visibly adds a new row instead of the text scrolling out of view. Capped
// at a generous max-height so one huge paste still scrolls rather than pushing the rest of the page around.
function autosizeTextarea(el) {
  const CAP = 400;
  el.style.height = 'auto';
  el.style.height = Math.min(el.scrollHeight, CAP) + 'px';
  el.style.overflowY = el.scrollHeight > CAP ? 'auto' : 'hidden';
}
function autosizeAll(root) { (root || document).querySelectorAll('textarea[data-autogrow]').forEach(autosizeTextarea); }
const VIEWS = {};      // page name -> function that returns the page's HTML
const ACTIONS = {};    // data-act value -> function (element, dataset, event) for clicks
const CHANGES = {};    // data-act value -> function (element) for change events
const FORMS = {};      // data-form value -> function (form, formData, id) for submits
UI.rosterTag = ''; UI.rosterMode = '';
let DRAG = null; // what is being dragged right now (party board)
let token = localStorage.getItem('gh_token') || '';
let lastSnapshot = '';

const $ = (s, r = document) => r.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const isOfficer = () => !!S.user && (S.user.role === 'officer' || (S.user.support === true && S.user.readOnly === true && S.user.canViewLeadership === true));
const pointsOn = () => S.settings.pointsEnabled !== false;
const byId = (arr, id) => arr.find((x) => x.id === Number(id));
// A character's owner is the Discord user id (or the display name in demo mode); S.user.key is that same value for the person signed in.
const mine = () => S.members.filter((m) => m.owner === S.user.key && m.active);
const canEdit = (m) => isOfficer() || m.owner === S.user.key;
const ownerName = (o) => (S.users.find((u) => u.id === o) || {}).name || o;
// C04: avatars come from this server only (GET /api/avatars/:id - authorized, cached, never the Discord CDN). The hash in
// ?v= only changes the address when the avatar changes; the server ignores it and uses its own stored metadata.
const AVATAR_HASH_RE = /^(a_)?[0-9a-f]{32}$/;
const avatarUrl = (u) => { const id = u && (u.id || u.key); return u && typeof u.avatar === 'string' && AVATAR_HASH_RE.test(u.avatar) && /^\d{15,25}$/.test(String(id)) ? `/api/avatars/${id}?v=${u.avatar}` : ''; };
const avatarInitials = (u) => String((u && (u.name || u.username)) || '').trim().slice(0, 2).toUpperCase();
const avatarImg = (u) => (avatarUrl(u) ? `<img class="avatar" src="${esc(avatarUrl(u))}" alt="" width="24" height="24" data-initials="${esc(avatarInitials(u))}">` : '');
// Local fallback: an avatar that cannot be shown (no permission, no image, provider failure) becomes the initials badge.
document.addEventListener('error', (e) => {
  const img = e.target;
  if (!img || img.tagName !== 'IMG' || !img.classList.contains('avatar')) return;
  const span = document.createElement('span'); span.className = 'avatar avatar-fallback'; span.setAttribute('aria-hidden', 'true'); span.textContent = img.dataset.initials || '';
  img.replaceWith(span);
}, true);
/* ---- time zone ---- */
const pad = (n) => String(n).padStart(2, '0');
const tzOk = (z) => { try { new Intl.DateTimeFormat('en-US', { timeZone: z }); return !!z; } catch { return false; } };
const TZ = () => { const z = S.prefs && S.prefs.timezone; return z && tzOk(z) ? z : (S.cfg && S.cfg.defaultTimezone) || 'Europe/Berlin'; };
// The guild's own fixed reference zone (Admin/config, e.g. "Europe/Berlin") - distinct from TZ(), which is
// whatever zone the CURRENT VIEWER personally prefers for reading dates. An event's real start time is a
// guild-wide fact (a raid at 20:30 "server time"), not something that should shift depending on which
// officer happens to be the one creating or editing it - so the one-off event form below reads and writes
// its "Starts" field in this zone always, regardless of the editing officer's own TZ() preference. (The
// recurring-event form already got this right from the start: it has its own explicit tz picker, defaulting
// to this same guild zone, completely separate from the creating officer's own display preference.)
const guildTz = () => (S.cfg && S.cfg.defaultTimezone) || 'Europe/Berlin';
const tzAbbr = (ms, tz = TZ()) => { try { return new Intl.DateTimeFormat('en-GB', { timeZone: tz, timeZoneName: 'short' }).formatToParts(new Date(ms)).find((p) => p.type === 'timeZoneName').value; } catch { return tz; } };
// The date and time on a wall clock in the chosen zone (the viewer's own TZ() unless told otherwise).
function wall(ms, tz = TZ()) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric' }).formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  return { y: +p.year, m: +p.month, d: +p.day, hh: +p.hour, mm: +p.minute };
}
const wallKey = (ms) => { const w = wall(ms); return w.y * 10000 + w.m * 100 + w.d; };
const todayTz = () => { const w = wall(Date.now()); return `${w.y}-${pad(w.m)}-${pad(w.d)}`; };
const addDayStr = (str, n) => { const [y, m, d] = str.split('-').map(Number); return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10); };
// "2026-09-21T21:00" typed as wall-clock time in the chosen zone (the viewer's own TZ() unless told
// otherwise) -> the real moment (ISO string)
function tzToIso(str, tz = TZ()) {
  const [dp, tp] = str.split('T'), [y, m, d] = dp.split('-').map(Number), [hh, mm] = (tp || '00:00').split(':').map(Number);
  const wallMs = Date.UTC(y, m - 1, d, hh, mm);
  const off = (ms) => { const w = wall(ms, tz); return Math.round((Date.UTC(w.y, w.m - 1, w.d, w.hh, w.mm) - Math.floor(ms / 60000) * 60000) / 60000); };
  let utc = wallMs - off(wallMs) * 60000;
  utc = wallMs - off(utc) * 60000;
  return new Date(utc).toISOString();
}
// A timestamp that sits at noon of a calendar day in the chosen zone (used to remember which week/month the calendar shows).
const dayRef = (y, m, d) => Date.parse(tzToIso(`${y}-${pad(m)}-${pad(d)}T12:00`));
const fmtTime = (iso) => new Date(iso).toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', timeZone: TZ() });

async function apiRequest(path, method = 'GET', body) {
  if(S.user?.readOnly && method!=='GET'){const error=new Error('Support access is read-only.');error.status=403;throw error;}
  const res = await fetch(path, {
    method,
    // Discord sign-in has no bearer token at all (readToken() falls back to the gh_session cookie set by
    // /auth/discord/callback) - 'same-origin' is already every modern browser's default for a same-origin
    // fetch like this one, but spelling it out here means that session still works even somewhere that default
    // isn't what's assumed (an older or unusual in-app browser, say), instead of silently forcing a fresh
    // Discord sign-in on every page load.
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && path !== '/api/login') { logout(); throw new Error(data.error || 'Signed out.'); }
  if (!res.ok) { const e = new Error(data.error || 'Something went wrong.'); e.status = res.status; const retryAfter = Number(data.retryAfter ?? res.headers?.get?.('Retry-After')); if (Number.isFinite(retryAfter) && retryAfter > 0) e.retryAfter = retryAfter; throw e; }
  return data;
}
const plannerSave = { pending: 0, failed: false, text: 'Changes save automatically' };
function paintPlannerSave() {
  document.querySelectorAll('.planner-save-status').forEach(el => {
    el.textContent = plannerSave.text;
    el.classList.toggle('save-error', plannerSave.failed && !plannerSave.pending);
  });
}
async function api(path, method = 'GET', body) {
  const tracked = method !== 'GET' && (/^\/api\/presets(?:\/|$)/.test(path) || /^\/api\/events\/[^/]+\/parties$/.test(path) || /party-builder-note|preset-rules/.test(path));
  if (!tracked) return apiRequest(path, method, body);
  if (!plannerSave.pending) plannerSave.failed = false;
  plannerSave.pending++;
  plannerSave.text = 'Saving…'; paintPlannerSave();
  try { return await apiRequest(path, method, body); }
  catch (error) { plannerSave.failed = true; throw error; }
  finally {
    plannerSave.pending--;
    plannerSave.text = plannerSave.pending ? 'Saving…' : plannerSave.failed ? 'Save failed — check the error message' : 'Saved';
    paintPlannerSave();
  }
}
function toast(msg, bad) {
  const t = $('#toast');
  t.textContent = msg; t.className = bad ? 'bad' : '';
  clearTimeout(toast.t); toast.t = setTimeout(() => t.classList.add('hidden'), 3200);
}
// Runs an action, shows the result, refreshes the data. Resolves to true when it worked, so callers can add their own message.
async function act(fn, okMsg) {
  try { await fn(); if (okMsg) toast(okMsg); await refresh(true); return true; }
  catch (e) { toast(e.message, true); return false; }
}
// RSVP is tapped a lot (it's the main button people hit on their phone), and the result is already known on
// screen before the server even sees it, so we flip it immediately instead of making someone wait out a full
// round trip plus a full state refresh. The server reply is merged in once it arrives (it can differ from the
// guess, e.g. a capped event that just filled up), and a rejection quietly puts the button back.
async function rsvpNow(evId, memberId, status) {
  const e = byId(S.events, evId);
  const prev = e ? e.rsvps[memberId] : undefined;
  if (e) { if (status === 'none') delete e.rsvps[memberId]; else e.rsvps[memberId] = status; render(); }
  try {
    const updated = await api(`/api/events/${evId}/rsvp`, 'POST', { memberId, status });
    if (e) Object.assign(e, updated);
    render();
    refresh(true).catch(() => {});
  } catch (err) {
    if (e) { if (prev === undefined) delete e.rsvps[memberId]; else e.rsvps[memberId] = prev; render(); }
    toast(err.message, true);
  }
}

const roleColor = (role) => `var(--role${Math.max(0, S.cfg.roles.indexOf(role)) % 5})`;
const roleChip = (role) => `<span class="chip" style="--c:${roleColor(role)}">${esc(role)}</span>`;
// In Throne and Liberty the pair of equipped weapons decides the class name (table lives in config.json).
const classFor = (a, b) => {
  if (!a || !b || a === b) return '';
  const c = (S.cfg.classes || []).find((c) => c.weapons.includes(a) && c.weapons.includes(b));
  return c ? c.name : '';
};
const classOf = (m) => classFor(m.primaryWeapon, m.secondaryWeapon);
// Custom weapon icon artwork (the guild's own, supplied directly as images), one small JPEG per weapon
// embedded as a data URI so the whole app stays a single self-contained file with no separate image requests.
const WEAPON_ICONS = {
  'Sword & Shield': 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAYEBAUEBAYFBQUGBgYHCQ4JCQgICRINDQoOFRIWFhUSFBQXGiEcFxgfGRQUHScdHyIjJSUlFhwpLCgkKyEkJST/2wBDAQYGBgkICREJCREkGBQYJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCT/wAARCABgAGADASIAAhEBAxEB/8QAHAAAAgIDAQEAAAAAAAAAAAAAAQIGBwAEBQMI/8QAOhAAAQMDAgQEAwUFCQAAAAAAAQIDBAAFEQYhBxIxQRMiUWEUQoEIMnGRoSNykrGyFSVSYoKDotHw/8QAGAEAAwEBAAAAAAAAAAAAAAAAAAECAwT/xAAhEQADAAICAwADAQAAAAAAAAAAAQIDEQQSITFBBRMigf/aAAwDAQACEQMRAD8A+YqNYBRxXUcwKIFECjimIGKsLgtwza4g6mQ5d30RNPwFpcnPOL5PF7pZSe6lY3x0Tk9cVX9TDhLJkta2ix2UKdD6HE+GG/EyQnIIQSEk7fNt6g4FNQ7alfRO1CdV6Ro640wLFdHXoQSu2POK8FTauZLZyfJn8Ome3uDUaxXW1LOkSbo6y4PDQhZV4YTyJ5iTvyjb8tq5YFVkhxbl/AVKkqX0XFDFPihUDFxWUcUKQwppqVNNTEEVlZUg0XoW/wCv7ui1WCAuU8cFxw7NR05++4vokfqegBNNvQtb9HAqS8NlMJ1jEVJTGUyltwrElxSGscvzcu5HsOvSu4jgTrZT60GLbmWkrUlLz85ttLgBI5gCebB9xmphong3P0pcDebjMtkt9CfCYah3IthC1ZB53PCUBt3yO+/QVeHIptU/hGbFVxUr6il7zg3Z8gNhJO3hnKe/TPT8K1asRXDCfqj+9IU62QwtSkralyjkKB6BXJuPfcdKDHArWEmaxGZbtzzbq0pMhqahaG0nqsjY4A32Haq5FJ5aeteR4oaiV78Fe4oV1tRaZuelbgYN0jlpzHM2sboeT/iQruP1HfFcmsihTQNMaU0hmCnpE09AGV0rTqe92BJbt011EdawtcYqJacV0yU9z7jepvwv0JprUNmn3vUsi5IiwZAbcRFKUoQ34fOpxasFWBvskZ+pqaxdYaK0w2pOhNILkPFJSLg+nwce4cc5nD9AKczVvUINqfNPRUarVqi+vvS1suwG3VlwBzKAATnCUnzEfT61cfB/Svwel1XxsmVc03By2yWXjlqdGU2la2Vg7A45ikn5gPWolqDU+o9StlFyuIjNHb4eCnwwR/mWfOr86tDgKy3D4YXkFJU2ze+cp7HyM9fbfP4gGtcvGvHCuiceaLpzJSmqYy7naI9w5lsyJDwaaSnow0kLw2B07ZPvmo+zG1Fp9xuZyOSmmzkhJKkn2UBuBUl1gVO6UszRBB+Izv1HkV/3WhZ9R3SyEFDrc1sDAblAkp/dWPMP1rSuO6dOPhKzJJdvpGZ18ud3SlEySpbLRJQyNkNnpsn19+taVWw9rTR+pOVGprD8KvGPHCOfH+4jC/zBqN8RNLWTT7USTZlzS3JcKeV9QUkjkSrKDgEjzAb1zuXPs08V5RCjSmmpTUgYmnpU0aALe4GE3Gw6wsuxL8dKkpPfmbdR/PlrkWt0uQ4uBhTjaNie5A7npvXnwMvSrVrNyOgIUqdDcbQhasJUtBDiQTv2Sr86adG/sq5XC2KUpPwsl1lP7nMSk/wqFd/46v6cnNzFuUzaukd6HIeiSWnGJLKihxpxJCkKHYir74XW22QtE6gi2mYqVBcSXBJKSkurVESVKKT93zDHL2xiucZ+mtbaEg3bVIt6XXkCIZ2PDcYfAKcc/wApyMjJ5TkeuK73Dq1QLHY9TWqEF+AwcBalcxWTFBKifcknbb0rPl53klJrTT/w04+HpTa8plC6ojW8263My3/BbQhakOBJUQ4G08owOuScY989qh9utM68zEQ4Edb0hYKuRPypHVRPQJHcnarCnWOFeZNrhz3CiLhxxbqVhBb5UI82TsO/X1rr6kutp0tod57TqIbTU9BjsLaScvE5SpWTurA5jzEkdPWtceVyml7ZN41TTZSa0fEJ8JIypwhCcdyTgfzqUcYHkJl2uCjYNJdX9OZKB/Qa5eloYuOo7e0dm23PHc9kNjnP9IH1rX4iXBU7U60KxmMy2yQDnCscyt/xVWXLrdaKwLUtkaxSmmpTXIaABpqQUwoGb1iuzlhvUG6tAlUN9D3KPmAO6fqMj61anE+I2m7Q77BwqFc2EgODopaU5Sf9TZH8Jqnqs3h/cI+rNPP6SuMhaH46CqGrOfLnmBA7lB/4qPpWmHJ+u1RNz3hyeuldSxYsS4aevBWbRdkhK1Df4Z4Y5HgPYgZ9gPSrd+z3MdlaC1EyvJUw6tlKs5BSGDjB7gbgfhXzxNjvW6U7DkgIfZVyrSDkfiD3B6g+lXx9nOa45o3UqFK5vCe5Ej0SWFHH5k118xJx2n6zHjbVdX8Kx1w2pZs0V2QI7EhakvOnolI5Mk/zx7VwdWanTfZMdiK2WbbAaDERojcJ2yo+5wPyrp8SJCwi1IBKUKS4VD1wEYqKWu2P3mc3DjEJWvJUtQ8raR1WfYfqcDvRj0l2Y7231RKtCxmocSffZR5WUILST3KE4W6f0Qn86r2VLcnzJEx0ftJDinVexJziplrm7M263sact5KWwhIdScZS2DlIVj5lHzn6etQgVx5L7Vs3S6zoJNAmszQNQABRpRRpDGzXrEmSbdLZmQ3lMyGVBba09QR/7p3rxFDNAFpty7bxJtqFJS1DvMVrCgOwGABj5mj69UHbp1s77OkV6BYNXxZjCmXkPI2O4OWF7gjYjbrXzDHkPw5DcmK8th9s8yHEHCkmvoH7N2vhcLhfbHcEIE2ZF+IaWnYOlsKCxjseVefoap5H16salb7Ig+vYki5yrMwwgcxacJWo4QgZRuo9hWhMmxdCwvBirS/cHxlXMkftPRSh8qAeiep798NxB1QYl1YiQ2kpkRo6UrcVuEKV5vu9M45eu2/SoCtx191bzzinXVnmUtZyVH1JqryN+EJSl5GdedkvOPvuKcedUVrWrqonqaWhWGswDQrKygD/2Q==',
  'Greatsword': 'data:image/jpeg;base64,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',
  'Spear': 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAYEBAUEBAYFBQUGBgYHCQ4JCQgICRINDQoOFRIWFhUSFBQXGiEcFxgfGRQUHScdHyIjJSUlFhwpLCgkKyEkJST/2wBDAQYGBgkICREJCREkGBQYJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCT/wAARCABgAGADASIAAhEBAxEB/8QAHAABAAIDAQEBAAAAAAAAAAAAAQACBAUHBggD/8QAMRAAAQMDAgUCBAUFAAAAAAAAAQACAwQFEQYhBxIxQVEiYRMUMkIVFmKRwSRDcYGh/8QAGAEBAQEBAQAAAAAAAAAAAAAAAQACAwT/xAAgEQEBAAICAgIDAAAAAAAAAAAAAQIRMUEhIgMSUWFx/9oADAMBAAIRAxEAPwD5jUSnC9bzAJwkBKgrjCmFfCE6G1eVBCujCDtTCWsdI4MY0uc4gBoGSSegAWfZbFctR3OC12ijmra2oPLHDEMk+SewA7k7DuvpTR/DGycELIdVak+DdL60BsDWbsilI2jhz1ed8yEbAEjA6neo1J25fQcN4NB2D8xa2pwbg+Ez0Vlf9jRsJajwObAbH3cfVsCFy2eokq5nzynmkkcXvd5JOSuh8WdT3C5vay4S81dcXirqQOkcbciKNo7NG+B7Z7rnICrNXR34WAVkJSwQlACUsoolCUEOPK0nwCVZb3R2jrhrG90tugjEUErsy1MxMcTIx9Xqwd8bADJyRss5XUOM3dPqzhXprSegNIsq6XFNUS0bKm4VlVvJIOQOIBHRoJwGDG+Op3XOdQ6kqtd3992m56a2UfM2jgkO0TerpHfqwMk9th2V+I+qoK57rXT19HTWOjIdJVRzkx1bhs0NJAJa3sADk+rphc21HxIoamxVNotrZ5JpmiL5ks5GiMn1ddySNs4HUreP1wm+27vLx08ZqC8Ov97q7i4EMlfiJp+2MbNH7Af9WAoAlc4LSOqthA2SFpkpUUSEKCoguAG+wUn7UdHUXKrgoqOJ09VUSNiiiZ9T3k4DR7krvl1qqnhJpmj0vQaiuDrpBCfxlnzJbRxBwyYWjAw/fHMDnHucDnGnpKvh1bPx2KqjhvNczlipJqZkgjp+pdKJGnZ22AMHGN+y8vqTUMmoahhBlFO0B/LIdzIR6nE998gE9lXG42XKfxvGyzUOq7kLndpPlqn4tAw89OwdGc4BcOg3zkE+3hagNAVmtwErOuxarhB2KsqlSIVlVKQsFChRQRev0vZqe20DdT3mmjmgDi230kjsfNSj7yMbxtP+Mn2BWFpTTcNwjmvN2LorLROxIRs6pk7Qs9z3PYe5CxdV6imv1dnDImMb8JsMQwyFg6RtHYAdV1wkxn3y46/Yvn1jEvl7q77cJqipndM6R3M95P1n29h2/dYQbhDWgBWXO25XdPHiIhKChAoKSgopGU5QoorLb6b09LqCse0yGnoaZvxayrLctgj/AJJ6AfwCsKz2mrvtxht9EwOllP1O2axo3c9x7NA3JXo9R36itlri09ZAfk4nEyyHrWTdDI79Pgf68rp8eMvtlxGbbxOX4at1Iycw262Rimt9KzkpoG/2293u8vd1yfOfC8uxgaNkN5iS5xLnOOST1JV0Z53O7MmppYKISgIoplBQgVVKENBZtmstx1BXxW+10U1XVSkNayNucZOMk9GjyTsFgldy4c6qfw74Yx1FFWimuN5mmmc9zuVsUIPw2vd7+h3L3zk9tzzbqNT81qtW2226DsjtNUzKCO7xQf193oqp74qwgc5gcHDZ4O2WHBwNtjjkbnumkMkhy4+Og9gtzrC7wXa5tFFM6WljYDu0gGQ/Ud9z237rTDZNy36ziKzvtYJVQU5UysplVyplWwVEZRlSKFEKL//Z',
  'Crossbow': 'data:image/jpeg;base64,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',
  'Daggers': 'data:image/jpeg;base64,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',
  'Staff': 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAYEBAUEBAYFBQUGBgYHCQ4JCQgICRINDQoOFRIWFhUSFBQXGiEcFxgfGRQUHScdHyIjJSUlFhwpLCgkKyEkJST/2wBDAQYGBgkICREJCREkGBQYJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCT/wAARCABgAGADASIAAhEBAxEB/8QAHAAAAgIDAQEAAAAAAAAAAAAAAQIFBgADBwgE/8QAMBAAAQMDAwIGAgIABwAAAAAAAQIDBAAFEQYSIQcxExQiQVFhcYEyQhUjUmNyorH/xAAZAQACAwEAAAAAAAAAAAAAAAABAgADBAX/xAArEQACAgEDAQcDBQAAAAAAAAAAAQIDEQQhMRIFQWFxgZGhExTwMrHB0eH/2gAMAwEAAhEDEQA/APMgFNihimAqtsAMUdtMBTBNK2HAm2s21sAohOSOCc9gBkml6iYNtss869TmoNuhvzJTxwhplO5Svn8Ae5PA96nLppGDptATer7H82oZESA35hQ/K8pT+xkfBNXy+MHpBpJqzww2vUNzbBuLpAJSSArwB/ttgp3D+y1DOQMU/Rro251Iku3bURkpgOFYQpC8OynB3VuOcIHYn3PAxjNYZ6xY6s4jxnvb8DUqMbNZf7eZUum2ntNazvC9OXJEqLJfbW7Dnx3AFIKBuUlxtWUqG0E8bT6e9QuptFzrATKbUmbbFL2tzG0FOOeAtJ5QT3Gcg+xNeldRdEtIafYdasUV233RLZHno8h0rjhSSk8qUQchXIx2/NeZ/OTrDqFy33h955LL5jzGnXVqQoBXORnlOQD9iqtPrvrWSVT/AE8p8+mH+Mss0yhCLmueH/ZAkY96FTustPt6bv70OOVqiOIRJiqX3LLg3JB+SMlJ/wCNQddWE1OKlHhmGUXFtMcCmAoCnAoNkRgFMKwCmxSNhABVk6cQWrj1A07EfSFNOXBncD2ICt2P+tV0V9tmuX+C3mBdN7qfJvpf/wAr+XpOcD89v3VVibi0ucDwwpLJbutMl6RrpyQ4VlALpyQQCrxl7sfPYD9V3/olf93TmySYDyz4MZcZxvuA6hZykj7JB/dczGjIfV42WNGlpgSFtlwyVJylafSFJSOAVHcggEjBz3zio/V8qF0iIi6MWoLtskMvS5Sy75p1xshxWMhISAAkbQOxPPFca+iWo00YVtxknt89/r/h0Y2Rqvblhpr+D0FJO6NJXIebRJKFLKFK5Ue5P18814z1/fEah1dd7jHQhbL7xS0pCQPESlIQFYHztz+6kdRdWNVaoiLiSrkI0ZwbXGoiAylwfCiPUR9E4qw9LunTiHGtYaoYVHs0NQciMOjau5PDlCUpP9ARkq7cfGSB2Z2e+z1K66WZPbb392HWar7rFda2/Pg0dcYqYVzsEdxOyWza223x8KAScfoqNc0qxa+1O5q/VMu5rcDiSooSodlckkj6JJx9AVXq7ejg4UxjLk5+pkpWNo2JpxSCnBq1lSGHFGgKzNKwhrFlOPVnHvQzXUemHR9rV8di73DUFpiRAC+mE6XPFfSknKSQAADjnaVK+qrssjBZkPCDk8ItDkef030harHHUty9vw5KXVtpUPLpccbwfUBj0JwknGSSRnFU6LebfAlIhX95h5poIUph5QVvTggJ3qGMYJ4AOPmpTqV1AmRLhLgveIG1pWiJFUrxl28f02Or5UhWeQfkgY24HIH3JE1wOSZDryh2Liicfj4rBRTK6LcniL3898myyyNTW2ZL4OtM610Tpl5cu36a06HioKjvbDJW2AAMBPYKzk5JH8vqqlrXqjedZqUh511LShtUtZG9Sf8ASAOEJ+h39yaqIaA9qOAK116OuMup7vxM89TKSwtl4GsJxWEU5FLitiZmGHFMKQUc0GFDCjS5oEj3pcEN0ZsyZLUdCFuOOrShKEDKlEnGAPc12W+6ttdi0PG0raXn/I2p3dLDzCUSkSCTgEpUUqGeQUkc4+M1SdP28aWsStRzGkC4TWlC2tvI4ba7Lk98g+yePk1Sn3TNeU6oqIJyM9z9n7qu7TxtWJMvrsdW+CU1Ffl6luDcx1pxK22/DK3FhSnOSQTgd+ajxSpGBTU0YqKUY8IqlJyfU+QUKagaYUU0ppjSE0yAwA02a1g0c0zRB81PaQsDV3lPTZ6kotNvSHZSiraXPhpPypX/AJmoy2WW43lwpgxXHUIKQ69sPhMAnAU4vGEp57mrDqe9Q7fbmLFZHXDEiqJJUciS/j1P49h7Afj7qJDRXeyM1bqF+/XR1a8IHCS2jhDaB/FtI9gPf7/FQ6RgVrbTjn3NbRQYM5YwrM0M1maTBA0DWGlJopEMJpDRNKaZAFzUnpqyv6kvsGzx1tNvTHQ0hbpIQk4JyogE4AB7A1F1a+mF0t9l1nDulzdbbjwm338rONyg0oJSPsqIFC5yjXKUeUhqknNJ8HY5ejonR7TDjVo1HLcvUlHmJshl4ojeARjYW8kKBGcE+rueMgV5+vE2Pc7q9NixhFZcCdrIPCTgZ/GTk4+6uWq+pybuxcIsVlb5nhQekPZSkZ7+GjuOBgE44HaqAkbRiseiqsWbLeWadVZDCrr4RsBpgaSiDW7BjGzRBpc0KGAj7qBNKTQzRwQJOKUmszQNMkA//9k=',
  'Wand & Tome': 'data:image/jpeg;base64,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',
  'Orb': 'data:image/jpeg;base64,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',
  'Gauntlet': 'data:image/jpeg;base64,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',
  'Longbow': 'data:image/jpeg;base64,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',
};
// One weapon's icon as a small <img>. Falls back to nothing (not a broken image) for a weapon name we have no
// artwork for, so an unmapped or mistyped weapon never blows up a page that tries to render it.
function weaponIcon(name) {
  const src = WEAPON_ICONS[name];
  return src ? `<img class="wicon" src="${src}" alt="${esc(name)}" title="${esc(name)}">` : '';
}
// A character's weapons for a table cell: icons plus the class they resolve to, or just the weapon names side
// by side when the pair does not resolve to a class (same fallback memberRow uses for a party row).
function weaponLine(m) {
  const wpns = [m.primaryWeapon, m.secondaryWeapon].filter(Boolean);
  const icons = wpns.length ? `<span class="wicons">${wpns.map(weaponIcon).join('')}</span>` : '';
  const cls = classFor(m.primaryWeapon, m.secondaryWeapon);
  return `${icons}${cls ? `<span class="cls">${esc(cls)}</span>` : wpns.map((n) => esc(n)).join(' / ')}`;
}
const fmtDate = (iso) => `${new Date(iso).toLocaleString('en-US', { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZone: TZ() })} ${tzAbbr(new Date(iso).getTime())}`;
const fmtShort = (iso) => new Date(iso).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZone: TZ() });
const toLocalInput = (iso, tz = TZ()) => { const w = wall(new Date(iso).getTime(), tz); return `${w.y}-${pad(w.m)}-${pad(w.d)}T${pad(w.hh)}:${pad(w.mm)}`; };
function until(iso) {
  const ms = new Date(iso) - Date.now(); const abs = Math.abs(ms);
  const d = Math.floor(abs / 864e5), h = Math.floor(abs % 864e5 / 36e5), m = Math.floor(abs % 36e5 / 6e4);
  const s = d ? `${d}d ${h}h` : h ? `${h}h ${m}m` : `${m}m`;
  return ms >= 0 ? `in ${s}` : `${s} ago`;
}
const rankIdx = (r) => { const i = S.cfg.ranks.indexOf(r); return i < 0 ? 99 : i; };
const balance = (id) => S.points.filter((p) => p.memberId === id).reduce((a, p) => a + p.delta, 0);
// Whether attendance has genuinely been tracked for an event - a real server field (set the moment anyone,
// including a zero-attendee hand roll-call, actually records it), not a guess from whether the attended list
// happens to be non-empty. Kept as its own helper only so every call site reads the same way the old rolled()
// did; it is never redacted for members, unlike the attended list itself.
const rolled = (e) => e.attendanceTracked;
// My own outcome for an event, used to colour its whole background in the calendar:
//   grey (default, no data-st at all) - no answer yet, exactly how an event with nothing recorded has always looked
//   green - going (either you said Going, or the leadership already recorded you as having attended)
//   orange - not attending (you said Can't)
//   red - a no-show: you said Going, but were not recorded as attending once the event passed - kept as its own
//   distinct colour since it is a real problem, not just a plain "not coming"
const STATUS_TEXT = { attended: 'You were there', going: 'You are attending', noshow: 'No-show: you said Going but were not recorded', declined: 'You are not attending' };
function myStatus(e) {
  const ids = mine().map((m) => m.id);
  if (!ids.length) return '';
  if (ids.some((id) => e.attended.includes(id))) return 'attended';
  const answers = ids.map((id) => e.rsvps[id]), start = new Date(e.start).getTime();
  const over = start < Date.now() && rolled(e);                              // the leadership recorded who came, so the outcome is known
  if (answers.includes('yes')) return over ? 'noshow' : 'going';
  if (answers.includes('no')) return 'declined';
  return '';                                                                 // no answer at all - stays the plain default colour, whether or not the event has passed
}
// A player's attendance percentage, read from the server's one source of truth (GET /api/attendance-stats,
// fetched alongside state - see refresh()) instead of recomputed here. Used to also do its own filtering
// (past + rolled events, the decaying starting-baseline blend) and round with Math.round - the server's own
// equivalent floors instead (Math.floor, same as the loot panel and Compliance always did), so a percentage
// shown here may read very slightly lower than it used to for the same underlying numbers.
function attendanceStats(id) {
  const owner = (byId(S.members, id) || {}).owner;
  const s = (S.attendanceStatsByOwner || {})[owner];
  return s ? { n: s.came, of: s.counted, pct: s.pct } : { n: 0, of: 0, pct: null };
}
const enc = encodeURIComponent;
const classPreviewText = (a, b) => { const c = classFor(a, b); return c ? 'Class: ' + c : a && b && a !== b ? 'Class: this pair has no name in the list yet (it works, the weapons are shown instead)' : 'Class: pick two different weapons'; };
// Leave of absence and warnings (the server sends the leadership everything and a member only their own).
const guildDate = (ms) => new Intl.DateTimeFormat('en-CA', { timeZone: S.cfg.defaultTimezone || 'Europe/Berlin', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ms));
// The guild's "day" for scheduling purposes doesn't flip at local midnight - it flips at 4am in the guild's
// own reference zone (Europe/Berlin by default), matching the game's own daily reset, so every member sees
// the same "today" on the Daily Schedule panel no matter which real-world timezone they're sitting in.
// RC2.3: the guild-local calendar date and hour are read directly - anything from 00:00-03:59 local counts as the previous
// calendar date - so the day flips at 04:00 local on every day, DST transitions included (subtracting 4 elapsed hours
// moved it to 05:00 / 03:00 on the two DST days). Same rule as server.js gameDay.
const gameDay = (ms) => {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: S.cfg.defaultTimezone || 'Europe/Berlin', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  if (Number(p.hour) >= 4) return `${p.year}-${p.month}-${p.day}`;
  return new Date(Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day) - 1)).toISOString().slice(0, 10);   // previous calendar date, host-TZ independent
};
const onLeaveAt = (owner, ms) => { const d = guildDate(ms); return (S.leaves || []).some((l) => l.ownerKey === owner && l.status === 'approved' && l.from <= d && d <= l.to); };
// Per-event, per-owner "attend anyway" switch for someone on an approved leave covering that event (see
// POST /api/events/:id/loa-override) - does not touch the leave itself, just this one event's display.
const loaOverridden = (ev, owner) => !!(ev && ev.loaOverride && ev.loaOverride.includes(owner));
// C05: only active, not-yet-expired warnings count (loot eligibility, counts, threshold) - the same rule as the server.
const warnCounts = (w) => !!w && w.status === 'active' && !(w.expiresAt && Date.parse(w.expiresAt) <= Date.now());
const activeWarn = (owner) => (S.warnings || []).filter((w) => w.ownerKey === owner && warnCounts(w));
const isDisqualified = (owner) => { const n = (S.settings.compliance || {}).disqualifyAt || 0; return n > 0 && activeWarn(owner).length >= n; };
const linkLabel = (l) => l.label || l.url.replace(/^https?:\/\/(www\.)?/i, '').slice(0, 40);
const questlogLinks = (m, sep = '<br>') => ((m.questlogs || []).length
  ? (m.questlogs).map((l) => `<a href="${esc(l.url)}" target="_blank" rel="noopener noreferrer">${esc(linkLabel(l))}</a>`).join(sep)
  : '<span class="muted">Not added yet. Players add their links on their profile page.</span>');
const buildLabel = (b) => `${b.mode}: ${classFor(b.primaryWeapon, b.secondaryWeapon) || b.name}`;
// The build a player uses in a party: their main one unless the leadership picked another for that party.
function effectiveBuild(m, party) {
  const k = party && party.builds && party.builds[m.id];
  const b = k && (m.builds || []).find((x) => String(x.id) === String(k));
  return b ? { ...b, key: String(b.id), label: b.name, isBuild: true }
           : { role: m.role, primaryWeapon: m.primaryWeapon, secondaryWeapon: m.secondaryWeapon, specialization: m.specialization, gearScore: m.gearScore, key: 'main', label: 'Main', mode: m.mode || 'PvE' };
}
const tagsOf = (owner) => (S.playerTags[owner] || []).map((id) => S.tags.find((t) => t.id === id)).filter(Boolean);
const tagChip = (t) => `<span class="tagchip" style="--tc:${esc(t.color)}">${esc(t.name)}</span>`;
const opts = (list, sel, blank) => (blank ? `<option value="">${blank}</option>` : '') +
  list.map((x) => `<option ${x === sel ? 'selected' : ''}>${esc(x)}</option>`).join('');

/* ================= auth ================= */
// Guild name, tagline, icon, background picture and accent colour. Before sign-in they come from /api/config, afterwards from the live settings.
function brand() {
  const b = S.user && S.settings.branding && Object.keys(S.settings.branding).length ? S.settings.branding : null;
  if (!b) return S.cfg.branding || {};
  return { name: b.name, tagline: b.tagline, accent: b.accent, bgDim: b.bgDim, announcement: b.announcement, icon: b.iconFile ? '/uploads/' + b.iconFile : '', bg: b.bgFile ? '/uploads/' + b.bgFile : '' };
}
const guildName = () => brand().name || S.cfg.guildName;
const guildTag = () => brand().tagline || S.cfg.tagline;
function applyBranding() {
  const b = brand(), root = document.documentElement.style;
  if (b.accent) {
    const n = parseInt(b.accent.slice(1), 16), lum = (0.2126 * (n >> 16) + 0.7152 * ((n >> 8) & 255) + 0.0722 * (n & 255)) / 255;
    root.setProperty('--accent', b.accent);
    root.setProperty('--accent-text', `color-mix(in srgb, ${b.accent} 55%, white)`);
    root.setProperty('--accent-ink', lum > 0.62 ? '#14101a' : '#fff4f6');
  } else ['--accent', '--accent-text', '--accent-ink'].forEach((p) => root.removeProperty(p));
  const dim = (b.bgDim ?? 82) / 100;
  document.body.style.backgroundImage = b.bg ? `linear-gradient(rgba(14,10,14,${dim}), rgba(14,10,14,${Math.min(1, dim + 0.08)})), url("${b.bg}")` : '';
  document.body.style.backgroundSize = 'cover'; document.body.style.backgroundAttachment = 'fixed'; document.body.style.backgroundPosition = 'center';
  document.title = guildName();
  let link = document.querySelector('link[rel=icon]');
  if (b.icon) { if (!link) { link = document.createElement('link'); link.rel = 'icon'; document.head.appendChild(link); } link.href = b.icon; } else if (link) link.remove();
  const gi = $('#brand-icon'); if (gi) { gi.classList.toggle('hidden', !b.icon); if (b.icon) gi.src = b.icon; }
  const li = $('#login-icon'); if (li) { li.classList.toggle('hidden', !b.icon); if (b.icon) li.src = b.icon; }
}
function showLogin() {
  const nb = $('#notice'); if (nb && nb.open) nb.close();
  $('#app').classList.add('hidden'); $('#login').classList.remove('hidden');
  const so = $('#login-signout'); if (so) so.classList.add('hidden');   // R11: only the blocked SupportAI view shows it
  $('#login-guild').textContent = guildName(); $('#login-tag').textContent = guildTag();
  const dc = S.cfg.authMode === 'discord';
  $('#login-discord').classList.toggle('hidden', !dc); $('#login-passcode').classList.toggle('hidden', dc);
  const an = $('#login-apply-note'); if (an) an.classList.toggle('hidden', !S.cfg.applicationsOpen);
  // Someone who followed a mercenary-signup or guest-coach-invite link in Discord lands here too, before they
  // have signed in. Send them through a marked version of the same Discord sign-in that is let through even
  // when general guild applications (a different thing) are switched off, and swap the note so it does not
  // say "send us an application" to someone who is not trying to become a guild member at all.
  const merc = /^#\/merc\/\d+$/.test(location.hash);
  // B04 (hotfix.3): a guest coach joins only through a personal invitation (#/guest-invite/<token>). The token stays
  // in the URL fragment and goes to the server once, in a same-origin POST that starts the Discord sign-in.
  const guestCoach = guestInviteToken() !== '';
  const dLink = $('#login-discord a.discord'); if (dLink) { dLink.href = merc ? '/auth/discord?merc=1' : '/auth/discord'; if (guestCoach) dLink.dataset.act = 'guest-invite-start'; else delete dLink.dataset.act; }
  const mn = $('#login-merc-note'); if (mn) mn.classList.toggle('hidden', !merc);
  const gn = $('#login-guestcoach-note'); if (gn) gn.classList.toggle('hidden', !guestCoach);
  if (an && (merc || guestCoach)) an.classList.add('hidden');
  // The Discord round trip (this app -> Discord -> /auth/discord/callback -> this app again) is a full page
  // reload through a different path, which drops the #/merc/... or #/guest-coach hash along the way - save it
  // here, before the person leaves for Discord, and start() below restores it once they are actually signed in.
  if (merc) localStorage.setItem('gh_pending_hash', location.hash);
  if (guestCoach) localStorage.setItem('gh_pending_hash', '#/guest-coach');   // never the token itself
  const q = new URLSearchParams(location.search);
  if (q.get('loginError')) { $('#login-err').textContent = q.get('loginError'); history.replaceState(null, '', location.pathname + location.hash); }
  applyBranding();
}
function guestInviteToken() { const m = /^#\/guest-invite\/([A-Za-z0-9_-]{43})$/.exec(location.hash); return m ? m[1] : ''; }
async function startGuestInvite(ev) {
  if (ev) ev.preventDefault();
  const token = guestInviteToken();
  const err = $('#login-err');
  try {
    const r = await fetch('/auth/discord/invite', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token }) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j.location) throw new Error(j.error || 'This invitation link is not valid any more.');
    localStorage.setItem('gh_pending_hash', '#/guest-coach');
    history.replaceState(null, '', location.pathname + '#/guest-coach');   // the token leaves the address bar
    location.href = j.location;
  } catch (e) { if (err) err.textContent = e.message; else toast(e.message, true); }
}
ACTIONS['guest-invite-start'] = (el, d, ev) => startGuestInvite(ev);
async function logout() {
  const wasSupport = S.user?.support === true;   // C09 (SupportAI UI): read before S.user is cleared
  token = ''; localStorage.removeItem('gh_token'); S.user = null;
  try { ytTeardown(); } catch {}   // C03: signing out ends YouTube consent and stops any loaded player
  if (wasSupport && typeof resetDiagScope === 'function') resetDiagScope();   // C09: support diagnostics do not outlive the session
  if (S.cfg && (S.cfg.authMode === 'discord' || wasSupport || S.cfg.supportLogin)) { try { await fetch('/api/logout', { method: 'POST', headers: { 'Content-Type': 'application/json' } }); } catch {} }
  closeMobileNav(); showLogin();
}

/* ================= data ================= */
let refreshFlight=null,refreshAgain=false,refreshEpoch=0,refreshRoute=null;
function refresh(force){
 if(refreshFlight){if(force || location.hash!==refreshRoute)refreshAgain=true;return refreshFlight;}
 refreshFlight=(async()=>{let forced=force;do{refreshAgain=false;await refreshOnce(forced);forced=true;}while(refreshAgain);})().finally(()=>{refreshFlight=null;});
 return refreshFlight;
}
async function refreshOnce(force) {
 refreshEpoch++;refreshRoute=location.hash;
  const currentRoute=route();
  const st = await api('/api/state?compact=1'+(currentRoute.page==='vods' && currentRoute.id?'&vod='+encodeURIComponent(currentRoute.id):''));
  const snap = JSON.stringify([st.members, st.events, st.points, st.duties, st.presets, st.loot, st.requests, st.changes, st.profiles, st.series, st.tags, st.playerTags, st.prefs, st.notices, st.infoBoard, st.leaves, st.warnings, st.explanations, st.alert, st.applications, st.application, st.settings, st.user, st.vods, st.screenshots, st.isCoach, st.myStudents, st.maintenance]);   // S1: maintenance (admins only) re-renders the integrity banner
  Object.assign(S, st);
  if (!ytConsentOn() && ytActive()) ytApplyConsent();   // C03: consent withdrawn elsewhere (other tab, sign-out, new session) - stop now
  if (!Object.prototype.hasOwnProperty.call(st, 'maintenance')) S.maintenance = null;   // r8 (O1): a banner never outlives the state that sent it
  if (!force && snap === lastSnapshot) return;
  lastSnapshot = snap;
  // The server's one source of truth for attendance percentages (see attendanceStats() below) - fetched here,
  // alongside state, rather than recomputed from scratch on the client the way it used to be. Skipped for an
  // applicant (they have no characters, and the route is officer/member-only anyway) and left as whatever it
  // already was on a failed request, rather than blanking out every percentage on screen over one hiccup.
  if (st.user && !st.user.support && st.user.role !== 'applicant') {   // C09: SupportAI never requests attendance statistics
    try { S.attendanceStatsByOwner = Object.fromEntries((await api('/api/attendance-stats')).map((r) => [r.owner, r])); }
    catch { /* keep whatever we already had */ }
    // The loot panel's own window (its date picker's "count back N days from", not the compliance window
    // above) - same endpoint, loot-window mode (?from=&to=), fetched here for the same reason: the panel
    // itself renders synchronously from S, so this can't be awaited at render time.
    try {
      const lootRef = new Date((st.settings.lootFrom || todayTz()) + 'T00:00:00');
      const lootDays = S.cfg.lootWindowDays ?? 14;
      const lootEnd = new Date(lootRef.getFullYear(), lootRef.getMonth(), lootRef.getDate(), 23, 59, 59, 999);
      const lootStart = new Date(lootRef.getFullYear(), lootRef.getMonth(), lootRef.getDate() - (lootDays - 1));
      S.lootStatsByOwner = Object.fromEntries((await api(`/api/attendance-stats?from=${lootStart.getTime()}&to=${lootEnd.getTime()}`)).map((r) => [r.owner, r]));
    } catch { /* keep whatever we already had */ }
  } else { S.attendanceStatsByOwner = {}; S.lootStatsByOwner = {}; }
  checkNotices();                                   // a new notice appears even while somebody is typing
  const a = document.activeElement;
  const typing = a && $('#main').contains(a) && /INPUT|SELECT|TEXTAREA/.test(a.tagName);
  if (!force && (typing || $('#dlg').open || DRAG || $('#main details.menu[open]'))) return;
  render();
}

/* ================= routing and navigation ================= */
function route() { if (S.user?.support === true) return { page: 'diagnostics', id: undefined }; const [, page = 'dashboard', id] = location.hash.split('/'); return { page, id: id ? decodeURIComponent(id) : id }; }
// hide = the name of a section the leadership can hide from normal members (Admin)
const NAV = [
  { key: 'apply', label: () => 'My application' },
  { key: 'merc', label: () => 'My mercenary signup' },
  { key: 'guest-coach', label: () => 'My guest coaching' },
  { key: 'dashboard', label: () => 'Dashboard' },
  { key: 'member', label: () => 'Member', hide: 'member' },
  { key: 'loot', label: () => 'Loot', hide: 'loot' },
  { key: 'vods', label: () => 'VODs', hide: 'vods' },
  { key: 'gearthreads', label: () => 'Gear Threads', coach: true },
  { key: 'events', label: () => 'Events' },
  { key: 'parties', label: () => 'Parties', hide: 'parties' },
  { key: 'points', label: () => (pointsOn() ? 'Points' : 'Attendance'), hide: 'points' },
  { key: 'requests', label: () => 'Requests', hide: 'requests', badge: () => (isOfficer() ? S.requests.filter((r) => r.status === 'open').length : 0) },
  { key: 'leave', label: () => 'Leave of absence', badge: () => (isOfficer() ? 0 : 0) },
  { key: 'approvals', label: () => 'Approvals', officer: true, badge: () => S.changes.filter((c) => c.status === 'pending').length + S.leaves.filter((l) => l.status === 'pending').length + S.explanations.filter((x) => x.status === 'pending').length + S.applications.filter((a) => a.status === 'pending').length },
  { key: 'warnings', label: () => 'Warnings', badge: () => (isOfficer() ? 0 : activeWarn(S.user.key).length) },
  { key: 'shotcaller', label: () => 'Shotcaller', officer: true },
  { key: 'tickets', label: () => 'Tickets', officer: true },
  { key: 'alliance-management', label: () => 'Alliance Management', allianceAdmin: true },
  { key: 'auditlog', label: () => 'Audit log', officer: true },
  { key: 'admin', label: () => 'Admin', officerOrAdmin: true },   // K2: an administrator who is not an officer reaches Privacy & Recovery only
  { key: 'diagnostics', label: () => 'Diagnostics', officer: true },
  { key: 'profile', label: () => 'My profile', gap: true },
  { key: 'mygearthread', label: () => 'My Gear Thread' },
];
const hiddenFromMembers = (key) => (S.settings.hiddenSections || []).includes(key);
// The one active, non-mercenary character the signed-in user themselves owns, if any - what "My Gear Thread"
// links straight into. A mercenary-only account (or one with no character at all yet) has nothing to open, so
// the nav entry itself is hidden rather than linking to a broken/empty thread - see renderNav's filter below.
// hotfix.4 (LOA): a player's Gear Thread belongs to their content character (`content` from the server) - also while it
// is classified Inactive, e.g. during a leave of absence. Falls back to the activity flag for older state.
const isContentChar = (m) => !m.mercenary && (m.content ?? m.active);
const myGearThreadId = () => { const m = S.members.find((x) => x.owner === S.user.key && isContentChar(x)); return m ? m.id : null; };
function canSee(page, id) {
  // C09 (SupportAI UI): SupportAI is a technical-only view; backend authorization remains authoritative.
  if (S.user?.support === true) return page === 'diagnostics';
  if (page === 'tickets') return isOfficer() && !S.user?.support && !S.user?.readOnly;
  if (page === 'guest-invite') return true;           // B04: anyone signed in may continue an invitation through Discord
  if (S.user && S.user.role === 'applicant') return page === 'apply' || page === 'merc' || page === 'guest-coach' || (page === 'vods' && S.isCoach);       // not accepted: only the application, a mercenary signup link they followed, the guest-coach page, or (once they are a guest coach) the VODs they coach
  if (page === 'apply') return false;
  const n = NAV.find((x) => x.key === page);
  if (!n) return page === 'roster';
  if (page === 'gearthreads') {
    if (isOfficer() || S.isCoach) return true;         // the full index, or any one thread, for officers and real coaches
    // everyone else may only ever open their OWN thread, by its own id - never the index (no id), and never
    // someone else's id reached by hand-editing the URL hash.
    const mine = myGearThreadId();
    return mine != null && id != null && String(mine) === String(id);
  }
  if(n.allianceAdmin)return !!S.user?.canManageAlliance && !S.user?.support && !S.user?.readOnly;
  if (n.officer) return isOfficer();
  if (n.officerOrAdmin) return isOfficer() || S.user?.isAdmin === true;   // visibility only; the server enforces needAdmin
  if (n.coach) return isOfficer() || S.isCoach;      // a real, in-guild class coach (isCoach(u) already treats every officer as a coach too server-side, but checking isOfficer() here as well keeps this readable without relying on that)
  return isOfficer() || !(n.hide && hiddenFromMembers(n.hide));
}
const NAV_GROUPS = [
  { key: 'overview', label: 'Overview', items: ['dashboard', 'member'] },
  { key: 'organization', label: 'Organization', items: ['events', 'parties', 'points', 'shotcaller', 'tickets'] },
  { key: 'guild', label: 'Guild', items: ['loot', 'vods', 'gearthreads', 'mygearthread', 'requests', 'leave'] },
  { key: 'leadership', label: 'Leadership', items: ['approvals', 'warnings', 'alliance-management', 'auditlog', 'diagnostics', 'admin'] },
  { key: 'account', label: 'Account', items: ['apply', 'merc', 'guest-coach'] },
];
const NAV_PATHS = {
 'alliance-management':'M10 14l4-4 M8 16l-2 2a4 4 0 0 1-6-6l5-5a4 4 0 0 1 6 0 M16 8l2-2a4 4 0 0 1 6 6l-5 5a4 4 0 0 1-6 0',
 dashboard:'M3 10 12 3l9 7v11h-6v-7H9v7H3z',
 member:'M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2 M16 4a4 4 0 0 1 0 8 M22 21v-2a4 4 0 0 0-3-3.87 M13 7a4 4 0 1 1-8 0 4 4 0 0 1 8 0',
 events:'M4 5h16v16H4z M16 3v4 M8 3v4 M4 11h16',
 parties:'M4 21v-3a4 4 0 0 1 4-4h8a4 4 0 0 1 4 4v3 M16 7a4 4 0 1 1-8 0 4 4 0 0 1 8 0 M2 10l2 2 2-2 M18 10l2 2 2-2',
 points:'M8 4H5v17h14V4h-3 M8 3h8v4H8z M8 12l2 2 5-4 M8 18h8',
 tickets:'M3 6h18v4a2 2 0 0 0 0 4v4H3v-4a2 2 0 0 0 0-4z M15 8v2m0 4v2',
 shotcaller:'M12 3a3 3 0 0 0-3 3v6a3 3 0 0 0 6 0V6a3 3 0 0 0-3-3 M5 10v2a7 7 0 0 0 14 0v-2 M12 19v3 M8 22h8',
 loot:'M3 8h18v13H3z M3 8l3-5h12l3 5 M3 13h18 M10 11h4v5h-4z',
 vods:'M3 4h18v16H3z M10 8l6 4-6 4z',
 gearthreads:'M4 4h16v13H9l-5 4z M8 8h8 M8 12h5',
 mygearthread:'M5 3h14v18H5z M12 7l3 4-3 4-3-4z M9 18h6',
 requests:'M5 3h10l4 4v14H5z M14 3v5h5 M8 12h8 M8 16h6',
 leave:'M4 19h16 M5 19V7l7-4 7 4v12 M12 3v16 M8 9h8',
 approvals:'M12 3l8 3v6c0 5-8 9-8 9s-8-4-8-9V6z M8 12l3 3 5-6',
 warnings:'M12 3 2 21h20z M12 9v5 M12 17v1',
 auditlog:'M5 3h14v18H5z M8 7h8 M8 11h8 M8 15h5',
 admin:'M12 3l3 3 4 1v4l2 3-3 3-1 4h-4l-3-2-3 1-2-4-2-3 3-3V6l4-1z M15 12a3 3 0 1 1-6 0 3 3 0 0 1 6 0',
 profile:'M4 21v-2a8 8 0 0 1 16 0v2 M16 7a4 4 0 1 1-8 0 4 4 0 0 1 8 0',
 star:'m12 3 3 6 7 1-5 5 1 7-6-3-6 3 1-7-5-5 7-1z',
 collapse:'m14 6-6 6 6 6', menu:'M3 6h18 M3 12h18 M3 18h18',
 close:'m6 6 12 12 M18 6 6 18', logout:'M9 3H3v18h6 M9 12h12 M16 7l5 5-5 5'
};
function navIcon(key) {
 return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="' + (NAV_PATHS[key] || NAV_PATHS.requests) + '"/></svg>';
}
function navPrefsKey() { return 'gh_navigation_v1_' + (S.user.key || S.user.name); }
function navPrefs() {
 try { const p = JSON.parse(localStorage.getItem(navPrefsKey()) || '{}'); return { compact: !!p.compact, closed: p.closed || {}, favorites: Array.isArray(p.favorites) ? p.favorites.filter(k => NAV.some(n => n.key === k)) : [] }; }
 catch { return { compact:false, closed:{}, favorites:[] }; }
}
function storeNavPrefs(p) { try { localStorage.setItem(navPrefsKey(), JSON.stringify(p)); } catch {} }
function navEligible() {
 const ownThread = myGearThreadId();
 return NAV.filter(n => canSee(n.key, n.key === 'mygearthread' ? ownThread : undefined) &&
  (n.key !== 'merc' || S.mercEventId) &&
  (n.key !== 'guest-coach' || (S.user.role === 'applicant' && S.isCoach)) &&
  (n.key !== 'mygearthread' || ownThread != null));
}
function navIsActive(key, page, id) {
 const ownThread = myGearThreadId();
 const ownOpen = page === 'gearthreads' && ownThread != null && id != null && String(id) === String(ownThread);
 if (key === 'mygearthread') return ownOpen;
 if (key === 'gearthreads') return page === 'gearthreads' && !ownOpen;
 return key === page;
}
function renderNav(page, id = route().id) {
 const navScroll = $('#nav-links').scrollTop;
 const prefs = navPrefs(), allowed = navEligible(), compact = prefs.compact && window.innerWidth > 860;
 $('#app').classList.toggle('nav-compact', prefs.compact);
 const link = n => {
  const badge = n.badge ? n.badge() : 0, pinned = prefs.favorites.includes(n.key);
  const href = n.key === 'merc' ? '#/merc/' + S.mercEventId : n.key === 'mygearthread' ? '#/gearthreads/' + myGearThreadId() : '#/' + n.key;
  const active = navIsActive(n.key,page,id);
  return `<div class="nav-entry"><a class="nav ${active ? 'active' : ''}" href="${href}" data-nav="${n.key}" ${active ? 'aria-current="page"' : ''} aria-label="${esc(n.label())}${badge ? ', ' + badge + ' pending' : ''}" title="${esc(n.label())}${badge ? ' (' + badge + ')' : ''}">${navIcon(n.key)}<span class="nav-label">${esc(n.label())}</span>${badge ? `<span class="count">${badge}</span>` : ''}</a><button class="nav-pin ${pinned ? 'pinned' : ''}" data-menu-action="pin" data-key="${n.key}" aria-pressed="${pinned}" aria-label="${pinned ? 'Unpin' : 'Pin'} ${esc(n.label())}" title="${pinned ? 'Unpin' : 'Pin'} ${esc(n.label())}">${navIcon('star')}</button></div>`;
 };
 const favorites = allowed.filter(n => prefs.favorites.includes(n.key));
 $('#nav-links').innerHTML = (favorites.length ? `<section class="nav-favorites"><h3>Favorites</h3>${favorites.map(link).join('')}</section>` : '') + NAV_GROUPS.map(g => {
  const entries = g.items.map(k => allowed.find(n => n.key === k)).filter(Boolean);
  if (!entries.length) return '';
  const count = entries.reduce((v,n) => v + (n.badge ? n.badge() : 0),0), active = entries.some(n => navIsActive(n.key,page,id));
  return `<details class="nav-group" data-nav-group="${g.key}" ${!prefs.closed[g.key] || compact ? 'open' : ''}><summary title="${g.label}${count ? ' (' + count + ' pending)' : ''}"><span>${g.label}</span>${active ? '<i class="nav-group-active" title="Contains current page"></i>' : ''}${count ? `<span class="nav-group-count">${count}</span>` : ''}<span class="nav-chevron">⌄</span></summary><div class="nav-group-links">${entries.map(link).join('')}</div></details>`;
 }).join('');
 $('#nav-links').scrollTop = navScroll;
 renderNavProfile(page);
 updateNavScrollCue();
 if (window.requestAnimationFrame) window.requestAnimationFrame(updateNavScrollCue);
 $('#nav-collapse').innerHTML = navIcon('collapse') + '<span>' + (prefs.compact ? 'Expand menu' : 'Collapse menu') + '</span>';
 $('#nav-collapse').setAttribute('aria-label', prefs.compact ? 'Expand menu' : 'Collapse menu');
 $('#nav-collapse').setAttribute('aria-expanded', String(!prefs.compact));
 $('#mobile-page-label').textContent = (allowed.find(n => navIsActive(n.key,page,id)) || {label:()=> 'Guild Manager'}).label();
}
let navReturnFocus = null;
function closeMobileNav() {
 const rail = document.querySelector('nav.rail');
 $('#app').classList.remove('nav-open');
 $('#nav-mobile-toggle').setAttribute('aria-expanded','false');
 $('#main').inert = false;
 rail.removeAttribute('role'); rail.removeAttribute('aria-modal');
 if (navReturnFocus) { navReturnFocus.focus(); navReturnFocus = null; }
}
function openMobileNav() {
 navReturnFocus = document.activeElement;
 $('#app').classList.add('nav-open');
 $('#nav-mobile-toggle').setAttribute('aria-expanded','true');
 $('#main').inert = true;
 const rail = document.querySelector('nav.rail');
 rail.setAttribute('role','dialog'); rail.setAttribute('aria-modal','true');
 $('#nav-mobile-close').focus();
 if (window.requestAnimationFrame) window.requestAnimationFrame(updateNavScrollCue);
}
document.addEventListener('click', e => {
 const el = e.target.closest('[data-menu-action]');
 if (el) {
  const action = el.dataset.menuAction;
  if (action === 'open') return openMobileNav();
  if (action === 'close') return closeMobileNav();
  if (action === 'more') {
    $('#nav-links').scrollBy({ top: Math.max(100, $('#nav-links').clientHeight * .7), behavior: 'smooth' }); return;
  }
  const prefs = navPrefs();
  if (action === 'collapse') prefs.compact = !prefs.compact;
  if (action === 'pin') prefs.favorites = prefs.favorites.includes(el.dataset.key) ? prefs.favorites.filter(k => k !== el.dataset.key) : [...prefs.favorites, el.dataset.key];
  storeNavPrefs(prefs); renderNav(route().page);
  if (action === 'collapse') $('#nav-collapse').focus();
  else document.querySelector('.nav-group [data-menu-action="pin"][data-key="' + el.dataset.key + '"]')?.focus({ preventScroll: true });
 }
 if (e.target.closest('a[data-nav], [data-act="logout"]')) closeMobileNav();
});
document.addEventListener('toggle', e => {
 const group = e.target;
 if (!S.user || !group.dataset || !group.dataset.navGroup || (navPrefs().compact && window.innerWidth > 860)) return;
 const prefs = navPrefs(); prefs.closed[group.dataset.navGroup] = !group.open; storeNavPrefs(prefs);
}, true);
document.addEventListener('keydown', e => {
 if (!$('#app').classList.contains('nav-open')) return;
 if (e.key === 'Escape') { e.preventDefault(); closeMobileNav(); }
 if (e.key === 'Tab') {
  const nodes = [...document.querySelector('nav.rail').querySelectorAll('a,button,summary')].filter(el => el.getClientRects().length);
  const first = nodes[0], last = nodes[nodes.length-1];
  if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
  else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
 }
});
window.addEventListener('resize', () => { if (window.innerWidth > 860 && $('#app').classList.contains('nav-open')) closeMobileNav(); });

function render() {
  let { page, id } = route();
  if (page === 'roster') page = 'member';
  if (S.user.role === 'applicant' && page !== 'merc' && page !== 'guest-coach' && page !== 'guest-invite' && !(page === 'vods' && S.isCoach)) page = 'apply';
  if (!canSee(page, id) || !VIEWS[page]) page = S.user?.support === true ? 'diagnostics' : 'dashboard';
  applyBranding();
  renderNav(page, id);

  $('#brand-name').textContent = guildName(); $('#brand-tag').textContent = guildTag();
  // Re-rendering the VOD review page while the exact same VOD is already open (a coaching point was just saved
  // or deleted, or the ordinary 30-second background refresh noticed something changed elsewhere) must not tear
  // down and rebuild the YouTube player - see vodPatchReview's own comment for why that silently breaks mobile
  // playback. Anything else (a different page, or a different VOD) renders normally.
  if (page === 'vods' && id && window.__vodReviewId === Number(id) && $('#vod-player-wrap')) {
    vodPatchReview(id);
  } else {
    $('#main').innerHTML = VIEWS[page](id);
    window.__vodReviewId = (page === 'vods' && id) ? Number(id) : null;
    for (const h of AFTER_RENDER) h(page);
    autosizeAll($('#main'));
  }
  checkNotices();
}
window.addEventListener('hashchange', () => {
  if (!S.user) return;
  render();
  refresh().catch(() => {});                       // pick up changes other people made while you were on another page
});

/* ================= dashboard ================= */
const LEAD = () => S.cfg.leadershipRanks || ['Guild Master', 'Officer'];
const STATUS = { todo: 'To do', doing: 'In progress', done: 'Done' };
const NEXT_STATUS = { todo: 'doing', doing: 'done', done: 'todo' };

function viewDashboard() {
  const active = S.members.filter((m) => m.active);
  const players = new Set(active.map((m) => m.owner)).size;
  const cap = S.cfg.guildCap || 0;
  const tiles = S.cfg.roles.map((r) => {
    const n = active.filter((m) => m.role === r).length;
    return { r, n, pct: active.length ? Math.round(100 * n / active.length) : 0 };
  });
  const leaders = active.filter((m) => LEAD().includes(m.rank)).sort((a, b) => rankIdx(a.rank) - rankIdx(b.rank) || a.name.localeCompare(b.name));
  const next = S.events.filter((e) => new Date(e.start) >= Date.now() - 3 * 36e5).sort((a, b) => new Date(a.start) - new Date(b.start))[0];

  return `
  <div class="page-head"><div><h1>Dashboard</h1><div class="muted">Welcome, ${esc(S.user.name)}.</div></div></div>
  <div class="stats">
    <div class="stat">
      <div class="k">Members</div>
      <div class="v">${active.length}${cap ? `<small> / ${cap}</small>` : ''}</div>
      ${cap ? `<div class="bar"><i style="width:${Math.min(100, 100 * active.length / cap)}%"></i></div>` : ''}
      <div class="s">${players} ${players === 1 ? 'player' : 'players'}</div>
    </div>
    ${tiles.map((t) => `<div class="stat" style="--c:${roleColor(t.r)}">
      <div class="k">${esc(t.r)}</div><div class="v">${t.n}</div>
      <div class="bar"><i style="width:${t.pct}%"></i></div><div class="s">${t.pct}% of the guild</div></div>`).join('')}
  </div>
  ${lootPanel()}
  <div class="dash-grid">
    <div class="panel"><h3>Leadership</h3>
      ${leaders.length ? leaders.map(leaderCard).join('')
        : `<div class="empty">Nobody holds a leadership rank yet. Give a character the rank ${LEAD().map((r) => `"${esc(r)}"`).join(' or ')} on the Member page.</div>`}
    </div>
    <div class="panel"><h3>Next event</h3>${next ? nextEventCard(next) : '<div class="muted">Nothing scheduled.</div>'}</div>
  </div>`;
}

const ymd = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const fmtDay = (d) => d.toLocaleDateString('en-US', { day: 'numeric', month: 'short' });

const fmtLootDate = (d) => new Date(d + 'T00:00:00').toLocaleDateString('en-US', { day: 'numeric', month: 'short', year: 'numeric' });
const lootSettings = () => {
  const st = S.settings;
  return { days: S.cfg.lootWindowDays ?? 14, need: st.lootThreshold ?? 60, redMax: st.lootRedMax ?? 59, orangeMax: st.lootOrangeMax ?? 80, itemDays: st.lootItemDays ?? 7 };
};
const bandOf = (pct, ls) => (pct <= ls.redMax ? 'red' : pct <= ls.orangeMax ? 'orange' : 'green');

// "Qualified for loot": attendance on mandatory events in the last N days, coloured by range.
// Officers see every member; a normal member only sees their own characters.
function lootPanel() {
  const ls = lootSettings(), off = isOfficer();
  const ref = new Date((S.settings.lootFrom || todayTz()) + 'T00:00:00');
  const end = new Date(ref.getFullYear(), ref.getMonth(), ref.getDate(), 23, 59, 59, 999);
  const start = new Date(ref.getFullYear(), ref.getMonth(), ref.getDate() - (ls.days - 1));
  const now = Date.now();
  const inWindow = S.events.filter((e) => { const t = new Date(e.start).getTime(); return e.mandatory && t >= start && t <= end && t <= now; });
  const counted = inWindow.filter(rolled);            // only events where an officer took roll
  const skipped = inWindow.length - counted.length;
  const itemFrom = ymd(new Date(ref.getFullYear(), ref.getMonth(), ref.getDate() - (ls.itemDays - 1))), itemTo = ymd(ref);
  const itemsOf = (id) => S.loot.filter((l) => l.memberId === id && l.date >= itemFrom && l.date <= itemTo).sort((a, b) => b.date.localeCompare(a.date) || b.id - a.id);

  const rows = S.members.filter((m) => m.active && (off || m.owner === S.user.key)).map((m) => {
    // The percentage itself (leave/join filtering, the decaying starting-attendance baseline blend, and the
    // floor-rounding) all come from the server now - see S.lootStatsByOwner in refresh(), which fetches this
    // same loot window from /api/attendance-stats instead of recomputing it here.
    const s = (S.lootStatsByOwner || {})[m.owner];
    const n = s ? s.came : 0, total = s ? s.counted : 0, pct = s ? s.pct : null;
    const disq = isDisqualified(m.owner);
    return { m, n, total, pct, disq, onLeave: onLeaveAt(m.owner, Date.now()), ok: pct !== null && pct >= ls.need && !disq, band: pct === null ? 'none' : bandOf(pct, ls), baseline: !!(s && s.virtualActive), trimmed: !!(s && s.counted < counted.length) };
  }).sort((a, b) => (b.pct ?? -1) - (a.pct ?? -1) || a.m.name.localeCompare(b.m.name));
  const okCount = rows.filter((r) => r.ok).length;
  // Picking specific characters to compare (officer only) overrides the plain qualified/everyone toggle - the
  // whole point is to look at a short, hand-picked list side by side (one qualified, one not, say), not to
  // further filter whatever the toggle already shows.
  const compareIds = off ? UI.lootCompare.filter((id) => rows.some((r) => r.m.id === id)) : [];
  const shown = compareIds.length ? rows.filter((r) => compareIds.includes(r.m.id)) : (off && UI.lootOnlyOk ? rows.filter((r) => r.ok) : rows);

  const row = (r) => {
    const items = itemsOf(r.m.id);
    return `<details class="lootd ${r.band}" data-m="${r.m.id}" ${UI.lootOpen[r.m.id] ? 'open' : ''}>
      <summary><span class="nm">${esc(r.m.name)}</span>${r.disq ? '<span class="qtag warn">Disqualified</span>' : r.ok ? '<span class="qtag">Qualified</span>' : ''}${r.onLeave ? '<span class="qtag away">On leave</span>' : ''}<span class="sm">${r.total ? `${r.n}/${r.total}` : ''}</span><span class="pc">${r.pct === null ? '-' : r.pct + '%'}</span></summary>
      <div class="lootd-body">
        <div><span class="k">Questlog</span>${questlogLinks(r.m)}</div>
        ${(() => { const things = items.filter((l) => l.type !== 'Lucent'), lucent = items.filter((l) => l.type === 'Lucent'), sum = lucent.reduce((a, l) => a + (l.amount || 0), 0);
          return `<div><span class="k">Items received, ${fmtDay(new Date(itemFrom + 'T00:00:00'))} to ${fmtDay(ref)} (${ls.itemDays} ${ls.itemDays === 1 ? 'day' : 'days'})</span><b>${things.length}</b>${things.length ? ` <span class="muted small">(${S.cfg.lootTypes.filter((t) => t !== 'Lucent').map((t) => [t, things.filter((l) => l.type === t).length]).filter(([, n]) => n).map(([t, n]) => `${n} ${esc(t.toLowerCase())}`).join(', ')})</span><ul>${things.map((l) => `<li>${esc(l.item)} <span class="type-pill t-${esc(l.type)}">${esc(l.type || 'Item')}</span> <span class="muted small">${fmtDay(new Date(l.date + 'T00:00:00'))}</span></li>`).join('')}</ul>` : ' <span class="muted">none</span>'}</div>
          <div><span class="k">Lucent received in the same time</span><b>${sum.toLocaleString()}</b>${lucent.length ? ` <span class="muted small">(${lucent.length} ${lucent.length === 1 ? 'payment' : 'payments'})</span>` : ''}</div>`; })()}
        ${r.disq ? `<div class="warn-line">Disqualified from loot: ${activeWarn(r.m.owner).length} active warnings (the limit is ${S.settings.compliance.disqualifyAt}).</div>` : ''}
        <div class="muted small">${r.total ? `Attended ${r.n} of ${r.total} mandatory ${r.total === 1 ? 'event' : 'events'}${r.trimmed ? ' (events during a leave of absence, or from before they joined, are left out)' : ''}.` : 'No mandatory events with recorded attendance yet.'}${r.baseline ? ' The percentage above still includes a decaying starting-attendance baseline (Admin).' : ''}</div>
        ${off ? `<a href="#/loot" class="btn sm primary" data-act="loot-give" data-id="${r.m.id}">Give loot to ${esc(r.m.name)}</a> <button type="button" class="btn sm" data-act="loot-compare-pick" data-id="${r.m.id}">${compareIds.includes(r.m.id) ? 'Remove from compare' : 'Compare'}</button>` : ''}
      </div></details>`;
  };

  return `<div class="panel loot-card" style="margin-bottom:20px">
    <h3 class="sr-only">Qualified for loot</h3>
    <div class="loot-card-body">
    <div class="ev-title"><div>
      <div class="muted small">Needs at least ${ls.need}% attendance on mandatory events, ${fmtDay(start)} to ${fmtDay(end)} (${ls.days} days).${off ? '' : ' You only see your own characters here.'}</div></div>
      ${off
        ? `<div class="loot-ctrl"><label for="loot-date">Count back ${ls.days} days from</label><input id="loot-date" type="date" value="${ymd(ref)}" data-act="loot-date">${S.settings.lootFrom ? '<button class="btn sm" data-act="loot-today">Use today</button>' : ''}</div>`
        : `<div class="muted small">Counting back from ${S.settings.lootFrom ? fmtDay(ref) : 'today'}</div>`}
    </div>
    <div class="small" style="margin-top:10px;display:flex;flex-wrap:wrap;gap:6px 16px;align-items:center">
      ${off ? `<span><b>${okCount}</b> of ${rows.length} members qualify, based on ${counted.length} mandatory ${counted.length === 1 ? 'event' : 'events'}.</span>` : ''}
      <span class="band red">Red 0-${ls.redMax}%</span><span class="band orange">Orange ${ls.redMax + 1}-${ls.orangeMax}%</span><span class="band green">Green ${ls.orangeMax + 1}-100%</span>
      ${off ? `<button class="btn sm" data-act="loot-all" ${compareIds.length ? 'disabled' : ''}>${UI.lootOnlyOk ? 'Show everyone' : 'Only qualified'}</button>` : ''}
      ${skipped ? `<span class="muted">${skipped} more mandatory ${skipped === 1 ? 'event has' : 'events have'} no attendance recorded yet and ${skipped === 1 ? 'is' : 'are'} not counted.</span>` : ''}
    </div>
    ${off && rows.length ? `<div class="loot-compare-bar">
      <div class="muted small" style="margin-bottom:6px">Search a character and tap it to compare - with two or more picked, the list below becomes just your picks, side by side, regardless of the "only qualified" toggle.</div>
      <input type="search" data-ui="lootCompareQ" value="${esc(UI.lootCompareQ)}" placeholder="Search a character to compare" aria-label="Search a character to compare">
      ${UI.lootCompareQ.trim() ? (() => {
          const q = UI.lootCompareQ.trim().toLowerCase();
          const matches = rows.filter((r) => r.m.name.toLowerCase().includes(q));
          return `<div class="loot-compare-results">${matches.length ? matches.slice(0, 12).map((r) => `<button type="button" class="btn sm ${compareIds.includes(r.m.id) ? 'on' : ''}" data-act="loot-compare-pick" data-id="${r.m.id}">${compareIds.includes(r.m.id) ? '✓ ' : ''}${esc(r.m.name)}${r.ok ? ' <span class="qtag">Qualified</span>' : ''}</button>`).join('') : '<span class="muted small">No character matches.</span>'}</div>`;
        })() : ''}
      ${compareIds.length ? `<div class="muted small" style="margin-top:8px">Comparing ${compareIds.length}: ${compareIds.map((id) => esc(byId(S.members, id).name)).join(', ')} <button class="btn sm" data-act="loot-compare-clear" style="margin-left:6px">Clear</button></div>` : ''}
    </div>` : ''}
    ${off ? `<details class="lootrules" ${UI.rulesOpen ? 'open' : ''}><summary>Loot rules</summary>
      <form data-form="lootrules" class="rules-grid">
        <div class="field"><label for="lr-need">Attendance needed (%)</label><input id="lr-need" name="lootThreshold" type="number" min="1" max="100" value="${ls.need}" required></div>
        <div class="field"><label for="lr-red">Red up to (%)</label><input id="lr-red" name="lootRedMax" type="number" min="0" max="98" value="${ls.redMax}" required></div>
        <div class="field"><label for="lr-orange">Orange up to (%)</label><input id="lr-orange" name="lootOrangeMax" type="number" min="1" max="99" value="${ls.orangeMax}" required></div>
        <div class="field"><label for="lr-days">Items period (days)</label><input id="lr-days" name="lootItemDays" type="number" min="1" max="365" value="${ls.itemDays}" required></div>
        <button class="btn primary">Save rules</button>
      </form><div class="muted small" style="padding-bottom:12px;margin-top:-6px">Green is everything above the orange limit. The "items received" number in each dropdown counts entries from the Loot section over the item period, ending on the same day as the window above.</div></details>` : ''}
    ${rows.length ? (counted.length ? '' : '<div class="muted" style="margin-top:12px">No mandatory events with recorded attendance in this period, so there are no percentages yet. Mark events as mandatory when you create them.</div>')
      : `<div class="muted" style="margin-top:12px">${off ? 'No active characters yet.' : 'You have no active characters. Add one on the Member page to see your attendance.'}</div>`}
    ${shown.length ? `<div class="loot-grid">${shown.map(row).join('')}</div>` : (rows.length ? '<div class="muted" style="margin-top:12px">Nobody is above the threshold yet.</div>' : '')}
    </div>
  </div>`;
}

function leaderCard(m) {
  const duties = S.duties.filter((d) => d.memberId === m.id)
    .sort((a, b) => ['doing', 'todo', 'done'].indexOf(a.status) - ['doing', 'todo', 'done'].indexOf(b.status) || new Date(a.at) - new Date(b.at));
  const open = duties.filter((d) => d.status !== 'done').length;
  const editable = canEdit(m);
  return `<div class="leader">
    <div class="leader-head"><b>${esc(m.name)}</b><span class="rank-tag">${esc(m.rank)}</span>${roleChip(m.role)}
      <span class="open">${open} open · ${duties.length - open} done</span></div>
    ${duties.length ? `<ul class="duties">${duties.map((d) => `<li class="duty ${d.status}">
      ${editable ? `<button class="st" data-act="duty-cycle" data-id="${d.id}" data-s="${NEXT_STATUS[d.status]}" title="Click to change status">${STATUS[d.status]}</button>` : `<span class="st">${STATUS[d.status]}</span>`}
      <span class="txt">${esc(d.text)}</span>
      ${editable ? `<button class="x" data-act="duty-del" data-id="${d.id}" aria-label="Remove task">×</button>` : ''}</li>`).join('')}</ul>`
      : '<div class="muted small">No tasks listed yet.</div>'}
    ${editable ? `<form class="add-duty" data-form="duty" data-id="${m.id}"><input name="text" maxlength="140" required placeholder="Add a task or responsibility" aria-label="New task for ${esc(m.name)}"><button class="btn sm">Add</button></form>` : ''}
  </div>`;
}

function nextEventCard(ev) {
  const going = Object.entries(ev.rsvps).filter(([, s]) => s === 'yes').map(([id]) => byId(S.members, id)).filter(Boolean);
  return `<h2 style="font-size:20px"><a href="#/events/${ev.id}" style="color:var(--text);text-decoration:none">${esc(ev.title)}</a></h2>
    <div class="ev-meta" style="margin-bottom:10px">${esc(ev.type)}<br>${fmtDate(ev.start)}<br>${until(ev.start)}</div>
    <div style="margin-bottom:6px"><b>${going.length}</b> going${ev.maxSignups ? ` of ${ev.maxSignups}` : ''}</div>
    <div style="display:flex;flex-wrap:wrap;gap:4px 16px">${S.cfg.roles.map((r) => `<span class="chip" style="--c:${roleColor(r)}">${esc(r)} ${going.filter((m) => m.role === r).length}</span>`).join('')}</div>
    <p style="margin:14px 0 0"><a href="#/events/${ev.id}">Open event and sign up</a></p>`;
}

/* ================= roster ================= */
// Shared roster filtering keeps alternate-build searches and officer-only tags intact.
function rosterMatches(m) {
 const q = (UI.rosterQ || '').trim().toLowerCase();
 return (!UI.rosterRole || m.role === UI.rosterRole) &&
  (!UI.rosterWeapon || [m.primaryWeapon,m.secondaryWeapon].includes(UI.rosterWeapon) || (m.builds || []).some(b => [b.primaryWeapon,b.secondaryWeapon].includes(UI.rosterWeapon))) &&
  (!UI.rosterMode || (m.mode || 'PvE') === UI.rosterMode || (m.builds || []).some(b => b.mode === UI.rosterMode)) &&
  (!UI.rosterTag || !isOfficer() || (S.playerTags[m.owner] || []).includes(Number(UI.rosterTag))) &&
  (!q || [m.name,m.discord,ownerName(m.owner),classOf(m),m.specialization,...(m.builds || []).flatMap(b => [b.name,b.specialization,classFor(b.primaryWeapon,b.secondaryWeapon)])].join(' ').toLowerCase().includes(q));
}
function rosterBuildCell(m) {
 const build = (b, main) => {
  const cls = classFor(b.primaryWeapon,b.secondaryWeapon);
  return `<div class="roster-build"><div class="roster-build-title"><span class="wicons">${[b.primaryWeapon,b.secondaryWeapon].filter(Boolean).map(weaponIcon).join('')}</span><strong>${esc(cls || 'Unspecified class')}</strong><span class="roster-role" style="--c:${roleColor(b.role || m.role)}">${esc(b.role || m.role)}</span></div>
  ${b.specialization ? `<div class="roster-specialization">${esc(b.specialization)}</div>` : ''}
  <div class="roster-build-weapons">${esc([b.primaryWeapon,b.secondaryWeapon].filter(Boolean).join(' / '))}${main ? '' : ` · ${esc(b.name || 'Alternate build')}`} · ${esc(b.mode || 'PvE')}</div></div>`;
 };
 return build(m,true) + ((m.builds || []).length ? `<details class="roster-alts"><summary>${m.builds.length} alternate ${m.builds.length === 1 ? 'build' : 'builds'}</summary>${m.builds.map(b=>build(b,false)).join('')}</details>` : '');
}
function rosterIdentity(m) {
 return `<a class="roster-name" href="#/profile/${enc(m.owner)}">${esc(m.name)}</a>
  ${m.owner === S.user.key ? '<span class="you">You</span>' : ''}
  <div class="roster-subtle">${esc(m.discord || ownerName(m.owner))}</div>
  ${!m.active && !m.mercenary ? '<span class="roster-state">Inactive</span>' : ''}
  ${isOfficer() && onLeaveAt(m.owner,Date.now()) ? '<span class="roster-state">On leave</span>' : ''}
  ${(isOfficer() || (S.myStudents || []).includes(m.owner)) && (m.questlogs || []).length ? `<details class="ql-drop"><summary>Questlog (${m.questlogs.length})</summary><div>${questlogLinks(m,'<br>')}</div></details>` : ''}`;
}
function rosterTable(list, mercenary) {
 const off = isOfficer();
 return `<div class="roster-table-wrap"><table class="roster-table"><thead><tr>
  <th class="roster-col-name">Member</th><th class="roster-col-build">Class / Build</th>
  ${mercenary ? '<th>Assigned event</th>' : '<th class="num">Gear</th><th class="num">Watermark</th><th>Rank</th>' + (off ? '<th>Standing</th><th>Tags</th>' : '')}
  <th class="roster-col-action"><span class="sr-only">Actions</span></th></tr></thead><tbody>
  ${list.map(m=>{
   const a = m.active && !mercenary ? attendanceStats(m.id) : null;
   const warnings = off ? activeWarn(m.owner) : [];
   const event = mercenary ? byId(S.events,m.mercFor) : null;
   return `<tr style="--member-role:${roleColor(m.role)}" class="${m.active || mercenary ? '' : 'roster-inactive'}">
    <td data-label="Member" class="roster-identity">${rosterIdentity(m)}</td>
    <td data-label="Class / Build" class="roster-class-cell">${rosterBuildCell(m)}</td>
    ${mercenary ? `<td data-label="Assigned event">${event ? `<a href="#/events/${event.id}">${esc(event.title)}</a><div class="roster-subtle">${fmtShort(event.start)}</div>` : '<span class="muted">Event no longer exists</span>'}</td>` : `
    <td data-label="Gear" class="num">${m.gearScore || '—'}</td><td data-label="Watermark" class="num">${m.level || '—'}</td>
    <td data-label="Rank">${esc(m.rank)}</td>
    ${off ? `<td data-label="Standing"><a class="roster-standing" href="#/profile/${enc(m.owner)}">${a && a.pct !== null ? `<span class="${a.pct < 60 ? 'low' : ''}">${a.pct}% attendance</span><small>${a.n} / ${a.of} events</small>` : '<span class="muted">No attendance data</span>'}${warnings.length ? `<span class="roster-warning">${warnings.length} active ${warnings.length === 1 ? 'warning' : 'warnings'}</span>` : ''}</a></td>
    <td data-label="Tags" class="roster-tag-cell">${tagsOf(m.owner).map(tagChip).join('')}<button class="roster-text-button" data-act="tags-edit" data-key="${esc(m.owner)}" aria-label="Edit tags for ${esc(m.name)}">Edit tags</button></td>` : ''}`}
    <td data-label="Actions">${canEdit(m) ? `<button class="btn sm" data-act="member-edit" data-id="${m.id}" aria-label="Edit ${esc(m.name)}">Edit</button>` : `<a class="roster-text-button" href="#/profile/${enc(m.owner)}">Profile</a>`}</td>
   </tr>`;
  }).join('')}</tbody></table></div>`;
}
// B04 (hotfix.3): guest coaches only join through a single-use invitation for one class (valid 72 h). The new link is
// shown once, right after creating it, and only kept in this page's memory - the server never returns it again.
function guestInviteBlock() {
  const classes = (S.cfg.classes || []).map((c) => c.name).sort((a, b) => a.localeCompare(b));
  const invites = (S.guestInvites || []);
  const pending = invites.filter((i) => i.status === 'pending');
  const fresh = UI.newGuestInvite;
  return `<div class="guest-invite-box">
    <form data-form="guest-invite-create" class="link-row" style="flex-wrap:wrap;gap:8px"><label class="sr-only" for="gi-class">Class</label><select id="gi-class" name="class" required>${opts(classes, UI.guestInviteClass || classes[0] || '')}</select><button class="btn sm primary">Create invitation</button></form>
    ${fresh ? `<div class="guest-invite-new" style="margin-top:10px"><div class="muted small">Invitation for <b>${esc(fresh.class)}</b> - single use, valid until ${esc(fmtShort(fresh.expiresAt))}. Copy it now: it is not shown again.</div>
      <div class="link-row"><input readonly value="${esc(fresh.link)}" style="flex:1" onclick="this.select()" aria-label="New guest coach invitation link"><button class="btn sm" data-act="copy-guestcoach-link" data-link="${esc(fresh.link)}">Copy link</button></div></div>` : ''}
    <div class="muted small" style="margin:12px 0 6px"><b>Open invitations (${pending.length})</b></div>
    ${pending.length ? pending.map((i) => `<div class="rule-row"><span><b>${esc(i.class)}</b> <span class="muted small">by ${esc(i.createdByName || 'an officer')} · created ${esc(fmtShort(i.createdAt))} · expires ${esc(fmtShort(i.expiresAt))}</span></span>
      <button class="btn sm danger" data-act="guest-invite-revoke" data-id="${i.id}">Revoke</button></div>`).join('') : '<div class="muted small">No open invitations.</div>'}
  </div>`;
}
const guestCoachOrigin = (g) => g.via === 'legacy' ? '<span class="roster-subtle" title="Joined through the old public link before invitations existed - please review">Old public link - review</span>' : `<span class="roster-subtle">Invited${g.invitedByName ? ' by ' + esc(g.invitedByName) : ''}</span>`;
function rosterCoachContent() {
 const q = (UI.rosterQ || '').trim().toLowerCase();
 const all = S.guestCoaches || [];
 const list = all.filter(g => (!q || [g.name,g.class].join(' ').toLowerCase().includes(q)) && (!UI.rosterCoachClass || g.class === UI.rosterCoachClass)).slice().sort((a,b)=>a.name.localeCompare(b.name));
 return `<div class="roster-coach-invite"><div><strong>Guest coaches</strong><p>External coaches stay separate from your guild roster. Invite one with a single-use link for one class; change or remove them below.</p></div>${guestInviteBlock()}</div>
 ${list.length ? `<div class="roster-table-wrap"><table class="roster-table roster-coach-table"><thead><tr><th>Coach</th><th>Assigned class</th><th>Actions</th></tr></thead><tbody>${list.map(g=>`<tr><td data-label="Coach"><strong>${esc(g.name)}</strong><div class="roster-subtle">Discord ${esc(g.discordId)}</div>${guestCoachOrigin(g)}</td><td data-label="Assigned class"><select data-act="guestcoach-class" data-id="${esc(g.discordId)}" aria-label="Assigned class for ${esc(g.name)}">${opts((S.cfg.classes || []).map(c=>c.name).sort((a,b)=>a.localeCompare(b)),g.class)}</select></td><td data-label="Actions"><button class="btn sm danger" data-act="guestcoach-remove" data-id="${esc(g.discordId)}" data-name="${esc(g.name)}">Remove</button></td></tr>`).join('')}</tbody></table></div>` : rosterEmpty('No coaches match these filters.')}
 <div class="roster-result-count">${list.length} of ${all.length} coaches</div>`;
}
function rosterEmpty(text) {
 return `<div class="roster-empty"><strong>${esc(text)}</strong><span>Try another search or reset your filters.</span><button class="btn" data-act="roster-reset">Reset filters</button></div>`;
}
function viewRoster() {
 const off = isOfficer();
 const tab = off && ['mercenaries','coaches'].includes(UI.rosterTab) ? UI.rosterTab : 'members';
 const members = S.members.filter(m=>!m.mercenary), active = members.filter(m=>m.active), mercs = S.members.filter(m=>m.mercenary);
 const source = tab === 'mercenaries' ? mercs : members.filter(m=>UI.rosterInactive || m.active);
 const list = source.filter(rosterMatches);
 const sorts = {
  name:(a,b)=>a.name.localeCompare(b.name),
  gs:(a,b)=>(b.gearScore||0)-(a.gearScore||0),
  watermark:(a,b)=>(b.level||0)-(a.level||0),
  rank:(a,b)=>rankIdx(a.rank)-rankIdx(b.rank)||a.name.localeCompare(b.name),
  attendance:(a,b)=>(attendanceStats(b.id).pct ?? -1)-(attendanceStats(a.id).pct ?? -1)
 };
 list.sort(sorts[UI.rosterSort] || sorts.name);
 const filtered = ['rosterQ','rosterRole','rosterWeapon','rosterMode','rosterTag','rosterCoachClass','rosterEvent'].some(k=>UI[k]) || UI.rosterInactive;
 const eventList = tab === 'mercenaries' ? list.filter(m=>!UI.rosterEvent || m.mercFor === Number(UI.rosterEvent)) : list;
 const tabs = [{key:'members',label:'Members',count:active.length},...(off ? [{key:'mercenaries',label:'Mercenaries',count:mercs.length},{key:'coaches',label:'Coaches',count:(S.guestCoaches || []).length}] : [])];
 return `<section class="roster-workspace">
  <header class="roster-page-head"><div><div class="roster-eyebrow">${esc(guildName())} · GUILD ROSTER</div><h1>Members</h1><p>People, builds and guild standing in one place.</p></div><div class="roster-summary"><span><b>${active.length}</b> active</span>${S.cfg.roles.map(r=>`<span style="--c:${roleColor(r)}"><b>${active.filter(m=>m.role===r).length}</b> ${esc(r)}</span>`).join('')}</div></header>
  <nav class="roster-tabs" aria-label="Roster sections">${tabs.map(t=>`<button data-act="roster-tab" data-tab="${t.key}" ${tab === t.key ? 'aria-current="page"' : ''} class="${tab === t.key ? 'active' : ''}">${t.label}<span>${t.count}</span></button>`).join('')}</nav>
  <div class="roster-toolbar"><div class="roster-search">${navIcon('member')}<input type="search" data-ui="rosterQ" value="${esc(UI.rosterQ || '')}" placeholder="${tab === 'coaches' ? 'Search coaches or class…' : 'Search name, Discord, class or specialization…'}" aria-label="Search roster"></div>
  ${tab === 'coaches' ? `<select data-ui="rosterCoachClass" aria-label="Filter coach class">${opts((S.cfg.classes || []).map(c=>c.name).sort((a,b)=>a.localeCompare(b)),UI.rosterCoachClass,'All classes')}</select>` : `
   <select data-ui="rosterRole" aria-label="Filter role">${opts(S.cfg.roles,UI.rosterRole,'All roles')}</select>
   <select data-ui="rosterWeapon" aria-label="Filter weapon">${opts(S.cfg.weapons,UI.rosterWeapon,'Any weapon')}</select>
   <select data-ui="rosterMode" aria-label="Filter build mode">${opts(S.cfg.buildModes || [],UI.rosterMode,'All build modes')}</select>
   ${off && S.tags.length ? `<select data-ui="rosterTag" aria-label="Filter tag"><option value="">Any tag</option>${S.tags.map(t=>`<option value="${t.id}" ${Number(UI.rosterTag)===t.id?'selected':''}>${esc(t.name)}</option>`).join('')}</select>` : ''}
   <select data-ui="rosterSort" aria-label="Sort members">${[{key:'name',label:'Name A–Z'},{key:'gs',label:'Gear score'},{key:'watermark',label:'Watermark'},{key:'rank',label:'Rank'},...(off && tab === 'members' ? [{key:'attendance',label:'Attendance'}] : [])].map(o=>`<option value="${o.key}" ${UI.rosterSort === o.key ? 'selected' : ''}>Sort: ${o.label}</option>`).join('')}</select>
   ${tab === 'members' ? `<label class="roster-inactive-toggle"><input type="checkbox" data-ui="rosterInactive" ${UI.rosterInactive?'checked':''}>Show inactive</label>` : `<select data-ui="rosterEvent" aria-label="Filter mercenary event"><option value="">All events</option>${[...new Set(mercs.map(m=>m.mercFor))].map(id=>{const ev=byId(S.events,id);return `<option value="${id}" ${Number(UI.rosterEvent)===id?'selected':''}>${esc(ev ? ev.title : 'Deleted event #' + id)}</option>`;}).join('')}</select>`}
  `}
  <button class="roster-text-button" data-act="roster-reset" ${filtered ? '' : 'hidden'}>Reset filters</button>
  ${tab === 'members' && !S.user.support && !S.members.some(m=>m.owner===S.user.key && !m.mercenary) ? '<button class="btn primary" data-act="member-new">Add character</button>' : ''}
  </div>
  <div id="roster-results">${tab === 'coaches' ? rosterCoachContent() : `${eventList.length ? rosterTable(eventList,tab === 'mercenaries') : rosterEmpty(tab === 'mercenaries' ? 'No mercenaries match.' : 'No members match.')}<div class="roster-result-count">${eventList.length} of ${source.length} ${tab === 'mercenaries' ? 'mercenaries' : 'members'}</div>`}</div>
 </section>`;
}
ACTIONS['roster-tab'] = (el,d) => {
 if (d.tab !== 'members' && !isOfficer()) return;
 UI.rosterTab = d.tab; UI.rosterInactive=false;
 UI.rosterQ=''; UI.rosterRole=''; UI.rosterWeapon=''; UI.rosterMode=''; UI.rosterTag=''; UI.rosterCoachClass=''; UI.rosterEvent=''; UI.rosterSort='name';
 render();
 document.querySelector('.roster-tabs [data-tab="' + d.tab + '"]')?.focus({preventScroll:true});
};
ACTIONS['roster-reset'] = () => {
 ['rosterQ','rosterRole','rosterWeapon','rosterMode','rosterTag','rosterCoachClass','rosterEvent'].forEach(k=>UI[k]='');
 UI.rosterInactive=false; UI.rosterSort='name'; render();
};

// Guest class coaches: never guild members, so (like mercenaries below) they never mix into the roster above.
// Sits between the roster and Mercenaries - its own small dropdown-per-row list, not a full table, since there
// is only ever a name and one class to show per person.
function guestCoachesSection() {
  const list = (S.guestCoaches || []).slice().sort((a, b) => a.name.localeCompare(b.name));
  const classes = (S.cfg.classes || []).map((c) => c.name).sort((a, b) => a.localeCompare(b));
  return `<details class="fold" data-fold="guest-coaches" ${(UI.fold && UI.fold['guest-coaches']) ? 'open' : ''} style="margin-top:20px;border-top:1px solid var(--line)"><summary>Guest coaches (${list.length})</summary>
    <div class="fold-body">
      <div class="muted small" style="margin-bottom:10px">Someone outside the guild who reviews VODs for one class. Invite one with a single-use link (valid 72 hours) - it works even if general applications are closed, and does not make them a guild member.</div>
      <div style="margin-bottom:14px">${guestInviteBlock()}</div>
      ${list.length ? list.map((g) => `<div class="rule-row"><span><b>${esc(g.name)}</b> <span class="muted small">Discord ${esc(g.discordId)}</span> ${guestCoachOrigin(g)}</span>
        <select data-act="guestcoach-class" data-id="${esc(g.discordId)}">${opts(classes, g.class)}</select>
        <button class="btn sm danger" data-act="guestcoach-remove" data-id="${esc(g.discordId)}" data-name="${esc(g.name)}">Remove</button></div>`).join('')
        : '<div class="muted small">No guest coaches yet.</div>'}
    </div>
  </details>`;
}
// Mercenaries never mix into the roster above (not even with "show inactive" ticked) - they get their own
// dropdown here instead, so the regular Member list stays about guild members only.
function mercenariesSection() {
  const mercs = S.members.filter((m) => m.mercenary);
  if (!mercs.length) return '';
  return `<details class="fold" data-fold="mercenaries" ${(UI.fold && UI.fold['mercenaries']) ? 'open' : ''} style="margin-top:20px;border-top:1px solid var(--line)"><summary>Mercenaries (${mercs.length})</summary>
    <div class="fold-body"><div class="tbl-wrap"><table>
      <thead><tr><th>Character</th><th>Role</th><th>Weapons</th><th>For event</th><th></th></tr></thead>
      <tbody>${mercs.map((m) => { const ev = byId(S.events, m.mercFor); return `<tr>
        <td><b>${esc(m.name)}</b> <span class="tag merc">Merc</span><div class="muted small"><a href="#/profile/${enc(m.owner)}" class="plain">${esc(ownerName(m.owner))}</a></div></td>
        <td>${roleChip(m.role)}</td><td class="wpn">${weaponLine(m)}</td>
        <td>${ev ? `<a href="#/events/${ev.id}">${esc(ev.title)}</a>` : '<span class="muted small">Event no longer exists</span>'}</td>
        <td><button class="btn sm" data-act="member-edit" data-id="${m.id}">Edit</button></td>
      </tr>`; }).join('')}</tbody>
    </table></div></div>
  </details>`;
}

const qlRow = (l) => `<div class="ql-row"><input name="ql_label" value="${esc(l.label || '')}" maxlength="30" placeholder="Label (optional)" aria-label="Link label"><input name="ql_url" type="url" value="${esc(l.url || '')}" maxlength="300" placeholder="https://..." aria-label="Link"><button type="button" class="x" data-act="ql-remove" aria-label="Remove link">×</button></div>`;
const collectLinks = (f) => [...f.querySelectorAll('.ql-row')].map((r) => ({ label: r.querySelector('[name=ql_label]').value.trim(), url: r.querySelector('[name=ql_url]').value.trim() })).filter((l) => l.url);
function memberDialog(m) {
  const isNew = !m;
  m = m || { name: '', role: S.cfg.roles[0], primaryWeapon: '', secondaryWeapon: '', gearScore: '', level: '', discord: S.user.username || '', timezone: '', notes: '', active: true, rank: S.cfg.ranks[S.cfg.ranks.length - 1], owner: S.user.key };
  openDialog(`
  <form data-form="member" data-id="${m.id || ''}">
    <h2>${isNew ? 'Add character' : 'Edit character'}</h2>
    <div class="row">
      <div class="field"><label>Character name</label><input name="name" value="${esc(m.name)}" required maxlength="40"></div>
      <div class="field"><label>Role</label><select name="role">${opts(S.cfg.roles, m.role)}</select></div>
    </div>
    <div class="row">
      <div class="field"><label>Primary weapon</label><select name="primaryWeapon">${opts(S.cfg.weapons, m.primaryWeapon, 'None')}</select></div>
      <div class="field"><label>Secondary weapon</label><select name="secondaryWeapon">${opts(S.cfg.weapons, m.secondaryWeapon, 'None')}</select></div>
    </div>
    <div class="muted small" id="class-preview" style="margin:-4px 0 10px">${esc(classPreviewText(m.primaryWeapon, m.secondaryWeapon))}</div>
    <div class="field"><label>Specialization (type anything, for example Endurance)</label><input name="specialization" value="${esc(m.specialization || '')}" maxlength="40"></div>
    <div class="row">
      <div class="field"><label>Gear score</label><input name="gearScore" type="number" min="0" value="${m.gearScore}"></div>
      <div class="field"><label>Watermark</label><input name="level" type="number" min="0" max="99" value="${m.level}"></div>
    </div>
    <div class="row">
      <div class="field"><label>Discord</label><input name="discord" value="${esc(m.discord)}"></div>
      <div class="field"><label>Time zone or play hours</label><input name="timezone" value="${esc(m.timezone)}" placeholder="CET, evenings"></div>
    </div>
    ${isOfficer() ? `<div class="row">
      <div class="field"><label>Rank</label><select name="rank">${opts(S.cfg.ranks, m.rank)}</select></div>
      <div class="field"><label>Owner</label>${S.cfg.authMode === 'discord'
        ? `<select name="owner">${S.users.map((u) => `<option value="${esc(u.id)}" ${u.id === m.owner ? 'selected' : ''}>${esc(u.name)}</option>`).join('')}${S.users.some((u) => u.id === m.owner) ? '' : `<option value="${esc(m.owner)}" selected>${esc(m.owner)} (not linked to Discord)</option>`}</select>`
        : `<input name="owner" value="${esc(m.owner)}">`}</div>
    </div>` : ''}
    <div class="field"><label>Mode of this main build</label><select name="mode">${opts(S.cfg.buildModes || ['PvE'], m.mode || 'PvE')}</select></div>
    <div class="field"><label>Questlog links (up to 6)</label>
      <div id="ql-rows">${((m.questlogs || []).length ? m.questlogs : [{ label: '', url: '' }]).map(qlRow).join('')}</div>
      <button type="button" class="btn sm" data-act="ql-add" style="margin-top:6px">+ Add another link</button></div>
    ${!isOfficer() ? `<div class="muted small" id="approval-note">${(() => { const g = (S.cfg.approvalGroups || []).filter((x) => S.settings.approvals[x.key] && !['builds', 'profile', 'newCharacter'].includes(x.key)).map((x) => x.label.toLowerCase()); return g.length ? `Changes to ${g.join(', ')} have to be approved by the leadership before they take effect.` : ''; })()}</div>` : ''}
    <div class="field"><label>Notes</label><textarea name="notes" maxlength="500">${esc(m.notes)}</textarea></div>
    <label style="display:flex;gap:8px;align-items:center;color:var(--text)"><input type="checkbox" name="active" ${m.active ? 'checked' : ''}> Active (uncheck if taking a break or left)</label>
    <div class="dlg-actions">
      ${!isNew && isOfficer() && S.cfg.authMode === 'discord' ? `<button type="button" class="btn danger left" data-act="member-kick" data-owner="${esc(m.owner)}" data-name="${esc(ownerName(m.owner))}" title="Blocks them from signing in normally again - they are sent to re-apply instead">Kick</button>` : ''}
      ${isNew ? '' : '<button type="button" class="btn danger left" data-act="member-delete">Delete</button>'}
      <button type="button" class="btn" data-act="dlg-close">Cancel</button>
      <button class="btn primary">Save</button>
    </div>
  </form>`);
}

/* ================= events ================= */
const TYPE_COLORS = ['#ee92a8', '#e2a24a', '#6a9be0', '#7fcf8f', '#c59be0', '#7cc4b8', '#e6d36a', '#f08a5d', '#5fb8e8', '#a8d86e', '#d98cd0', '#9aa7f0', '#e8b4a0', '#68c9a3', '#a39499'];
const typeColor = (t) => TYPE_COLORS[Math.max(0, S.cfg.eventTypes.findIndex((x) => x.name === t)) % TYPE_COLORS.length];
const dayKey = (d) => d.getFullYear() * 10000 + (d.getMonth() + 1) * 100 + d.getDate();
const goingCount = (e) => Object.values(e.rsvps).filter((s) => s === 'yes').length;
const timeOf = (iso) => fmtTime(iso);

// Quick responses are siblings of the event link: a signup never navigates or opens a new-event dialog.
function calendarRsvp(ev) {
 const own=mine();
 if(!own.length)return '';
 const locked=Date.now()>=Date.parse(ev.signupClosesAt) && !isOfficer();
 if(locked)return '<div class="calendar-quick-rsvp"><span class="calendar-signups-closed">Sign-ups closed</span></div>';
 return `<div class="calendar-quick-rsvp">${own.map(m=>{
  const status=ev.rsvps[m.id] || 'none';
  const button=(value,label)=>`<button type="button" class="btn sm ${status===value?'on':''}" data-choice="${value}" aria-pressed="${status===value}" aria-label="${label} for ${esc(ev.title)}${own.length>1?' as '+esc(m.name):''}" data-act="rsvp" data-ev="${ev.id}" data-m="${m.id}" data-s="${status===value?'none':value}">${label}</button>`;
  const leave=!m.mercenary && onLeaveAt(m.owner,Date.parse(ev.start)) && !loaOverridden(ev,m.owner);
  return `<div class="calendar-quick-row">${own.length>1?`<span class="calendar-character-name">${esc(m.name)}</span>`:''}<div class="calendar-response-buttons">${button('yes','Sign up')}${button('no','Sign off')}</div>${leave?`<a class="calendar-leave-note" href="#/events/${ev.id}">On leave · Manage signup</a>`:''}</div>`;
 }).join('')}</div>`;
}
function monthChip(e, sel, now) {
  const st = myStatus(e);
  return `<a class="cal-ev ${sel && sel.id === e.id ? 'sel' : ''} ${new Date(e.start) < now ? 'past' : ''}" data-st="${st}" href="#/events/${e.id}" style="--c:${typeColor(e.type)}" title="${esc(e.title)}${e.mandatory ? ' (mandatory)' : ''}, ${goingCount(e)} going${st ? '. ' + STATUS_TEXT[st] : ''}"><span class="tm">${timeOf(e.start)}</span><span class="ttl">${esc(e.title)}</span></a>`;
}
function weekCard(e, sel, now) {
  const st = myStatus(e);
  return `<a class="wk-ev ${sel && sel.id === e.id ? 'sel' : ''} ${new Date(e.start) < now ? 'past' : ''}" data-st="${st}" href="#/events/${e.id}" style="--c:${typeColor(e.type)}" ${st ? `title="${esc(STATUS_TEXT[st])}"` : ''}>
    
    <span class="top"><span>${timeOf(e.start)}</span></span>
    <span class="ttl">${esc(e.title)}</span><span class="sub"><i class="tdot"></i>${esc(e.type)}<br>${goingCount(e)} going</span></a>`;
}
function dayCard(e, sel, now) {
 const st=myStatus(e);
 return `<div class="day-card ${sel && sel.id===e.id?'sel':''} ${Date.parse(e.start)<now?'past':''}" data-st="${st}" style="--c:${typeColor(e.type)}"><a class="day-head" href="#/events/${e.id}" ${st?`title="${esc(STATUS_TEXT[st])}"`:''}><span class="top"><span>${timeOf(e.start)}</span></span><span class="ttl">${esc(e.title)}</span></a>${calendarRsvp(e)}</div>`;
}

function viewEvents(selId) {
  const now = Date.now();
  let sel = byId(S.events, selId);
  if (sel && UI.calFor !== sel.id) { UI.calRef = new Date(sel.start).getTime(); UI.calFor = sel.id; }
  if (!sel) sel = S.events.filter((e) => new Date(e.start) >= now - 3 * 36e5).sort((a, b) => new Date(a.start) - new Date(b.start))[0];

  const view = UI.calView || 'week';
  const ws = S.cfg.weekStartsOn ?? 1;
  const rw = wall(UI.calRef || Date.now()), ref = new Date(rw.y, rw.m - 1, rw.d);      // a plain calendar date; only its numbers matter
  const byDay = {};
  S.events.forEach((e) => { const k = wallKey(new Date(e.start).getTime()); (byDay[k] = byDay[k] || []).push(e); });
  Object.values(byDay).forEach((l) => l.sort((a, b) => new Date(a.start) - new Date(b.start)));
  const todayKey = wallKey(Date.now());
  const dowName = (i) => new Date(2024, 0, 7 + ws + i).toLocaleDateString('en-US', { weekday: 'short' });
  const can = isOfficer() ? 'can-add' : '';
  let title, body;

  if (view === 'month') {
    const y = ref.getFullYear(), m = ref.getMonth();
    const first = new Date(y, m, 1);
    const offset = (first.getDay() - ws + 7) % 7;
    const cells = Math.ceil((offset + new Date(y, m + 1, 0).getDate()) / 7) * 7;
    title = first.toLocaleDateString('en-US', { month: 'long', year: 'numeric' });
    let grid = Array.from({ length: 7 }, (_, i) => `<div class="cal-dow">${dowName(i)}</div>`).join('');
    for (let i = 0; i < cells; i++) {
      const d = new Date(y, m, 1 - offset + i);
      const evs = byDay[dayKey(d)] || [];
      grid += `<div class="cal-cell ${d.getMonth() !== m ? 'out' : ''} ${dayKey(d) === todayKey ? 'today' : ''} ${can}" data-act="cal-day" data-date="${ymd(d)}">
        <div class="cal-num">${d.getDate()}</div>
        ${evs.map((e) => monthChip(e, sel, now)).join('')}</div>`;
    }
    body = `<div class="cal-grid">${grid}</div>`;
  } else if (view === 'day') {
    title = ref.toLocaleDateString('en-US', { weekday: 'long', day: 'numeric', month: 'short', year: 'numeric' });
    const todays = byDay[dayKey(ref)] || [];
    body = `<div class="day-list">${todays.length ? todays.map((e) => dayCard(e, sel, now)).join('') : `<div class="empty">Nothing scheduled this day.${isOfficer() ? ' Click "New event" to add one.' : ''}</div>`}</div>`;
  } else {
    const start = new Date(ref.getFullYear(), ref.getMonth(), ref.getDate() - ((ref.getDay() - ws + 7) % 7));
    const end = new Date(start.getFullYear(), start.getMonth(), start.getDate() + 6);
    title = `${fmtDay(start)} - ${end.toLocaleDateString('en-US', { day: 'numeric', month: 'short', year: 'numeric' })}`;
    body = `<div class="wk-grid">${Array.from({ length: 7 }, (_, i) => {
      const d = new Date(start.getFullYear(), start.getMonth(), start.getDate() + i);
      return `<div class="wk-day ${dayKey(d) === todayKey ? 'today' : ''} ${can}" data-act="cal-day" data-date="${ymd(d)}">
        <div class="wk-head"><span class="dow">${dowName(i)}</span><span class="num">${d.getDate()}</span></div>
        ${(byDay[dayKey(d)] || []).map((e) => weekCard(e, sel, now)).join('')}</div>`;
    }).join('')}</div>`;
  }
  return `
  <section class="event-workspace"><div class="page-head"><div><h1>Events</h1><div class="muted">Times are shown in ${esc(TZ())} (${esc(tzAbbr(Date.now()))}). <a href="#/profile">Change your time zone</a>.${isOfficer() ? ' Click an empty part of a day to add an event there.' : ''}</div></div>
    ${isOfficer() ? '<button class="btn primary" data-act="event-new">New event</button>' : ''}</div>
  ${isOfficer() && typeof seriesPanel === 'function' ? `<details class="event-series fold" data-fold="event-series" ${UI.fold && UI.fold['event-series'] ? 'open' : ''}><summary>Recurring event management</summary>${seriesPanel()}</details>` : ''}
  <div class="events-layout event-calendar-layout">
  <div class="cal">
    <div class="cal-head"><h2>${title}</h2>
      <span class="seg"><button class="btn sm ${view === 'day' ? 'on' : ''}" data-act="cal-view" data-v="day">Day</button><button class="btn sm ${view === 'week' ? 'on' : ''}" data-act="cal-view" data-v="week">Week</button><button class="btn sm ${view === 'month' ? 'on' : ''}" data-act="cal-view" data-v="month">Month</button></span>
      <button class="btn sm" data-act="cal-prev" aria-label="Previous">Previous</button>
      <button class="btn sm" data-act="cal-today">Today</button>
      <button class="btn sm" data-act="cal-next" aria-label="Next">Next</button></div>
    ${body}
    <div class="cal-legend">${S.cfg.eventTypes.map((t) => `<span class="chip" style="--c:${typeColor(t.name)}">${esc(t.name)}</span>`).join('')}</div>
    <div class="cal-legend status-legend"><span class="muted small">Your events:</span>${['going', 'noshow', 'declined'].map((k) => `<span class="st-key" data-st="${k}"><i></i>${{ going: 'Attending', noshow: 'No-show', declined: 'Not attending' }[k]}</span>`).join('')}</div>
  </div>
  </div>
  <div id="ev-detail">${sel ? eventDetail(sel) : '<div class="empty">No events yet.' + (isOfficer() ? ' Click a day in the calendar or use "New event".' : '') + '</div>'}</div></section>`;
}

// Everybody who belongs on this event's roster: every active, non-mercenary guild member - not just whoever
// has answered so far. Mercenaries are added straight into the parties for one event and never go through
// RSVP, so they stay off this list, same as before. A character that joined after this event already happened
// cannot possibly have answered it, so it is left off entirely here too (same reasoning as the server's
// per-event chart and the compliance no-reply rule) rather than permanently showing up as "No reply" on every
// event that predates them.
function eventRoster(ev) {
  const evStart = new Date(ev.start).getTime();
  return S.members.filter((m) => m.active && !m.mercenary && !(m.joinedAt && new Date(m.joinedAt).getTime() > evStart));
}
const ROSTER_STATUS = { yes: 'Attending', no: 'Not attending', none: 'No reply' };
// Once attendance has actually been tracked for an event (rolled(ev) - the same test the Attendance/points
// page already uses), the roster's status control folds in whether each person actually showed up, on top of
// whether they RSVP'd - this is what replaced the old separate "Attendance" checklist panel entirely. Each of
// the 6 combinations gets its own plain-English label and its own token (used as both the <select>'s value and
// its data-rst, for the row's colour) - roster6Key looks a {rsvp, attended} pair back up to find which.
const ROSTER6 = {
  participated: { rsvp: 'yes', attended: true }, noshow: { rsvp: 'yes', attended: false },
  noreply: { rsvp: 'none', attended: false }, 'noreply-att': { rsvp: 'none', attended: true },
  notattending: { rsvp: 'no', attended: false }, 'signedoff-att': { rsvp: 'no', attended: true },
};
const ROSTER6_LABEL = {
  participated: 'Participated', noshow: 'No show', noreply: 'No reply', 'noreply-att': 'No reply but participated',
  notattending: 'Not attending', 'signedoff-att': 'Signed off but participated',
};
function roster6Key(rsvp, attended) {
  return Object.keys(ROSTER6).find((k) => ROSTER6[k].rsvp === rsvp && ROSTER6[k].attended === attended) || (attended ? 'noreply-att' : 'noreply');
}
// Roster rows (eventDetail's per-role columns) group by this status order first, alphabetically within each
// group - same order the 6-state dropdown's own options already use (ROSTER6 above) once attendance is
// tracked, or plain RSVP order before that, so the grouping always matches what the status control itself
// would show, never a separate ordering of its own.
const ROSTER6_ORDER = Object.fromEntries(Object.keys(ROSTER6).map((k, i) => [k, i]));
const RSVP_ORDER = { yes: 0, no: 1, none: 2 };
function rosterSortKey(ev, m, tracked) {
  const rsvp = ev.rsvps[m.id] === 'yes' ? 'yes' : ev.rsvps[m.id] === 'no' ? 'no' : 'none';
  if (!tracked) return RSVP_ORDER[rsvp];
  return ROSTER6_ORDER[roster6Key(rsvp, ev.attended.includes(m.id))];
}
// One roster row: name, subclass and gearscore on the left, and - the whole point of the original rework - a
// status control on the right that replaced the old separate "change someone else's sign-up" dropdown. Before
// attendance is tracked, officers get the plain 3-state RSVP dropdown, saved instantly, same as it always was.
// Once it is tracked, officers instead get the 6-state version above - but NOT saved instantly: changing it
// only updates this one <select> (see CHANGES['roster-stage']), and nothing is actually sent to the server
// until "Save attendance" is clicked, so picking several people's real status doesn't fire a request per click
// and can't be half-applied by a stray background refresh mid-edit. Everybody else (and officers before
// tracking starts) just sees the current status as a plain read-only chip.
function rosterRow(ev, m, admin, tracked) {
  const rsvp = ev.rsvps[m.id] === 'yes' ? 'yes' : ev.rsvps[m.id] === 'no' ? 'no' : 'none';
  const attended = ev.attended.includes(m.id);
  const sub = classOf(m) || m.primaryWeapon;
  let control;
  if (admin && tracked) {
    const val = (UI.eventAttendanceDrafts && UI.eventAttendanceDrafts[ev.id] && UI.eventAttendanceDrafts[ev.id][m.id]) || roster6Key(rsvp, attended);
    control = `<select class="status-pick" data-rst="${val}" data-act="roster-stage" data-ev="${ev.id}" data-m="${m.id}" aria-label="Attendance status for ${esc(m.name)}">
      ${Object.keys(ROSTER6).map((k) => `<option value="${k}" ${val === k ? 'selected' : ''}>${esc(ROSTER6_LABEL[k])}</option>`).join('')}
    </select>`;
  } else if (admin) {
    control = `<select class="status-pick" data-rst="${rsvp}" data-act="rsvp-row" data-ev="${ev.id}" data-m="${m.id}" aria-label="Attendance status for ${esc(m.name)}">
        <option value="yes" ${rsvp === 'yes' ? 'selected' : ''}>Attending</option>
        <option value="no" ${rsvp === 'no' ? 'selected' : ''}>Not attending</option>
        <option value="none" ${rsvp === 'none' ? 'selected' : ''}>No reply</option>
      </select>`;
  } else {
    const label = tracked ? ROSTER6_LABEL[roster6Key(rsvp, attended)] : ROSTER_STATUS[rsvp];
    control = `<span class="status-chip" data-rst="${tracked ? roster6Key(rsvp, attended) : rsvp}">${esc(label)}</span>`;
  }
  return `<div class="mini roster-row"><span><b>${esc(m.name)}</b>${sub ? `<small>${esc(sub)}</small>` : ''}</span>${control}</div>`;
}

// A quick alternative to the full per-role roster editor above, for when all an officer wants is "mark these
// few people as attended/not attended" without picking through the 6-state dropdown (which also carries the
// RSVP answer along with it) for each one. Plain attended/not-attended toggles, one popup, one save - it only
// ever changes ev.attended, never anyone's RSVP, and uses the exact same save path (setAttended via mode:
// 'replace') as the roster editor's own "Save attendance" button, just scoped down to a simpler control.
function attCorrectDialog(ev) {
  const roster = eventRoster(ev).slice().sort((a, b) => a.name.localeCompare(b.name));
  openDialog(`<h2>Correct attendance</h2>
    <div class="muted small" style="margin:-8px 0 12px">Toggle who actually attended "${esc(ev.title || ev.type)}". This only changes who's marked as attended - nobody's sign-up answer is touched.</div>
    <div class="tbl-wrap" style="max-height:60vh;overflow:auto"><table><tbody>
      ${roster.map((m) => `<tr><td>
        <label style="display:flex;gap:10px;align-items:center;color:var(--text);margin:0;padding:6px 0">
          <input type="checkbox" data-att-correct-id="${m.id}" ${ev.attended.includes(m.id) ? 'checked' : ''}>
          <b>${esc(m.name)}</b>${roleChip(m.role)}
        </label>
      </td></tr>`).join('')}
    </tbody></table></div>
    <div class="dlg-actions">
      <button type="button" class="btn" data-act="dlg-close">Cancel</button>
      <button class="btn primary" data-act="att-correct-save" data-id="${ev.id}">Save</button>
    </div>`, true);
}

function eventParticipants(ev) {
  const admin = isOfficer();
  const roster = eventRoster(ev);
  // Someone on an approved leave covering this event's date is left off the Going list entirely (not just
  // dimmed - see memberRow/board() for how the party builder handles the same situation) unless they (or an
  // officer, from the party builder's "..." menu) switched on "attend anyway" for this one event. The full
  // roster (unfiltered) is still what gates "Take attendance by hand"/"Correct manually" below and feeds
  // attCorrectDialog - an officer correcting attendance after the fact can still credit someone who showed up
  // despite being on leave, same as always.
  const visibleRoster = roster.filter((m) => !onLeaveAt(m.owner, Date.parse(ev.start)) || loaOverridden(ev, m.owner));
  const goingN = visibleRoster.filter((m) => ev.rsvps[m.id] === 'yes').length;
  // attendance has actually been recorded - the roster control becomes the 6-state version.
  const tracked = rolled(ev);
  const closesAt = new Date(ev.signupClosesAt), closed = Date.now() >= closesAt;
  const locked = closed && !isOfficer();                                  // officers can still change answers
  const myRows = mine().map((m) => rsvpRow(ev, m, locked)).join('');
  const cap = ev.maxSignups ? ` of ${ev.maxSignups}` : '';
  // closesAt is always at or before the event's own start, so a past event is always a closed one too - see
  // the matching comment in eventSide() for why this no longer blanks the note out for past events.
  const signupNote = closed ? `Sign-ups closed at ${fmtTime(closesAt)}.${isOfficer() ? ' Officers can still change answers.' : ''}` : `Sign-ups close at ${fmtTime(closesAt)} (${until(closesAt)}).`;

return `  <div class="panel">${Object.keys((UI.eventAttendanceDrafts || {})[ev.id] || {}).length ? `<div class="event-attendance-unsaved">Unsaved attendance changes <button class="btn sm" data-act="event-attendance-discard" data-id="${ev.id}">Discard changes</button></div>` : ''}<h3>Going: ${goingN}${cap} <span class="st-pill ${tracked ? 'st-approved' : 'st-open'}" style="margin-left:8px;vertical-align:middle">${tracked ? '✓ Attendance tracked' : 'Not yet tracked'}</span>${admin && tracked && roster.length ? `<button class="btn sm" style="margin-left:8px;vertical-align:middle" data-act="att-correct" data-id="${ev.id}">Correct manually</button>` : ''}</h3>${typeof goingChart === 'function' ? goingChart(ev) : ''}
    ${roster.length ? `<div class="cols">${S.cfg.roles.map((r) => {
      const g = visibleRoster.filter((m) => m.role === r).sort((a, b) => rosterSortKey(ev, a, tracked) - rosterSortKey(ev, b, tracked) || a.name.localeCompare(b.name));
      return `<div class="col" style="--c:${roleColor(r)}"><h3><span>${esc(r)}</span><span>${g.length}</span></h3>
        ${g.map((m) => rosterRow(ev, m, admin, tracked)).join('') || '<div class="muted small">None</div>'}</div>`;
    }).join('')}</div>` : '<div class="muted">Nobody on the roster yet.</div>'}
    ${admin && tracked && roster.length ? `<div style="margin-top:14px"><button class="btn primary sm" data-act="roster-save" data-id="${ev.id}">Save attendance</button>
      <span class="muted small">Change anyone's status above, then save - points (if on) are recalculated too.</span></div>` : ''}
    ${admin && !tracked && roster.length ? `<div style="margin-top:14px"><button class="btn sm" data-act="roster-force-edit" data-id="${ev.id}">Take attendance by hand</button>
      <span class="muted small">Nothing has been recorded for this event yet (no PIN entries, nobody confirmed by voice) - starts it as a real, saved roll call (everyone a no-show for now) so you can mark who actually showed up below.</span></div>` : ''}
    ${admin && ev.attendanceUndoAvailable ? `<div style="margin-top:8px"><button class="btn sm" data-act="attendance-undo" data-id="${ev.id}">↩ Undo all saved attendance</button>
      <span class="muted small">Puts attendance back to how it was before this event was ever tracked, undoing every save made since - not just the last one (last touched by ${esc(ev.attendanceUndoSavedBy)}, ${until(ev.attendanceUndoSavedAt)}). Saving again after this starts a fresh one to undo back to.</span></div>` : ''}
  </div>

`;
}
function eventPartyWorkspace(ev) { return `  ${(() => {
    // Opening the Parties tab shows the shared board directly.
    const partiesOpen = true;
    return `<div class="panel"><div class="ev-title"><h3>Parties</h3>
    <span class="seg">
      ${ev.parties.length ? `<button class="btn sm" data-act="parties-view" data-id="${ev.id}" title="Shows the parties as one readable picture - handy on a phone">View parties</button>` : ''}
      ${isOfficer() ? `
      <button class="btn sm" data-act="parties-build" data-id="${ev.id}">Auto-build from going</button>
      ${S.presets.length ? `<select data-act="preset-load" data-ev="${ev.id}" aria-label="Load a party preset"><option value="">Load preset</option>${S.presets.map((p) => `<option value="${p.id}">${esc(p.name)}</option>`).join('')}</select>` : ''}
      ${S.presets.length ? `<select data-act="preset-forever" data-ev="${ev.id}" aria-label="Use a preset for all upcoming ${esc(ev.type)} events"><option value="">Preset for all ${esc(ev.type)}…</option>${S.presets.map((p) => `<option value="${p.id}">${esc(p.name)}</option>`).join('')}</select>` : ''}
      ${ev.parties.length ? `<button class="btn sm" data-act="preset-from-event" data-id="${ev.id}">Save as preset</button><button class="btn sm discord-btn" data-act="parties-post" data-id="${ev.id}" title="Draws the parties as a picture and posts it in a Discord channel">Post to Discord</button>` : ''}
      <button class="btn sm discord-btn" data-act="merc-ask" data-id="${ev.id}" title="Asks an outside Discord role for help filling this event's roster">Get mercenaries</button>` : ''}</span></div>
    ${isOfficer() && ev.mercRequest ? `<div class="muted small" style="margin-top:6px">${ev.mercRequest.ok ? 'Asked' : '<span style="color:var(--danger)">Asking failed</span>'} for ${ev.mercRequest.overall ? `${ev.mercRequest.overall} player${ev.mercRequest.overall === 1 ? '' : 's'}` : (ev.mercRequest.needs || []).map((n) => `${n.count}× ${esc(n.cls)}`).join(', ')} by ${esc(ev.mercRequest.by)}, ${fmtShort(ev.mercRequest.at)}${ev.mercRequest.ok ? '' : ': ' + esc(ev.mercRequest.error)}.</div>` : ''}
    ${isOfficer() && ev.partyPosts && ev.partyPosts.length ? (() => { const p = ev.partyPosts[ev.partyPosts.length - 1]; return `<div class="muted small" style="margin-top:6px">${p.ok ? 'Posted' : '<span style="color:var(--danger)">Posting failed</span>'} to ${p.channelName ? '#' + esc(p.channelName) : 'Discord'} by ${esc(p.by)}, ${fmtShort(p.at)}${p.ok ? '' : ': ' + esc(p.error)}.</div>`; })() : ''}
    ${(() => { const r = S.presetRules.find((x) => x.type === ev.type), p = r && byId(S.presets, r.presetId); return p ? `<div class="muted small" style="margin-top:6px">Every ${esc(ev.type)} event uses the preset "${esc(p.name)}" (set on the Parties page).</div>` : ''; })()}
    ${partiesOpen ? `${partyBuilderNotePanel()}<div style="margin-top:14px">${ev.parties.length || isOfficer() ? board({ kind: 'event', id: ev.id }, ev.parties, ev) : '<div class="muted">No parties posted yet.</div>'}</div>` : `<div class="muted small" style="margin-top:10px">${ev.parties.length ? `${ev.parties.length} ${ev.parties.length === 1 ? 'party' : 'parties'} hidden - tap "Show parties" above to view or edit them.` : `No parties yet.${isOfficer() ? ' Tap "Show parties" above to add one.' : ''}`}</div>`}
  </div>`;
  })()}
`; }

const EVENT_ART_PRESETS = ['auto','siege','stone','boss','raid','training','insanity'];
function eventArtwork(ev) {
 if (/^event-[a-f0-9]{12}\.(png|jpg|gif|webp)$/.test(ev.imageFile || '')) return '/uploads/' + ev.imageFile;
 let key = EVENT_ART_PRESETS.includes(ev.artworkPreset) && ev.artworkPreset !== 'auto' ? ev.artworkPreset : '';
 const type = String(ev.type || '').toLowerCase();
 if (!key) key = /siege|belager/.test(type) ? 'siege' : /stone/.test(type) ? 'stone' : /archboss|worldboss/.test(type) ? 'boss' : /dungeon|raid|guild bosses/.test(type) ? 'raid' : /training|wargame|practice/.test(type) ? 'training' : 'insanity';
 return '/img/event-' + key + '.png';
}
function eventSignupSummary(ev) {
 const roster=eventRoster(ev), visible=roster.filter(m=>!onLeaveAt(m.owner,Date.parse(ev.start)) || loaOverridden(ev,m.owner));
 const yes=visible.filter(m=>ev.rsvps[m.id]==='yes'), no=visible.filter(m=>ev.rsvps[m.id]==='no');
 const summary=ev.attendanceSummary, past=Date.parse(ev.start)<=Date.now();
 const results=summary?.tracked && past;
 const numbers=results ? [[summary.present,'Present'],[summary.noShow,summary.inProgress?'Not seen yet':'No-show'],[summary.notRecorded,'Not recorded']] : [[yes.length,'Attending'],[no.length,'Not attending'],[visible.length-yes.length-no.length,'No reply']];
 return `<section class="panel event-signup-stats"><h3>${results ? (summary.inProgress?'Attendance so far':'Attendance results') : 'Sign-ups'}</h3>
 ${past && !summary?.tracked ? '<p class="event-results-note">Attendance has not been recorded. These are sign-up responses.</p>' : ''}
 <div class="event-signup-numbers">${numbers.map(([count,label])=>`<div><strong>${count}</strong><span>${label}</span></div>`).join('')}</div>
 <div class="event-role-counts">${S.cfg.roles.map(r=>`<span style="--c:${roleColor(r)}">${esc(r)} <b>${results ? (summary.roles[r] || 0) : yes.filter(m=>m.role===r).length}</b></span>`).join('')}</div>
 ${results ? `<p class="event-results-note">Saved attendance${summary.inProgress?' · Tracking in progress':''}. Not recorded includes players without an attendance credit who did not sign up as attending.</p><div class="event-original-signups"><strong>Sign-up responses</strong><span>${yes.length} attending · ${no.length} not attending · ${visible.length-yes.length-no.length} no reply</span></div>` : ''}
 ${(results?summary.onLeave:roster.length-visible.length) ? `<small class="muted">${results?summary.onLeave:roster.length-visible.length} on approved leave excluded.</small>` : ''}${ev.maxSignups ? `<small class="muted">Sign-up limit: ${ev.maxSignups}</small>` : ''}</section>`;
}
function eventAttendanceOverview(ev) {
 const summary=ev.attendanceSummary;
 return `${pinSide(ev,false)}${isOfficer() ? `<div class="event-tracking-summary" aria-label="Recorded attendance summary">${summary?.tracked ? `<strong>${summary.present} recorded · ${summary.noShow} ${summary.inProgress?'not seen yet':'no-show'} · ${summary.notRecorded} not recorded</strong><span class="muted small">${summary.inProgress?'Tracking in progress — results are provisional.':'Saved attendance, including manual corrections.'}</span>` : '<span class="muted small">Attendance has not been recorded yet.</span>'}<div class="seg"><button class="btn sm" data-act="event-tab" data-tab="participants" data-id="${ev.id}">View attendance</button>${(ev.voiceTracking?.seenCount ?? Object.keys(ev.voiceTracking?.seen || {}).length) ? `<button class="btn sm" data-act="voicetrack-seen" data-id="${ev.id}">Who got tracked</button>` : ''}</div></div>` : ''}`;
}
function eventOwnParty(ev) {
 const own = new Set(mine().map(m=>m.id));
 const parties=(ev.parties || []).filter(p=>p.members.some(id=>own.has(id)));
 return `<section class="panel event-my-party"><h3>My party</h3>${parties.length ? parties.map(p=>`<div class="event-my-party-head"><strong>${esc(p.name)}</strong><span>${p.members.length} / ${S.cfg.partySize}</span></div><div class="event-personal-members">${p.members.map(id=>{
  const m=byId(S.members,id);if(!m)return '';
  const b=effectiveBuild(m,p);
  return `<div class="event-personal-member ${own.has(id)?'is-you':''}" style="--c:${roleColor(b.role)}"><div><strong>${esc(m.name)}</strong>${p.leader===id?CROWN:''}${own.has(id)?'<span class="tag">You</span>':''}</div><div class="event-personal-class"><span class="wicons">${[b.primaryWeapon,b.secondaryWeapon].filter(Boolean).map(weaponIcon).join('')}</span><span>${esc(classFor(b.primaryWeapon,b.secondaryWeapon) || b.role)}${b.specialization?`<small>${esc(b.specialization)}</small>`:''}</span></div>${!m.mercenary && ev.rsvps[id]!=='yes'?'<small class="muted">Not confirmed</small>':''}</div>`;
 }).join('')}</div>`).join('') : '<div class="event-no-party"><strong>No party assigned yet</strong><p>Your assigned group will appear here when the line-up is ready.</p></div>'}<button class="event-shortcut" data-act="event-tab" data-tab="parties" data-id="${ev.id}">View all parties →</button></section>`;
}
function eventOfficerTools(ev) {
 if(!isOfficer())return '';
 const sameDay=S.events.filter(e=>wallKey(Date.parse(e.start))===wallKey(Date.parse(ev.start)) && Date.parse(e.start)>Date.now());
 return `<section class="event-officer-tools" aria-label="Officer tools"><div class="event-officer-heading"><h3>Officer tools</h3><p>Event settings, Discord, Shotcaller and attendance controls.</p></div><div class="event-officer-body"><div class="seg"><button class="btn" data-act="event-edit" data-id="${ev.id}">Edit event</button>${ev.seriesId && S.series.some(s=>s.id===ev.seriesId)?`<button class="btn" data-act="series-edit" data-id="${ev.seriesId}">Edit series</button>`:''}<button class="btn" data-act="event-tab" data-tab="parties" data-id="${ev.id}">Party presets & Discord</button><button class="btn" data-act="event-tab" data-tab="participants" data-id="${ev.id}">Manage attendance</button>
 ${Date.parse(ev.start)>Date.now()?`<button class="btn" data-act="reminder-send" data-id="${ev.id}">Send reminder now</button>${sameDay.length>1?`<button class="btn" data-act="reminder-send-day" data-id="${ev.id}">Remind all today's events (${sameDay.length})</button>`:''}`:''}</div>${automationPanel(ev)}</div></section>`;
}
function eventDetail(ev) {
 const selectedTab=(UI.eventTabs || {})[ev.id] || 'overview';
 const tab=selectedTab==='officer' && !isOfficer() ? 'overview' : selectedTab;
 const closed=Date.now()>=Date.parse(ev.signupClosesAt), locked=closed&&!isOfficer();
 const status=myStatus(ev);
 const tabs=[['overview','Overview'],['participants','Participants'],['parties','Parties'],...(isOfficer()?[['officer','Officer tools']]:[])];
 return `<section class="event-briefing" aria-label="Selected event">
 <header class="event-hero"><img src="${eventArtwork(ev)}" alt="" width="240" height="140"><div class="event-hero-info"><span class="event-type-label">${esc(ev.type)}</span><h2>${esc(ev.title)}</h2><div class="event-hero-date">${fmtDate(ev.start)}</div><div class="event-hero-meta">${ev.mandatory?'<span class="pill-m">Mandatory</span>':''}${ev.seriesId && typeof seriesLine==='function' && seriesLine(ev)?`<span class="type-pill">${esc(seriesLine(ev))}</span>`:''}<span>${closed?'Sign-ups closed':'Sign-ups close'} ${fmtShort(ev.signupClosesAt)}</span>${ev.points && pointsOn()?`<span>${ev.points} points</span>`:''}</div></div><aside class="event-hero-notes"><h3>Event briefing</h3><div>${ev.description?linkify(ev.description):'<span class="muted">No briefing has been added yet.</span>'}</div></aside></header>
 <nav class="event-detail-tabs" aria-label="Selected event sections">${tabs.map(([key,label])=>`<button data-act="event-tab" data-tab="${key}" data-id="${ev.id}" class="${tab===key?'active':''}" ${tab===key?'aria-current="page"':''}>${label}${key==='participants' && Object.keys((UI.eventAttendanceDrafts || {})[ev.id] || {}).length?' <small>Unsaved</small>':''}</button>`).join('')}</nav>
 <div class="event-tab-content">
 ${tab==='overview'?`<div class="event-overview-grid">
  <section class="panel event-signup"><div class="event-panel-title"><h3>Your signup</h3>${status?`<span class="mystatus" data-st="${status}">${esc(STATUS_TEXT[status])}</span>`:''}</div><p class="event-signup-deadline">${closed?'Sign-ups are closed.':'Choose your attendance for this event.'}${closed && isOfficer()?' Officers can still change answers.':''}</p>${mine().map(m=>rsvpRow(ev,m,locked)).join('') || '<p class="muted">You have no active character available to sign up.</p>'}</section>
  <section class="panel event-attendance">${eventAttendanceOverview(ev)}</section>
  ${eventOwnParty(ev)}
  <div class="event-overview-right">${eventSignupSummary(ev)}</div>
 </div><div class="event-overview-shortcuts"><button class="event-shortcut" data-act="event-tab" data-tab="participants" data-id="${ev.id}">View all participants →</button><button class="event-shortcut" data-act="event-tab" data-tab="parties" data-id="${ev.id}">View all parties →</button></div>` : tab==='participants' ? eventParticipants(ev) : tab==='officer' ? eventOfficerTools(ev) : eventPartyWorkspace(ev)}
 </div></section>`;
}
ACTIONS['event-tab']=(el,d)=>{
 if(!['overview','participants','parties','officer'].includes(d.tab) || (d.tab==='officer' && !isOfficer()))return;
 (UI.eventTabs ||= {})[d.id]=d.tab;
 render();
 document.querySelector('.event-detail-tabs [data-tab="'+d.tab+'"]')?.focus({preventScroll:true});
};
ACTIONS['event-attendance-discard']=(el,d)=>{ if(UI.eventAttendanceDrafts)delete UI.eventAttendanceDrafts[d.id];render(); };

// The window on the right of the calendar: the event, my sign-up, and the attendance PIN.
function eventSide(ev) {
  const closesAt = new Date(ev.signupClosesAt), closed = Date.now() >= closesAt;
  const locked = closed && !isOfficer();                                  // officers can still change answers
  const myRows = mine().map((m) => rsvpRow(ev, m, locked)).join('');
  // closesAt is always at or before the event's own start (signupCloseMinutes can't go negative), so a past
  // event is always a closed one too - there's no real "past but still open" state to special-case here. This
  // used to blank the note out entirely once an event was past, which left the RSVP buttons sitting there
  // disabled with no explanation at all - a member has no way to tell "sign-ups closed" apart from "this is
  // broken" unless we actually say so, which is exactly what got reported as a bug.
  const signupNote = closed ? `Sign-ups closed at ${fmtTime(closesAt)}.${isOfficer() ? ' Officers can still change answers.' : ''}` : `Sign-ups close at ${fmtTime(closesAt)} (${until(closesAt)}).`;
  const st = myStatus(ev);
  return `<div class="panel side-card" data-st="${st}">
    <div class="ev-title"><div style="min-width:0"><h2>${esc(ev.title)}</h2>
      <div class="ev-meta">${ev.mandatory ? '<span class="pill-m">Mandatory</span> ' : ''}${ev.seriesId && typeof seriesLine === 'function' && seriesLine(ev) ? `<span class="type-pill">${esc(seriesLine(ev))}</span> ` : ''}${esc(ev.type)}<br>${fmtDate(ev.start)} (${until(ev.start)})${ev.points && pointsOn() ? `<br>${ev.points} points for attending` : ''}</div></div>
      ${isOfficer() ? `<div class="seg"><button class="btn sm" data-act="event-edit" data-id="${ev.id}">Edit</button>${ev.seriesId && S.series.some((x) => x.id === ev.seriesId) ? `<button class="btn sm" data-act="series-edit" data-id="${ev.seriesId}">Edit series</button>` : ''}</div>` : ''}</div>
    ${st ? `<div class="mystatus" data-st="${st}"><i></i>${STATUS_TEXT[st]}</div>` : ''}
    ${ev.description ? `<p class="ev-desc">${esc(ev.description)}</p>` : ''}
    <h3 class="side-h">Your sign-up</h3>
    ${signupNote ? `<div class="muted small" style="margin:-4px 0 8px">${signupNote}</div>` : ''}
    ${myRows || `<div class="muted small">You have no active characters. <a href="#/profile" data-act="goto-add">Add one</a> to sign up.</div>`}
    ${pinSide(ev)}
  </div>`;
}

// Where the attendance PIN stands for this event: not activated yet, open, too late, or not used.
function pinState(ev) {
  const info = ev.pinInfo || { state: 'pending' };
  if (info.state === 'open') return 'open';
  if (info.state === 'closed') return 'late';
  // Know in advance there is no PIN coming (switched off for this event, or skipped for an old one) rather than
  // waiting for the scheduled time to pass before saying so.
  if (ev.pinSkip || info.enabled === false) return 'none';
  const around = new Date(info.scheduledAt).getTime();
  return Date.now() > around + (info.windowMinutes || 15) * 60000 ? 'none' : 'early';
}
function pinSide(ev, showReminders = true) {
  const own = mine();
  // The officer's two reminder buttons live right here, under the attendance box, rather than further down the
  // page (in "PIN and reminders") - this card is the first thing you see on a phone after opening an event, so
  // nudging stragglers no longer needs a scroll past parties and the whole box first. Shared by both the PIN
  // and voice-tracking versions below - neither one changes anything about reminders.
  const upcoming = new Date(ev.start) > new Date();
  const sameDay = upcoming ? S.events.filter((e) => wallKey(new Date(e.start).getTime()) === wallKey(new Date(ev.start).getTime()) && new Date(e.start) > Date.now()) : [];
  const reminderBtns = showReminders && isOfficer() && upcoming ? `<div class="seg" style="margin-top:10px">
      <button class="btn sm" data-act="reminder-send" data-id="${ev.id}">Send reminder now</button>
      ${sameDay.length > 1 ? `<button class="btn sm" data-act="reminder-send-day" data-id="${ev.id}" title="Sends a reminder for every one of today's events that has not started yet">Send reminders for all of today's events (${sameDay.length})</button>` : ''}
    </div>` : '';
  // This guild has fully swapped to voice-tracked attendance (Admin > Attendance) - there is no PIN for a
  // player to type in at all, so showing the PIN box here would just be confusing. Whether THIS event ever
  // voice tracking uses the active guild session at the configured time (see checkAutomaticAttendance,
  // server-shotcaller.js) - from a player's side there is nothing to do either way, so the message stays the
  // same regardless.
  if (ev.effectiveAttendanceMode === 'voice') {
    const rows = own.map((m) => {
      const label = `<span><b>${esc(m.name)}</b> ${roleChip(m.role)}</span>`;
      const status = ev.attended.includes(m.id) ? '<span class="ok-text">Recorded &#10003;</span>' : `<span class="muted small">${ev.attendanceSummary?.tracked && !ev.attendanceSummary.inProgress ? 'Not recorded' : 'Not seen yet'}</span>`;
      return `<div class="pin-row">${label}${status}</div>`;
    }).join('');
    return `<div class="pin-box" data-pin="voice"><h3 class="side-h">Attendance</h3>
      <div class="muted small" style="margin:-2px 0 8px">${ev.attendanceSummary?.tracked && !ev.attendanceSummary.inProgress ? 'Attendance has been recorded for this event. Contact an officer if your saved result needs correcting.' : "Join your party’s Shotcaller voice channel during tracking to have your attendance recorded. No PIN is required."}</div>
      ${own.length ? rows : '<div class="muted small">Add a character to be tracked.</div>'}${reminderBtns}</div>`;
  }
  const info = ev.pinInfo || {}, kind = pinState(ev);
  const badge = { early: ['Not activated yet', 'st-open'], open: ['Open now', 'st-approved'], late: ['Too late', 'st-rejected'], none: ['Not used', ''] }[kind];
  const text = {
    early: `The PIN is not activated yet. It opens around ${fmtTime(info.scheduledAt)} (${until(info.scheduledAt)}) when your party leader gets it, and stays open for ${info.windowMinutes} minutes.`,
    open: `Type the PIN your party leader gives you. It closes at ${fmtTime(info.closesAt)} (${until(info.closesAt)}).`,
    late: `You are too late: the PIN window closed at ${fmtTime(info.closesAt)}. If you were there, ask an officer to mark you.`,
    none: 'No attendance PIN was used for this event. An officer records who came.',
  }[kind];
  const rows = own.map((m) => {
    const label = `<span><b>${esc(m.name)}</b> ${roleChip(m.role)}</span>`;
    if (ev.attended.includes(m.id)) return `<div class="pin-row">${label}<span class="ok-text">Recorded &#10003;</span></div>`;
    if (kind === 'open') return `<form class="pin-row" data-form="pin" data-ev="${ev.id}" data-m="${m.id}">${label}
      <span class="go"><input name="pin" inputmode="numeric" pattern="[0-9]{4}" maxlength="4" placeholder="PIN" autocomplete="off" required aria-label="Attendance PIN for ${esc(m.name)}"><button class="btn primary sm">Confirm</button></span></form>`;
    return `<div class="pin-row">${label}<span class="muted small">${kind === 'late' ? 'too late' : kind === 'early' ? 'not open yet' : ''}</span></div>`;
  }).join('');
  return `<div class="pin-box" data-pin="${kind}"><h3 class="side-h">Attendance PIN <span class="st-pill ${badge[1]}">${badge[0]}</span></h3>
    <div class="muted small" style="margin:-2px 0 8px">${text}</div>${own.length ? rows : '<div class="muted small">Add a character to check in with the PIN.</div>'}${reminderBtns}</div>`;
}

// Shared reminder status and delivery log in the PIN and voice versions of Officer tools.
function remindersBlock(ev) {
  const st = S.settings;
  const hrs = (m) => (m % 60 === 0 ? `${m / 60}h` : `${Math.round(m / 6) / 10}h`);
  return `<div class="small" style="margin-top:12px">
      <div class="ev-title"><span class="muted">Reminders for players who have not answered.</span></div>
      <div class="muted" style="margin-top:2px">${!st.remindersEnabled ? 'Automatic reminders are switched off in Admin' : ev.reminders === false ? 'Automatic reminders are off for this event' : `Automatic: ${st.reminderMinutes.length ? st.reminderMinutes.map(hrs).join(' and ') + ' before the start' : 'none set'}`}.</div>
      ${(ev.reminderLog || []).map((l) => `<div class="muted">Reminder ${l.manual ? `(sent by ${esc(l.by)})` : l.number}: ${l.sent} delivered${l.failed.length ? `, ${l.failed.length} not delivered (${l.failed.map((f) => esc(f.name)).join(', ')})` : ''} at ${fmtTime(l.at)}.</div>`).join('')}</div>`;
}

// Officers: the PIN itself, who got it, and what the reminders did. In voice mode, this becomes the "Voice
// channel tracking and Reminders" panel instead - there is no PIN to show, so it shows the tracking controls.
function automationPanel(ev) {
  if (ev.effectiveAttendanceMode === 'voice') return voiceTrackPanel(ev);
  return `<div class="panel"><div class="ev-title"><h3>PIN and reminders</h3></div>
    ${pinControlsBlock(ev)}
    ${remindersBlock(ev)}
  </div>`;
}

// The PIN code, entry count, and Send/New/Reopen controls - shared between the event page's own "PIN and
// reminders" panel above and the dashboard's Attendance Tracking panel (attPinControls, features.js). Used to
// exist only here, which meant the dashboard panel was a dead end in PIN mode ("the PIN lives on the event's
// own page") instead of actually showing or driving it, the way that panel already lets an officer drive
// voice tracking by hand (attVoiceControls, features.js) - the two panels now render this identically.
function pinControlsBlock(ev) {
  const pin = ev.pin, info = ev.pinInfo;
  const entered = Object.keys(ev.pinEntries || {}).length;
  return `<span class="seg" style="display:inline-flex;margin-bottom:8px">
      <button class="btn sm" data-act="pin-send" data-mode="send" data-id="${ev.id}">${pin ? 'Send the PIN again' : 'Create and send PIN now'}</button>
      ${pin ? `<button class="btn sm" data-act="pin-send" data-mode="new" data-id="${ev.id}">New PIN</button>` : ''}
      ${pin && info.state === 'closed' ? `<button class="btn sm" data-act="pin-send" data-mode="reopen" data-id="${ev.id}" title="Keeps the same code, just gives it a fresh window">Reopen window</button>` : ''}
    </span>
    ${pin ? `<div style="display:flex;gap:24px;align-items:center;flex-wrap:wrap;margin:6px 0 4px"><div class="pin-code" aria-label="PIN">${esc(pin.code)}</div>
        <div class="small muted">Created ${fmtShort(pin.at)} (${esc(pin.by)}).<br>Players can enter it until ${fmtTime(info.closesAt)}. ${info.state === 'open' ? '<span class="ok-text">Open now.</span>' : 'Closed.'}<br>${entered} ${entered === 1 ? 'character has' : 'characters have'} entered it.</div></div>
      <ul class="sent">${(pin.sent || []).map((r) => `<li class="${r.ok ? 'yes' : 'fail'}">${r.ok ? 'Sent to' : 'Not delivered to'} <b>${esc(r.name)}</b> <span class="muted">(${esc(r.why)})</span>${r.ok ? '' : ` - ${esc(r.error)}`}</li>`).join('') || '<li class="muted">Nobody to send it to yet.</li>'}</ul>`
      : ev.pinEnabled
        ? `<div class="muted small">It will be created ${ev.pinOffsetMinutes === 0 ? 'when the event starts' : `${Math.abs(ev.pinOffsetMinutes)} minutes ${ev.pinOffsetMinutes > 0 ? 'after the start' : 'before the start'}`} (around ${fmtTime(info.scheduledAt)}) and sent by Discord to the party leaders and the leadership. Change this on this event, or the guild default in Admin.</div>`
        : `<div class="muted small">The PIN is switched off for this event (see "Attendance PIN" below) - nothing is sent automatically, but you can still create and send one by hand with the button above.</div>`}`;
}

// Shared by the event page's own voice panel (below) and the dashboard's Attendance Tracking card
// (attVoiceControls, features.js) so "running"/"finished" never look or behave differently depending on
// which surface an officer happens to be on. A track is now a short, fixed thing - up to 3 checks, 10 seconds
// apart - so there's no duration/countdown to compute client-side any more; checksDone/checksTotal (from
// ev.voiceTracking, set server-side) are all there is to show progress with.
function voiceTrackStatus(ev) {
  const vt = ev.voiceTracking;
  const running = !!(vt && vt.active);
  const finished = !!(vt && vt.finishedAt);
  return { vt, running, finished, checksDone: (vt && vt.checksDone) || 0, checksTotal: 3 };
}
// Keeps the panel up to date while a track is running, on whichever page currently has it open - the checks
// themselves happen on the server's own clock, so the client needs to actually re-fetch (not just
// re-render) to notice checksDone advancing or the track finishing, rather than waiting on the normal 30s
// background refresh and feeling stuck for most of a track that's over in well under a minute.
let voiceTrackClockTimer = null, voiceTrackClockFor = null, trackingFlight=false;
async function pollEventTracking(id){
 if(document.hidden || trackingFlight || refreshFlight || $('#dlg').open || DRAG)return;
 const epoch=refreshEpoch;trackingFlight=true;
 try{
  const event=await api(`/api/events/${id}/tracking-state`),r=route();
  if(r.page!=='events' || Number(r.id)!==id || refreshFlight || epoch!==refreshEpoch)return;
  const old=byId(S.events,id);if(!old)return;
  const finished=old.voiceTracking?.active && !event.voiceTracking?.active;
  const changed=JSON.stringify([old.voiceTracking,old.attended])!==JSON.stringify([event.voiceTracking,event.attended]);
  Object.assign(old,event);const a=document.activeElement;
  if(changed && !$('#dlg').open && !DRAG && !(a && $('#main').contains(a) && /INPUT|SELECT|TEXTAREA/.test(a.tagName)))render();
  if(finished)await refresh();
 }finally{trackingFlight=false;}
}
AFTER_RENDER.push(() => {
  const r = route();
  const evId = r.page === 'events' && r.id ? Number(r.id) : null;
  const ev = evId ? byId(S.events, evId) : null;
  const running = !!(ev && ev.voiceTracking && ev.voiceTracking.active);
  if (!running) {
    if (voiceTrackClockTimer) { clearInterval(voiceTrackClockTimer); voiceTrackClockTimer = null; voiceTrackClockFor = null; }
    return;
  }
  if (voiceTrackClockFor === evId && voiceTrackClockTimer) return;
  if (voiceTrackClockTimer) clearInterval(voiceTrackClockTimer);
  voiceTrackClockFor = evId;
  voiceTrackClockTimer = setInterval(() => { if(route().page==='events')pollEventTracking(evId).catch(()=>{}); },2000);
});
ACTIONS['voicetrack-finish'] = (el, d) => act(() => api(`/api/events/${d.id}/voice-track/finish`, 'POST', {}), 'Tracking finished');

// Admin-only, voice mode's counterpart to the PIN panel above. Lets an officer see (and, if "automatic
// tracking" is switched off for this event, control by hand) when Shotcaller voice tracking actually starts
// crediting attendance, and pick extra channels to track for this one event besides whatever Shotcaller
// creates for it.
function voiceAutomaticStatus(ev) {
  const vt=ev.voiceTracking, failure=ev.voiceAutoStart?.status==='failed'?ev.voiceAutoStart:null;
  const label=vt?.active?(vt.startSource==='manual'?'Manually started · Tracking active':'Tracking active')
    :vt?.finishedAt && !vt.incomplete?(['deferred','paused'].includes(vt.reconciliation?.state)?'Tracking completed · saving on hold':'Tracking completed'):failure?'Automatic start failed':ev.voiceTrackAuto!==false?'Scheduled':'';
  const at=Date.parse(ev.start)+Number(ev.voiceTrackStartOffsetMinutes ?? S.settings.voiceTrackStartOffsetMinutes ?? 0)*60000;
  return `${label?`<div class="muted small" role="status">${label}${label==='Scheduled'?' · '+esc(new Date(at).toLocaleString('en-GB',{timeZone:S.cfg.defaultTimezone || 'Europe/Berlin'})):''}</div>`:''}
    ${failure?`<div class="att-sect att-warn" role="alert"><strong>Automatic tracking unavailable</strong><p>${esc(failure.reason)}</p><span class="muted small">${esc(new Date(failure.failedAt).toLocaleString('en-GB',{timeZone:S.cfg.defaultTimezone || 'Europe/Berlin'}))}</span></div>`:''}`;
}
// UI concept 16 (Decision 20, with Decisions 04/05): post-track reconciliation status inside the existing panel.
// Snapshots, final reconciliation (committed / pending verification / on hold), the one automatic restart and a
// terminal lockout. Status only; the server decides everything (server-shotcaller.js commitAttendance/finalizeTrack).
function voiceReconciliationStatus(ev) {
  const vt = ev.voiceTracking; if (!vt) return '';
  const track = vt.track || {}, rec = vt.reconciliation || null, ex = (rec && rec.excluded) || {};
  const state = rec ? rec.state : (vt.active ? 'running' : null);
  const recLabel = { committed: ['st-approved', 'Saved'], deferred: ['st-open', 'Pending verification'], paused: ['st-open', 'On hold (Safe Mode)'], expired: ['st-rejected', 'Expired - resolve manually'], running: ['st-given', 'Collecting'] }[state];
  const pending = !!track.restartPending && !track.lockout;
  const rows = [
    `<span class="st-pill st-given" title="Complete snapshots of this attempt">Snapshots ${Math.min(3, vt.checksDone || 0)} / 3</span>`,
    recLabel ? `<span class="st-pill ${recLabel[0]}" title="Final membership and privacy reconciliation">Reconciliation: ${recLabel[1]}</span>` : '',
    track.restarts ? `<span class="st-pill ${pending ? 'st-open' : 'st-given'}">${pending ? 'Restarting once from the beginning' : 'Automatic restart used (1 / 1)'}</span>` : '',
  ].filter(Boolean).join(' ');
  const notes = [];
  if (state === 'deferred') notes.push('Membership could not be verified yet. Nothing is saved and nobody is marked absent until it is; this retries automatically.');
  if (state === 'paused') notes.push('Attendance saving is paused while GuildHub is in Safe Mode. Voice tracking itself is unaffected.');
  if (rec && state === 'committed' && (ex.privacy || ex.mercenary)) notes.push(`${ex.privacy ? `${ex.privacy} not eligible (departed, kicked, banned or erased)` : ''}${ex.privacy && ex.mercenary ? ' · ' : ''}${ex.mercenary ? `${ex.mercenary} mercenar${ex.mercenary === 1 ? 'y' : 'ies'} tracked without attendance credit` : ''}.`);
  if (vt.unrecognizedCount) notes.push(`${vt.unrecognizedCount} unrecognized ${vt.unrecognizedCount === 1 ? 'person' : 'people'} in voice: not stored, no profile created.`);
  return `<div class="att-sect" role="status" aria-label="Attendance reconciliation" style="margin:10px 0"><div style="display:flex;flex-wrap:wrap;gap:6px;margin:0 0 6px">${rows}</div>
    ${notes.map((n) => `<div class="muted small">${esc(n)}</div>`).join('')}
    ${track.lockout ? `<div class="att-warn" role="alert" style="margin-top:8px"><strong>Tracking locked after two failures</strong><p>Automatic tracking is off for this event and collected attendance stays provisional. Resolve it manually: Start tracking now, Track again, or correct the roster.${track.notice && track.notice.state === 'sent' ? ' Administrators were notified.' : ''}</p></div>` : ''}
  </div>`;
}
function voiceTrackPanel(ev) {
  const auto = ev.voiceTrackAuto !== false;
  const { running, finished, checksDone, checksTotal } = voiceTrackStatus(ev);
  const tracked = !!ev.attendanceTracked;
  const seen = {length:ev.voiceTracking?.seenCount ?? Object.keys(ev.voiceTracking?.seen || {}).length};
  return `<div class="panel"><div class="ev-title"><h3>Voice channel tracking and Reminders</h3>
      <span class="seg">
        ${seen.length ? `<button class="btn sm" data-act="voicetrack-seen" data-id="${ev.id}">Who got tracked (${seen.length})</button>` : ''}
        ${ev.voiceTracking ? `<button class="btn sm" data-act="voicetrack-restart" data-id="${ev.id}" title="Resets this event's attendance all the way back to never-tracked, including any hand correction, and starts a fresh track">Track again</button>` : ''}
      </span></div>
    <div style="margin:0 0 10px"><span class="st-pill ${tracked ? 'st-approved' : 'st-open'}">${tracked ? '✓ Attendance tracked' : 'Not yet tracked'}</span></div>
    <label style="display:flex;gap:8px;align-items:center;color:var(--text);margin:0 0 6px">
      <input type="checkbox" data-act="voicetrack-auto" data-id="${ev.id}" ${auto ? 'checked' : ''}> Automatic tracking
    </label>
    <div class="muted small" style="margin:-2px 0 10px">${auto
      ? 'Automatic attendance tracking starts at the configured time when an active Shotcaller session and the required voice channels are available. The Shotcaller session does not need to be linked to this event.'
      : running ? 'Tracking is already running for this event.' : 'Automatic tracking is off for this event - Shotcaller can still be started as usual, but attendance is only tracked once you start it by hand below.'}</div>
    ${voiceAutomaticStatus(ev)}
    ${!running ? `<button class="btn sm" data-act="voicetrack-start" data-id="${ev.id}">Start tracking now</button>` : ''}
    ${running ? `<div class="muted small" style="margin:0 0 10px">${ev.voiceTracking?.gateAt>Date.now()?'Waiting for the configured tracking start time.':'Running - quick check '+(checksDone+1)+' of '+checksTotal+'.'} Anyone seen in any of these checks counts as attended.
        <button class="btn sm" data-act="voicetrack-finish" data-id="${ev.id}" style="margin-left:6px">Finish tracking now</button></div>` : ''}
    ${ev.voiceTracking?.lastError && running?`<div class="muted small" role="status">${esc(ev.voiceTracking.lastError)}</div>`:''}
    ${ev.voiceTracking?.incomplete?'<div class="muted small" role="status">Tracking incomplete. Collected sightings were preserved; missing players have not been finalized as no-shows. Review attendance or use Track again.</div>':''}
    ${voiceReconciliationStatus(ev)}
    ${finished && !running && !ev.voiceTracking?.incomplete && !['deferred','paused','expired'].includes(ev.voiceTracking?.reconciliation?.state) ? `<div class="muted small" style="margin:0 0 10px">✓ Finished tracking. Move on to the next event's own page and start tracking there whenever you're ready - this bot session never needs to be restarted for it.</div>` : ''}
    <div class="field" style="margin-top:14px"><label>Other channels tracked for this event (besides whatever Shotcaller creates)</label>
      <form data-form="voicetrack-extra" data-id="${ev.id}">
        ${typeof voiceExtraChannelsField === 'function' ? voiceExtraChannelsField(ev.voiceTrackExtraChannelIds || []) : ''}
        <button class="btn sm" style="margin-top:8px">Save channels</button>
      </form>
    </div>
    ${remindersBlock(ev)}
  </div>`;
}
// The "Who got tracked" popup: every player seen in any of this event's tracked voice channels this session,
// credited or not, muted/deafened state included - not just the ones the ignoreMuted/ignoreDeafened settings
// would actually credit. Miss-reason is worked out here at read time, not stored, from the same final "seen"
// entry the server keeps (server-shotcaller.js's runCheck): not recognized as any active/mercenary character
// for this event, or muted/deafened and excluded by the guild's own tracking settings. Being seen in any one
// of the track's (at most 3) checks is now enough to be credited, so there's no "seen too briefly" case left
// once someone is both recognized and not excluded - the fallback below only guards an edge case that
// shouldn't actually happen.
function voiceSeenReason(entry) {
  if (entry.mercenary) return 'Mercenary - tracked, but mercenaries receive no attendance credit.';
  if (entry.credited) return '';
  if (!entry.memberId) return 'Connected, but not recognized as one of this event\'s characters.';
  if (entry.muted && S.settings.voiceAttendanceIgnoreMuted) return 'Muted - excluded by your tracking settings.';
  if (entry.deafened && S.settings.voiceAttendanceIgnoreDeafened) return 'Deafened - excluded by your tracking settings.';
  return 'Connected, but not credited this track.';
}
// Short, inline form of the same reason, for the per-channel breakdown below ("Not Credited - deafened")
// rather than the full sentence the table view uses.
function voiceSeenShortReason(entry) {
  if (entry.mercenary) return 'mercenary';
  if (entry.credited) return '';
  if (!entry.memberId) return 'unrecognized';
  if (entry.muted && S.settings.voiceAttendanceIgnoreMuted) return 'muted';
  if (entry.deafened && S.settings.voiceAttendanceIgnoreDeafened) return 'deafened';
  return 'not credited';
}
const muteDeafLabel = (muted, deafened) => [muted ? 'Muted' : '', deafened ? 'Deafened' : ''].filter(Boolean).join(', ') || 'Not muted or deafened';
// Groups the same "seen" entries the table above lists by the voice channel they were actually last seen in
// (entry.channelId/channelLabel, set alongside every other field on each sighting - server-shotcaller.js's
// runCheck) - this is what makes it possible to tell "channel 7 never got checked" apart from "channel 7 was
// checked and really was empty", which the flat list above can't show on its own. ev.voiceTracking.channels
// is the full, ordered list of every channel the bot actually reported this track (built fresh each check),
// so a channel with nobody in it still gets its own "empty" row here instead of just not appearing.
function voiceSeenByChannel(ev, seen) {
  const channels = (ev.voiceTracking && ev.voiceTracking.channels) || [];
  const byChannel = new Map(channels.map((c) => [c.channelId, []]));
  // A sighting whose channel isn't in this run's channel list (older stored data) keeps the label it was saved
  // with - grouped by its own channel ID, never re-labelled from a current channel name (VA-03).
  const stray = new Map();
  for (const s of seen) {
    if (s.channelId && byChannel.has(s.channelId)) byChannel.get(s.channelId).push(s);
    else { const key = s.channelId || ''; if (!stray.has(key)) stray.set(key, { label: s.channelLabel || 'Other', entries: [] }); stray.get(key).entries.push(s); }
  }
  const groups = channels.map((c) => ({ label: c.label, entries: byChannel.get(c.channelId) }));
  for (const g of stray.values()) groups.push(g);
  return groups;
}
function voiceSeenEntryLabel(s) {
  const name = esc(s.memberName || `(unrecognized: ${s.ownerId})`);
  const when = s.lastSeenAt ? ` <span class="muted small">last seen ${esc(fmtTime(s.lastSeenAt))}</span>` : '';
  return (s.credited ? `${name} (Credited)` : `${name} (Not Credited - ${esc(voiceSeenShortReason(s))})`) + when;
}
function voiceSeenDialog(ev) {
  const seen = Object.entries((ev.voiceTracking && ev.voiceTracking.seen) || {})
    .map(([ownerId, entry]) => ({ ownerId, ...entry }))
    .sort((a, b) => (b.credited - a.credited) || String(a.memberName || a.ownerId).localeCompare(String(b.memberName || b.ownerId)));
  const groups = voiceSeenByChannel(ev, seen);
  openDialog(`<h2>Who got tracked</h2>
    <div class="muted small" style="margin:-8px 0 12px">Everyone seen in this event's tracked voice channels, credited or not. Muted/deafened state is captured at the moment someone is credited, not live - except for anyone not yet credited, which is their most recent sighting.</div>
    ${groups.length ? `<div class="muted small" style="margin:0 0 10px"><b>Last seen, by channel</b> · each person is listed under the channel of their most recent sighting during the checks; this is not a live roster.</div>
    <div style="margin:0 0 16px">${groups.map((g) => `<div style="margin:0 0 6px">
        <b>${esc(g.label)}:</b> ${g.entries.length ? g.entries.map(voiceSeenEntryLabel).join(' , ') : '<span class="muted">empty</span>'}
      </div>`).join('')}</div>` : ''}
    ${seen.length ? `<div class="tbl-wrap"><table><thead><tr><th>Who</th><th>State</th><th>Result</th></tr></thead><tbody>${seen.map((s) => `<tr>
        <td><b>${esc(s.memberName || `(unrecognized: ${s.ownerId})`)}</b></td>
        <td class="muted small">${s.credited ? muteDeafLabel(s.mutedAtCredit, s.deafenedAtCredit) : muteDeafLabel(s.muted, s.deafened)}</td>
        <td>${s.credited ? '<span class="st-pill st-approved">✓ Credited</span>' : `<span class="st-pill st-open">Not credited</span><div class="muted small">${esc(voiceSeenReason(s))}</div>`}</td>
      </tr>`).join('')}</tbody></table></div>` : '<div class="muted">Nobody has been seen in this event\'s tracked channels yet.</div>'}
    <div class="dlg-actions"><button class="btn" data-act="dlg-close">Close</button></div>`, true);
}
// Sends a full, current snapshot of every field the event PUT route understands, with `patch` merged over it -
// pickEvent() (server.js) has no "leave the rest of the event alone" mode of its own, it always rebuilds the
// whole event from whatever the request body says, so a partial update (like just this one toggle) has to
// supply every other field's current value itself or risk silently resetting them to their type defaults.
function patchEvent(ev, patch) {
  return api(`/api/events/${ev.id}`, 'PUT', {
    title: ev.title, type: ev.type, start: ev.start, description: ev.description, points: ev.points,
    mandatory: ev.mandatory, pinEnabled: ev.pinEnabled, maxSignups: ev.maxSignups,
    signupCloseMinutes: ev.signupCloseMinutes, pinWindowMinutes: ev.pinWindowMinutes, reminders: ev.reminders,
    shotcallerAutoStart: ev.shotcallerAutoStart, attendanceModeOverride: ev.attendanceModeOverride,
    voiceTrackAuto: ev.voiceTrackAuto, voiceTrackExtraChannelIds: ev.voiceTrackExtraChannelIds,
    pinOffsetMinutes: ev.pinOffsetMinutes, voiceTrackStartOffsetMinutes: ev.voiceTrackStartOffsetMinutes,
    ...patch,
  });
}

function rsvpRow(ev, m, locked) {
  const s = ev.rsvps[m.id] || 'none';
  const b = (val, label) => `<button class="btn sm ${s === val ? 'on' : ''}" ${locked ? 'disabled' : ''} data-act="rsvp" data-ev="${ev.id}" data-m="${m.id}" data-s="${s === val ? 'none' : val}">${label}</button>`;
  // On an approved leave covering this event: hidden from the Going list and shown dimmed everywhere in the
  // party builder (see memberRow/eventDetail) unless this switch is on - the member's own way to say "I'm
  // coming to this one anyway" without cancelling the leave itself. An officer has the same switch from the
  // party builder's "..." menu, for a player who is not around to flip it themselves.
  const onLeave = !m.mercenary && onLeaveAt(m.owner, Date.parse(ev.start));
  const overridden = onLeave && loaOverridden(ev, m.owner);
  const loaNote = onLeave ? `<div class="muted small loa-note">${overridden
    ? "You're on an approved leave for this event, but marked as attending anyway."
    : "You're on an approved leave covering this event - you won't show as Going unless you attend anyway."}
    <button class="btn sm loa-toggle" data-act="loa-override" data-ev="${ev.id}" data-owner="${esc(m.owner)}" data-ov="${overridden ? '' : '1'}">${overridden ? 'Undo, I\'m on leave' : 'Attend anyway'}</button></div>` : '';
  return `<div class="rsvp-row"><span><b>${esc(m.name)}</b> ${roleChip(m.role)}${s === 'none' ? ' <span class="muted small">no answer yet</span>' : ''}</span><span class="seg">${b('yes', 'Attend')}${b('no', 'Not attend')}</span></div>${loaNote}`;
}

const CROWN = '<svg class="crown" viewBox="0 0 24 24" width="15" height="15" role="img" aria-label="Party leader"><path fill="currentColor" d="M3 8l4.5 4L12 5l4.5 7L21 8l-2 11H5L3 8z"/></svg>';

function memberMenu(m, at, o) {
  const inParty = o.from === 'party';
  const cur = inParty ? effectiveBuild(m, o.parties[o.i]).key : 'main';
  const choices = [{ key: 'main', label: `Main: ${classOf(m) || 'no class'} (${m.role})` }, ...(m.builds || []).map((b) => ({ key: String(b.id), label: `${b.name}: ${classFor(b.primaryWeapon, b.secondaryWeapon) || 'no class'} (${b.role}, ${b.mode})` }))];
  const targets = (o.parties || []).map((q, j) => (inParty && j === o.i ? '' : `<button data-act="m-move" ${at} data-m="${m.id}" data-to="${j}">${esc(q.name)}</button>`)).join('');
  // An officer's own way to flip the leave-of-absence override (see memberRow/rsvpRow) for a player who is
  // not around to do it themselves - same switch, same route, just reachable from here too.
  const onLeave = o.ev && !m.mercenary && onLeaveAt(m.owner, Date.parse(o.ev.start));
  const overridden = onLeave && loaOverridden(o.ev, m.owner);
  return `<details class="menu"><summary aria-label="Options for ${esc(m.name)}">&hellip;</summary><div class="menu-list">
    ${inParty ? `<button data-act="m-leader" ${at} data-m="${m.id}">${o.leader === m.id ? 'Remove as party leader' : 'Make party leader'}</button>` : ''}
    ${inParty && choices.length > 1 ? `<div class="menu-sep">Class / build in this party</div><div class="menu-scroll">${choices.map((c) => `<button data-act="m-build" ${at} data-m="${m.id}" data-b="${c.key}">${cur === c.key ? '&#10003; ' : ''}${esc(c.label)}</button>`).join('')}</div>` : ''}
    ${targets ? `<div class="menu-sep">${inParty ? 'Move to' : 'Add to'}</div><div class="menu-scroll">${targets}</div>` : ''}
    ${onLeave ? `<button data-act="loa-override" data-ev="${o.ev.id}" data-owner="${esc(m.owner)}" data-ov="${overridden ? '' : '1'}">${overridden ? 'Remove leave override' : 'Mark attending despite leave'}</button>` : ''}
    ${inParty ? `<button class="danger" data-act="m-remove" ${at} data-m="${m.id}">Remove from party</button>` : ''}
  </div></details>`;
}

// Compact member row: name, weapon icons and class share the first line.
// Specialization gets the full second line and scrolls only if it still overflows.
function memberRow(m, at, o) {
  const off = isOfficer();
  const eff = effectiveBuild(m, o.from === 'party' ? (o.parties || [])[o.i] : null);     // the class this player plays in this party
  const cls = classFor(eff.primaryWeapon, eff.secondaryWeapon);
  const wpns = [eff.primaryWeapon, eff.secondaryWeapon].filter(Boolean);
  const icons = wpns.length ? `<span class="wicons">${wpns.map(weaponIcon).join('')}</span>` : '';
  // Already-safe HTML either way (weapon names, the class and the specialization are all escaped here), so the
  // render below must not escape this a second time - that would show the icon markup as literal text.
  const meta = `${icons}${cls ? `<span class="cls">${esc(cls)}</span>` : wpns.map((n) => esc(n)).join(' / ')}`;
  const spec = eff.specialization ? `<button type="button" class="mspec spec specialization-scroll" draggable="false" title="${esc(eff.specialization)}" aria-label="Specialization: ${esc(eff.specialization)}. Tap to start or stop scrolling." aria-pressed="false"><span class="specialization-text">${esc(eff.specialization)}</span></button>` : '';
  const tag = o.ev && o.from === 'pool' ? (o.ev.rsvps[m.id] === 'yes' ? 'going' : '') : '';
  // Someone on an approved leave of absence covering this event (and not overridden - see loaOverridden) is
  // dimmed everywhere they show up here, with their own "LoA" badge, instead of the plain "not confirmed"
  // treatment - distinct from, and taking priority over, a declined or never-answered RSVP (o.dim, set by
  // partyCard for its "Not confirmed for this event" sub-list), so an officer can tell at a glance which of
  // the three reasons applies without opening anyone's profile. Computed here, once, so every place a member
  // row is shown (the pool, a party, that sub-list) reads it the same way.
  const onLeave = o.ev && !m.mercenary && onLeaveAt(m.owner, Date.parse(o.ev.start));
  const overridden = onLeave && loaOverridden(o.ev, m.owner);
  const loa = onLeave && !overridden;
  const rsvp = o.ev ? (o.ev.rsvps[m.id] === 'yes' ? 'yes' : o.ev.rsvps[m.id] === 'no' ? 'no' : 'none') : 'none';
  const dimKind = loa ? 'loa' : o.dim ? (rsvp === 'no' ? 'declined' : 'noreply') : null;
  const dimTitle = { loa: 'on an approved leave covering this event', declined: 'said not attending', noreply: 'has not answered yet' }[dimKind] || '';
  const attendanceBadge = dimKind ? `<span class="member-attendance-badge attendance-${dimKind}">${{declined:'Not attending',noreply:'No reply',loa:'On leave'}[dimKind]}</span>` : '';
  const canToggleLoa = onLeave && (off || m.owner === S.user.key);
  return `<div class="mrow ${dimKind ? `dim dim-${dimKind}` : ''}" ${off ? 'draggable="true" data-drag="member"' : ''} data-m="${m.id}" data-from="${o.from}" style="--c:${roleColor(eff.role)}" title="${esc(m.name)}: ${esc([eff.primaryWeapon, eff.secondaryWeapon].filter(Boolean).join(' / '))}${eff.gearScore ? ', GS ' + eff.gearScore : ''}${dimTitle ? ' (' + dimTitle + ')' : ''}">
    ${off ? '<span class="grip" aria-hidden="true"></span>' : ''}
    <div class="mtxt"><div class="midentity"><div class="mname"><span class="member-name-text">${esc(m.name)}</span>${!m.active && !m.mercenary ? '<span class="tag inactive-member" title="Inactive member retained in this line-up; not available in the active roster">Inactive</span>' : ''}${o.from === 'party' && o.leader === m.id ? CROWN : ''}${m.mercenary ? '<span class="tag merc" title="Not a guild member - helping for this event only">Merc</span>' : ''}${eff.isBuild ? `<span class="tag build">${esc(eff.label)}</span>` : ''}${tag ? `<span class="tag">${tag}</span>` : ''}</div><div class="mmeta" title="${esc(cls || wpns.join(' / '))}">${meta || '&nbsp;'}</div></div>${spec}${attendanceBadge}
    ${canToggleLoa ? `<div class="loa-inline"><button class="btn sm loa-toggle" data-act="loa-override" data-ev="${o.ev.id}" data-owner="${esc(m.owner)}" data-ov="${overridden ? '' : '1'}">${overridden ? 'Remove override' : 'Attend anyway'}</button></div>` : ''}</div>
    ${off ? memberMenu(m, at, o) : ''}</div>`;
}

// A party counts as a placeholder (not a real line-up yet) automatically only once it has ZERO members,
// unless an officer has explicitly overridden that (party menu > "Mark/Unmark as placeholder") - which can go
// either way, including forcing an empty party to still count as a real one. (An older "3 or fewer members"
// version of this rule silently skipped small-but-real parties from Shotcaller voice tracking entirely - fixed,
// since a party with even one real person in it is never a placeholder on its own.) Mirrors server.js's
// partyIsPlaceholder() (keep both in sync; each is commented to point at the other). Used by the "post to
// Discord + start Shotcaller" leader check and by Shotcaller itself to skip placeholder parties entirely (no
// voice channel, not counted toward its 12-party cap). members.length is the raw assigned count, not
// confirmed/attending, matching how both of those checks read parties.
function partyIsPlaceholder(p) { return p.placeholderOverride ? p.placeholder : p.members.length === 0; }
// clearOn (the "Clear" switch on the board - see board() below): when on, this card shows only confirmed,
// attending members and drops the dimmed "Not confirmed" sub-list entirely - and if that leaves nobody to
// show, the whole party card is skipped (see board(), which filters out whatever this returns falsy for),
// so a screen full of placeholder parties and unconfirmed sign-ups collapses down to just who is actually in.
function partyCard(ctx, parties, p, i, ev, clearOn) {
  const off = isOfficer();
  const at = `data-kind="${ctx.kind}" data-owner="${ctx.id}" data-i="${i}"`;
  const ms = p.members.map((id) => byId(S.members, id)).filter(Boolean);
  const size = S.cfg.partySize;
  const ph = partyIsPlaceholder(p);
  const coverage=ev?.shotcallerCoverage;
  const assigned=coverage?.parties?.find(entry=>entry.key===p.voiceKey);
  const unserved=coverage && !ph && (!assigned || assigned.status!=='managed');
  // A preset carries whoever was in the line-up when it was saved, not whoever actually said Going for THIS
  // event - so once loaded into an event, anyone in the party who has not confirmed attending (and is not a
  // mercenary, who was placed here deliberately rather than loaded from a saved line-up) is shown separately,
  // dimmed, at the bottom of their own party - still visibly part of the plan, but clearly not confirmed.
  // Someone on an approved leave of absence covering the event's date gets the same treatment, even if they
  // did say Going - a party they were already dragged into (before the leave was approved, say) should not go
  // on quietly looking full once they are actually away, unless they (or an officer) overrode it (loaOverridden).
  const loa = (m) => !m.mercenary && onLeaveAt(m.owner, Date.parse(ev && ev.start)) && !loaOverridden(ev, m.owner);
  const attending = ev ? ms.filter((m) => m.mercenary || (ev.rsvps[m.id] === 'yes' && !loa(m))) : ms;
  if (clearOn && !attending.length) return '';
  const notAttending = (clearOn || !ev) ? [] : ms.filter((m) => !m.mercenary && (ev.rsvps[m.id] !== 'yes' || loa(m)));
  return `<div class="party ${attending.length === size ? 'party-full' : ''}" data-party="${i}">
    <div class="phead">
      ${off ? `<span class="grip" draggable="true" data-drag="party" data-i="${i}" title="Drag to reorder parties" aria-hidden="true"></span>` : ''}
      ${off ? `<input class="party-name" ${at} data-act="party-rename" value="${esc(p.name)}" maxlength="40" aria-label="Party name">` : `<span class="party-title">${esc(p.name)}</span>`}
      <span class="muted small ${attending.length > size ? 'over-cap' : ''}">${attending.length}/${size}</span>
      ${ph ? `<span class="muted small" title="${p.placeholderOverride ? 'Marked as placeholder' : 'Treated as a placeholder automatically (no assigned members)'}">Placeholder</span>` : ''}
      ${off ? `<details class="menu"><summary aria-label="Options for ${esc(p.name)}">&hellip;</summary><div class="menu-list">
        <button data-act="p-left" ${at}>Move party left</button><button data-act="p-right" ${at}>Move party right</button>
        <button data-act="party-placeholder-toggle" ${at}>${ph ? 'Unmark as placeholder' : 'Mark as placeholder'}</button>
        <button data-act="p-clear" ${at}>Remove all members</button><button class="danger" data-act="party-del" ${at}>Delete party</button></div></details>` : ''}
    </div>
    ${unserved?'<div class="party-voice-warning" role="status">No Shotcaller channel <span class="small">· not covered by the last session setup</span></div>':''}
    <div class="party-composition">${S.cfg.roles.map(r => `<span style="--c:${roleColor(r)}">${attending.filter(m => effectiveBuild(m, p).role === r).length} ${esc(r)}</span>`).join('')} ${attending.length === size ? '<span class="full-label">Full</span>' : ''}</div>
    <div class="pdrop" ${off ? 'data-drop="party"' : ''} data-i="${i}">
      ${attending.map((m) => memberRow(m, at, { from: 'party', i, leader: p.leader, parties, ev })).join('')}
      ${Array.from({ length: Math.max(0, size - attending.length) }, () => `<div class="party-slot"><span>＋</span><span>Open slot</span></div>`).join('')}
      ${notAttending.length ? `<div class="pnotattending" role="group" aria-label="Not confirmed for this event"><div class="not-confirmed-heading">Not confirmed <span>· ${notAttending.length}</span></div>
        ${notAttending.map((m) => memberRow(m, at, { from: 'party', i, leader: p.leader, parties, ev, dim: true })).join('')}</div>` : ''}
    </div></div>`;
}

// Officers get role lists on the left (drag from there, or back to it to unassign) and the party grid on the right.
// One shared scratchpad for whoever is building parties - the same note on the Presets page and on every
// event's board, synced through the normal state refresh since it is just one more field in /api/state.
// Officer-only: the server never even sends its content to anyone else, not just hides it here.
function partyBuilderNotePanel() {
  if (!isOfficer()) return '';
  return `<details class="panel fold" style="margin-bottom:16px" data-fold="party-note" ${(UI.fold && UI.fold['party-note']) ? 'open' : ''}>
    <summary>Notes for whoever is building parties <span class="muted small">(officers only, shared everywhere parties are built)</span></summary>
    <textarea data-act="party-note-save" rows="3" maxlength="2000" placeholder="Anything worth remembering while building parties - who's away, who needs a specific role, reminders for next time...">${esc(S.partyBuilderNote || '')}</textarea>
  </details>`;
}
function board(ctx, parties, ev) {
  const off = isOfficer();
  const used = new Set(parties.flatMap((p) => p.members));
  const total = parties.reduce((a, p) => a + p.members.filter((id) => byId(S.members, id)).length, 0);
  // "Clear" (per-board, so a preset and an event each remember their own) - hides every dimmed row (not
  // confirmed, declined, on leave) and every party that has nobody left to show once those are hidden, for a
  // clean look at who is actually confirmed and in. Off by default; purely a display switch, not saved to the
  // server, same as the other view-only UI bits (UI.fold and friends).
  const clearKey = `clear_${ctx.kind}_${ctx.id}`;
  const clearOn = !!ev && !!UI[clearKey];
  // Mercenaries are not "active" (that is what keeps them off every other page - the member list, loot,
  // attendance, all of it already filter on active) but they still need to appear here, in the one place they
  // are relevant: the pool for the specific event they signed up to help with.
  const mercs = ev ? S.members.filter((m) => m.mercenary && m.mercFor === ev.id) : [];
  // The pool only ever shows people who actually said Going (plus mercenaries, who join a different way) - not
  // everyone active. An officer can still place someone who never answered; that just means setting their RSVP
  // to Going first (on the Attendance or Events page), rather than dragging them in from here regardless of
  // their answer. Presets have no event at all, so there is no RSVP to filter by - every active member stays
  // available there, same as always.
  //
  // Someone on an approved leave of absence covering this event's date still shows up here (even though they
  // said Going) rather than being excluded outright - memberRow dims them and marks them "LoA" automatically,
  // same as it does once they're placed in a party, so an officer can still drag them in if they decide to
  // (loaOverridden lets the person, or an officer, say "attending anyway" and drop the dimming entirely).
  const active = (ev ? S.members.filter((m) => m.active && ev.rsvps[m.id] === 'yes') : S.members.filter((m) => m.active)).concat(mercs);
  const pools = S.cfg.roles.map((r) => {
    const all = active.filter((m) => m.role === r);
    let free = all.filter((m) => !used.has(m.id)).sort((a, b) => a.name.localeCompare(b.name));
    if (clearOn) free = free.filter((m) => m.mercenary || !onLeaveAt(m.owner, Date.parse(ev && ev.start)) || loaOverridden(ev, m.owner));
    return `<details data-fold="pool-${ctx.kind}-${ctx.id}-${esc(r)}" ${!UI.fold || UI.fold['pool-' + ctx.kind + '-' + ctx.id + '-' + r] !== false ? 'open' : ''} class="pool ${free.length ? '' : 'pool-empty'}" style="--c:${roleColor(r)};--pool-rows:${Math.min(free.length, 3)}"><summary class="pool-head"><span>${esc(r)}</span><span>${free.length} available</span></summary>
      <div class="pool-list">${free.map((m) => memberRow(m, `data-kind="${ctx.kind}" data-owner="${ctx.id}"`, { from: 'pool', parties, ev })).join('') || '<div class="pempty">Everyone is placed</div>'}</div></details>`;
  }).join('');
  const cards = parties.map((p, i) => partyCard(ctx, parties, p, i, ev, clearOn)).filter(Boolean).join('');
  return `<div class="board ${off ? '' : 'ro'}" data-kind="${ctx.kind}" data-owner="${ctx.id}">
    ${off ? `<details class="pool-sidebar" data-fold="pool-sidebar-${ctx.kind}-${ctx.id}" ${UI.fold && Object.prototype.hasOwnProperty.call(UI.fold, 'pool-sidebar-' + ctx.kind + '-' + ctx.id) ? (UI.fold['pool-sidebar-' + ctx.kind + '-' + ctx.id] ? 'open' : '') : (!isMobileViewport() ? 'open' : '')}><summary>Available members</summary><aside class="pools" data-drop="pool"><div class="pool-caption"><small>Drag here to unassign</small></div><input type="search" class="pool-search" aria-label="Search available members" placeholder="Search members…" value="${esc(UI['poolSearch_' + ctx.kind + '_' + ctx.id] || '')}">${pools}</aside></details>` : ''}
    <section class="pboard">
      <div class="pboard-head"><h3><span class="party-heading-mark">▸</span> ${parties.length} ${parties.length === 1 ? 'Party' : 'Parties'} <span class="muted">(${total} members)</span></h3>
        <span class="pboard-actions"><span class="planner-save-status" role="status" aria-live="polite">${esc(plannerSave.text)}</span>
          ${off ? `<button class="btn sm" data-act="party-add" data-kind="${ctx.kind}" data-owner="${ctx.id}">Add party</button>` : ''}
          ${ev ? `<label class="switch-row" title="Hide anyone not confirmed and any party with nobody left to show">
            <span class="switch"><input type="checkbox" data-ui="${clearKey}" ${clearOn ? 'checked' : ''}><span class="slider"></span></span> Confirmed only
          </label>` : ''}
        </span>
      </div>
      ${parties.length ? `<div class="parties">${cards || '<div class="muted">Nothing to show with "Confirmed only" on - every party is either empty or everyone in it is unconfirmed. Switch it off to see them.</div>'}</div>` : '<div class="muted">No parties yet. Add one, then drag members in.</div>'}
    </section></div>`;
}

function viewParties() {
  const off = isOfficer();
  const p = byId(S.presets, UI.presetId) || S.presets[0];
  const upcoming = S.events.filter((e) => new Date(e.start) >= Date.now() - 3 * 36e5).sort((a, b) => new Date(a.start) - new Date(b.start));
  return `<div class="party-workspace">
  <div class="page-head"><div><h1 class="party-planner-title"><img src="/img/party-formation.png" width="64" height="64" alt="" aria-hidden="true"> <span>Party planner</span></h1></div>
  ${off ? '<button class="btn primary" data-act="preset-new">+ New preset</button>' : ''}</div>
  <div class="planner-toolbar">
    <label class="preset-picker"><span>ACTIVE PRESET</span><select class="preset-select" data-ui="presetId" aria-label="Choose a preset">${S.presets.map((x) => `<option value="${x.id}" ${p && x.id === p.id ? 'selected' : ''}>${esc(x.name)}${off && x.hidden ? ' (hidden)' : ''}</option>`).join('')}</select></label>
    ${off && p ? `<div class="planner-tools"><button class="btn" data-act="preset-dup" data-id="${p.id}">Duplicate</button><button class="btn danger" data-act="preset-del" data-id="${p.id}">Delete</button><select data-act="preset-apply" data-id="${p.id}" aria-label="Load this preset into an event"><option value="">Load into event…</option>${upcoming.map((e) => `<option value="${e.id}">${esc(e.title)} (${fmtShort(e.start)})</option>`).join('')}</select></div>` : ''}
  </div>
  ${p ? `<div class="preset-overview"><div><span>${esc(p.description || 'Your saved party line-up')}</span></div><span class="visibility-badge">${p.hidden ? 'Leadership only' : 'Guild visible'}</span></div>
    ${off ? `<details class="planner-settings fold" data-fold="planner-settings" ${UI.fold && UI.fold['planner-settings'] ? 'open' : ''}><summary>Preset settings & officer notes</summary><div class="planner-settings-body">
    <label>Preset name<input class="preset-name" data-act="preset-rename" data-id="${p.id}" value="${esc(p.name)}" maxlength="60"></label>
    <label>Description<input class="preset-desc" data-act="preset-desc" data-id="${p.id}" value="${esc(p.description || '')}" maxlength="200" placeholder="Add a line-up note"></label>
    <label class="tagpick"><input type="checkbox" data-act="preset-hidden" data-id="${p.id}" ${p.hidden ? 'checked' : ''}> Visible to leadership only</label>
    ${presetRulesPanel(p)}${partyBuilderNotePanel()}</div></details>` : ''}
    <div class="boardwrap">${board({ kind: 'preset', id: p.id }, p.parties, null)}</div>`
    : '<div class="empty">No presets yet. Create a preset to start building your line-up.</div>'}
  </div>`;
}

// Use a preset for all upcoming events of one type, and for the ones created later.
function presetRulesPanel(p) {
  const upcoming = (t) => S.events.filter((e) => e.type === t && new Date(e.start) > Date.now());
  const rules = S.presetRules.map((r) => ({ r, preset: byId(S.presets, r.presetId) })).filter((x) => x.preset);
  const soon = S.events.filter((e) => new Date(e.start) > Date.now()).sort((a, b) => new Date(a.start) - new Date(b.start)).slice(0, 40);
  return `<details class="panel usepreset" ${UI.presetUseOpen ? "open" : ""}><summary>Use this preset for several events</summary>
    <div class="muted small" style="margin:8px 0 6px">Ticked event types use this preset: it is copied into their upcoming events and into every new event of that type. Untick a type to stop that for new events (events that already have parties keep them). You can also tick single events. Events that already started are not touched.</div>
    <form data-form="preset-use" data-id="${p.id}">
      <div class="use-cols">
        <div><div class="k">Event types (ticked = uses this preset)</div>${S.cfg.eventTypes.map((t) => { const rule = S.presetRules.find((r) => r.type === t.name), mine_ = rule && rule.presetId === p.id, other = rule && !mine_ && byId(S.presets, rule.presetId); return `<label class="tagpick"><input type="checkbox" name="rt" value="${esc(t.name)}" ${mine_ ? 'checked' : ''}> ${esc(t.name)} <span class="muted small">(${upcoming(t.name).length} upcoming${other ? `, now uses "${esc(other.name)}"` : ''})</span></label>`; }).join('')}</div>
        <div><div class="k">Single events</div><div class="scrollbox">${soon.map((e) => `<label class="tagpick"><input type="checkbox" name="re" value="${e.id}"> ${esc(e.title)} <span class="muted small">${fmtShort(e.start)}</span></label>`).join('') || '<span class="muted small">No upcoming events.</span>'}</div></div>
      </div>
      <button class="btn primary">Save</button></form>
    <div style="margin-top:14px">${rules.length ? rules.map(({ r, preset }) => `<div class="rule-row"><span><b>${esc(r.type)}</b> uses <b>${esc(preset.name)}</b> <span class="muted small">(${upcoming(r.type).length} upcoming, new ones too)</span></span>
      <button class="btn sm" data-act="rule-reapply" data-type="${esc(r.type)}" data-id="${preset.id}">Apply again to all upcoming</button>
      <button class="btn sm" data-act="rule-stop" data-type="${esc(r.type)}">Stop</button></div>`).join('') : '<div class="muted small">No event type is tied to a preset yet.</div>'}</div>
  </details>`;
}
async function usePresetForType(presetId, type, reapply) {
  const p = byId(S.presets, presetId);
  const up = S.events.filter((e) => e.type === type && new Date(e.start) > Date.now());
  const filled = up.filter((e) => e.parties.length).length;
  let overwrite = !!reapply;
  if (reapply) { if (!confirm(`Replace the parties of all ${up.length} upcoming ${type} events with "${p.name}" again?`)) return; }
  else {
    if (!confirm(`Use "${p.name}" for all ${up.length} upcoming ${type} events, and for every new ${type} event from now on?`)) return;
    if (filled) overwrite = confirm(`${filled} of them already have parties.\n\nOK = replace those too.\nCancel = keep them and only fill the empty ones.`);
  }
  await act(async () => {
    const r = await api(`/api/presets/${p.id}/use-for-type`, 'POST', { type, overwrite });
    toast(`${r.applied} ${type} ${r.applied === 1 ? 'event' : 'events'} updated${r.skipped ? `, ${r.skipped} kept as they were` : ''}. New ones get it automatically.`);
  });
}

// ---- drag and drop (native HTML5; the "..." menus do the same job on touch screens) ----
function clearMarks() { document.querySelectorAll('.over,.end,.before,.drop-before,.drop-after').forEach((x) => x.classList.remove('over', 'end', 'before', 'drop-before', 'drop-after')); }
function dropZone(target) {
  const zone = target.closest('.pdrop');
  if (zone) return zone;
  const card = target.closest('.party');
  if (card) return card.querySelector('.pdrop');
  return target.closest('.pools');
}
function insertIndex(zone, y, mid) {
  const rows = [...zone.querySelectorAll(':scope > .mrow')].filter((r) => Number(r.dataset.m) !== mid);
  const i = rows.findIndex((r) => { const b = r.getBoundingClientRect(); return y < b.top + b.height / 2; });
  return { index: i < 0 ? rows.length : i, row: i < 0 ? null : rows[i] };
}
document.addEventListener('dragstart', (e) => {
  const el = e.target.closest && e.target.closest('[data-drag]');
  if (!el) return;
  DRAG = { type: el.dataset.drag, m: Number(el.dataset.m), i: Number(el.dataset.i) };
  e.dataTransfer.effectAllowed = 'move';
  e.dataTransfer.setData('text/plain', 'guild-hall');
  if (DRAG.type === 'party') { const card = el.closest('.party'); if (card) e.dataTransfer.setDragImage(card, 24, 16); }
  setTimeout(() => el.closest(DRAG.type === 'party' ? '.party' : '.mrow')?.classList.add('dragging'), 0);
});
document.addEventListener('dragend', () => { DRAG = null; clearMarks(); document.querySelectorAll('.dragging').forEach((x) => x.classList.remove('dragging')); });
document.addEventListener('dragover', (e) => {
  if (!DRAG || !e.target.closest) return;
  const board = e.target.closest('.board'); if (!board) return;
  if (DRAG.type === 'member') {
    const zone = dropZone(e.target); if (!zone) return;
    e.preventDefault(); e.dataTransfer.dropEffect = 'move';
    clearMarks(); zone.classList.add('over');
    if (zone.classList.contains('pdrop')) { const { row } = insertIndex(zone, e.clientY, DRAG.m); if (row) row.classList.add('before'); else zone.classList.add('end'); }
  } else {
    const card = e.target.closest('.party'); if (!card) return;
    e.preventDefault(); clearMarks();
    const r = card.getBoundingClientRect();
    card.classList.add(e.clientX > r.left + r.width / 2 ? 'drop-after' : 'drop-before');
  }
});
document.addEventListener('drop', (e) => {
  if (!DRAG || !e.target.closest) return;
  const board = e.target.closest('.board'); if (!board) return;
  e.preventDefault();
  const d = DRAG; DRAG = null;
  const ctx = { kind: board.dataset.kind, id: Number(board.dataset.owner) };
  // Where things are dropping is read from the DOM once, right now, rather than baked into a single `parties`
  // array - commitParties below may need to replay this same drop on top of a freshly-fetched parties array if
  // another officer's save lands first, and the drop target itself (which zone, which party, before/after) does
  // not change between that first attempt and a retry a moment later.
  let zone = null, ti = null, after = false;
  if (d.type === 'member') { zone = dropZone(e.target); if (!zone) { clearMarks(); return; } if (zone.classList.contains('pdrop')) ti = Number(zone.dataset.i); }
  else {
    const card = e.target.closest('.party'); if (!card) { clearMarks(); return; }
    ti = Number(card.dataset.party);
    const r = card.getBoundingClientRect(); after = e.clientX > r.left + r.width / 2;
  }
  clearMarks();
  commitParties(ctx.kind, ctx.id, (parties) => {
    if (d.type === 'member') {
      const wasLeaderOf = parties.findIndex((p) => p.leader === d.m);
      const carried = (parties.find((p) => p.members.includes(d.m)) || {}).builds?.[d.m];          // which build they were using
      parties.forEach((p) => { p.members = p.members.filter((id) => id !== d.m); if (p.leader === d.m) p.leader = null; if (p.builds) delete p.builds[d.m]; });
      if (ti !== null) {
        parties[ti].members.splice(insertIndex(zone, e.clientY, d.m).index, 0, d.m);
        if (wasLeaderOf === ti) parties[ti].leader = d.m;      // moving inside the same party keeps the crown
        if (carried) (parties[ti].builds = parties[ti].builds || {})[d.m] = carried;
      }
    } else {
      let destTi = ti;
      const [moved] = parties.splice(d.i, 1);
      if (d.i < destTi) destTi--;
      parties.splice(destTi + (after ? 1 : 0), 0, moved);
    }
    return parties;
  });
});

// "..." menus use fixed positioning so they are never clipped by the scrolling role lists.
document.addEventListener('toggle', (e) => {
  const d = e.target;
  if (!d.matches) return;
  if (d.matches('details.lootd')) { UI.lootOpen[d.dataset.m] = d.open; return; }          // remember open dropdowns across refreshes
  if (d.matches('details.lootrules')) { UI.rulesOpen = d.open; return; }
  if (d.matches('details.usepreset')) { UI.presetUseOpen = d.open; return; }
  if (d.dataset.fold) { (UI.fold = UI.fold || {})[d.dataset.fold] = d.open; return; }
  if (!d.matches('details.menu') || !d.open) return;
  document.querySelectorAll('details.menu[open]').forEach((o) => { if (o !== d) o.removeAttribute('open'); });
  const list = d.querySelector('.menu-list'), r = d.querySelector('summary').getBoundingClientRect();
  list.style.left = Math.max(8, Math.min(window.innerWidth - list.offsetWidth - 8, r.right - list.offsetWidth)) + 'px';
  list.style.top = (r.bottom + list.offsetHeight + 8 > window.innerHeight ? Math.max(8, r.top - list.offsetHeight - 2) : r.bottom + 2) + 'px';
}, true);
window.addEventListener('scroll', () => document.querySelectorAll('details.menu[open]').forEach((o) => o.removeAttribute('open')), true);

const clone = (x) => JSON.parse(JSON.stringify(x));
const partiesOwner = (kind, id) => (kind === 'event' ? byId(S.events, id) : byId(S.presets, id));
const partiesOf = (kind, id) => partiesOwner(kind, id).parties;
const saveParties = (kind, id, parties, baseVersion) => (kind === 'event'
  ? api(`/api/events/${id}/parties`, 'POST', { parties, baseVersion })
  : api(`/api/presets/${id}`, 'PUT', { parties, baseVersion }));
// Dragging someone into a party (or any other party edit) used to feel sluggish because nothing on screen moved
// until the save round-trip to the server finished and a full state refresh came back - on a slow connection,
// or with several officers hammering the same event at once, that could take a noticeable beat. This instead
// mutates the local copy and re-renders in the SAME tick, before the network call even starts, so the dropped
// player appears in their sorted spot immediately; the save itself happens in the background afterwards.
//
// `buildParties(currentParties)` must return the new parties array given whatever the current one is - not a
// pre-computed array - because with several officers editing the same event/preset at once, a save can be
// rejected (409) if someone else's save landed first. When that happens this re-reads the authoritative parties
// from the server and calls buildParties again on TOP of that fresh copy, so the officer's own change (eg. "move
// Finn into Party 2") still lands correctly instead of silently overwriting whatever the other officer just did,
// and retries - a few times, which given how fast a single save normally is, resolves well within a second even
// under real concurrent use.
// Mirrors the server's own sort in normParties() (server.js) - tanks, then healers, then DPS (S.cfg.roles
// order), alphabetical within each group. Applying the same rule here means the optimistic preview below
// already looks exactly like what the server will confirm, instead of flashing an unsorted order for the
// instant before the save round-trip lands.
function sortPartyMembersLocally(members) {
  return members.slice().sort((a, b) => {
    const ma = byId(S.members, a), mb = byId(S.members, b);
    const ra = ma ? S.cfg.roles.indexOf(ma.role) : S.cfg.roles.length, rb = mb ? S.cfg.roles.indexOf(mb.role) : S.cfg.roles.length;
    return (ra - rb) || (ma ? ma.name : '').localeCompare(mb ? mb.name : '');
  });
}
async function commitParties(kind, id, buildParties, okMsg) {
  const owner = partiesOwner(kind, id);
  if (!owner) return false;
  let target = buildParties(clone(owner.parties));
  target.forEach((p) => { p.members = sortPartyMembersLocally(p.members); });
  owner.parties = target;
  render();
  const MAX_ATTEMPTS = 12;
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    try {
      const result = await saveParties(kind, id, target, owner.partiesVersion || 0);
      Object.assign(owner, result);
      if (okMsg) toast(okMsg);
      render();
      refresh(true).catch(() => {});
      return true;
    } catch (e) {
      if (e.status === 409 && attempt < MAX_ATTEMPTS - 1) {
        // A small random pause before re-reading and retrying - several officers all colliding on the same
        // event tend to collide again immediately if they all retry in lockstep (every rejected save racing to
        // be the next one rejected too); a little jitter spreads retries out so they stop lining up.
        await new Promise((res) => setTimeout(res, 20 + Math.random() * 80));
        await refresh(true);
        const fresh = partiesOwner(kind, id);
        if (!fresh) return false;
        target = buildParties(clone(fresh.parties));
        target.forEach((p) => { p.members = sortPartyMembersLocally(p.members); });
        fresh.parties = target;    // keep showing the predicted result while the retry is in flight
        render();
        continue;
      }
      toast(e.message, true);
      await refresh(true);
      return false;
    }
  }
  return false;
}
function mutateParties(el, fn, okMsg) {
  const kind = el.dataset.kind, id = Number(el.dataset.owner), i = Number(el.dataset.i);
  commitParties(kind, id, (parties) => { fn(parties, i); return parties; }, okMsg);
}

function eventDialog(ev, dateStr) {
  const isNew = !ev;
  const startIso = tzToIso((dateStr || addDayStr(todayTz(), 1)) + 'T20:00', guildTz());      // 20:00 guild time
  ev = ev || { title: '', type: S.cfg.eventTypes[0].name, start: startIso, description: '', points: S.cfg.eventTypes[0].points, mandatory: !!S.cfg.eventTypes[0].mandatory, pinEnabled: !!S.cfg.eventTypes[0].mandatory, maxSignups: 0, shotcallerAutoStart: false };
  // Same resolution applyEventPinForAttn uses below: an explicit per-event override wins, otherwise it
  // follows the guild default - decides which of the two per-event timing fields below starts visible.
  const voiceNow = ev.attendanceModeOverride === 'voice' || ((!ev.attendanceModeOverride || ev.attendanceModeOverride === 'default') && S.settings.attendanceMode === 'voice');
  openDialog(`
  <form data-form="event" data-id="${ev.id || ''}">
    <h2>${isNew ? 'New event' : 'Edit event'}</h2>
    <div class="field"><label>Title (optional, the type is used when this is empty)</label><input name="title" value="${esc(ev.title)}" maxlength="80"></div>
    <div class="row">
      <div class="field"><label>Type</label><select name="type" id="ev-type">${S.cfg.eventTypes.map((t) => `<option value="${esc(t.name)}" data-pts="${t.points}" data-mand="${t.mandatory ? 1 : 0}" ${t.name === ev.type ? 'selected' : ''}>${esc(t.name)}</option>`).join('')}</select></div>
      <div class="field"><label>Starts (${esc(guildTz())}, ${esc(tzAbbr(new Date(ev.start).getTime(), guildTz()))} - the guild's own time zone, not your personal display one)</label><input name="start" type="datetime-local" value="${toLocalInput(ev.start, guildTz())}" required></div>
    </div>
    <div class="row">
      ${pointsOn() ? `<div class="field"><label>Points for attending</label><input name="points" id="ev-pts" type="number" min="0" value="${ev.points}"></div>` : ''}
      <div class="field"><label>Max sign-ups (0 = no limit)</label><input name="maxSignups" type="number" min="0" value="${ev.maxSignups}"></div>
    </div>
    <div class="row">
      <div class="field"><label>Close sign-ups (minutes before start)</label><input name="signupCloseMinutes" type="number" min="0" max="10080" value="${ev.signupCloseMinutes ?? S.settings.signupCloseDefault}"></div>
      <div class="field" id="ev-pinwin-field" ${voiceNow ? 'style="display:none"' : ''}><label>PIN window (minutes players can enter it)</label><input name="pinWindowMinutes" type="number" min="1" max="720" value="${ev.pinWindowMinutes ?? S.settings.pinWindowDefault}"></div>
    </div>
    <div class="row">
      <div class="field" id="ev-pinoff-field" ${voiceNow ? 'style="display:none"' : ''}><label>Create the PIN (minutes after start, negative = before)</label><input name="pinOffsetMinutes" type="number" min="-1440" max="1440" value="${ev.pinOffsetMinutes ?? S.settings.pinOffsetMinutes}"></div>
      ${S.cfg.shotcallerOn ? `<div class="field" id="ev-voiceoff-field" ${voiceNow ? '' : 'style="display:none"'}><label>Voice tracking starts (minutes after start, negative = before)</label><input name="voiceTrackStartOffsetMinutes" type="number" min="-1440" max="1440" value="${ev.voiceTrackStartOffsetMinutes ?? S.settings.voiceTrackStartOffsetMinutes}"></div>` : ''}
    </div>
    <label style="display:flex;gap:8px;align-items:center;color:var(--text);margin-bottom:8px"><input type="checkbox" name="reminders" ${ev.reminders === false ? '' : 'checked'}> Remind players who have not answered (times are set in Admin)</label>
    <label style="display:flex;gap:8px;align-items:center;color:var(--text);margin-bottom:8px"><input type="checkbox" name="mandatory" id="ev-mand" ${ev.mandatory ? 'checked' : ''}> Mandatory event (counts toward "Qualified for loot")</label>
    <label id="ev-pin-row" style="display:flex;gap:8px;align-items:center;color:var(--text);margin-bottom:12px"><input type="checkbox" name="pinEnabled" id="ev-pin" data-was-checked="${(ev.pinEnabled ?? ev.mandatory) ? '1' : '0'}" ${(ev.pinEnabled ?? ev.mandatory) ? 'checked' : ''}> Attendance PIN for this event (on by default for a mandatory event, off for an optional one - switch it either way here)</label>
    ${S.cfg.shotcallerOn ? `<label style="display:flex;gap:8px;align-items:center;color:var(--text);margin-bottom:12px"><input type="checkbox" name="shotcallerAutoStart" ${ev.shotcallerAutoStart ? 'checked' : ''}> Also start Shotcaller when posting this event's parties to Discord (can still be switched either way at post time)</label>
    <div class="field"><label>Attendance tracking</label>
      <select name="attendanceModeOverride" data-act="event-attn-change">
        <option value="default" ${!ev.attendanceModeOverride || ev.attendanceModeOverride === 'default' ? 'selected' : ''}>Guild default (currently ${S.settings.attendanceMode === 'voice' ? 'Shotcaller voice' : 'Attendance PIN'})</option>
        <option value="pin" ${ev.attendanceModeOverride === 'pin' ? 'selected' : ''}>Always use the Attendance PIN for this event</option>
        <option value="voice" ${ev.attendanceModeOverride === 'voice' ? 'selected' : ''}>Always use Shotcaller voice presence for this event</option>
      </select></div>` : ''}
    <div class="field event-artwork-picker"><label for="ev-artwork-preset">Event artwork</label>
      <select id="ev-artwork-preset" name="artworkPreset" data-act="event-artwork-preset">${EVENT_ART_PRESETS.map(key => `<option value="${key}" ${(ev.artworkPreset || 'auto')===key?'selected':''}>${({auto:'Automatic — follows event type',siege:'Castle Siege',stone:'Riftstone / Boonstone',boss:'World / Archboss',raid:'Dungeon / Guild raid',training:'Training / Wargames',insanity:'Insanity / Other'})[key]}</option>`).join('')}</select>
      <input type="hidden" id="ev-artwork-file" name="imageFile" value="${esc(ev.imageFile || '')}">
      <img id="ev-artwork-preview" src="${eventArtwork(ev)}" alt="Selected event artwork preview" width="240" height="120">
      <label for="ev-artwork-upload">Custom image (optional, PNG/JPEG/GIF/WebP, up to 3 MB)</label><input id="ev-artwork-upload" type="file" accept="image/png,image/jpeg,image/gif,image/webp" data-act="event-artwork-upload">
      <button type="button" class="btn sm" data-act="event-artwork-clear">Use preset image</button><span id="ev-artwork-status" class="muted small" role="status"></span>
    </div>
    <div class="field"><label>Details</label><textarea name="description" maxlength="1500" placeholder="Where to meet, what to bring, voice channel">${esc(ev.description)}</textarea></div>
    <div class="dlg-actions">
      ${isNew ? '' : '<button type="button" class="btn danger left" data-act="event-delete">Delete</button>'}
      <button type="button" class="btn" data-act="dlg-close">Cancel</button>
      <button class="btn primary">Save event</button>
    </div>
  </form>`);
  const attnSel = $('select[name=attendanceModeOverride]');
  if (attnSel) applyEventPinForAttn(attnSel);     // the PIN checkbox starts disabled too if voice already governs this event (override, or guild default)
}

// The PIN isn't used at all once voice tracking governs an event - hides the "Attendance PIN for this event"
// row entirely and unchecks it while that's true, remembering whatever it was set to so switching the
// Attendance tracking select back to PIN (or a default that resolves to PIN) restores it exactly as it was.
function applyEventPinForAttn(selectEl) {
  const pin = document.getElementById('ev-pin'), row = document.getElementById('ev-pin-row');
  if (!pin) return;
  const voice = selectEl.value === 'voice' || (selectEl.value === 'default' && S.settings.attendanceMode === 'voice');
  if (voice) {
    if (!pin.disabled) pin.dataset.wasChecked = pin.checked ? '1' : '0';
    pin.checked = false;
    pin.disabled = true;
  } else {
    pin.disabled = false;
    pin.checked = pin.dataset.wasChecked === '1';
  }
  if (row) row.style.display = voice ? 'none' : '';
  // The PIN window field is just as unused as the PIN checkbox itself once voice tracking governs this event -
  // hidden right alongside it.
  const pinWin = document.getElementById('ev-pinwin-field');
  if (pinWin) pinWin.style.display = voice ? 'none' : '';
  // The two per-event timing overrides (symmetry with pinWindowMinutes above) - only the one that matches
  // whichever mode actually governs this event right now is worth seeing.
  const pinOff = document.getElementById('ev-pinoff-field'), voiceOff = document.getElementById('ev-voiceoff-field');
  if (pinOff) pinOff.style.display = voice ? 'none' : '';
  if (voiceOff) voiceOff.style.display = voice ? '' : 'none';
}
CHANGES['event-attn-change'] = (el) => applyEventPinForAttn(el);

// Greedy balancer: fills parties so each gets a similar mix of roles and gear score.
function autoParties(ev) {
  const going = Object.entries(ev.rsvps).filter(([, s]) => s === 'yes').map(([id]) => byId(S.members, id)).filter(Boolean);
  if (!going.length) return [];
  const size = S.cfg.partySize;
  const n = Math.ceil(going.length / size);
  const parties = Array.from({ length: n }, () => ({ ids: [], roles: {}, gs: 0 }));
  const order = [...S.cfg.roles].sort((a, b) => (a === S.cfg.roles[0] ? -1 : b === S.cfg.roles[0] ? 1 : 0)); // scarce support roles first
  const sorted = order.flatMap((r) => going.filter((m) => m.role === r).sort((a, b) => b.gearScore - a.gearScore));
  for (const m of sorted) {
    const open = parties.filter((p) => p.ids.length < size);
    open.sort((a, b) => (a.roles[m.role] || 0) - (b.roles[m.role] || 0) || a.gs - b.gs || a.ids.length - b.ids.length);
    const p = open[0];
    p.ids.push(m.id); p.roles[m.role] = (p.roles[m.role] || 0) + 1; p.gs += m.gearScore;
  }
  return parties.map((p, i) => ({ name: `Party ${i + 1}`, members: p.ids }));
}

/* ================= loot ================= */
function lootEntryDraft() {
 if(UI.lootDraftOwner!==S.user.key){UI.lootDraftOwner=S.user.key;UI.lootDraft={};}
 return {memberId:UI.lootMember||'',type:UI.lootFormType||S.cfg.lootDefaultType,date:UI.lootDate||todayTz(),item:'',amount:'',reason:'',purpose:'',...UI.lootDraft};
}
function captureLootEntryDraft(form) {
 if(!form||form.dataset.form!=='loot'||!isOfficer())return;
 UI.lootDraftOwner=S.user.key;
 UI.lootDraft=Object.fromEntries(['memberId','type','item','amount','date','reason','purpose'].map(key=>[key,form.elements[key]?.value||'']));
}
function lootEntryForm(active) {
 const draft=lootEntryDraft(),type=S.cfg.lootTypes.includes(draft.type)?draft.type:S.cfg.lootDefaultType,lu=type==='Lucent';
 return `<aside class="loot-entry-panel"><h2>Record distribution</h2><p>Add a distribution that took place in game.</p>${active.length?`<form data-form="loot" class="loot-entry-form"><fieldset class="loot-entry-fields" ${UI.lootSaving?'disabled':''}><div class="field"><label for="lf-m">Recipient</label><select id="lf-m" name="memberId" required><option value="">Select player</option>${active.map(m=>`<option value="${m.id}" ${String(draft.memberId)===String(m.id)?'selected':''}>${esc(m.name)}</option>`).join('')}</select></div><fieldset class="loot-type-picker"><legend>Type</legend>${S.cfg.lootTypes.map((t,i)=>`<label class="loot-type-choice"><input type="radio" name="type" value="${esc(t)}" data-act="loot-type" ${type===t?'checked':''} required><span>${esc(t)}</span></label>`).join('')}</fieldset>
 <div class="field ${lu?'off':''}" id="lf-item-field"><label for="lf-i">Item name</label><input id="lf-i" name="item" value="${esc(draft.item)}" maxlength="120" placeholder="Item name" list="item-names" autocomplete="off" ${lu?'disabled':'required'}></div>
 <div class="field ${lu?'':'off'}" id="lf-amt-field"><label for="lf-a">Amount of Lucent</label><input id="lf-a" name="amount" type="number" min="1" max="1000000000" value="${esc(draft.amount)}" placeholder="For example 1500" ${lu?'required':'disabled'}></div>
 <div class="loot-entry-pair"><div class="field"><label for="lf-d">Given out on</label><input id="lf-d" name="date" type="date" value="${esc(draft.date)}" required></div><div class="field"><label for="lf-r">Decision</label><select id="lf-r" name="reason"><option value="">Optional</option>${S.cfg.lootReasons.map(r=>`<option ${draft.reason===r?'selected':''}>${esc(r)}</option>`).join('')}</select></div></div><div class="field"><label for="lf-p">Purpose</label><select id="lf-p" name="purpose"><option value="">Optional</option>${S.cfg.lootPurposes.map(p=>`<option ${draft.purpose===p?'selected':''}>${esc(p)}</option>`).join('')}</select></div><button class="btn primary loot-save" type="submit">${UI.lootSaving?'Saving…':'Save record'}</button><button type="button" class="loot-clear" data-act="loot-form-clear">Clear form</button></fieldset></form>`:'<div class="empty">No active players available.</div>'}</aside>`;
}
function viewLoot() {
 const off=isOfficer(),q=UI.lootQ.toLowerCase(),nameOf=(id,l)=>(byId(S.members,id)||{name:(l&&id==null&&typeof l.memberName==='string'&&l.memberName)||'Removed player'}).name;   // privacy: anonymized loot rows carry memberName ('Former member')
 const own=new Set(mine().map(m=>m.id));
 const available=S.loot; // The server already limits records to the viewer's permissions.
 const list=available.filter(l=>(!UI.lootPlayer||l.memberId===Number(UI.lootPlayer))&&(!UI.lootType||l.type===UI.lootType)&&(!UI.lootProof||(UI.lootProof==='confirmed'?!!l.proofConfirmed:!l.proofConfirmed))&&(!q||`${l.item} ${l.type} ${l.amount||''} ${nameOf(l.memberId,l)}`.toLowerCase().includes(q))).sort((a,b)=>b.date.localeCompare(a.date)||b.id-a.id);
 const active=S.members.filter(m=>m.active).sort((a,b)=>a.name.localeCompare(b.name));
 const recipients=S.members.filter(m=>off||own.has(m.id)||available.some(l=>l.memberId===m.id)).slice().sort((a,b)=>a.name.localeCompare(b.name));
 const itemNames=[...new Set(available.map(l=>l.item).filter(Boolean))].sort();
 const lucent=list.filter(l=>l.type==='Lucent').reduce((sum,l)=>sum+(Number(l.amount)||0),0);
 return `<section class="loot-workspace"><datalist id="item-names">${itemNames.map(n=>`<option value="${esc(n)}">`).join('')}</datalist><header class="page-head"><div><div class="loot-eyebrow">GUILD LOOT · DISTRIBUTION WORKSPACE</div><h1>Loot</h1><p>A clear record of every guild distribution.${off?'':' Showing records available to your account.'}</p></div>${off?'<button class="btn primary loot-form-shortcut" data-act="loot-form-focus">Record loot</button>':''}</header><div class="loot-summary-strip"><span><strong>${list.length}</strong> ${list.length===1?'record':'records'}</span><span><strong>${new Set(list.map(l=>l.memberId)).size}</strong> recipients</span><span class="loot-lucent"><strong>${lucent.toLocaleString('en-US')}</strong> Lucent recorded</span><small>Current filters</small></div>
 <div class="loot-workspace-grid ${off?'':'is-readonly'}"><section class="loot-ledger-panel"><h2>Recent distributions</h2><div class="loot-ledger-toolbar"><input type="search" data-ui="lootQ" value="${esc(UI.lootQ)}" placeholder="Search player or item…" aria-label="Search player or item"><select data-ui="lootPlayer" aria-label="Filter by recipient"><option value="">${off?'All players':'Available players'}</option>${recipients.map(m=>`<option value="${m.id}" ${Number(UI.lootPlayer)===m.id?'selected':''}>${esc(m.name)}</option>`).join('')}</select><select data-ui="lootType" aria-label="Filter loot type"><option value="">All types</option>${S.cfg.lootTypes.map(t=>`<option ${UI.lootType===t?'selected':''}>${esc(t)}</option>`).join('')}</select><select data-ui="lootProof" aria-label="Filter proof of use"><option value="">Any proof</option><option value="confirmed" ${UI.lootProof==='confirmed'?'selected':''}>Confirmed</option><option value="unconfirmed" ${UI.lootProof==='unconfirmed'?'selected':''}>Unconfirmed</option></select></div>
 ${list.length?`<div class="loot-ledger-wrap"><table><thead><tr><th>Date</th><th>Recipient</th><th>Distribution</th><th>Proof of use</th>${off?'<th><span class="sr-only">Edit</span></th>':''}</tr></thead><tbody>${list.map(l=>{const m=byId(S.members,l.memberId),proof=l.proofConfirmed?'Confirmed':'Unconfirmed';return `<tr><td data-label="Date">${fmtLootDate(l.date)}</td><td data-label="Recipient"><strong>${esc(nameOf(l.memberId,l))}</strong>${m?`<small>${esc(m.role)}</small>`:''}</td><td data-label="Distribution"><span class="loot-kind" data-kind="${esc(l.type)}">${esc(l.type||'Item')}</span><strong class="${l.type==='Lucent'?'loot-lucent':''}">${l.type==='Lucent'?Number(l.amount).toLocaleString('en-US')+' Lucent':esc(l.item)}</strong>${l.fromRequest?'<span class="loot-request-tag">From request</span>':''}${l.reason||l.purpose?`<small>${esc([l.reason,l.purpose].filter(Boolean).join(' · '))}</small>`:''}</td><td data-label="Proof of use">${off?`<button class="loot-proof-state ${l.proofConfirmed?'confirmed':''}" data-act="loot-proof" data-id="${l.id}" data-on="${l.proofConfirmed?'0':'1'}" aria-label="${l.proofConfirmed?'Undo proof confirmation':'Confirm proof of use'} for ${esc(l.item||l.type)} given to ${esc(nameOf(l.memberId,l))}" title="${l.proofConfirmed?esc(`Confirmed by ${l.proofConfirmedBy||'an officer'}${l.proofConfirmedAt?', '+fmtShort(l.proofConfirmedAt):''}. Click to undo.`):'Click to confirm proof of use'}"><i aria-hidden="true"></i>${proof}</button>`:`<span class="loot-proof-state ${l.proofConfirmed?'confirmed':''}"><i aria-hidden="true"></i>${proof}</span>`}</td>${off?`<td class="loot-ledger-actions"><button class="btn sm" data-act="loot-edit" data-id="${l.id}" aria-label="Edit loot record for ${esc(nameOf(l.memberId,l))}">Edit</button></td>`:''}</tr>`;}).join('')}</tbody></table></div>`:`<div class="empty">${available.length?'No distributions match these filters.':off?'No distributions recorded yet. Use the form to add the first record.':'No loot has been recorded for you yet.'}</div>`}<div class="loot-ledger-caption">${list.length} ${list.length===1?'record':'records'} · Newest first</div></section>${off?lootEntryForm(active):''}</div></section>`;
}

ACTIONS['loot-form-focus']=()=>{document.querySelector('.loot-entry-panel')?.scrollIntoView({behavior:window.matchMedia('(prefers-reduced-motion: reduce)').matches?'auto':'smooth',block:'start'});document.getElementById('lf-m')?.focus({preventScroll:true});};
ACTIONS['loot-form-clear']=()=>{if(UI.lootSaving)return;UI.lootDraft={};UI.lootMember='';UI.lootDate='';UI.lootFormType='';render();};
function captureLootEntryEvent(event) {
 const form=event.target.closest?.('.loot-entry-form');if(form&&!UI.lootSaving)captureLootEntryDraft(form);
}
document.addEventListener('input',captureLootEntryEvent,true);
document.addEventListener('change',captureLootEntryEvent,true);
FORMS.loot=async(form,fd)=>{
 if(!isOfficer()||UI.lootSaving)return;
 captureLootEntryDraft(form);const owner=S.user.key;let saved=false;
 UI.lootSaving=true;const fields=form.querySelector('.loot-entry-fields');if(fields)fields.disabled=true;
 try{
  await api('/api/loot','POST',fd);saved=true;
  if(S.user?.key===owner){UI.lootMember=fd.memberId;UI.lootDate=fd.date;UI.lootFormType=fd.type;UI.lootDraft={...fd,item:'',amount:''};}
  await refresh(true);toast('Distribution recorded');
 }catch(error){toast(saved?'Distribution saved, but the list could not refresh. Reload to see it.':error.message,true);}
 finally{
  UI.lootSaving=false;if(fields)fields.disabled=false;render();
  if(saved&&route().page==='loot')document.getElementById(fd.type==='Lucent'?'lf-a':'lf-i')?.focus();
 }
};

function lootDialog(l) {
  const players = S.members.filter((m) => m.active || m.id === l.memberId).sort((a, b) => a.name.localeCompare(b.name));
  openDialog(`
  <form data-form="loot-edit" data-id="${l.id}">
    <h2>Edit loot entry</h2>
    <div class="field"><label>Player</label><select name="memberId">${players.map((m) => `<option value="${m.id}" ${m.id === l.memberId ? 'selected' : ''}>${esc(m.name)}</option>`).join('')}</select></div>
    <div class="row"><div class="field"><label>Type</label><select name="type" data-act="loot-type-edit">${S.cfg.lootTypes.map((t) => `<option ${l.type === t ? 'selected' : ''}>${esc(t)}</option>`).join('')}</select></div>
      <div class="field" style="flex:2"><div id="le-item" class="${l.type === 'Lucent' ? 'hidden' : ''}"><label>Item</label><input name="item" value="${esc(l.item)}" ${l.type === 'Lucent' ? '' : 'required'} maxlength="120" list="item-names"></div>
        <div id="le-amt" class="${l.type === 'Lucent' ? '' : 'hidden'}"><label>Amount of Lucent</label><input name="amount" type="number" min="1" value="${l.amount || ''}" ${l.type === 'Lucent' ? 'required' : ''}></div></div></div>
    <div class="field"><label>Given out on</label><input name="date" type="date" value="${esc(l.date)}" required></div>
    <div class="row"><div class="field"><label>Decision (optional)</label><select name="reason"><option value="">-</option>${S.cfg.lootReasons.map((r) => `<option ${l.reason === r ? 'selected' : ''}>${esc(r)}</option>`).join('')}</select></div>
      <div class="field"><label>Purpose (optional)</label><select name="purpose"><option value="">-</option>${S.cfg.lootPurposes.map((p) => `<option ${l.purpose === p ? 'selected' : ''}>${esc(p)}</option>`).join('')}</select></div></div>
    <div class="dlg-actions"><button type="button" class="btn danger left" data-act="loot-delete" data-id="${l.id}">Delete</button>
      <button type="button" class="btn" data-act="dlg-close">Cancel</button><button class="btn primary">Save</button></div>
  </form>`);
}

/* ================= points ================= */
function viewAttendanceOnly() {
  const rows = S.members.filter((m) => m.active).map((m) => ({ m, att: attendanceStats(m.id) })).sort((a, b) => (b.att.pct ?? -1) - (a.att.pct ?? -1) || a.m.name.localeCompare(b.m.name));
  return `
  <div class="page-head"><div><h1>Attendance</h1><div class="muted">Points for attending are switched off (Admin). Counts past events where officers took roll.</div></div></div>
  ${rows.length ? `<div class="tbl-wrap"><table>
    <thead><tr><th>Character</th><th>Role</th><th class="num">Attended</th><th class="num">Rate</th></tr></thead>
    <tbody>${rows.map(({ m, att }) => `<tr><td><b>${esc(m.name)}</b></td><td>${roleChip(m.role)}</td>
      <td class="num">${att.of ? `${att.n} / ${att.of}` : '-'}</td><td class="num">${att.pct === null ? '-' : att.pct + '%'}</td></tr>`).join('')}</tbody></table></div>` : '<div class="empty">No active characters yet.</div>'}`;
}

function viewPoints() {
  if (!pointsOn()) return viewAttendanceOnly();
  const active = S.members.filter((m) => m.active);
  const rows = active.map((m) => ({ m, bal: balance(m.id), att: attendanceStats(m.id) })).sort((a, b) => b.bal - a.bal || a.m.name.localeCompare(b.m.name));
  const focus = UI.pointsFocus ? byId(S.members, UI.pointsFocus) : null;
  const ledger = S.points.filter((p) => !focus || p.memberId === focus.id).sort((a, b) => new Date(b.at) - new Date(a.at)).slice(0, 60);
  return `
  <div class="page-head"><div><h1>Points and attendance</h1><div class="muted">Points come from event attendance and officer adjustments. Attendance counts past events where officers took roll.</div></div></div>
  ${rows.length ? `<div class="tbl-wrap"><table>
    <thead><tr><th>Character</th><th>Role</th><th class="num">Points</th><th class="num">Attended</th><th class="num">Rate</th></tr></thead>
    <tbody>${rows.map(({ m, bal, att }) => `<tr class="click" data-act="points-focus" data-id="${m.id}">
      <td><b>${esc(m.name)}</b></td><td>${roleChip(m.role)}</td>
      <td class="num ${bal > 0 ? 'pos' : bal < 0 ? 'neg' : ''}">${bal}</td>
      <td class="num">${att.of ? `${att.n} / ${att.of}` : '-'}</td><td class="num">${att.pct === null ? '-' : att.pct + '%'}</td></tr>`).join('')}</tbody></table></div>`
    : '<div class="empty">No active characters yet.</div>'}

  ${isOfficer() ? `<div class="panel" style="margin-top:20px"><h3>Adjust points</h3>
    <form data-form="points" class="toolbar" style="margin:0">
      <select name="memberId" required aria-label="Character" style="min-width:180px">${active.slice().sort((a, b) => a.name.localeCompare(b.name)).map((m) => `<option value="${m.id}" ${focus && focus.id === m.id ? 'selected' : ''}>${esc(m.name)}</option>`).join('')}</select>
      <input name="delta" type="number" placeholder="+5 or -10" required style="width:110px" aria-label="Amount">
      <input name="reason" list="reasons" placeholder="Reason" style="flex:1;min-width:160px" aria-label="Reason">
      <datalist id="reasons">${S.cfg.pointReasons.map((r) => `<option value="${esc(r)}">`).join('')}</datalist>
      <button class="btn primary">Add entry</button>
    </form></div>` : ''}

  <div class="panel" style="margin-top:16px"><div class="ev-title"><h3>${focus ? `Ledger for ${esc(focus.name)}` : 'Recent ledger'}</h3>
    ${focus ? '<button class="btn sm" data-act="points-focus" data-id="">Show everyone</button>' : ''}</div>
    ${ledger.length ? `<div class="tbl-wrap" style="border:0"><table><tbody>${ledger.map((p) => {
      const m = byId(S.members, p.memberId);
      return `<tr><td class="muted small" style="white-space:nowrap">${fmtShort(p.at)}</td><td>${esc(m ? m.name : '?')}</td><td>${esc(p.reason)}</td>
        <td class="num ${p.delta > 0 ? 'pos' : 'neg'}">${p.delta > 0 ? '+' : ''}${p.delta}</td>
        <td>${isOfficer() && !p.eventId ? `<button class="btn sm" data-act="points-del" data-id="${p.id}" aria-label="Delete entry">×</button>` : ''}</td></tr>`;
    }).join('')}</tbody></table></div>` : '<div class="muted">No entries yet.</div>'}</div>`;
}

/* ================= admin ================= */
// Each Admin panel below is its own small function so features.js can put them in whatever order the
// leadership actually wants, rather than always showing them in this file's own order. "Link old characters
// to Discord players" (the pre-Discord-sign-in migration helper) is not among them, by request - a guild with
// nothing left to link does not need to see it. The route it used to call (/api/admin/link-owner) is untouched
// in server.js in case it is ever needed again; only this page stopped offering a way to reach it.
function adminSignIn() {
  const dc = S.cfg.authMode === 'discord';
  return `<div class="panel"><h3>Sign-in and Discord</h3>
    <p style="margin-top:0">${dc ? 'Members sign in with their Discord account. Officers are the people with an officer role on the Discord server. People outside the guild can apply if you switch that on below.' : '<b>Demo mode:</b> Discord sign-in is not set up, so everybody uses the shared passcodes. See the README, section "Discord setup".'}</p>
    <p class="small muted" style="margin-bottom:10px">Discord bot for direct messages (PINs and reminders): <b>${S.cfg.botOn ? 'on' : 'off'}</b>${S.cfg.botOn ? '' : '. Without it, PINs and reminders are only written to the server log.'}</p>
    <button class="btn" data-act="test-dm">Send me a test message</button>
  </div>`;
}
function adminEventRules() {
  const st = S.settings, hours = (st.reminderMinutes || []).map((m) => Math.round(m / 6) / 10).join(', ');
  const voice = st.attendanceMode === 'voice';
  return `<div class="panel"><h3>Events: sign-ups, attendance and reminders</h3>
    <form data-form="eventrules" class="rules-grid" style="padding-bottom:0">
      <div class="field"><label for="er-mode">How attendance is confirmed</label>
        <select id="er-mode" name="attendanceMode" data-act="attendance-mode-change">
          <option value="pin" ${voice ? '' : 'selected'}>Attendance PIN (Discord DM + typed in)</option>
          <option value="voice" ${voice ? 'selected' : ''}>Shotcaller voice presence (automatic, no PIN)</option>
        </select>
      </div>
      <div class="field" data-attn="pin" ${voice ? 'style="display:none"' : ''}><label for="er-close">Close sign-ups (minutes before start)</label><input id="er-close" name="signupCloseDefault" type="number" min="0" max="10080" value="${st.signupCloseDefault}" ${voice ? '' : 'required'}></div>
      <div class="field" data-attn="pin" ${voice ? 'style="display:none"' : ''}><label for="er-off">Create the PIN (minutes after start, negative = before)</label><input id="er-off" name="pinOffsetMinutes" type="number" min="-1440" max="1440" value="${st.pinOffsetMinutes}" ${voice ? '' : 'required'}></div>
      <div class="field" data-attn="pin" ${voice ? 'style="display:none"' : ''}><label for="er-win">PIN window (minutes players can enter it)</label><input id="er-win" name="pinWindowDefault" type="number" min="1" max="720" value="${st.pinWindowDefault}" ${voice ? '' : 'required'}></div>
      <div class="field" data-attn="voice" ${voice ? '' : 'style="display:none"'}><label for="er-track-off">Voice tracking starts (minutes after the event begins, negative = before)</label><input id="er-track-off" name="voiceTrackStartOffsetMinutes" type="number" min="-1440" max="1440" value="${st.voiceTrackStartOffsetMinutes ?? 0}"></div>
      <div class="field muted small" data-attn="voice" style="align-self:flex-end;padding-bottom:10px${voice ? '' : ';display:none'}">Each track is a quick, fixed check (once, then twice more 10 seconds apart) - anyone seen in any of the three counts as attended. Nothing to configure here.</div>
      <div class="field" data-attn="voice" style="display:flex;flex-direction:column;gap:6px${voice ? '' : ';display:none'}">
        <label style="display:flex;gap:8px;align-items:center;color:var(--text);margin:0"><input type="checkbox" name="voiceAttendanceIgnoreMuted" ${st.voiceAttendanceIgnoreMuted ? 'checked' : ''}> Don't count a player muted (no mic) in voice as attended</label>
        <label style="display:flex;gap:8px;align-items:center;color:var(--text);margin:0"><input type="checkbox" name="voiceAttendanceIgnoreDeafened" ${st.voiceAttendanceIgnoreDeafened ? 'checked' : ''}> Don't count a player deafened (not listening) in voice as attended</label>
      </div>
      <div class="field" data-attn="voice" style="grid-column:1/-1${voice ? '' : ';display:none'}">
        <label>Other channels always tracked (besides whatever Shotcaller creates for the session)</label>
        ${typeof voiceExtraChannelsField === 'function' ? voiceExtraChannelsField(st.voiceTrackExtraChannelIds || []) : ''}
      </div>
      <div class="field"><label for="er-rem">Reminders (hours before the event)</label><input id="er-rem" name="reminderHours" value="${esc(hours)}" placeholder="5, 2"></div>
      <label style="display:flex;gap:8px;align-items:center;color:var(--text);margin:0"><input type="checkbox" name="remindersEnabled" ${st.remindersEnabled ? 'checked' : ''}> Send reminders</label>
      <button class="btn primary">Save</button>
    </form>
    <p class="muted small" style="margin:12px 0 0">${voice
      ? "With voice presence picked, nobody gets sent a PIN any more - a player is marked attended automatically once they're seen in ANY voice channel that belongs to a session an officer started for that event (one of the party channels Shotcaller created, or one of the \"other channels always tracked\" below) - not just their own assigned party's channel, and not only players who were actually placed into a party at all. A bench kept in voice in case someone no-shows, or a late sign-up swapped into a party mid-raid, gets credited exactly the same way as everyone else. An event Shotcaller never gets started for has nobody confirming attendance but an officer's own hand, same as always. Any event can override this guild default either way, in its own edit dialog. The PIN fields above are unused while this is picked, not deleted - switching back to PIN restores them exactly as they were."
      : 'These are the defaults for new events. Each event can override the sign-up close time, the PIN window, and the attendance mode itself in its edit dialog. The PIN is sent by Discord to the leader of every party and to the leadership.'} Reminders go to players who have not answered Going or Can't with any character; "5, 2" means the first reminder 5 hours before the event and the second 2 hours before.</p>
  </div>`;
}
function adminPointsToggle() {
  return `<div class="panel"><h3>Points for attending</h3>
    <label style="display:flex;gap:8px;align-items:center;color:var(--text);margin:0"><input type="checkbox" data-act="points-toggle" ${pointsOn() ? 'checked' : ''}> Give points when members attend events</label>
    <p class="muted small" style="margin-bottom:0">When this is off, attendance is still recorded (and still counts for loot), but nobody receives points. The points fields disappear and the Points page becomes a plain attendance list. Points already given are kept.</p>
  </div>`;
}
function adminPlayersList() {
  const dc = S.cfg.authMode === 'discord', owners = [...new Set(S.members.map((m) => m.owner))];
  return `<div class="panel"><h3>Players (${dc ? S.users.length : owners.length})</h3>
    ${dc ? (S.users.length ? S.users.slice().sort((a, b) => a.name.localeCompare(b.name)).map((u) => `<div class="rule-row">${avatarImg(u)}<b>${esc(u.name)}</b>${u.role === 'officer' ? '<span class="badge-officer">Officer</span>' : ''}<span class="muted small">${S.members.filter((m) => m.owner === u.id).length} characters</span></div>`).join('') : '<span class="muted">Nobody has signed in yet.</span>')
      : `<p class="muted small" style="margin-top:0">Each player is whoever signed in with that display name.</p><div>${owners.sort().map((o) => `<span class="btn sm" style="display:inline-block;margin:0 6px 6px 0;cursor:default">${esc(o)} · ${S.members.filter((m) => m.owner === o).length}</span>`).join('') || '<span class="muted">No one yet.</span>'}</div>`}
  </div>`;
}
// Owner decision P4 (remediation r8 item 2): full backup export/import is administrator-only. Visibility only - the
// server enforces admin.needAdmin on both routes; non-admin officers do not see the panel at all.
function adminBackup() {
  if (!(S.user && S.user.isAdmin === true)) return '';
  return `<div class="panel"><h3>Backup</h3>
    <p class="muted small" style="margin-top:0">Download everything as one file, or restore from a previous download. Restoring replaces all current data.</p>
    <span class="seg"><button class="btn" data-act="export">Download backup</button>
    <label class="btn" style="margin:0;color:var(--text)">Restore from file<input type="file" accept="application/json" data-act="import" class="hidden"></label></span>
  </div>`;
}
// Plain reference text, not a panel: it has no form or button, so it does not need to be collapsible like
// everything else on this page (see the dropdown-conversion hook in features.js, which only touches .panel
// elements with an <h3> - this is neither, on purpose).
function adminCustomizingText() {
  return `<div class="muted small" style="margin:18px 2px 0;padding-top:14px;border-top:1px solid var(--line)">
    <b>Customizing:</b> guild name, roles, weapons, the class name for each weapon pair, ranks, event types (with default points and mandatory flag), loot types and the starting loot rules are in <code>config.json</code>. Restart the server after changing it. Colors and fonts are the variables at the top of <code>public/index.html</code>. Discord settings are environment variables (see the README).
  </div>
  <div class="muted small" style="margin:8px 2px 0">Version: ${esc(S.cfg.version || '?')} powered by Freki</div>`;
}

/* ================= dialog ================= */
function openDialog(html, wide) { const d = $('#dlg'); d.innerHTML = html; d.classList.toggle('wide', !!wide); if (!d.open) d.showModal(); const f = d.querySelector('input,select'); f && f.focus(); autosizeAll(d); }
function closeDialog() { const d = $('#dlg'); if (d.open && typeof canCloseAttendanceReview === 'function' && !canCloseAttendanceReview()) return; if (d.open) d.close(); }
$('#dlg').addEventListener('click', (e) => { if (e.target === e.currentTarget) closeDialog(); });

/* ================= events (delegated) ================= */
document.addEventListener('click', async (e) => {
  document.querySelectorAll('details.menu[open]').forEach((o) => { if (!o.contains(e.target)) o.removeAttribute('open'); });
  const el = e.target.closest('[data-act]'); if (!el || el.tagName === 'SELECT' || el.tagName === 'INPUT') return;
  const d = el.dataset, a = d.act;
  const ev = () => byId(S.events, d.ev || d.id);
  if (ACTIONS[a]) { ACTIONS[a](el, d, e); return; }
  if (a === 'logout') { e.preventDefault(); logout(); }
  else if (a === 'dlg-close') closeDialog();
  else if (a === 'member-new') memberDialog();
  else if (a === 'member-edit') memberDialog(byId(S.members, d.id));
  else if (a === 'goto-add') { e.preventDefault(); location.hash = '#/member'; memberDialog(); }
  else if (a === 'member-delete') {
    const id = $('#dlg form').dataset.id;
    if (confirm('Delete this character, including their points and sign-ups? This cannot be undone. (To keep history, mark them inactive instead.)'))
      act(async () => { await api('/api/members/' + id, 'DELETE'); closeDialog(); }, 'Character deleted');
  }
  else if (a === 'member-kick') {
    // C05 (owner decision 2026-11-28, Option C): a guild exclusion is a human decision made on the evidence - counting vs.
    // ended warnings, approved leave, not-yet-final tracking and corrections are shown before anything can be confirmed.
    let ev;
    try { ev = await api('/api/admin/kick-review/' + encodeURIComponent(d.owner)); } catch (err) { toast(err.message, true); return; }
    const w = ev.warnings || {}, at = ev.attendance;
    const wl = (list) => list.length ? `<ul class="small">${list.map((x) => `<li>${esc(x.reason)} <span class="muted">· ${esc(fmtShort(x.at))} · ${esc({ counting: 'counts', expired: 'expired', removed: x.endedBy === 'system' ? 'withdrawn after a correction' : 'removed' }[x.status] || x.status)}${x.reviewRequestedAt && !x.reviewDecision ? ' · review requested' : ''}</span></li>`).join('')}</ul>` : '<p class="muted small">None.</p>';
    openDialog(`<form data-form="kick-review" data-owner="${esc(d.owner)}" data-name="${esc(d.name)}"><h2>Review before excluding ${esc(d.name)}</h2>
      <p class="muted small">Nothing in GuildHub excludes a player automatically. Check the evidence first: tracking can be incomplete or wrong, approved leave is excluded, and expired, removed or corrected warnings do not count. You can also correct a warning or decide later instead.</p>
      <h3 class="sec">Warnings that count (${w.counting ? w.counting.length : 0}${w.threshold ? ' · loot limit ' + w.threshold : ''})</h3>${wl(w.counting || [])}
      <details><summary class="small">Ended, removed or corrected warnings (${w.ended ? w.ended.length : 0}) - not counted</summary>${wl(w.ended || [])}</details>
      <h3 class="sec">Attendance (last ${at ? at.windowDays : '-'} days)</h3>${at ? `<p class="small">${at.came} of ${at.counted} counted events attended${at.pct !== null ? ' (' + at.pct + '%)' : ''} · ${at.noshow} no-shows · ${at.noreply} without answer · ${at.onLeave} on approved leave · <b>${at.notYetFinal} recent events not final yet</b>${at.baselineActive ? ' · starting baseline still active' : ''}</p>` : '<p class="muted small">No active character.</p>'}
      <h3 class="sec">Leave of absence</h3>${(ev.leaves || []).length ? `<ul class="small">${ev.leaves.map((l) => `<li>${esc(fmtLootDate(l.from))} → ${esc(fmtLootDate(l.to))} · ${esc(l.status)}</li>`).join('')}</ul>` : '<p class="muted small">None.</p>'}
      ${ev.explanations && ev.explanations.pending ? `<p class="small"><b>${ev.explanations.pending} explanation(s) still waiting for a decision.</b></p>` : ''}
      <div class="field"><label for="kr-basis">Basis of the decision</label><select id="kr-basis" name="basis" required><option value="">Choose…</option>${(ev.bases || []).map((b) => `<option value="${esc(b)}">${esc({ conduct: 'Conduct', attendance: 'Attendance (reviewed above)', rules: 'Guild rules', security: 'Security', other: 'Other' }[b] || b)}</option>`).join('')}</select></div>
      <label class="small"><input type="checkbox" name="reviewed" required> I reviewed this evidence. ${esc(d.name)} will be sent to re-apply; their history is kept and their character marked inactive.</label>
      <div class="dlg-actions"><button type="button" class="btn" data-act="dlg-close">Decide later</button><button class="btn danger">Exclude player</button></div></form>`);
  }
  else if (a === 'copy-guestcoach-link') {
    navigator.clipboard?.writeText(d.link).then(() => toast('Link copied')).catch(() => toast('Could not copy - select and copy the link by hand'));
  }
  else if (a === 'guest-invite-revoke') {
    if (confirm('Revoke this invitation? The link stops working at once.')) act(() => api(`/api/admin/guest-invites/${d.id}`, 'DELETE'), 'Invitation revoked');
  }
  else if (a === 'vod-review-delete') {
    if (confirm('Delete your review note? This cannot be undone.')) act(() => api(`/api/vods/${d.vodId}/reviews/${d.reviewId}`, 'DELETE'), 'Review note deleted');
  }
  else if (a === 'guestcoach-remove') {
    if (confirm(`Remove ${d.name} as a guest coach? They lose VOD access immediately and can no longer sign in at all.`)) act(() => api(`/api/guest-coaches/${d.id}`, 'DELETE'), 'Removed');
  }
  else if (a === 'event-new') eventDialog();
  else if (a === 'event-edit') eventDialog(byId(S.events, d.id));
  else if (a === 'event-delete') {
    const id = $('#dlg form').dataset.id, ev0 = byId(S.events, id);
    if (confirm(ev0 && ev0.seriesId ? 'Delete only this date of the recurring event? The other dates stay. (To stop the whole series, use "Edit series" > Delete series.)' : 'Delete this event and the points it awarded?')) act(async () => { await api('/api/events/' + id, 'DELETE'); closeDialog(); location.hash = '#/events'; }, 'Event deleted');
  }
  else if (a === 'duty-cycle') act(() => api('/api/duties/' + d.id, 'PUT', { status: d.s }));
  else if (a === 'duty-del') act(() => api('/api/duties/' + d.id, 'DELETE'));
  else if (a === 'toggle-past') { UI.showPast = !UI.showPast; render(); }
  else if (a === 'rsvp') rsvpNow(d.ev, d.m, d.s);
  else if (a === 'loa-override') act(() => api(`/api/events/${d.ev}/loa-override`, 'POST', { owner: d.owner, override: d.ov === '1' }), d.ov === '1' ? 'Marked as attending despite the leave.' : 'Leave override removed.');
  else if (a === 'parties-build') {
    const e2 = ev(); if (e2.parties.length && !confirm('Replace the current parties?')) return;
    const p = autoParties(e2);
    if (!p.length) return toast('Nobody has signed up as Going yet.', true);
    p.forEach((q, i) => { if (e2.parties[i]) q.name = e2.parties[i].name; }); // keep names you already chose
    act(() => api(`/api/events/${e2.id}/parties`, 'POST', { parties: p }), 'Parties built');
  }
  else if (a === 'parties-fold') {
    const key = 'parties-' + d.id;
    const was = (UI.fold && Object.prototype.hasOwnProperty.call(UI.fold, key)) ? UI.fold[key] : !isMobileViewport();
    (UI.fold = UI.fold || {})[key] = !was;
    render();
  }
  else if (a === 'party-add') mutateParties(el, (ps) => ps.push({ name: `Party ${ps.length + 1}`, members: [] }));
  else if (a === 'party-del') {
    const list = partiesOf(d.kind, Number(d.owner));
    if (list[Number(d.i)].members.length && !confirm('Remove this party? Its members become unassigned.')) return;
    mutateParties(el, (ps, i) => ps.splice(i, 1));
  }
  else if (a === 'preset-new') {
    const name = prompt('Name for the new preset', 'Siege line-up');
    if (name && name.trim()) act(async () => { const r = await api('/api/presets', 'POST', { name, parties: [{ name: 'Party 1', members: [] }] }); UI.presetId = r.id; }, 'Preset created');
  }
  else if (a === 'preset-from-event') {
    const e2 = ev(); const name = prompt('Name for this preset', e2.title);
    if (name && name.trim()) act(async () => { const r = await api('/api/presets', 'POST', { name, parties: e2.parties }); UI.presetId = r.id; }, 'Saved. Find it under Parties.');
  }
  else if (a === 'rule-add') usePresetForType(Number(d.id), $('#rule-type').value, false);
  else if (a === 'rule-reapply') usePresetForType(Number(d.id), d.type, true);
  else if (a === 'rule-stop') act(() => api('/api/preset-rules/' + encodeURIComponent(d.type), 'DELETE'), 'Stopped. Existing events keep their parties.');
  else if (a === 'preset-dup') { const p = byId(S.presets, d.id); act(async () => { const r = await api('/api/presets', 'POST', { name: p.name + ' (copy)', description: p.description, parties: p.parties }); UI.presetId = r.id; }, 'Preset duplicated'); }
  else if (a === 'preset-del') { if (confirm('Delete this preset? Events that already use it keep their parties.')) act(async () => { await api('/api/presets/' + d.id, 'DELETE'); UI.presetId = null; }, 'Preset deleted'); }
  else if (a === 'cal-prev' || a === 'cal-next') {
    const dir = a === 'cal-next' ? 1 : -1, rw = wall(UI.calRef || Date.now()), r = new Date(rw.y, rw.m - 1, rw.d);
    const t = UI.calView === 'month' ? new Date(r.getFullYear(), r.getMonth() + dir, 1) : UI.calView === 'day' ? new Date(r.getFullYear(), r.getMonth(), r.getDate() + dir) : new Date(r.getFullYear(), r.getMonth(), r.getDate() + 7 * dir);
    UI.calRef = dayRef(t.getFullYear(), t.getMonth() + 1, t.getDate());
    render();
  }
  else if (a === 'cal-today') { UI.calRef = null; render(); }
  else if (a === 'cal-view') { UI.calView = d.v; render(); }
  else if (a === 'cal-week') { UI.calView = 'week'; UI.calRef = Date.parse(tzToIso(d.date + 'T12:00')); render(); }
  else if (a === 'loot-today') act(() => api('/api/settings', 'PUT', { lootFrom: '' }), 'Counting back from today');
  else if (a === 'loot-all') { UI.lootOnlyOk = !UI.lootOnlyOk; render(); }
  else if (a === 'loot-compare-clear') { UI.lootCompare = []; render(); }
  else if (a === 'loot-compare-pick') {
    const id = Number(d.id);
    UI.lootCompare = UI.lootCompare.includes(id) ? UI.lootCompare.filter((x) => x !== id) : [...UI.lootCompare, id];
    render();
  }
  else if (a === 'loot-give') { UI.lootMember = d.id; if(UI.lootDraftOwner===S.user.key && UI.lootDraft)UI.lootDraft.memberId=d.id; }
  else if (a === 'test-dm') act(async () => { const r = await api('/api/admin/test-dm', 'POST', {}); if (!r.ok) throw new Error(r.error || 'The message could not be sent.'); toast('Test message sent. Check your Discord messages.'); });
  else if (a === 'link-owner') act(async () => { const r = await api('/api/admin/link-owner', 'POST', { from: d.from, to: $('#lk-' + d.i).value }); toast(`${r.moved} characters linked`); });
  else if (a === 'pin-send') act(() => api(`/api/events/${d.id}/pin/send`, 'POST', { mode: d.mode }), d.mode === 'new' ? 'New PIN created and sent' : d.mode === 'reopen' ? 'PIN window reopened' : 'PIN sent');
  else if (a === 'voicetrack-start') {
    if (!confirm('Sure to start tracking now?')) return;
    act(() => api(`/api/events/${d.id}/voice-track/start`, 'POST', {}), 'Tracking started');
  }
  else if (a === 'voicetrack-restart') {
    if (!confirm('Reset this event\'s attendance all the way back to never-tracked (including any hand correction) and start a fresh track?')) return;
    act(() => api(`/api/events/${d.id}/voice-track/restart`, 'POST', {}), 'Tracking reset and restarted');
  }
  else if (a === 'voicetrack-seen') { try { voiceSeenDialog(await api(`/api/events/${Number(d.id)}/tracking-state`)); } catch(err) { toast(err.message,true); } }
  // Used to be a client-only flag that just pretended this event was tracked, forcing the 6-state editor open
  // without actually saving anything - which vanished the moment the page refreshed (or anyone else's refresh
  // raced it). This is a real save instead: an empty roll call (everyone starts as a no-show) that genuinely
  // sets attendanceTracked server-side, so the 6-state editor that appears next is editing something real.
  else if (a === 'roster-force-edit') act(() => api(`/api/events/${d.id}/attendance`, 'POST', { memberIds: [] }), 'Attendance marked as tracked - mark who actually showed up below, then save again');
  else if (a === 'att-correct') { const evn = byId(S.events, Number(d.id)); if (evn) attCorrectDialog(evn); }
  else if (a === 'att-correct-save') {
    const ids = [...document.querySelectorAll('[data-att-correct-id]')].filter((c) => c.checked).map((c) => Number(c.dataset.attCorrectId));
    act(async () => { await api(`/api/events/${d.id}/attendance`, 'POST', { memberIds: ids }); closeDialog(); }, 'Attendance corrected');
  }
  else if (a === 'roster-save') {
    const evn = byId(S.events, d.id);
    if (!evn) return;
    // Reads the live DOM, not S.events - every row's <select> already holds whatever the admin last picked for
    // it, staged and unsaved (see CHANGES['roster-stage']). The attended list is always sent in full (same as
    // the old Attendance panel always did - "saving again updates points automatically"); RSVP changes go
    // through one at a time, and only for rows that actually differ from what the server already has, so
    // leaving 59 of 60 rows untouched doesn't fire 59 pointless requests.
    const rows = [...document.querySelectorAll(`select[data-act="roster-stage"][data-ev="${d.id}"]`)];
    // Preserve credits outside the rendered rows (for example members hidden by leave).
    const visibleIds=new Set(rows.map(sel=>Number(sel.dataset.m)));
    const attendedIds = evn.attended.filter(id=>!visibleIds.has(id)), rsvpChanges = [];
    for (const sel of rows) {
      const mId = Number(sel.dataset.m), picked = ROSTER6[sel.value] || ROSTER6.noreply;
      if (picked.attended) attendedIds.push(mId);
      const curRsvp = evn.rsvps[mId] === 'yes' ? 'yes' : evn.rsvps[mId] === 'no' ? 'no' : 'none';
      if (curRsvp !== picked.rsvp) rsvpChanges.push({ memberId: mId, status: picked.rsvp });
    }
    // Not routed through act() - that shows one single toast and skips the refresh entirely on any thrown
    // error, and attendance can genuinely still be saved even when an RSVP correction alongside it fails, so
    // "it threw" must not mean "nothing happened, don't bother refreshing".
    (async () => {
      try {
        // Attendance first, always - it's the whole point of this save, and losing it because some unrelated
        // RSVP correction below happened to fail would be far worse than the other way round. RSVP changes
        // are then tried one at a time rather than stopping at the first failure, so one row's problem
        // (closed sign-ups refusing a non-officer, say) doesn't also cost every OTHER row's correction that
        // would have gone through fine on its own.
        await api(`/api/events/${d.id}/attendance`, 'POST', { memberIds: attendedIds, scopeMemberIds:[...visibleIds] });
        const failed = [];
        for (const c of rsvpChanges) {
          try { await api(`/api/events/${d.id}/rsvp`, 'POST', c); }
          catch (e) { failed.push(`${(byId(S.members, c.memberId) || {}).name || c.memberId}: ${e.message}`); }
        }
        if (!failed.length && UI.eventAttendanceDrafts) delete UI.eventAttendanceDrafts[d.id];
        toast(failed.length ? `Attendance saved, but ${failed.length} RSVP ${failed.length === 1 ? 'change' : 'changes'} failed - ${failed.join('; ')}` : 'Attendance saved', failed.length > 0);
      } catch (e) { toast(e.message, true); }
      await refresh(true);
    })();
  }
  else if (a === 'attendance-undo') {
    if (!confirm('Undo all saved attendance for this event? This puts it back to how it was before it was ever tracked, undoing every save made since - not just the last one.')) return;
    act(() => api(`/api/events/${d.id}/attendance/undo`, 'POST', {}), 'Attendance undone');
  }
  // Disabling the button the instant it's clicked (before the request even goes out) is what actually stops
  // a second click from firing a second send - sending reminders can take a moment (a Discord message per
  // player who hasn't answered), and without this, someone who doesn't see an immediate reaction just clicks
  // again, and again, each one firing its own batch of reminders. Restored in a .finally so a failed send
  // (network hiccup, etc.) doesn't leave the button stuck disabled forever.
  else if (a === 'reminder-send') {
    el.disabled = true; const t = el.textContent; el.textContent = 'Sending…';
    act(() => api(`/api/events/${d.id}/reminders/send`, 'POST', {}), 'Reminder sent').finally(() => { el.disabled = false; el.textContent = t; });
  }
  else if (a === 'reminder-send-day') {
    el.disabled = true; const t = el.textContent; el.textContent = 'Sending…';
    const ev = byId(S.events, d.id);
    const ids = S.events.filter((e) => wallKey(new Date(e.start).getTime()) === wallKey(new Date(ev.start).getTime()) && new Date(e.start) > Date.now()).map((e) => e.id);
    act(() => api('/api/events/reminders/send-many', 'POST', { ids }), `Reminders sent for ${ids.length} events`).finally(() => { el.disabled = false; el.textContent = t; });
  }
  else if (a === 'loot-proof') act(() => api(`/api/loot/${d.id}/proof`, 'PUT', { confirmed: d.on === '1' }), d.on === '1' ? 'Proof of use confirmed' : 'Confirmation removed');
  else if (a === 'loot-edit') lootDialog(byId(S.loot, d.id));
  else if (a === 'loot-delete') { if (confirm('Delete this loot entry?')) act(async () => { await api('/api/loot/' + d.id, 'DELETE'); closeDialog(); }, 'Entry deleted'); }
  else if (a === 'm-leader') mutateParties(el, (ps, i) => { ps[i].leader = ps[i].leader === Number(d.m) ? null : Number(d.m); });
  else if (a === 'm-remove') { const mid = Number(d.m); mutateParties(el, (ps) => ps.forEach((p) => { p.members = p.members.filter((x) => x !== mid); if (p.leader === mid) p.leader = null; if (p.builds) delete p.builds[mid]; })); }
  else if (a === 'm-build') { const mid = Number(d.m); mutateParties(el, (ps, i) => { ps[i].builds = ps[i].builds || {}; if (d.b === 'main') delete ps[i].builds[mid]; else ps[i].builds[mid] = d.b; }); }
  else if (a === 'm-move') { const mid = Number(d.m), to = Number(d.to); mutateParties(el, (ps) => { const carried = (ps.find((p) => p.members.includes(mid)) || {}).builds?.[mid]; ps.forEach((p) => { p.members = p.members.filter((x) => x !== mid); if (p.leader === mid) p.leader = null; if (p.builds) delete p.builds[mid]; }); ps[to].members.push(mid); if (carried) (ps[to].builds = ps[to].builds || {})[mid] = carried; }); }
  else if (a === 'p-clear') mutateParties(el, (ps, i) => { ps[i].members = []; ps[i].leader = null; ps[i].builds = {}; });
  // Always forces the explicit opposite of whatever the party currently reads as (ph in partyCard) - so this
  // can override the automatic 3-or-fewer rule in either direction, not just toggle a flag that rule ignores.
  // Reads the effective state BEFORE flipping placeholderOverride on - otherwise partyIsPlaceholder() would
  // read back the override itself as already active and compute against the wrong (stale) placeholder value.
  else if (a === 'party-placeholder-toggle') mutateParties(el, (ps, i) => { const was = partyIsPlaceholder(ps[i]); ps[i].placeholderOverride = true; ps[i].placeholder = !was; });
  else if (a === 'p-left' || a === 'p-right') mutateParties(el, (ps, i) => { const j = i + (a === 'p-right' ? 1 : -1); if (j >= 0 && j < ps.length) [ps[i], ps[j]] = [ps[j], ps[i]]; });
  else if (a === 'cal-day') { if (!e.target.closest('a,button,.wk-ev,.cal-ev,.day-card') && isOfficer()) eventDialog(null, d.date); }
  else if (a === 'points-focus') { UI.pointsFocus = d.id ? Number(d.id) : null; render(); }
  else if (a === 'points-del') { if (confirm('Delete this ledger entry?')) act(() => api('/api/points/' + d.id, 'DELETE')); }
  else if (a === 'export') {
    try {
      const data = await api('/api/export');
      const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
      const l = document.createElement('a'); l.href = url; l.download = `guild-backup-${new Date().toISOString().slice(0, 10)}.json`; l.click();
      URL.revokeObjectURL(url);
    } catch (er) { toast(er.message, true); }
  }
});

document.addEventListener('change', (e) => {
  const el = e.target;
  if (CHANGES[el.dataset.act]) { CHANGES[el.dataset.act](el); return; }
  if (el.dataset.ui) { const value = el.type === 'checkbox' ? el.checked : el.value; if (UI[el.dataset.ui] === value) return; UI[el.dataset.ui] = value; render(); }
  else if (el.dataset.act === 'party-rename') mutateParties(el, (ps, i) => { ps[i].name = el.value.trim() || `Party ${i + 1}`; });
  else if (el.dataset.act === 'points-toggle') act(() => api('/api/settings', 'PUT', { pointsEnabled: el.checked }), el.checked ? 'Points are on' : 'Points are off');
  else if (el.dataset.act === 'rsvp-row') rsvpNow(el.dataset.ev, el.dataset.m, el.value);
  // Once attendance is tracked, the roster's 6-state dropdowns stage locally only - see rosterRow() - so this
  // just keeps the row's own colour in sync with whatever is currently picked. Nothing is sent to the server
  // until "Save attendance" (ACTIONS['roster-save']) is clicked.
  else if (el.dataset.act === 'roster-stage') {
    el.dataset.rst = el.value;
    (UI.eventAttendanceDrafts ||= {})[el.dataset.ev] ||= {};
    UI.eventAttendanceDrafts[el.dataset.ev][el.dataset.m] = el.value;
  }
  else if (el.dataset.act === 'loot-date') act(() => api('/api/settings', 'PUT', { lootFrom: el.value }), 'Loot window updated');
  else if (el.dataset.act === 'preset-load') {
    const evn = byId(S.events, el.dataset.ev), p = byId(S.presets, el.value);
    if (!p) return;
    if (evn.parties.length && !confirm('Replace this event\'s parties with the preset?')) { el.value = ''; return; }
    act(() => api(`/api/events/${evn.id}/parties`, 'POST', { parties: clone(p.parties) }), 'Preset loaded');
  }
  else if (el.dataset.act === 'preset-forever') { const evn = byId(S.events, el.dataset.ev), id = Number(el.value); el.value = ''; if (id) usePresetForType(id, evn.type, false); }
  else if (el.dataset.act === 'preset-apply') {
    const evn = byId(S.events, el.value), p = byId(S.presets, el.dataset.id);
    if (!evn) return;
    if (evn.parties.length && !confirm(`Replace the parties already set on "${evn.title}"?`)) { el.value = ''; return; }
    act(() => api(`/api/events/${evn.id}/parties`, 'POST', { parties: clone(p.parties) }), `Loaded into ${evn.title}`);
  }
  else if (el.dataset.act === 'preset-rename') act(() => api('/api/presets/' + el.dataset.id, 'PUT', { name: el.value }));
  else if (el.dataset.act === 'preset-desc') act(() => api('/api/presets/' + el.dataset.id, 'PUT', { description: el.value }));
  else if (el.dataset.act === 'party-note-save') act(() => api('/api/party-builder-note', 'PUT', { note: el.value }));
  else if (el.dataset.act === 'guestcoach-class') act(() => api(`/api/guest-coaches/${el.dataset.id}/class`, 'PUT', { class: el.value }), 'Updated');
  else if (el.name === 'primaryWeapon' || el.name === 'secondaryWeapon') {
    const f = el.form, c = classFor(f.elements.primaryWeapon.value, f.elements.secondaryWeapon.value);
    $('#class-preview').textContent = classPreviewText(f.elements.primaryWeapon.value, f.elements.secondaryWeapon.value);
  }
  else if (el.dataset.act === 'import') {
    const f = el.files[0]; if (!f) return;
    if (!confirm('Restoring replaces ALL current data with the contents of this file. Continue?')) { el.value = ''; return; }
    f.text().then((t) => act(() => api('/api/import', 'POST', JSON.parse(t)), 'Backup restored')).catch(() => toast('That file could not be read.', true));
  }
  else if (el.id === 'ev-type') {
    if(el.form && el.form.querySelector('#ev-artwork-preview'))previewEventArtwork(el.form);
    if ($('#ev-pts')) $('#ev-pts').value = el.selectedOptions[0].dataset.pts;
    $('#ev-mand').checked = el.selectedOptions[0].dataset.mand === '1';
    if ($('#ev-pin')) $('#ev-pin').checked = $('#ev-mand').checked;   // follows the type's default too, same as Mandatory - still a separate switch from here
  }
});
document.addEventListener('input', (e) => {
  if (e.target.matches('textarea[data-autogrow]')) autosizeTextarea(e.target);
  if (e.target.matches('textarea[data-counts]')) {
    const c = document.getElementById(e.target.id + '-count');
    if (c) c.textContent = `${e.target.value.length} / ${e.target.maxLength}`;
  }
  const k = e.target.dataset.ui;
  if (k === 'rosterQ' || k === 'lootQ' || k === 'lootCompareQ' || k === 'vodLibraryQ' || k === 'reqQ' || k === 'leaveQ' || k === 'warnQ' || k === 'approvalQ') {
    UI[k] = e.target.value; const pos = e.target.selectionStart;
    if (k === 'rosterQ' && $('#roster-results')) {
      const template = document.createElement('template'); template.innerHTML = viewRoster();
      $('#roster-results').innerHTML = template.content.querySelector('#roster-results').innerHTML;
      const reset = document.querySelector('.roster-toolbar [data-act=roster-reset]');
      if (reset) reset.hidden = !(['rosterQ','rosterRole','rosterWeapon','rosterMode','rosterTag','rosterCoachClass','rosterEvent'].some(key => UI[key]) || UI.rosterInactive);
      return;
    }
    render();
    const i = $(`[data-ui=${k}]`); i.focus(); i.setSelectionRange(pos, pos);
  }
});

document.addEventListener('submit', async (e) => {
  const f = e.target.closest('form[data-form]'); if (!f) return;
  e.preventDefault();
  const kind = f.dataset.form, id = f.dataset.id;
  const fd = Object.fromEntries(new FormData(f));
  if (FORMS[kind]) { FORMS[kind](f, fd, id); return; }
  if (kind === 'login') {
    try {
      const r = await api('/api/login', 'POST', fd);
      token = r.token; localStorage.setItem('gh_token', token);
      $('#login-err').textContent = ''; await start();
    } catch (er) { $('#login-err').textContent = er.message; }
  } else if (kind === 'member') {
    fd.active = f.elements.active.checked;
    fd.questlogs = collectLinks(f); delete fd.ql_label; delete fd.ql_url;
    let pending = [];
    if (await act(async () => { const r = await api(id ? '/api/members/' + id : '/api/members', id ? 'PUT' : 'POST', fd); pending = r.approvalPending || []; closeDialog(); }))
      toast(pending.length ? `Saved. Waiting for the leadership to approve: ${pending.join(', ')}.` : 'Character saved');
  } else if (kind === 'event') {
    fd.start = tzToIso(fd.start, guildTz());    // the "Starts" field is always typed in the guild's own zone (see guildTz())
    fd.mandatory = f.elements.mandatory.checked;
    fd.pinEnabled = f.elements.pinEnabled.checked;
    fd.reminders = f.elements.reminders.checked;
    if (f.elements.shotcallerAutoStart) fd.shotcallerAutoStart = f.elements.shotcallerAutoStart.checked;
    act(async () => {
      const r = await api(id ? '/api/events/' + id : '/api/events', id ? 'PUT' : 'POST', fd);
      closeDialog(); location.hash = '#/events/' + r.id;
    }, 'Event saved');
  } else if (kind === 'eventrules') {
    const mins = String(fd.reminderHours || '').split(/[,;]/).map((x) => x.trim()).filter(Boolean).map((x) => Math.round(parseFloat(x) * 60));
    if (mins.some((n) => !Number.isFinite(n))) return toast('Reminders: type hours separated by commas, for example 5, 2', true);
    const payload = {
      attendanceMode: fd.attendanceMode,
      voiceTrackStartOffsetMinutes: fd.voiceTrackStartOffsetMinutes,
      voiceAttendanceIgnoreMuted: !!f.elements.voiceAttendanceIgnoreMuted && f.elements.voiceAttendanceIgnoreMuted.checked,
      voiceAttendanceIgnoreDeafened: !!f.elements.voiceAttendanceIgnoreDeafened && f.elements.voiceAttendanceIgnoreDeafened.checked,
      signupCloseDefault: fd.signupCloseDefault, pinOffsetMinutes: fd.pinOffsetMinutes, pinWindowDefault: fd.pinWindowDefault,
      reminderMinutes: mins, remindersEnabled: f.elements.remindersEnabled.checked,
    };
    // Only touch the saved extra-channels list when the picker actually rendered real checkboxes (the bot's
    // channel list was loaded) - otherwise there is nothing to read, and sending an empty array here would
    // silently wipe out a previously-saved list just because nobody clicked "Load channel list" first.
    if (f.querySelector('input[name=vtxc]')) payload.voiceTrackExtraChannelIds = [...f.querySelectorAll('input[name=vtxc]:checked')].map((i) => i.value);
    act(() => api('/api/settings', 'PUT', payload), 'Saved');
  } else if (kind === 'pin') {
    act(() => api(`/api/events/${f.dataset.ev}/pin`, 'POST', { memberId: f.dataset.m, pin: fd.pin }), 'Attendance recorded');
  } else if (kind === 'loot') {
    act(async () => { await api('/api/loot', 'POST', fd); UI.lootMember = fd.memberId; UI.lootDate = fd.date; UI.lootFormType = fd.type; }, 'Loot added').then(() => { const i = $('#lf-i'); if (i) i.focus(); });
  } else if (kind === 'loot-edit') {
    act(async () => { await api('/api/loot/' + id, 'PUT', fd); closeDialog(); }, 'Entry saved');
  } else if (kind === 'lootrules') {
    act(() => api('/api/settings', 'PUT', fd), 'Loot rules saved');
  } else if (kind === 'duty') {
    act(() => api('/api/duties', 'POST', { memberId: id, text: fd.text }), 'Task added');
  } else if (kind === 'points') {
    act(async () => { await api('/api/points', 'POST', fd); }, 'Entry added');
  }
});

/* ================= boot ================= */
// C09 (INS-026, SupportAI UI): only SupportAI views answer 409 "blocked" (anonymization not established). Show that as
// blocked - no override, no preview, no data - instead of an unexplained sign-in screen.
function showSupportBlocked() {
  if (!S.cfg || typeof S.cfg !== 'object' || S.cfg.blocked) S.cfg = { authMode: 'discord' };
  showLogin();
  $('#login-discord').classList.add('hidden'); $('#login-passcode').classList.add('hidden');
  $('#login-err').textContent = 'Blocked: anonymization of this technical view is not established (INS-026). No override or preview is available.';
  // R11 (C09 D3): the blocked session can still sign out (existing POST /api/logout through logout()).
  let out = $('#login-signout');
  if (!out) { out = document.createElement('button'); out.type = 'button'; out.id = 'login-signout'; out.className = 'btn'; out.dataset.act = 'support-blocked-logout'; out.textContent = 'Sign out'; $('#login-err').after(out); }
  out.classList.remove('hidden');
}
ACTIONS['support-blocked-logout'] = (el, d, e) => { e.preventDefault(); $('#login-err').textContent = ''; logout(); };
async function start() {
  try { await refresh(true); }
  catch (e) { return e && e.status === 409 ? showSupportBlocked() : showLogin(); }
  $('#login').classList.add('hidden'); $('#app').classList.remove('hidden');
  const pending = localStorage.getItem('gh_pending_hash');
  if (S.user?.support === true) { localStorage.removeItem('gh_pending_hash'); location.hash = '#/diagnostics'; }   // C09: SupportAI
  else if (pending) { localStorage.removeItem('gh_pending_hash'); location.hash = pending; }
  else if (!location.hash) location.hash = '#/dashboard';
  render();
}
(async () => {
  const cfgRes = await fetch('/api/config');
  S.cfg = await cfgRes.json();
  if (cfgRes.status === 409) return showSupportBlocked();   // C09: SupportAI configuration view blocked (INS-026)
  applyBranding();
  if (token || S.cfg.authMode === 'discord' || S.cfg.supportLogin) await start(); else showLogin();
  setInterval(() => { if (S.user && !document.hidden) refresh().catch(() => {}); }, 30000);
})();

VIEWS.dashboard = () => viewDashboard();
VIEWS.loot = () => viewLoot();
// A player's current class, the same way everywhere else in the app resolves it (their active character's two
// weapons) - a VOD's class folder is therefore whatever its owner currently plays, not whatever they played
// when it was posted. Someone who has respecced moves to their new class folder automatically, the same way
// they move in and out of a coach's roster elsewhere.
function classOfOwner(owner) {
  const m = S.members.find((x) => x.owner === owner && x.active);
  return m ? classFor(m.primaryWeapon, m.secondaryWeapon) : '';
}
// A VOD's own ownerClass/ownerName (set server-side, in coachingState) is always preferred over looking the
// owner up in S.members/S.users - those lists are empty for a guest coach (an applicant, never a member), who
// would otherwise see every VOD land in "Other" with no name at all. Falling back to the old lookup keeps this
// working exactly as before for everyone else, in case either field is ever missing.
const vodOwnerClass = (v) => v.ownerClass || classOfOwner(v.owner) || '';
const vodOwnerName = (v) => v.ownerName || ownerName(v.owner);
function viewVods() {
  const all = S.vods || [], q = (UI.vodLibraryQ || '').trim().toLowerCase();
  const vods = all.filter(v => (!q || [v.title, vodOwnerName(v), vodOwnerClass(v), v.note, v.type].join(' ').toLowerCase().includes(q)) && (!UI.vodLibraryType || v.type === UI.vodLibraryType) && (!UI.vodLibraryStatus || (UI.vodLibraryStatus === 'finished' ? v.finished : !v.finished)));
  const byClass = new Map();
  for (const v of vods) { if (v.spectator) continue; const cls = vodOwnerClass(v) || 'Other'; if (!byClass.has(cls)) byClass.set(cls, []); byClass.get(cls).push(v); }
  const folders = [...byClass].sort(([a], [b]) => (a === 'Other') - (b === 'Other') || a.localeCompare(b));
  const spectator = vods.filter(v => v.spectator);
  return `<section class="vod-library"><div class="page-head"><div><h1>VODs</h1><div class="muted">Your footage. Your class. Your next improvement.</div></div><button class="btn primary" data-act="vod-post-open">+ Post a VOD</button></div>
    <div class="panel vod-library-filters"><input aria-label="Search recordings or players" placeholder="Search recordings or players…" data-ui="vodLibraryQ" value="${esc(UI.vodLibraryQ || '')}"><select aria-label="Recording type" data-ui="vodLibraryType">${opts(S.cfg.vodTypes || [], UI.vodLibraryType || '', 'All types')}</select><select aria-label="Review status" data-ui="vodLibraryStatus"><option value="">All review states</option><option value="finished" ${UI.vodLibraryStatus === 'finished' ? 'selected' : ''}>Finished</option><option value="unfinished" ${UI.vodLibraryStatus === 'unfinished' ? 'selected' : ''}>Not finished</option></select><span class="muted small">${vods.length} of ${all.length} recordings</span></div>
    ${spectator.length ? vodClassFolder('Spectator PoV', spectator, true) : ''}
    ${folders.map(([cls, list], i) => vodClassFolder(cls, list, false, i === 0)).join('')}
    ${!vods.length ? `<div class="empty">${all.length ? 'No recordings match your filters.' : 'No VODs yet. Post a YouTube link to get started.'}</div>` : ''}</section>`;
}
function vodClassFolder(label, vods, spectator = false, first = false) {
  const classDef = !spectator && (S.cfg.classes || []).find(c => c.name === label);
  const icons = classDef ? `<span class="wicons">${classDef.weapons.map(weaponIcon).join('')}</span>` : '<span class="vod-collection-symbol" aria-hidden="true">▷</span>';
  const byOwner = new Map();
  for (const v of vods) { if (!byOwner.has(v.owner)) byOwner.set(v.owner, []); byOwner.get(v.owner).push(v); }
  const groups = [...byOwner].map(([owner, list]) => ({owner, list: list.slice().sort((a,b) => String(b.recordedDate || '').localeCompare(String(a.recordedDate || '')) || b.id-a.id)})).sort((a,b) => vodOwnerName(a.list[0]).localeCompare(vodOwnerName(b.list[0])));
  const key = 'vod-collection-' + encodeURIComponent(label), open = (UI.vodLibraryQ || '').trim() || (UI.fold?.[key] ?? first);
  return `<details class="vod-collection" data-fold="${esc(key)}" ${open ? 'open' : ''}><summary>${icons}<strong>${esc(label)}</strong><span class="muted small">${vods.length} recordings · ${groups.length} players</span></summary><div class="vod-collection-body">${groups.map(g => vodFolder(g.owner,g.list)).join('')}</div></details>`;
}
function vodFolder(owner, list) {
  return `<section class="vod-player-group"><h3>${esc(vodOwnerName(list[0]))}<span class="muted small">${list.length} recordings</span></h3>${list.map(vodRow).join('')}</section>`;
}
function vodPostDialog() {
  const coach = S.isCoach, students = S.myStudents || [], studentNames = S.myStudentNames || {};
  const postFor = coach ? [{ key: S.user.key, label: 'Myself' }, ...students.map((k) => ({ key: k, label: studentNames[k] || ownerName(k) }))] : null;
  const defType = S.cfg.vodTypes[0], needsEnemy = S.cfg.vodTypesWithEnemy.includes(defType);
  openDialog(`<form data-form="vod-post"><h2>Post a VOD</h2>
      ${coach ? `<div class="field"><label for="vf-for">For</label><select id="vf-for" name="owner">${postFor.map((o) => `<option value="${esc(o.key)}">${esc(o.label)}</option>`).join('')}</select></div>` : ''}
      <div class="field"><label for="vf-url">YouTube link</label><input id="vf-url" name="url" placeholder="https://youtu.be/..." required></div>
      <div class="row">
        <div class="field"><label for="vf-type">Type</label><select id="vf-type" name="type" data-act="vod-type">${opts(S.cfg.vodTypes, defType)}</select></div>
        <div class="field"><label for="vf-date">Date of recording</label><input id="vf-date" name="recordedDate" type="date" required value="${esc(todayTz())}"></div>
      </div>
      <div class="field slidefield ${needsEnemy ? '' : 'off'}" id="vf-enemy-field"><label for="vf-enemy">Enemy guild</label><input id="vf-enemy" name="enemyGuild" maxlength="60"></div>
      <div class="field"><label for="vf-note">Note (optional)</label><textarea id="vf-note" name="note" maxlength="500" placeholder="Anything worth pointing out"></textarea></div>
      <label style="display:flex;gap:8px;align-items:center;color:var(--text);margin-bottom:12px"><input type="checkbox" name="spectator" id="vf-spectator"> Spectator/overview recording (not one player's own view - goes in its own folder, not a class folder)</label>
      <div class="dlg-actions"><button type="button" class="btn" data-act="dlg-close">Cancel</button><button class="btn primary">Post</button></div>
    </form>`);
}
ACTIONS['vod-post-open'] = () => vodPostDialog();
function fmtVodTimestamp(seconds) {
  const n = Math.max(0, Number(seconds) || 0), total = Math.floor(n);
  const h = Math.floor(total / 3600), m = Math.floor((total % 3600) / 60), sec = total % 60;
  return h ? `${h}:${pad(m)}:${pad(sec)}` : `${m}:${pad(sec)}`;
}
// Just the "Coaching points" list - pulled out of viewVodReview so it can also be redrawn on its own (see
// vodPatchReview below), without touching the player/iframe next to it.
function vodToolIcon(name) {
  const paths = {
    pen: 'M15 4l5 5M4 20l4-1L20 7a2.8 2.8 0 0 0-4-4L4 15z',
    clear: 'M3 6h18M9 6V3h6v3M5 6l1 15h12l1-15M10 10v7M14 10v7',
    expand: 'M8 3H3v5M16 3h5v5M21 16v5h-5M8 21H3v-5',
    plus: 'M12 5v14M5 12h14'
  };
  return `<svg class="vod-tool-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${paths[name] || paths.plus}"/></svg>`;
}
function vodMarkerPanelHtml(v) {
  const markers = Array.isArray(v.markers) ? v.markers : [];
  return `<div class="vod-points-count muted small">${markers.length} saved ${markers.length === 1 ? 'point' : 'points'}</div>
      ${markers.length ? `<div class="vod-marker-list">${markers.map((m) => `<div class="vod-marker" data-marker-row="${m.id}">
        <button type="button" class="vod-marker-jump" data-act="vod-marker-jump" data-marker-id="${m.id}" title="Jump to ${fmtVodTimestamp(m.timestamp)}">
          <span class="vod-marker-time">${fmtVodTimestamp(m.timestamp)} <span class="muted small" style="font-weight:400">${esc(m.createdByName || m.createdBy)}</span></span><span class="vod-marker-note">${esc(m.note)}</span>
        </button>
        ${(m.canEdit ?? v.canManage) ? `<details class="menu vod-marker-actions"><summary aria-label="Actions for coaching point at ${fmtVodTimestamp(m.timestamp)}">⋯</summary><div class="menu-list"><button type="button" class="danger" data-act="vod-marker-delete" data-marker-id="${m.id}">Delete coaching point</button></div></details>` : ''}
      </div>`).join('')}</div>` : '<div class="empty">No coaching points yet.</div>'}`;
}
function vodReviewSubtitle(v) {
  const visText = v.visibility === 'everyone' ? 'Shared with everyone' : v.visibility === 'class' ? `Shared with ${esc(v.visibleClass)}` : 'Private';
  return `<span>${esc(vodOwnerName(v))}</span><span class="vod-visibility-badge">${visText}</span>${v.note ? '<span class="vod-header-note">' + esc(v.note) + '</span>' : ''}`;
}
// A small checkmark next to the title wherever the VOD is listed or opened - driven by the coach's own
// "Mark as finished" toggle (see vodReviewsPanelHtml), not by whether a review note has been written: writing
// one is not the same thing as being done with the VOD, and this badge should only mean the latter.
function vodReviewedBadge(v) { return v.finished ? '<span class="vod-reviewed-badge" title="Marked as finished">✓</span>' : ''; }
function vodReviewEntryHtml(v, r) {
  return `<div class="vod-review-entry">
    <div class="vod-review-entry-head"><b>${esc(r.byName)}</b> <span class="muted small">${esc(fmtShort(r.at))}${r.editedAt ? ' · edited' : ''}</span></div>
    <div class="vod-review-entry-note">${esc(r.note)}</div>
    ${r.canEdit ? `<div class="link-row" style="margin-top:4px">
      <button type="button" class="btn sm" data-act="vod-review-edit" data-vod-id="${v.id}" data-review-id="${r.id}">Edit</button>
      <button type="button" class="btn sm" data-act="vod-review-resend" data-vod-id="${v.id}" data-review-id="${r.id}">Resend</button>
      ${r.canDelete ? `<button type="button" class="btn sm danger" data-act="vod-review-delete" data-vod-id="${v.id}" data-review-id="${r.id}">Delete</button>` : ''}
    </div>` : ''}
  </div>`;
}
// Pulled out of viewVodReview, same as vodMarkerPanelHtml, so it can be patched in place on its own (see
// vodPatchReview). Not offered at all on a spectator recording - that is not really any one player's review to
// finish (see canReviewVod server-side).
function vodReviewsPanelHtml(v) {
  if (v.spectator) return '';
  const reviews = Array.isArray(v.reviews) ? v.reviews : [];
  return `<div class="vod-review-status muted small">${v.finished ? 'Finished' : 'Not finished'}</div>
    ${reviews.length ? `<div class="vod-review-list">${reviews.map((r) => vodReviewEntryHtml(v, r)).join('')}</div>` : '<div class="empty">Not reviewed yet.</div>'}
    ${v.canReview ? `<div class="seg" style="margin-top:10px;flex-wrap:wrap">
      <button type="button" class="btn sm primary" data-act="vod-review-open" data-id="${v.id}">${reviews.length ? 'Add review' : 'Write a review'}</button>
      <button type="button" class="btn sm" data-act="vod-finish-toggle" data-id="${v.id}" data-finished="${v.finished ? '1' : '0'}" title="${v.finished ? 'Undo this if it was ticked by mistake' : 'Marks this VOD done in the folder'}">${v.finished ? 'Unmark as finished' : 'Mark as finished'}</button>
    </div>` : ''}`;
}
function viewVodReview(id) {
  const v = (S.vods || []).find((x) => x.id === Number(id));
  if (!v) return `<div class="page-head"><h1>VOD not found</h1></div><div class="empty">This VOD may have been deleted, or you may not have access to it.</div>`;
  return `
  <div class="page-head vod-studio-head"><div><a href="#/vods" class="vod-back-link">← Back to VODs</a><h1 id="vod-review-title">${esc(v.title)}${vodReviewedBadge(v)}</h1><div class="muted" id="vod-review-sub">${vodReviewSubtitle(v)}</div></div></div>
  <div class="vod-review-grid vod-studio">
    <div class="vod-studio-video">
      <div id="vod-player-wrap" class="vod-player-wrap">
        <div class="vod-video-area">
          ${vodPlayerSlotHtml()}
          <canvas id="vod-draw-canvas" class="vod-draw-canvas"></canvas>
        </div>
        <div class="vod-toolbar">
          <span class="vod-colors" id="vod-colors">${['#e2685c', '#e8c468', '#7cc4b8', '#ebe5e3'].map((c, i) => `<button type="button" class="vod-color ${i === 0 ? 'active' : ''}" data-act="vod-color" data-color="${c}" style="background:${c}" aria-label="Draw in this colour"></button>`).join('')}</span>
          <button type="button" class="btn sm" data-act="vod-draw-toggle" id="vod-draw-btn" aria-pressed="false">${vodToolIcon('pen')}<span>Draw</span></button>
          <button type="button" class="btn sm" data-act="vod-draw-clear">${vodToolIcon('clear')}<span>Clear</span></button>
          <button type="button" class="btn sm" data-act="vod-fullscreen" id="vod-fs-btn">${vodToolIcon('expand')}<span>Fullscreen</span></button>
          <button type="button" data-act="yt-consent-revoke" id="vod-yt-revoke" title="Withdraw YouTube consent: removes the player and stops loading anything from YouTube" ${ytConsentOn() ? '' : 'hidden'} class="btn sm ${ytConsentOn() ? '' : 'hidden'}">Stop YouTube</button>
          ${(v.canAnnotate ?? v.canManage) ? `<button type="button" class="btn sm primary" data-act="vod-compose">${vodToolIcon('plus')}<span>Add coaching point</span></button>` : ''}
        </div>
      </div>
      ${(v.canAnnotate ?? v.canManage) ? `<details class="vod-composer panel" id="vod-composer"><summary>Add a coaching point</summary><form data-form="vod-marker">
        <div class="field"><label for="vm-note">Note</label><textarea id="vm-note" name="note" maxlength="500" placeholder="What should the player notice here?" data-autogrow required></textarea></div>
        <div class="link-row vod-composer-save"><span class="muted small" id="vod-current-time">Current position: 0:00</span><button class="btn primary">Save coaching point</button></div>
        <p class="muted small vod-composer-hint">Saved at the current video position, with any drawing attached.</p>
        <details class="vod-drawing-settings"><summary>Drawing settings</summary><div class="row">
          <div class="field"><label for="vm-before">Show marking before (seconds)</label><input id="vm-before" name="beforeSeconds" type="number" min="0" max="10" step="0.5" value="2"></div>
          <div class="field"><label for="vm-after">Show marking after (seconds)</label><input id="vm-after" name="afterSeconds" type="number" min="0" max="10" step="0.5" value="2"></div>
        </div></details>
      </form></details>` : ''}
    </div>
    <aside class="panel vod-studio-sidebar">
      <div class="vod-studio-tabs" role="tablist" aria-label="Coaching workspace">
        <button type="button" role="tab" id="vod-tab-points" aria-controls="vod-pane-points" aria-selected="true" data-act="vod-studio-tab" data-tab="points">Coaching points</button>
        ${!v.spectator ? '<button type="button" role="tab" id="vod-tab-review" aria-controls="vod-pane-review" aria-selected="false" tabindex="-1" data-act="vod-studio-tab" data-tab="review">Review</button>' : ''}
      </div>
      <div id="vod-pane-points" role="tabpanel" aria-labelledby="vod-tab-points"><div class="vod-marker-panel">${vodMarkerPanelHtml(v)}</div></div>
      ${!v.spectator ? `<div id="vod-pane-review" role="tabpanel" aria-labelledby="vod-tab-review" hidden><div class="vod-review-panel">${vodReviewsPanelHtml(v)}</div></div>` : ''}
    </aside>
  </div>`;
}
ACTIONS['vod-compose'] = () => {
  const composer = $('#vod-composer');
  if (composer) { composer.open = true; const note = $('#vm-note'); if (note) { autosizeTextarea(note); note.focus({preventScroll:true}); } composer.scrollIntoView({block:'nearest',behavior:window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth'}); }
};
ACTIONS['vod-studio-tab'] = (el) => {
  const tab = el.dataset.tab === 'review' ? 'review' : 'points';
  for (const name of ['points','review']) {
    const button = $('#vod-tab-' + name), pane = $('#vod-pane-' + name);
    if (button) { button.setAttribute('aria-selected', String(tab === name)); button.tabIndex = tab === name ? 0 : -1; }
    if (pane) pane.hidden = tab !== name;
  }
};
// Native button keyboard support plus conventional arrow navigation between tabs.
document.addEventListener('keydown', e => {
  if (!e.target?.matches?.('[data-act="vod-studio-tab"]') || !['ArrowLeft','ArrowRight','Home','End'].includes(e.key)) return;
  const buttons = [...document.querySelectorAll('[data-act="vod-studio-tab"]')];
  if (!buttons.length) return;
  e.preventDefault();
  const index = buttons.indexOf(e.target), next = e.key === 'Home' ? 0 : e.key === 'End' ? buttons.length-1 : (index + (e.key === 'ArrowLeft' ? -1 : 1) + buttons.length) % buttons.length;
  buttons[next].focus(); ACTIONS['vod-studio-tab'](buttons[next]);
});
// Re-render while the SAME VOD review page is already open updates just the header text and the coaching-point
// list, in place - leaving the player wrap (iframe, canvas, toolbar) completely alone. This is what actually
// fixes the mobile "save a coaching point -> black screen -> nothing works after that" bug: the earlier fix
// (seeking more carefully) only treated a symptom. The real cause is that a normal re-render replaces the whole
// page's HTML, which destroys and recreates the YouTube iframe - and on a phone, a freshly created iframe has
// never been directly tapped by the viewer, so the browser's autoplay rules silently block every later seek or
// play on it (no error, just a permanently stuck black frame) until the page is fully reloaded. Not touching the
// iframe at all when nothing about which VOD is open has actually changed avoids the problem entirely, for a
// saved/deleted coaching point and for the normal 30-second background refresh alike.
function vodPatchReview(id) {
  const v = (S.vods || []).find((x) => x.id === Number(id));
  if (!v) { $('#main').innerHTML = VIEWS['vods'](id); window.__vodReviewId = null; for (const h of AFTER_RENDER) h('vods'); autosizeAll($('#main')); return; }
  const title = $('#vod-review-title'), sub = $('#vod-review-sub'), panel = document.querySelector('.vod-marker-panel'), reviewPanel = document.querySelector('.vod-review-panel');
  if (title) title.innerHTML = `${esc(v.title)}${vodReviewedBadge(v)}`;
  if (sub) sub.innerHTML = vodReviewSubtitle(v);
  if (panel) panel.innerHTML = vodMarkerPanelHtml(v);
  if (reviewPanel) reviewPanel.innerHTML = vodReviewsPanelHtml(v);
}
// A transparent canvas sitting over the player - open to anyone watching, for sketching over the paused video
// while talking it through on Discord voice. Nothing here is saved on its own; it only becomes permanent if a
// coach or officer takes a screenshot (a separate, later control), and otherwise resets whenever the page is
// left or the player is resized (entering/exiting fullscreen), which is fine since it was never meant to last.
// Strokes are now kept as data (points as fractions of the player's size, 0 to 1), not just painted onto the
// canvas and forgotten - that is what lets a coaching point save exactly what was drawn, and what lets the
// video restore a saved drawing on its own when its marker's timestamp is reached again later. A stroke being
// mid-draw (currentStroke) is kept separate from the finished ones so a resize mid-stroke cannot lose it.
let vodDraw = null;   // { ctx, drawing, color, strokes, currentStroke, activeMarkerId }
function redrawVodStrokes() {
  const canvas = $('#vod-draw-canvas');
  if (!vodDraw || !canvas) return;
  const r = canvas.getBoundingClientRect(), ctx = vodDraw.ctx;
  ctx.clearRect(0, 0, r.width, r.height);
  const drawStroke = (stroke) => {
    if (!stroke || !Array.isArray(stroke.points) || stroke.points.length < 2) return;
    ctx.strokeStyle = stroke.color || '#e2685c';
    ctx.beginPath();
    stroke.points.forEach((p, i) => { const x = p[0] * r.width, y = p[1] * r.height; if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y); });
    ctx.stroke();
  };
  vodDraw.strokes.forEach(drawStroke);
  if (vodDraw.currentStroke) drawStroke(vodDraw.currentStroke);
}
function setupVodDrawing() {
  // Sized to the video area itself (not the whole player-wrap, which also includes the toolbar strip below it
  // now) - the canvas is absolutely positioned inside .vod-video-area and needs to match its box exactly, or
  // strokes drawn relative to the canvas's own size would land in the wrong place on the actual video.
  const canvas = $('#vod-draw-canvas'), wrap = $('.vod-video-area');
  if (!canvas || !wrap) return;
  vodDraw = { ctx: canvas.getContext('2d'), drawing: false, color: '#e2685c', strokes: [], currentStroke: null, activeMarkerId: null };
  const resize = () => {
    const r = wrap.getBoundingClientRect(), ratio = window.devicePixelRatio || 1;
    canvas.width = Math.max(1, Math.round(r.width * ratio)); canvas.height = Math.max(1, Math.round(r.height * ratio));
    const ctx = canvas.getContext('2d');
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    ctx.lineCap = 'round'; ctx.lineJoin = 'round'; ctx.lineWidth = 4;
    vodDraw.ctx = ctx;
    redrawVodStrokes();
  };
  resize();
  new ResizeObserver(resize).observe(wrap);
  // Points are stored as a fraction of the canvas size (0 to 1), not pixels, so a saved drawing still lines up
  // correctly even if it is viewed again at a different window size than it was drawn at.
  const pos = (e) => {
    const r = canvas.getBoundingClientRect();
    return [Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)), Math.max(0, Math.min(1, (e.clientY - r.top) / r.height))];
  };
  canvas.addEventListener('pointerdown', (e) => {
    if (!vodDraw || !canvas.classList.contains('active')) return;
    vodDraw.drawing = true; vodDraw.currentStroke = { color: vodDraw.color, points: [pos(e)] };
    canvas.setPointerCapture(e.pointerId);
  });
  canvas.addEventListener('pointermove', (e) => {
    if (!vodDraw || !vodDraw.drawing || !vodDraw.currentStroke) return;
    vodDraw.currentStroke.points.push(pos(e));
    redrawVodStrokes();
  });
  const stop = () => {
    if (!vodDraw || !vodDraw.drawing) return;
    vodDraw.drawing = false;
    if (vodDraw.currentStroke && vodDraw.currentStroke.points.length >= 2) vodDraw.strokes.push(vodDraw.currentStroke);
    vodDraw.currentStroke = null;
    redrawVodStrokes();
  };
  canvas.addEventListener('pointerup', stop); canvas.addEventListener('pointercancel', stop);
}
ACTIONS['vod-draw-toggle'] = (el) => {
  const canvas = $('#vod-draw-canvas'), on = !canvas.classList.contains('active');
  canvas.classList.toggle('active', on);
  el.classList.toggle('primary', on);
  el.innerHTML = vodToolIcon('pen') + `<span>${on ? 'Drawing on' : 'Draw'}</span>`;
  el.setAttribute('aria-pressed', String(on));
};
ACTIONS['vod-draw-clear'] = () => { if (vodDraw) { vodDraw.strokes = []; vodDraw.currentStroke = null; redrawVodStrokes(); } };
ACTIONS['vod-color'] = (el) => {
  if (!vodDraw) return;
  vodDraw.color = el.dataset.color;
  $('#vod-colors').querySelectorAll('.vod-color').forEach((b) => b.classList.toggle('active', b === el));
};
// Seeking straight into a paused state is what produces the mobile "black screen" bug: phone browsers (iOS
// Safari and Chrome especially) do not actually decode a video frame just because seekTo() was called - they
// only do that once the player is genuinely playing. So instead of seeking-then-pausing, this seeks, lets the
// player actually reach the "playing" state (which forces that frame to decode), and only then pauses it again
// if the caller wanted it paused. A short safety timeout pauses it anyway if "playing" never fires (e.g. the
// player was already sitting exactly on that frame and has nothing new to report).
function vodSeekSettle(time, keepPlaying) {
  if (!ytPlayer || typeof ytPlayer.seekTo !== 'function') return;
  const target = Math.max(0, Number(time) || 0);
  ytPlayer.seekTo(target, true);
  if (keepPlaying) { ytPlayer.playVideo(); return; }
  let settled = false;
  const settle = () => {
    if (settled) return;
    settled = true;
    try { ytPlayer.removeEventListener('onStateChange', onState); } catch {}
    ytPlayer.pauseVideo();
  };
  const onState = (e) => { if (e && e.data === 1) settle(); };   // 1 = YT.PlayerState.PLAYING
  try { ytPlayer.addEventListener('onStateChange', onState); } catch {}
  ytPlayer.playVideo();
  setTimeout(settle, 1200);
}
// How far into a VOD someone last was, remembered across a real page reload (not just the in-memory re-render
// that a coaching-point save triggers, which UI.vodRestore already covers). Small/near-zero positions are not
// worth restoring to, so those are not saved at all.
const VOD_POS_PREFIX = 'gh_vodpos_';
function vodSavedPosition(id) {
  try { const n = Number(localStorage.getItem(VOD_POS_PREFIX + id)); return Number.isFinite(n) && n > 3 ? n : 0; } catch { return 0; }
}
function vodSavePosition(id, time) {
  try { localStorage.setItem(VOD_POS_PREFIX + id, String(Math.floor(time))); } catch {}
}
// Jumping to a coaching point pauses the video there and immediately shows whatever was drawn for it, without
// waiting for the playback-position check below to notice (that one only fires while the video is playing).
ACTIONS['vod-marker-jump'] = (el) => {
  const markerId = Number(el.dataset.markerId), v = (S.vods || []).find((x) => x.id === Number(route().id));
  const m = v && (v.markers || []).find((x) => x.id === markerId);
  if (!m) return;
  // C03: without YouTube consent there is no player - the coaching point's drawing is still shown on the placeholder.
  if (!ytPlayer || typeof ytPlayer.seekTo !== 'function') { if (vodDraw) { vodDraw.activeMarkerId = m.id; setVodMarkerDrawing(m); } return; }
  UI.vodJump = m.timestamp;
  vodSeekSettle(m.timestamp, false);
  vodDraw.activeMarkerId = m.id;
  setVodMarkerDrawing(m);
};
ACTIONS['vod-marker-delete'] = (el) => {
  const markerId = Number(el.dataset.markerId), v = (S.vods || []).find((x) => x.id === Number(route().id));
  if (v && confirm('Delete this coaching point?')) act(() => api(`/api/vods/${v.id}/markers/${markerId}`, 'DELETE'), 'Deleted');
};
function setVodMarkerDrawing(marker) {
  if (!vodDraw) return;
  vodDraw.strokes = (marker && marker.strokes) ? marker.strokes.map((s) => ({ color: s.color, points: s.points.map((p) => [p[0], p[1]]) })) : [];
  redrawVodStrokes();
  document.querySelectorAll('[data-marker-row]').forEach((row) => row.classList.toggle('active', !!marker && Number(row.dataset.markerRow) === marker.id));
}
// Runs continuously (see the interval timer below) while a VOD is open: as the video plays normally and its
// position passes through a saved coaching point's [timestamp - before, timestamp + after] window, that
// point's drawing appears on its own, then clears again once playback moves past it - automatic annotations,
// not something anyone has to click through.
function syncVodMarkerDisplay() {
  const r = route();
  if (r.page !== 'vods' || !r.id || !ytPlayer || typeof ytPlayer.getCurrentTime !== 'function') return;
  const v = (S.vods || []).find((x) => x.id === Number(r.id));
  if (!v) return;
  const t = Number(ytPlayer.getCurrentTime()) || 0, current = $('#vod-current-time');
  if (current) current.textContent = `Current position: ${fmtVodTimestamp(t)}`;
  // Throttled so a real reload can pick playback back up near here - not every 200ms tick, just every couple
  // of seconds, since localStorage writes are synchronous and there is no need to do one that often.
  const nowMs = Date.now();
  if (!syncVodMarkerDisplay._savedAt || nowMs - syncVodMarkerDisplay._savedAt > 2000) {
    syncVodMarkerDisplay._savedAt = nowMs;
    vodSavePosition(v.id, t);
  }
  const marker = (v.markers || []).find((m) => t >= Math.max(0, m.timestamp - m.beforeSeconds) && t <= m.timestamp + m.afterSeconds);
  if (marker) {
    if (vodDraw.activeMarkerId !== marker.id) { vodDraw.activeMarkerId = marker.id; setVodMarkerDrawing(marker); }
  } else if (vodDraw.activeMarkerId !== null) {
    vodDraw.activeMarkerId = null; setVodMarkerDrawing(null);
  }
}
// Fullscreen is the whole wrap (the player plus its toolbar, not just the YouTube iframe), so whatever gets
// added on top later - the drawing canvas, a screenshot button - comes along into fullscreen with it rather
// than being left behind outside the fullscreened element. It also happens to be exactly what makes a later
// screenshot capture just the video: once this is the only thing on screen, "capture this tab" naturally
// cannot include anything else, with no cropping logic needed.
// Safari (desktop and iOS) and some older mobile browsers only understand the webkit-prefixed fullscreen API,
// not the standard unprefixed one - this fell back to nothing before, which is the likely reason fullscreen
// silently did not work for anyone on one of those.
const fsElement = () => document.fullscreenElement || document.webkitFullscreenElement;
const fsRequest = (el) => (el.requestFullscreen ? el.requestFullscreen() : el.webkitRequestFullscreen ? Promise.resolve(el.webkitRequestFullscreen()) : Promise.reject(new Error('not supported')));
const fsExit = () => (document.exitFullscreen ? document.exitFullscreen() : document.webkitExitFullscreen ? document.webkitExitFullscreen() : null);
ACTIONS['vod-fullscreen'] = () => {
  const wrap = $('#vod-player-wrap');
  if (fsElement()) { fsExit(); return; }
  fsRequest(wrap).catch(() => {
    // Some mobile browsers (older iOS Safari especially) refuse fullscreen on a wrapping div that contains a
    // cross-origin iframe, even though they are fine with fullscreening the iframe itself - fall back to that.
    // The drawing overlay and toolbar live outside the iframe, so they will not be visible in this fallback,
    // but a working fullscreen video is better than a silently-rejected request.
    const frame = ytPlayer && typeof ytPlayer.getIframe === 'function' ? ytPlayer.getIframe() : null;
    if (frame) fsRequest(frame).catch(() => toast('Your browser does not support fullscreen here.', true));
    else toast('Your browser does not support fullscreen here.', true);
  });
};
const onFsChange = () => { const btn = $('#vod-fs-btn'); if (btn) btn.textContent = fsElement() ? '⤢ Exit fullscreen' : '⛶ Fullscreen'; };
document.addEventListener('fullscreenchange', onFsChange);
document.addEventListener('webkitfullscreenchange', onFsChange);
/* ---- C03 (owner decision 2026-11-29, Option B): YouTube session consent ----
   Nothing from YouTube/Google (IFrame API script, player iframe, thumbnails) is requested before an explicit choice in
   this browser session. The server keeps the consent as a browser-session cookie bound to this sign-in (logout, a new
   sign-in, another account or a revoked session start without it again); S.user.youtubeConsent mirrors it. Withdrawal
   destroys the player, removes every YouTube element/script, invalidates in-flight loads (ytEpoch) and returns to the
   local placeholder. It cannot undo what the provider already received or stored in its own browser storage. */
const ytConsentOn = () => !!(S.user && S.user.youtubeConsent === true);
const YT_HOSTS = /(^|\.)(youtube\.com|youtube-nocookie\.com|ytimg\.com|googlevideo\.com|ggpht\.com|googleapis\.com|gstatic\.com|google\.com|doubleclick\.net)$/i;
let ytEpoch = 0;          // bumped by every teardown: a loader that started in an older epoch never creates a player
let ytApiPromise = null;
let ytPlayer = null;
const ytActive = () => !!(ytPlayer || ytApiPromise || window.YT || document.querySelector('iframe[src*="youtube"], script[src*="youtube"], img[src*="ytimg"]'));
function ytTeardown() {
  ytEpoch++;
  try { if (ytPlayer && typeof ytPlayer.destroy === 'function') ytPlayer.destroy(); } catch {}
  ytPlayer = null; ytApiPromise = null;
  for (const el of document.querySelectorAll('script[src], iframe[src], img[src], link[href], source[src]')) {
    try { const u = new URL(el.getAttribute('src') || el.getAttribute('href'), location.href); if (u.origin !== location.origin && YT_HOSTS.test(u.hostname)) el.remove(); } catch {}
  }
  window.onYouTubeIframeAPIReady = function () {};
  for (const k of ['YT', 'YTConfig']) { try { delete window[k]; } catch {} try { if (window[k]) window[k] = undefined; } catch {} }
}
const privacyInfoLink = () => { const u = String((S.cfg && S.cfg.privacyPolicyUrl) || ''); return /^(\/[^/\\]|https:\/\/)/.test(u) ? ` <a href="${esc(u)}" target="_blank" rel="noopener noreferrer">Privacy information</a>` : ''; };
// Local, neutral placeholder in the player's own 16:9 slot: same size, nothing external, coaching tools stay usable.
function vodPlayerSlotHtml() {
  if (ytConsentOn()) return '<div id="vod-yt-player"></div>';
  const declined = !!UI.ytDeclined;
  return `<div id="vod-yt-player" class="vod-yt-consent" role="group" aria-labelledby="vod-yt-consent-title"><div class="vod-yt-consent-box">
    <p id="vod-yt-consent-title"><b>${declined ? 'YouTube video not loaded.' : 'This video is hosted on YouTube.'}</b> ${declined ? 'Coaching points, drawings and reviews stay available.' : 'Loading it connects your browser to YouTube (Google): your IP address and device information are transferred and YouTube may store data on your device.'}</p>
    <div class="vod-yt-consent-actions"><button type="button" class="btn sm primary" data-act="yt-consent-grant">Load YouTube videos for this session</button>${declined ? '' : '<button type="button" class="btn sm" data-act="yt-consent-decline">Not now</button>'}</div>
    ${declined ? '' : `<p class="muted small">Applies only until you sign out or close the browser, and you can withdraw it at any time. Nothing is loaded from YouTube until you choose.${privacyInfoLink()}</p>`}
  </div></div>`;
}
// Other tabs of the same browser session follow a grant/withdrawal at once (one channel object: no echo to this tab).
const ytChannel = (() => { try { return window.BroadcastChannel ? new BroadcastChannel('gh-youtube-consent') : null; } catch { return null; } })();
if (ytChannel) ytChannel.onmessage = () => { if (S.user) refresh(true).then(() => ytApplyConsent()).catch(() => {}); };
function ytBroadcast(kind) { try { if (ytChannel) ytChannel.postMessage(kind); } catch {} }
// Brings the open page in line with the current consent, in place (an unsaved coaching-point note is kept).
function ytApplyConsent() {
  if (!ytConsentOn()) ytTeardown();
  const area = document.querySelector('.vod-video-area');
  if (area) {
    const old = area.querySelector('#vod-yt-player') || area.querySelector('iframe');
    const tmp = document.createElement('div'); tmp.innerHTML = vodPlayerSlotHtml();
    if (old) old.replaceWith(tmp.firstElementChild); else area.insertBefore(tmp.firstElementChild, area.firstChild);
    if (ytConsentOn()) vodStartPlayer();
  }
  const rv = $('#vod-yt-revoke'); if (rv) { rv.hidden = !ytConsentOn(); rv.classList.toggle('hidden', !ytConsentOn()); }
  if (!area && route().page === 'vods') render();                  // the list: thumbnails follow the consent
  if (S.user) { try { renderNavProfile(route().page); } catch {} }
}
ACTIONS['yt-consent-grant'] = () => act(async () => { await api('/api/privacy/youtube-consent', 'POST', {}); S.user.youtubeConsent = true; UI.ytDeclined = false; ytApplyConsent(); ytBroadcast('granted'); }, null);
ACTIONS['yt-consent-decline'] = () => { UI.ytDeclined = true; ytApplyConsent(); };
FORMS['kick-review'] = (f) => {
  const owner = f.dataset.owner, name = f.dataset.name, basis = f.elements.basis.value, reviewed = f.elements.reviewed.checked;
  if (!basis || !reviewed) { toast('Choose the basis and confirm that you reviewed the evidence.', true); return; }
  act(async () => { await api('/api/admin/kick', 'POST', { ownerKey: owner, basis, reviewed: true }); closeDialog(); }, `${name} kicked`);
};
ACTIONS['yt-consent-revoke'] = (el, d, ev) => {
  if (ev && ev.preventDefault) ev.preventDefault();
  if (S.user) S.user.youtubeConsent = false;
  ytApplyConsent();                                                    // stop first, locally, before the server round trip
  return act(async () => { await api('/api/privacy/youtube-consent', 'DELETE', {}); ytBroadcast('revoked'); }, 'YouTube stopped. Nothing more is loaded from YouTube.');
};
// The YouTube IFrame API is loaded once, lazily, the first time a VOD is opened WITH consent.
function loadYouTubeApi() {
  if (!ytConsentOn()) return Promise.reject(new Error('no consent'));
  if (window.YT && window.YT.Player) return Promise.resolve();
  if (ytApiPromise) return ytApiPromise;
  const epoch = ytEpoch;
  ytApiPromise = new Promise((resolve) => {
    window.onYouTubeIframeAPIReady = () => { if (epoch === ytEpoch) resolve(); };
    const s = document.createElement('script'); s.src = 'https://www.youtube.com/iframe_api'; document.head.appendChild(s);
  });
  return ytApiPromise;
}
AFTER_RENDER.push(async (page) => {
  if (page !== 'vods' || !route().id || !$('#vod-yt-player')) return;
  ytPlayer = null;
  setupVodDrawing();   // works regardless of whether the YouTube embed itself loads below
  if (ytConsentOn()) vodStartPlayer();
});
async function vodStartPlayer() {
  const { id } = route();
  if (!id || !ytConsentOn()) return;
  const v = (S.vods || []).find((x) => x.id === Number(id));
  if (!v || !$('#vod-yt-player')) return;
  const epoch = ytEpoch;
  ytPlayer = null;
  const timedOut = await Promise.race([loadYouTubeApi().then(() => false, () => null), new Promise((r) => setTimeout(() => r(true), 10000))]);
  if (epoch !== ytEpoch || !ytConsentOn() || timedOut === null) return;   // withdrawn (or signed out) while the API was loading
  if (!$('#vod-yt-player')) return;    // the page may have been navigated away from while the API was loading
  if (timedOut) { $('#vod-yt-player').outerHTML = '<div id="vod-yt-player" class="empty" style="height:100%;display:grid;place-items:center">Could not load the YouTube player. Check your connection and reload.</div>'; return; }
  ytPlayer = new YT.Player('vod-yt-player', {
    host: 'https://www.youtube-nocookie.com',   // privacy-enhanced mode (not relied on alone: consent is still required)
    videoId: v.videoId, playerVars: { playsinline: 1, rel: 0 },
    events: {
      onReady: () => {
        // Clicking a coaching point before the player existed yet (e.g. the API was still loading) is
        // remembered and honoured the moment it becomes ready, rather than silently doing nothing.
        // Separately: a render can happen after saving a coaching point, and recreating the YouTube iframe
        // normally restarts it at 0:00 - vodRestore (set in FORMS['vod-marker'] below) puts the viewer back
        // where they actually were, and whether it was playing. A deliberate marker jump always wins over this
        // passive restoration, since someone clicking a marker wants to go there, not stay where they were.
        // Make sure the generated iframe is actually allowed to go fullscreen - some browsers otherwise reject
        // a fullscreen request on it even when the surrounding page asks nicely.
        try {
          const frame = ytPlayer.getIframe();
          if (frame) { frame.setAttribute('allowfullscreen', ''); if (!/fullscreen/.test(frame.getAttribute('allow') || '')) frame.setAttribute('allow', `${frame.getAttribute('allow') || ''}; fullscreen`.replace(/^;\s*/, '')); }
        } catch {}
        if (UI.vodJump !== null) {
          const jumpTo = UI.vodJump; UI.vodJump = null; UI.vodRestore = null;
          vodSeekSettle(jumpTo, false);
        } else if (UI.vodRestore) {
          const restore = UI.vodRestore; UI.vodRestore = null;
          vodSeekSettle(restore.time, !!restore.playing);
        } else {
          // A plain page load/reload, not a save-triggered re-render - pick the viewer back up near where they
          // last were watching this VOD, instead of always restarting at 0:00.
          const saved = vodSavedPosition(v.id);
          if (saved) vodSeekSettle(saved, false);
        }
        syncVodMarkerDisplay();
      },
      onStateChange: syncVodMarkerDisplay,
    },
  });
}
// One shared interval, not one per page visit - it is a no-op (syncVodMarkerDisplay returns immediately) on
// every page except an open VOD, so there is nothing to tear down when leaving one.
if (!window.__vodMarkerTimer) window.__vodMarkerTimer = setInterval(syncVodMarkerDisplay, 200);
function vodRow(v) {
  const visBadge = v.visibility === 'everyone' ? '<span class="type-pill">Everyone</span>' : v.visibility === 'class' ? `<span class="type-pill">${esc(v.visibleClass)}</span>` : '<span class="muted small">Private</span>';
  // The owner picking "a class" for their own VOD can only mean their own class - there is no real reason to
  // hand footage to a class they do not even play - so they get just the two meaningful choices and no class
  // picker at all; a coach or officer keeps the full one, since sharing a VOD across classes is sometimes
  // exactly the point for them.
  const selfOnly = !!v.promoteOwnClassOnly;
  const videoId = /^[A-Za-z0-9_-]{11}$/.test(v.videoId || '') ? v.videoId : '';
  return `<article class="vod-recording"><div class="vod-recording-main">
    <a class="vod-thumbnail" href="#/vods/${v.id}" aria-label="${esc('Open review: ' + v.title)}"><span aria-hidden="true">▷</span>${videoId && ytConsentOn() ? `<img src="https://i.ytimg.com/vi/${videoId}/hqdefault.jpg" loading="lazy" referrerpolicy="no-referrer" alt="">` : ''}</a>
    <div class="vod-recording-info">
      <a href="#/vods/${v.id}" class="plain"><b>${esc(v.title)}</b>${vodReviewedBadge(v)}</a>
      <a href="${esc(v.url)}" target="_blank" rel="noopener noreferrer" class="muted small" style="margin-left:6px" title="Opens youtube.com in a new tab: YouTube (Google) then receives your IP address and device information.">Open on YouTube ↗ (external: YouTube)</a>
      <div class="muted small">${esc(vodOwnerName(v))}${v.note ? ' · ' + esc(v.note) : ''}</div>
    </div>
    <div class="vod-recording-meta"><span class="muted small">${esc(v.type || '')} · ${esc(v.recordedDate || '')} · ${v.markerCount ?? (v.markers || []).length} coaching points</span>${visBadge}<span class="vod-state ${v.finished ? 'finished' : ''}">${v.finished ? 'Finished' : 'Not finished'}</span></div>
    <a class="btn sm" href="#/vods/${v.id}">Open review →</a></div>
    ${v.canPromote || v.canManage ? '<details class="vod-recording-options"><summary>Manage recording</summary><div class="link-row">' : ''}
    ${v.canPromote ? `<form data-form="vod-vis" data-id="${v.id}" class="seg" style="align-items:center">
      <select name="visibility" data-act="vod-vis">
        <option value="private" ${v.visibility === 'private' ? 'selected' : ''}>Private</option>
        <option value="everyone" ${v.visibility === 'everyone' ? 'selected' : ''}>Everyone</option>
        <option value="class" ${v.visibility === 'class' ? 'selected' : ''}>${selfOnly ? 'My class' : 'A class'}</option>
      </select>
      ${selfOnly ? '' : `<select name="visibleClass" id="vv-cls-${v.id}" class="${v.visibility === 'class' ? '' : 'hidden'}">${opts(S.cfg.classes.map((c) => c.name), v.visibleClass)}</select>`}
      <button class="btn sm">Save</button>
    </form>` : ''}
    ${v.canManage ? `<button class="btn sm danger" data-act="vod-delete" data-id="${v.id}">Delete</button>` : ''}
    ${v.canPromote || v.canManage ? '</div></details>' : ''}
  </article>`;
}
// ---------------------------------------------------------------- Gear threads (admin index)
// Sits right below VODs in the main nav, visible to officers (everyone's thread) and to real, in-guild class
// coaches (only the students of whatever class(es) they coach - the exact same scoping VODs already uses for
// "my students", via S.myStudents/coachingState on the server). An officer who also happens to coach a class
// just gets the full officer view, same as everywhere else coach access is a subset of officer access.
// The thread page itself (what each row actually opens into) is its own, later build - this is just the index
// and the nav entry it hangs off of, so clicking into one for now shows a plain placeholder rather than
// pretending the real page already exists.
function viewGearThreads() {
  const off = isOfficer();
  const q = (UI.gearThreadsQ || '').toLowerCase();
  const myClasses = S.myCoachClasses || [];
  // Officers see one row per character (every build is theirs to open). A coach sees one row per BUILD whose
  // class they coach, since a character's Warden build and Predator build can have different coaches.
  const rows = [];
  for (const m of S.members.filter(isContentChar)) {
    if (off) { rows.push({ m, b: null }); continue; }
    if (classOf(m) && myClasses.includes(classOf(m))) rows.push({ m, b: null });
    for (const b of (m.builds || [])) if (classOf(b) && myClasses.includes(classOf(b))) rows.push({ m, b });
  }
  const clsOf = (r) => classOf(r.b || r.m);
  const list = rows.filter((r) =>
    (!off || !UI.gearThreadsRole || r.m.role === UI.gearThreadsRole) &&
    (!off || !UI.gearThreadsClass || clsOf(r) === UI.gearThreadsClass || (r.m.builds || []).some((b) => classOf(b) === UI.gearThreadsClass)) &&
    (!q || [r.m.name, ownerName(r.m.owner), clsOf(r), r.b ? r.b.name : ''].join(' ').toLowerCase().includes(q)))
    .sort((a, b) => a.m.name.localeCompare(b.m.name) || (a.b ? 1 : 0) - (b.b ? 1 : 0));
  return `
  <div class="gearthreads-banner"><h1 class="sr-only">Gear Threads</h1></div>
  ${!off ? `<div class="muted small" style="margin-top:10px">Showing builds in the class${myClasses.length === 1 ? '' : 'es'} you coach.</div>` : ''}
  <div class="toolbar" style="margin-top:12px">
    <input type="search" placeholder="Search name, class or Discord" value="${esc(UI.gearThreadsQ || '')}" data-ui="gearThreadsQ" aria-label="Search">
    ${off ? `<select data-ui="gearThreadsRole" aria-label="Role">${opts(S.cfg.roles, UI.gearThreadsRole, 'All roles')}</select>
    <select data-ui="gearThreadsClass" aria-label="Subclass">${opts((S.cfg.classes || []).map((c) => c.name), UI.gearThreadsClass, 'All subclasses')}</select>` : ''}
  </div>
  ${list.length ? `<div class="tbl-wrap"><table>
    <thead><tr><th>Character</th><th>Weapons</th><th>Owner</th><th>Last updated</th></tr></thead>
    <tbody>${list.map((r) => `<tr class="click" data-act="gearthreads-open" data-id="${r.m.id}" data-build="${r.b ? r.b.id : 'main'}">
      <td><b>${esc(r.m.name)}</b>${!r.m.active ? ' <span class="roster-state">Inactive</span>' : ''}${r.b ? ` <span class="muted small">· ${esc(r.b.name)}</span>` : ''}${off && (r.m.builds || []).length ? ` <span class="muted small">· ${(r.m.builds.length + 1)} builds</span>` : ''}</td>
      <td class="wpn">${weaponLine(r.b || r.m)}</td>
      <td class="muted small">${esc(ownerName(r.m.owner))}</td>
      <td class="muted small">Not started yet</td>
    </tr>`).join('')}</tbody></table></div>`
    : `<div class="empty">${rows.length ? `No characters match. ${off ? 'Clear the filters to see everyone.' : 'Clear the search to see your students.'}` : (off ? 'Nothing in the roster yet.' : 'You are not currently linked to a class to coach - ask an officer to link you.')}</div>`}`;
}
// How many distinct classes the current (non-officer) coach is linked to, purely for the "class" vs "classes"
// wording above - S.myStudents is already the flattened owner list, not grouped by class, so this recomputes
// the grouping client-side from whichever classes actually have a student showing up in that list right now.
function classesCoachedLabel() {
  const owners = new Set(S.myStudents || []);
  const classes = new Set(S.members.filter((m) => isContentChar(m) && owners.has(m.owner)).map((m) => classOf(m)).filter(Boolean));
  return { count: classes.size || 1 };
}
ACTIONS['gearthreads-open'] = (el, d) => { UI.gearBuildPref = UI.gearBuildPref || {}; if (d.build) UI.gearBuildPref[String(d.id)] = d.build; if (typeof GEARTHREAD !== 'undefined' && GEARTHREAD.id === String(d.id)) GEARTHREAD = { id: null, data: null }; location.hash = '#/gearthreads/' + d.id; };
// Stand-in for a single thread until that page is actually built - keeps the rows/links above honest about
// what exists right now instead of silently landing back on the dashboard. The "back" link only ever points
// at the index for someone who can actually see it (officer/coach); a plain member got here straight from
// "My Gear Thread" under My profile, not from any index they have access to, so they get no back link at all.
// The real content page (chat, screenshots, skill cores, questlog, folder) lives in geargear.js as
// viewGearThread() - a per-thread fetch-then-render page, the same shape as the loot/compliance stats
// refresh() already does, since a single thread's content has no reason to ride along on every /api/state.
VIEWS.gearthreads = (id) => id ? viewGearThread(id) : viewGearThreads();
VIEWS.vods = (id) => id ? viewVodReview(id) : viewVods();
VIEWS.member = () => viewRoster();
VIEWS.parties = () => viewParties();
VIEWS.events = (id) => viewEvents(id);
VIEWS.points = () => viewPoints();
// VIEWS.admin itself is assigned once, in features.js, composing the panel functions above in the agreed order.

/* ================= login notices: cover the whole screen until accepted ================= */
const linkify = (text) => esc(text).replace(/(https?:\/\/[^\s<&"']+(?:&amp;[^\s<&"']+)*)/g, '<a href="$1" target="_blank" rel="noopener noreferrer">$1</a>');
function checkNotices() {
  if(S.user?.readOnly)return; // Viewing support never acknowledges notices or blocks on acknowledgement dialogs.
  const box = $('#notice');
  if (!box || !S.user) return;
  const pending = (S.notices || []).filter((n) => n.active && !n.accepted).sort((a, b) => a.at.localeCompare(b.at));
  if (!pending.length) { if (box.open) box.close(); checkAlert(); return; }
  const n = pending[0];
  box.innerHTML = `<div class="notice-card">
    <div class="notice-count">${pending.length > 1 ? `Message 1 of ${pending.length}` : 'Important message from the leadership'}</div>
    <h1>${esc(n.title)}</h1><div class="notice-text">${linkify(n.text)}</div>
    <button class="btn primary big" data-act="notice-accept" data-id="${n.id}">I have read this and accept</button></div>`;
  if (!box.open) box.showModal();
  const b = box.querySelector('button'); if (b) b.focus();
}
document.addEventListener('DOMContentLoaded', () => { const box = $('#notice'); if (box) box.addEventListener('cancel', (e) => e.preventDefault()); });   // Escape does not close it
ACTIONS['notice-accept'] = (el, d) => act(() => api(`/api/notices/${d.id}/ack`, 'POST', {}));

// Lucent is an amount, everything else is a named item: the item field slides away and the amount field grows into its place.
CHANGES['vod-type'] = (el) => { $('#vf-enemy-field').classList.toggle('off', !S.cfg.vodTypesWithEnemy.includes(el.value)); };
// Admin > Events: swapping "How attendance is confirmed" between PIN and voice toggles which fields show,
// live, without a full re-render (that would also throw away the just-picked dropdown value, reverting it to
// whatever is still saved). `required` has to move with them - a hidden PIN field left `required` blocks
// saving the form entirely once it's picked voice, and vice versa.
CHANGES['attendance-mode-change'] = (el) => {
  const form = el.closest('form'), voice = el.value === 'voice';
  form.querySelectorAll('[data-attn]').forEach((div) => { div.style.display = div.dataset.attn === (voice ? 'voice' : 'pin') ? '' : 'none'; });
  // Only the PIN fields are ever required - left required while hidden (now that voice is picked) would
  // block saving the form entirely.
  form.querySelectorAll('[data-attn="pin"] input').forEach((i) => { i.required = !voice; });
};
CHANGES['vod-vis'] = (el) => { const cls = el.closest('form').querySelector('[name=visibleClass]'); if (cls) cls.classList.toggle('hidden', el.value !== 'class'); };
// Voice channel tracking and Reminders (an event's own panel, voice mode only): flips automatic tracking on or
// off for just this one event, right away - not tied to the Edit Event form at all.
CHANGES['voicetrack-auto'] = (el) => {
  const evn = byId(S.events, Number(el.dataset.id));
  if (!evn) return;
  act(() => patchEvent(evn, { voiceTrackAuto: el.checked }), el.checked ? 'Automatic tracking is on' : 'Automatic tracking is off');
};
// Same panel's channel picker - saved on its own "Save channels" button, not folded into the Edit Event form,
// since it can change far more often than the rest of the event's settings (a different voice channel in use
// for just one night, say).
FORMS['voicetrack-extra'] = (f, fd, id) => {
  const evn = byId(S.events, Number(id));
  if (!evn) return;
  const ids = [...f.querySelectorAll('input[name=vtxc]:checked')].map((i) => i.value);
  act(() => patchEvent(evn, { voiceTrackExtraChannelIds: ids }), 'Channels saved');
};
FORMS['vod-post'] = (f, fd) => act(async () => { await api('/api/vods', 'POST', fd); closeDialog(); }, 'Posted');
FORMS['vod-marker'] = (f, fd) => act(async () => {
  const v = (S.vods || []).find((x) => x.id === Number(route().id));
  if (!v || !ytPlayer || typeof ytPlayer.getCurrentTime !== 'function') throw new Error('The VOD player is not ready yet.');
  const currentTime = Number(ytPlayer.getCurrentTime()) || 0;
  const playerState = typeof ytPlayer.getPlayerState === 'function' ? ytPlayer.getPlayerState() : null;
  const beforeSeconds = Number(fd.beforeSeconds), afterSeconds = Number(fd.afterSeconds);
  if (!Number.isFinite(beforeSeconds) || beforeSeconds < 0 || beforeSeconds > 10 || !Number.isFinite(afterSeconds) || afterSeconds < 0 || afterSeconds > 10) throw new Error('Marking duration must be between 0 and 10 seconds.');
  const strokes = vodDraw ? (vodDraw.strokes || []).map((s) => ({ color: s.color, points: s.points })) : [];
  // The re-render this save triggers patches the marker list in place and leaves the player alone (see
  // vodPatchReview) - so this normally never gets consumed. It is kept only as a fallback for the rare case a
  // full rebuild happens anyway (e.g. the VOD itself couldn't be found any more), so a restart at 0:00 still
  // will not happen then either.
  UI.vodRestore = { time: currentTime, playing: playerState === 1 };
  await api(`/api/vods/${v.id}/markers`, 'POST', { timestamp: currentTime, beforeSeconds, afterSeconds, note: fd.note, strokes });
  f.reset();
}, 'Coaching point saved');
FORMS['vod-vis'] = (f, fd, id) => act(() => api(`/api/vods/${id}`, 'PUT', { visibility: fd.visibility, visibleClass: fd.visibleClass }), 'Saved');
ACTIONS['vod-delete'] = (el, d) => { if (confirm('Delete this VOD? This also removes any saved screenshots from it.')) act(() => api('/api/vods/' + d.id, 'DELETE'), 'Deleted'); };
// "Write a review" / "Add review": a coach or officer types one overall note, which DMs the player - the
// per-timestamp coaching points above are for pointing at exact moments, this is the wrap-up. Writing a note
// here does not by itself mark the VOD as finished any more - that is its own separate, undoable toggle (see
// the "Mark as finished" button next to this one).
// Kept in sync with REVIEW_NOTE_MAX in server-coaching.js - the server is what actually enforces it (clean()
// silently truncates past it), this is just so the textarea's own maxlength and the live counter below it
// agree with what will actually be saved, instead of letting someone type right up against a wall the server
// quietly moved on them.
const REVIEW_NOTE_MAX = 1700;
// A live "n / max" readout under a capped textarea, kept current by the generic `input` listener below -
// without this, hitting the textarea's maxlength just stops accepting keystrokes with no explanation, which
// is exactly what a coach trying to write a long review note ran into (see REVIEW_NOTE_MAX's own comment).
const charCounter = (id, len, max) => `<div id="${id}-count" class="muted small" style="text-align:right;margin-top:2px">${len} / ${max}</div>`;
function vodReviewDialog(vodId) {
  const v = (S.vods || []).find((x) => x.id === Number(vodId));
  if (!v) return;
  const already = Array.isArray(v.reviews) && v.reviews.length;
  openDialog(`<form data-form="vod-review" data-id="${v.id}"><h2>${already ? 'Add review' : 'Write a review'}</h2>
      <div class="muted small" style="margin:-4px 0 10px">${already ? 'Adds another review note and DMs the player again.' : 'Lets the player know their VOD has been reviewed.'}${(v.markers || []).length ? ` There ${(v.markers || []).length === 1 ? 'is' : 'are'} ${(v.markers || []).length} coaching point${(v.markers || []).length === 1 ? '' : 's'} on this VOD.` : ''}</div>
      <div class="field"><label for="vr-note">Overall note</label><textarea id="vr-note" name="note" maxlength="${REVIEW_NOTE_MAX}" placeholder="What should they take away from this?" data-autogrow data-counts required autofocus></textarea>${charCounter('vr-note', 0, REVIEW_NOTE_MAX)}</div>
      <div class="dlg-actions"><button type="button" class="btn" data-act="dlg-close">Cancel</button><button class="btn primary">${already ? 'Add review' : 'Write a review'}</button></div>
    </form>`);
}
ACTIONS['vod-review-open'] = (el, d) => vodReviewDialog(d.id);
ACTIONS['vod-finish-toggle'] = (el, d) => {
  const finished = d.finished !== '1';
  act(() => api(`/api/vods/${d.id}/finished`, 'PUT', { finished }), finished ? 'Marked as finished' : 'Marked as not finished');
};
ACTIONS['vod-review-edit'] = (el, d) => {
  const v = (S.vods || []).find((x) => x.id === Number(d.vodId));
  const r = v && (v.reviews || []).find((x) => x.id === Number(d.reviewId));
  if (!r) return;
  openDialog(`<form data-form="vod-review-edit" data-id="${d.vodId}" data-review-id="${d.reviewId}"><h2>Edit review note</h2>
      <div class="field"><label for="vr-note">Overall note</label><textarea id="vr-note" name="note" maxlength="${REVIEW_NOTE_MAX}" data-autogrow data-counts required autofocus>${esc(r.note)}</textarea>${charCounter('vr-note', r.note.length, REVIEW_NOTE_MAX)}</div>
      <div class="dlg-actions"><button type="button" class="btn" data-act="dlg-close">Cancel</button><button class="btn primary">Save</button></div>
    </form>`);
};
ACTIONS['vod-review-resend'] = (el, d) => act(() => api(`/api/vods/${d.vodId}/reviews/${d.reviewId}/resend`, 'POST'), 'Resent');
FORMS['vod-review'] = (f, fd, id) => act(async () => { await api(`/api/vods/${id}/reviews`, 'POST', { note: fd.note }); closeDialog(); }, 'Review sent');
FORMS['guest-invite-create'] = (f, fd) => act(async () => {
  const r = await api('/api/admin/guest-invites', 'POST', { class: fd.class });
  UI.guestInviteClass = fd.class;
  UI.newGuestInvite = { ...r.invite, link: r.link };    // page memory only; shown once
}, 'Invitation created - copy the link now');
FORMS['vod-review-edit'] = (f, fd, id) => act(async () => { await api(`/api/vods/${id}/reviews/${f.dataset.reviewId}`, 'PUT', { note: fd.note }); closeDialog(); }, 'Saved');
CHANGES['loot-type'] = (el) => {
  const lu = el.value === 'Lucent', item = $('#lf-item-field'), amt = $('#lf-amt-field');
  item.classList.toggle('off', lu); amt.classList.toggle('off', !lu);
  $('#lf-i').required = !lu; $('#lf-a').required = lu;
  $('#lf-i').disabled=lu;$('#lf-a').disabled=!lu;
  UI.lootFormType = el.value;
  if(el.form)captureLootEntryDraft(el.form);
};
CHANGES['loot-type-edit'] = (el) => {
  const lu = el.value === 'Lucent';
  $('#le-item').classList.toggle('hidden', lu); $('#le-amt').classList.toggle('hidden', !lu);
  $('#le-item input').required = !lu; $('#le-amt input').required = lu;
};

// The attendance pop-up: shown when the server says the player is over a limit and has not explained it yet.
// It covers the screen and only goes away once a reason has been sent to the leadership.
const ALERT_TEXT = {
  noshow: (t, d) => `You said Going but did not show up <b>${t.value}</b> ${t.value === 1 ? 'time' : 'times'} in the last ${d} days (the limit is ${t.limit}).`,
  noreply: (t, d) => `You did not answer <b>${t.value}</b> ${t.value === 1 ? 'event' : 'events'} in the last ${d} days (the limit is ${t.limit}).`,
  attendance: (t, d) => `Your attendance in the last ${d} days is <b>${t.value}%</b> (the minimum is ${t.limit}%).`,
};
function checkAlert() {
  const box = $('#alert');
  if (!box || !S.user) return;
  const a = S.alert, notice = $('#notice');
  if (!a || (notice && notice.open)) { if (box.open && !a) box.close(); return; }
  if (box.open) return;                                                  // do not wipe what the player is typing
  box.innerHTML = `<div class="notice-card">
    <div class="notice-count">Message from the attendance rules</div>
    <h1>Please tell us what happened</h1>
    <ul class="alert-list">${a.triggers.map((t) => `<li>${ALERT_TEXT[t.kind](t, a.windowDays)}</li>`).join('')}</ul>
    ${a.rejected ? `<div class="warn-line">Your last explanation was not accepted${a.rejected.note ? `: ${esc(a.rejected.note)}` : ''}. Please write a new one.</div>` : ''}
    <form data-form="explain"><div class="field"><label for="ex-text">Your reason (the leadership has to approve it)</label><textarea id="ex-text" name="reason" required minlength="5" maxlength="600" style="min-height:120px" placeholder="For example: I was ill and forgot to say Can't."></textarea></div>
      <button class="btn primary big">Send to the leadership for approval</button></form></div>`;
  box.showModal();
  const t = $('#ex-text'); if (t) t.focus();
}
document.addEventListener('DOMContentLoaded', () => { const box = $('#alert'); if (box) box.addEventListener('cancel', (e) => e.preventDefault()); });
FORMS.explain = (f, fd) => act(async () => { await api('/api/explanations', 'POST', fd); $('#alert').close(); }, 'Sent. The leadership will look at it.');

// Filter each role independently without replacing the focused search field.
function filterPartyPool(input) {
  const query = input.value.trim().toLowerCase();
  input.closest('.pools').querySelectorAll('.mrow').forEach(row => {
    row.hidden = !row.textContent.toLowerCase().includes(query);
  });
  input.closest('.pools').querySelectorAll('.pool').forEach(pool => {
    const count = pool.querySelectorAll('.mrow:not([hidden])').length;
    pool.style.setProperty('--pool-rows', Math.min(count, 3));
    pool.classList.toggle('pool-no-results', count === 0);
    if (query && count) pool.open = true;
  });
  sizePartyPools(input.closest('.pool-sidebar'));
}
document.addEventListener('input', e => {
  if (!e.target.matches('.pool-search')) return;
  const board = e.target.closest('.board');
  UI['poolSearch_' + board.dataset.kind + '_' + board.dataset.owner] = e.target.value;
  filterPartyPool(e.target);
});
AFTER_RENDER.push(() => document.querySelectorAll('.pool-search').forEach(filterPartyPool));

// Show up to three complete cards per role, independently of viewport height.
function sizePartyPools(sidebar) {
  if (!sidebar) return;
  sidebar.querySelectorAll('.pool').forEach(pool => {
    const count = pool.querySelectorAll('.mrow:not([hidden])').length;
    const rows = Math.min(count, 3);
    pool.style.setProperty('--pool-rows', rows);
    let hint = pool.querySelector('.pool-scroll-hint');
    if (!hint) {
      hint = document.createElement('div');
      hint.className = 'pool-scroll-hint';
      pool.appendChild(hint);
    }
    hint.hidden = count <= rows;
    hint.textContent = rows + ' visible · ' + count + ' total · Scroll ↕';
  });
}

window.addEventListener('hashchange', closeMobileNav);

function renderNavProfile(page) {
 const name = String(S.user.name || 'Member'), role = S.user.support && S.user.readOnly ? 'Support · Read-only' : isOfficer() ? 'Leadership' : S.user.role === 'applicant' ? 'Applicant' : 'Member';
 const avatar = avatarImg(S.user) || '<span class="nav-avatar-fallback" aria-hidden="true">' + esc(name.slice(0,2).toUpperCase()) + '</span>';
 $('#who').innerHTML = '<span class="nav-account-avatar">' + avatar + '</span><span class="nav-account-info"><b>' + esc(name) + '</b><span class="nav-account-role">' + role + '</span></span><span class="nav-profile-chevron" aria-hidden="true">⌄</span>';
 $('#who').setAttribute('aria-label', 'Account menu for ' + name);
 $('#who').title = name + ' · ' + role;
 $('#nav-profile').open = UI.navProfileOpen !== false;
 $('#nav-profile-links').innerHTML =
   (canSee('profile') ? '<a href="#/profile" data-nav="profile" class="nav-account-link ' + (page === 'profile' ? 'active' : '') + '" ' + (page === 'profile' ? 'aria-current="page"' : '') + ' title="My profile">' + navIcon('profile') + '<span>My profile</span></a>' : '') +
   (ytConsentOn() ? '<a href="#" data-act="yt-consent-revoke" class="nav-account-link" title="YouTube videos are allowed for this session. Click to withdraw.">' + navIcon('logout') + '<span>Withdraw YouTube consent</span></a>' : '') +
   '<a href="#" data-act="logout" class="nav-account-link" title="Sign out">' + navIcon('logout') + '<span>Sign out</span></a>';
}
function updateNavScrollCue() {
 const list = $('#nav-links'), cue = $('#nav-scroll-cue');
 if (!list || !cue) return;
 cue.hidden = list.scrollHeight - list.clientHeight - list.scrollTop < 4;
}
document.addEventListener('toggle', e => {
 if (e.target.id === 'nav-profile') { UI.navProfileOpen = e.target.open; if (window.requestAnimationFrame) window.requestAnimationFrame(updateNavScrollCue); }
 if (e.target.classList && e.target.classList.contains('nav-group') && window.requestAnimationFrame) window.requestAnimationFrame(updateNavScrollCue);
}, true);
$('#nav-links').addEventListener('scroll', updateNavScrollCue, { passive:true });
window.addEventListener('resize', updateNavScrollCue);

function previewEventArtwork(form) {
 const preview = form.querySelector('#ev-artwork-preview');
 preview.src = eventArtwork({type:form.elements.type.value,artworkPreset:form.elements.artworkPreset.value,imageFile:form.elements.imageFile.value});
}
CHANGES['event-artwork-preset'] = el => { el.form.elements.imageFile.value='';previewEventArtwork(el.form); };
CHANGES['event-artwork-upload'] = async el => {
 const file=el.files && el.files[0]; if(!file)return;
 const form=el.form, save=form.querySelector('.dlg-actions .btn.primary'), status=form.querySelector('#ev-artwork-status');
 if(file.size>3e6){toast('Event images can be up to 3 MB.',true);el.value='';return;}
 const controls=[save,el,form.elements.artworkPreset,form.querySelector('[data-act="event-artwork-clear"]')];
 controls.forEach(control=>control.disabled=true); status.textContent='Uploading image…';
 try {
  const data=await new Promise((resolve,reject)=>{const reader=new FileReader();reader.onload=()=>resolve(reader.result);reader.onerror=reject;reader.readAsDataURL(file);});
  const result=await api('/api/events/artwork','POST',{data});
  if(form.isConnected){form.elements.imageFile.value=result.imageFile;previewEventArtwork(form);status.textContent='Image ready — save the event to apply.';}
 } catch(error){if(form.isConnected)status.textContent='Upload failed.';toast(error.message || 'Could not upload image.',true);}
 finally{if(form.isConnected){controls.forEach(control=>control.disabled=false);el.value='';}}
};
ACTIONS['event-artwork-clear'] = el => { const form=el.closest('form');form.elements.imageFile.value='';previewEventArtwork(form);form.querySelector('#ev-artwork-status').textContent='Using preset image.'; };


// Bind only to the current render; release animations and observers before binding the next one.
let specializationScrollCleanup = [];
function initSpecializationScroll() {
 specializationScrollCleanup.forEach(dispose=>dispose());
 specializationScrollCleanup=[];
 document.querySelectorAll('.board .specialization-scroll').forEach(button=>{
  const text=button.querySelector('.specialization-text');
  if(!text)return;
  const reduced=window.matchMedia('(prefers-reduced-motion: reduce)');
  let animation=null,hovered=false,focused=false,pinned=false,disposed=false,distance=0;
  const cancel=()=>{if(animation){animation.cancel();animation=null;}};
  const update=()=>{
   if(disposed)return;
   cancel();
   button.setAttribute('aria-pressed',String(pinned));
   if(!(hovered||focused||pinned)||distance<=1||reduced.matches||typeof text.animate!=='function')return;
   const pause=1200,travel=Math.max(1800,distance/22*1000),duration=pause*2+travel*2;
   animation=text.animate([
    {transform:'translateX(0)',offset:0},
    {transform:'translateX(0)',offset:pause/duration},
    {transform:'translateX(-'+distance+'px)',offset:(pause+travel)/duration},
    {transform:'translateX(-'+distance+'px)',offset:(pause*2+travel)/duration},
    {transform:'translateX(0)',offset:1}
   ],{duration,iterations:Infinity,easing:'linear'});
  };
  const measure=()=>{
   if(disposed)return;
   const next=Math.max(0,text.scrollWidth-button.clientWidth);
   button.classList.toggle('has-overflow',next>1);
   button.disabled=next<=1;
   if(next!==distance){distance=next;update();}
  };
  button.addEventListener('pointerenter',event=>{if(event.pointerType==='mouse'){hovered=true;update();}});
  button.addEventListener('pointerleave',()=>{hovered=false;update();});
  button.addEventListener('focus',()=>{focused=button.matches(':focus-visible');update();});
  button.addEventListener('blur',()=>{focused=false;update();});
  button.addEventListener('click',event=>{
   event.stopPropagation();
   if(reduced.matches||typeof text.animate!=='function'){toast(text.textContent);return;}
   pinned=!pinned;update();
  });
  button.addEventListener('keydown',event=>{if(event.key==='Escape'){pinned=false;hovered=false;focused=false;update();}});
  const observer=typeof ResizeObserver!=='undefined'?new ResizeObserver(measure):null;
  if(observer){observer.observe(button);observer.observe(text);}
  reduced.addEventListener?.('change',update);
  measure();
  specializationScrollCleanup.push(()=>{disposed=true;cancel();observer?.disconnect();reduced.removeEventListener?.('change',update);});
 });
}
AFTER_RENDER.push(initSpecializationScroll);
