'use strict';
// C03 (owner decision 2026-11-29 "YouTube session consent and local fonts", Option B): server-side and static evidence.
//  - no Google Fonts stylesheet/preconnect/font request anywhere in the served pages; fonts are same-origin files with
//    their licence texts next to them;
//  - YouTube consent is a browser-session cookie bound to the current sign-in (account key + session id): default none,
//    granted only by an explicit same-origin request, withdrawn by DELETE or logout, never valid for a new sign-in or
//    another account. Fictional people and IDs, fake Discord, no network.
// The browser half (actual request capture before/after consent, withdrawal, new session) is c03-c04-privacy-browser.test.js.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { startGuild } = require('./hf2-helpers');

const GUILD = '111111111111111111', ROLE = '900000000000000001';
const U = { OFF: '410000000000000001', MEM: '410000000000000002', OTHER: '410000000000000003' };
let G;
before(async () => {
  G = await startGuild({ seed: { nextId: 100, users: {}, members: [], events: [], points: [], leaves: [], applications: [], settings: { officerUserIds: [], branding: {} } },
    secret: 'c03-consent-secret-not-real', guild: GUILD, env: { DISCORD_OFFICER_ROLE_IDS: ROLE } });
});
after(async () => { if (G) await G.close(); });

const PUBLIC = path.join(__dirname, '..', 'public');
const EXTERNAL_FONT = /fonts\.googleapis\.com|fonts\.gstatic\.com|use\.typekit|fonts\.bunny/i;

test('C03 fonts: no page, stylesheet or script refers to an external font service or preconnects anywhere', async () => {
  for (const f of fs.readdirSync(PUBLIC).filter((x) => /\.(html|css|js)$/.test(x))) {
    const text = fs.readFileSync(path.join(PUBLIC, f), 'utf8');
    assert.doesNotMatch(text, EXTERNAL_FONT, `${f} must not load fonts from an external service`);
    assert.doesNotMatch(text, /rel=["']?(preconnect|dns-prefetch|prefetch|preload)["']?[^>]*https?:/i, `${f} must not preconnect/prefetch to an external host`);
    assert.doesNotMatch(text, /@import\s+url\(\s*["']?https?:/i, `${f} must not import external stylesheets`);
  }
  const index = await G.api('GET', '/');
  assert.equal(index.status, 200);
  assert.doesNotMatch(index.text, EXTERNAL_FONT);
  assert.doesNotMatch(index.text, /<link[^>]+href=["']https?:\/\//i, 'every stylesheet of the app shell is same-origin');
});

test('C03 fonts: every @font-face source is a same-origin file that is served with a font type, licences included', async () => {
  const css = fs.readFileSync(path.join(PUBLIC, 'style.css'), 'utf8');
  const srcs = [...css.matchAll(/@font-face\s*{[^}]*src:\s*url\(['"]?([^'")]+)['"]?\)/g)].map((m) => m[1]);
  // Original fonts (owner O15, RC2.1): Marcellus display + Source Sans 3 regular and italic variable faces (weights 200-900).
  assert.ok(srcs.length >= 3, 'display regular + body regular/italic (variable) are declared');
  const faces = [...css.matchAll(/@font-face\s*{([^}]*)}/g)].map((m) => m[1]);
  assert.ok(faces.some((f) => /font-family:\s*'Marcellus'/.test(f) && /Marcellus-Regular\.ttf/.test(f)), 'Marcellus display face');
  assert.ok(faces.some((f) => /font-family:\s*'Source Sans 3'/.test(f) && /font-style:\s*normal/.test(f) && /font-weight:\s*200 900/.test(f)), 'Source Sans 3 regular (variable)');
  assert.ok(faces.some((f) => /font-family:\s*'Source Sans 3'/.test(f) && /font-style:\s*italic/.test(f) && /font-weight:\s*200 900/.test(f)), 'Source Sans 3 italic (variable)');
  assert.doesNotMatch(css, /Carlito|Pagella/i, 'no stand-in font remains declared');
  for (const f of fs.readdirSync(PUBLIC).filter((x) => /\.(css|js|html)$/.test(x))) {
    assert.doesNotMatch(fs.readFileSync(path.join(PUBLIC, f), 'utf8'), /Carlito|TeX Gyre Pagella/i, `${f} must not reference a removed stand-in font`);
  }
  for (const s of srcs) {
    assert.match(s, /^\/fonts\/[\w.-]+\.(otf|ttf|woff2?)$/, `${s} is a local path`);
    const r = await fetch(G.base + s);
    assert.equal(r.status, 200, s);
    assert.match(r.headers.get('content-type'), /^font\//, `${s} content type`);
    assert.ok((await r.arrayBuffer()).byteLength > 10000, `${s} is a real font file`);
  }
  for (const lic of ['OFL-Marcellus.txt', 'OFL-SourceSans3.txt']) {
    const r = await fetch(G.base + '/fonts/' + lic);
    assert.equal(r.status, 200, lic);
    assert.match(await r.text(), /Open Font License/);
  }
  // the former stand-ins are no longer shipped
  for (const gone of ['Carlito-Regular.ttf', 'Carlito-Italic.ttf', 'Carlito-Bold.ttf', 'texgyrepagella-regular.otf', 'OFL-Carlito.txt', 'GUST-FONT-LICENSE-TeX-Gyre-Pagella.txt', 'README-TeX-Gyre-Pagella.txt']) {
    const r = await fetch(G.base + '/fonts/' + gone);
    // unknown paths fall back to the app shell (200 text/html), so assert that no font/licence file is served
    assert.doesNotMatch(r.headers.get('content-type') || '', /^(font\/|text\/plain)/, `${gone} is not shipped any more`);
  }
});

const consent = (cookie, method = 'POST', headers) => G.api(method, '/api/privacy/youtube-consent', { cookie, body: {}, headers });
const ytCookieOf = (r) => (r.headers.getSetCookie().find((c) => c.startsWith('gh_ytc=')) || '');
const stateConsent = async (cookie) => { const r = await G.api('GET', '/api/state', { cookie }); assert.equal(r.status, 200, r.text); return r.json.user.youtubeConsent; };

test('C03 consent: default denied; explicit grant gives a browser-session cookie bound to this sign-in only', async () => {
  const s1 = await G.login(U.MEM, []);
  assert.equal(await stateConsent(s1), false, 'no consent before an explicit choice');
  const g = await consent(s1);
  assert.equal(g.status, 200, g.text);
  const set = ytCookieOf(g);
  assert.match(set, /^gh_ytc=[A-Za-z0-9_-]{43};/);
  assert.match(set, /HttpOnly/); assert.match(set, /SameSite=Strict/);
  assert.doesNotMatch(set, /Max-Age|Expires/i, 'session cookie: ends with the browser session, never persistent');
  const yt = set.split(';')[0];
  assert.equal(await stateConsent(`${s1}; ${yt}`), true, 'granted for this session');
  // a new sign-in of the same account (new session id) starts without consent, even with the old cookie still present
  const s2 = await G.login(U.MEM, []);
  assert.equal(await stateConsent(`${s2}; ${yt}`), false, 'a new session never inherits consent');
  // another account never inherits it either
  const other = await G.login(U.OTHER, []);
  assert.equal(await stateConsent(`${other}; ${yt}`), false, 'an account change never inherits consent');
  // forged/garbled values are not consent
  assert.equal(await stateConsent(`${s1}; gh_ytc=${'A'.repeat(43)}`), false);
  assert.equal(await stateConsent(`${s1}; gh_ytc=`), false);
});

test('C03 consent: withdrawal and logout clear it; cross-site and unauthenticated grants are refused', async () => {
  const s = await G.login(U.OFF, [ROLE]);
  const yt = ytCookieOf(await consent(s)).split(';')[0];
  assert.equal(await stateConsent(`${s}; ${yt}`), true);
  const w = await consent(`${s}; ${yt}`, 'DELETE');
  assert.equal(w.status, 200);
  assert.match(ytCookieOf(w), /^gh_ytc=;.*Max-Age=0/, 'withdrawal deletes the cookie');
  assert.equal(w.json.youtubeConsent, false);
  // logout ends it too
  const yt2 = ytCookieOf(await consent(s)).split(';')[0];
  const out = await G.api('POST', '/api/logout', { cookie: `${s}; ${yt2}`, body: {} });
  assert.equal(out.status, 200);
  assert.ok(out.headers.getSetCookie().some((c) => /^gh_ytc=;.*Max-Age=0/.test(c)), 'logout deletes the consent cookie');
  assert.equal((await G.api('GET', '/api/state', { cookie: `${s}; ${yt2}` })).status, 401, 'the logged-out session is gone');
  // refused: no session, cross-site origin, non-JSON
  assert.equal((await consent(undefined)).status, 401);
  const s3 = await G.login(U.OFF, [ROLE]);
  assert.equal((await consent(s3, 'POST', { Origin: 'https://evil.example' })).status, 403);
  assert.equal((await consent(s3, 'POST', { 'Content-Type': 'text/plain' })).status, 403);
  assert.equal(ytCookieOf(await consent(s3, 'POST', { Origin: 'https://evil.example' })), '', 'no cookie is set on a refused grant');
});
