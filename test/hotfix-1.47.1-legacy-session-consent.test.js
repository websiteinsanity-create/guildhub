'use strict';
// 1.47.1 regression (LIVE defect 2026-12-03, GuildHub 1.47.0): "Load YouTube videos for this session" answered 403
// "YouTube videos cannot be enabled for this session." for every sign-in whose session token predates Hotfix 1.46.2.2
// (format { ...user, exp } - no `sid`, no `iat`). Such tokens are still valid sign-ins for their 30 days, but C03 bound
// consent to the session id and failed closed without one. The existing C03 tests only ever used fresh 1.47.0 sign-ins.
// The C03 privacy contract must hold for these sessions too: default none, explicit same-origin grant, browser-session
// cookie bound to exactly this sign-in, withdrawal and logout end it. Fictional people and IDs, fake Discord, no network.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startGuild } = require('./hf2-helpers');

const GUILD = '111111111111111111';
const U = { MEM: '470000000000000001', OTHER: '470000000000000002' };
let G;
before(async () => {
  G = await startGuild({ seed: { nextId: 100, users: {}, members: [], events: [], points: [], leaves: [], applications: [], settings: { officerUserIds: [], branding: {} } },
    secret: 'hotfix-1471-legacy-consent-not-real', guild: GUILD, env: {} });
  await G.login(U.MEM, []);     // creates the account records (as the earlier sign-ins on LIVE did)
  await G.login(U.OTHER, []);
});
after(async () => { if (G) await G.close(); });

// A session cookie exactly as 1.46.2.1 and earlier minted it: makeToken = { ...user, exp }, no sid, no iat.
const legacyCookie = (key, daysLeft = 20) => {
  const body = Buffer.from(JSON.stringify({ key, name: 'Fictional ' + key.slice(-2), username: 'fictional' + key.slice(-2), avatar: '', role: 'member', discord: true,
    exp: Date.now() + daysLeft * 864e5 })).toString('base64url');
  return `gh_session=${body}.${G.sign(body)}`;
};
const consent = (cookie, method = 'POST') => G.api(method, '/api/privacy/youtube-consent', { cookie, body: {} });
const ytCookieOf = (r) => (r.headers.getSetCookie().find((c) => c.startsWith('gh_ytc=')) || '');
const state = (cookie) => G.api('GET', '/api/state', { cookie });
const stateConsent = async (cookie) => { const r = await state(cookie); assert.equal(r.status, 200, r.text); return r.json.user.youtubeConsent; };

test('1.47.1: a legacy (pre-1.46.2.2, no sid) session is a valid sign-in and can now grant YouTube consent', async () => {
  const s = legacyCookie(U.MEM);
  const st = await state(s);
  assert.equal(st.status, 200, 'the legacy token is still an accepted sign-in (unchanged)');
  assert.equal(st.json.user.youtubeConsent, false, 'no consent before an explicit choice');
  const g = await consent(s);
  assert.equal(g.status, 200, `consent must be grantable, got ${g.status} ${g.text}`);
  assert.deepEqual(g.json, { youtubeConsent: true });
  const set = ytCookieOf(g);
  assert.match(set, /^gh_ytc=[A-Za-z0-9_-]{43};/);
  assert.match(set, /HttpOnly/); assert.match(set, /SameSite=Strict/);
  assert.doesNotMatch(set, /Max-Age|Expires/i, 'browser-session cookie only, never persistent');
  assert.equal(await stateConsent(`${s}; ${set.split(';')[0]}`), true, 'granted for this sign-in');
});

test('1.47.1: legacy-session consent is bound to exactly that sign-in (no carry-over)', async () => {
  const s = legacyCookie(U.MEM, 20);
  const yt = ytCookieOf(await consent(s)).split(';')[0];
  assert.ok(yt, 'granted');
  assert.equal(await stateConsent(`${s}; ${yt}`), true);
  assert.equal(await stateConsent(`${legacyCookie(U.MEM, 19)}; ${yt}`), false, 'another legacy sign-in of the same account does not inherit it');
  assert.equal(await stateConsent(`${await G.login(U.MEM, [])}; ${yt}`), false, 'a new sign-in (with its own sid) does not inherit it');
  assert.equal(await stateConsent(`${legacyCookie(U.OTHER)}; ${yt}`), false, 'another account does not inherit it');
  // and the other way round: a fresh session's consent does not validate a legacy session of the same account
  const fresh = await G.login(U.MEM, []);
  const ytFresh = ytCookieOf(await consent(fresh)).split(';')[0];
  assert.equal(await stateConsent(`${fresh}; ${ytFresh}`), true);
  assert.equal(await stateConsent(`${s}; ${ytFresh}`), false, 'fresh-session consent does not apply to a legacy session');
});

test('1.47.1: withdrawal and logout end legacy-session consent', async () => {
  const s = legacyCookie(U.MEM, 18);
  const yt = ytCookieOf(await consent(s)).split(';')[0];
  const w = await consent(s, 'DELETE');
  assert.equal(w.status, 200);
  assert.match(ytCookieOf(w), /^gh_ytc=;.*Max-Age=0/, 'withdrawal deletes the cookie');
  assert.equal(await stateConsent(s), false, 'without the cookie: no consent');
  const yt2 = ytCookieOf(await consent(s)).split(';')[0];
  assert.ok(yt2 && yt2 === yt, 'granting again for the same sign-in gives the same session-bound value');
  const out = await G.api('POST', '/api/logout', { cookie: `${s}; ${yt2}`, body: {} });
  assert.equal(out.status, 200, out.text);
  assert.ok(out.headers.getSetCookie().some((c) => /^gh_ytc=;.*Max-Age=0/.test(c)), 'logout deletes the consent cookie');
  assert.equal((await state(`${s}; ${yt2}`)).status, 401, 'the logged-out legacy session is revoked (consent cannot outlive it)');
});
