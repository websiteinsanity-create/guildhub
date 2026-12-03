# CHANGES C03–C06 (INSANITY Combined Release, privacy items) — 2026-11-30

Base: `/home/ubuntu/dev/work` integrated state (GH 1030/1030, joint 9/9). Pre-change copy for "failing before" runs:
`/home/ubuntu/dev/c-before-frozen` (copy of `work` taken before C03; only the new test files were added to it).
Checkpoint: `/home/ubuntu/dev/ckpt-c-latest`; progress: `/home/ubuntu/dev/PROGRESS-C.txt`.
No network, no Git, no deployment, no feature activation (Attendance/music untouched). Fictional IDs only.

**Final result:** `npm test` 1052/1052 twice in a row (`c-final-run1.log`, `c-final-run2.log`), 0 fail/cancel/skip.
`npm run test:joint` 9/9 (`c-final-joint.log`). Browser evidence `npm run test:browser-privacy` (with
`NODE_PATH=<global node_modules> CHROME_PATH=/usr/bin/google-chrome`) 7/7 (`evidence/c03-c04/browser-run.log`).
New tests in `npm test`: c03-youtube-consent (4), c04-avatar-cache (5), c04-avatar-route (5), c05-loa-warnings-review (6),
c06-alliance-data-use (2) = +22. The browser test is not in `npm test`: it needs Playwright and would be skipped there, and the
final gate allows no skips.

**Changed assertions in existing tests: none.** One existing test helper was extended in a backward-compatible way:
`test/fake-discord.js` `/users/@me` returns `state.avatars[id]` when a test sets it (default stays `'abc123'`).

---

## C03 — YouTube session consent and local fonts

**Requirement:** `youtube-session-consent-local-fonts-acceptance-2026-11-29.md`, decision register 2026-11-29 "YouTube session consent and local fonts approved" (Option B).

**Implementation**
- Fonts: removed the Google Fonts stylesheet and both preconnects from `public/index.html`. `public/style.css` declares
  `@font-face` for files in `public/fonts/`. `--display`/`--body` and the two literal stacks (the announcement box and the
  party-image canvas in `features.js`) now use them. `server.js` MIME map: `.otf/.ttf/.woff2/.txt`. No page, stylesheet or
  script contains an external font, preconnect, prefetch or `@import` any more (test-enforced).
- Consent model (`server.js`): `gh_ytc` is a browser-session cookie (HttpOnly, SameSite=Strict, Secure on https, no
  Max-Age/Expires). Its value is `HMAC(SECRET, 'youtube-consent|key|sid')`, which ties it to the account and to the session id
  of the current sign-in. A new sign-in, another account, a logout, a revoked session or a new browser session therefore
  starts without consent. If there is no session id, there is no consent (fail closed). Nothing is stored server-side,
  nothing is logged, and no new identifier is created.
  - `POST /api/privacy/youtube-consent` (same-origin JSON) grants. Alliance, SupportAI and read-only sessions are refused.
  - `DELETE` withdraws (no session needed). `POST /api/logout` also deletes the cookie.
  - `/api/state` reports `user.youtubeConsent`. To support this, the dispatcher now passes `req` in the handler context.
- Client (`public/app.js`, existing VOD components only):
  - Before consent, a local placeholder sits in the player's own 16:9 slot. It holds a short notice (YouTube/Google,
    IP/device data, device storage), "Load YouTube videos for this session", an equally prominent "Not now", and a privacy
    link that appears only when `config.privacyPolicyUrl` is set.
  - Without consent there are no thumbnails, no IFrame API and no embed. Coaching points, drawings, marker jumps (the
    drawing is shown over the placeholder) and reviews keep working.
  - With consent the player uses privacy-enhanced mode (`host: https://www.youtube-nocookie.com`).
  - Consent can be withdrawn from the "Stop YouTube" button in the VOD toolbar and from "Withdraw YouTube consent" in the
    account menu on every page while consent is active.
  - Withdrawal destroys the player and removes YouTube iframes, scripts and images and the `YT` globals. It bumps an
    epoch, so a loader that is still running never creates a player afterwards. The page returns to the placeholder in
    place, so an unsaved coaching-point note is kept.
  - Other tabs follow through a BroadcastChannel. A state refresh that reports no consent also tears everything down.
  - "Open on YouTube ↗" keeps its explicit external navigation and now carries an advance notice (title/sr text) and `noreferrer`.

**Tests**
- `test/c03-youtube-consent.test.js` 4/4. Before: 4 fail (`evidence/c03-c04/c03-before.log`), for example:
  `AssertionError: index.html must not load fonts from an external service … <link rel="preconnect" href="https://fonts.googleapis.com">`
  and `AssertionError: no consent before an explicit choice  actual: undefined`.
- `test/c03-c04-privacy-browser.test.js` C03 part 4/4. It records every request of every frame. Results:
  - Before consent there are zero YouTube/Google/Google-Fonts requests on dashboard, VOD list, VOD detail, profile, leave
    and warnings, at desktop 1440 and mobile 390.
  - Fonts load from `/fonts/` only, and `document.fonts.check` confirms both families.
  - Declining loads nothing.
  - After consent only `www.youtube.com/iframe_api`, `www.youtube-nocookie.com/embed/<id>` and
    `i.ytimg.com/vi/<id>/hqdefault.jpg` are requested.
  - Withdrawing from another page means zero YouTube requests on navigation, rerender and reload.
  - Withdrawing during playback and during a held API load leaves no player and no later embed.
  - A new browser session, a new sign-in with the old consent cookie, and another account with the old cookie all start
    without consent.
  - Before the change all of these failed (`c04-before.log`, selectors absent / requests present).
- Evidence (`evidence/c03-c04/`):
  - screenshots `c03-placeholder-{detail,list}-{desktop-1440,mobile-390}.png`
  - request logs `requests-before-consent-*.json`, `requests-after-consent.json`, `requests-after-withdrawal.json`

**Font provenance (substitution — see open items)**

| File | Source in this environment | Licence | SHA256 |
|---|---|---|---|
| `texgyrepagella-regular.otf` (replaces Marcellus, display 400) | Debian `fonts-texgyre` 20180621-6 (`/usr/share/texmf/fonts/opentype/public/tex-gyre/`), TeX Gyre Pagella 2.501 | GUST Font License (`GUST-FONT-LICENSE-TeX-Gyre-Pagella.txt`, `README-TeX-Gyre-Pagella.txt`) | 44e64260716d8f2bbe412baa1ee99b7c995190ac4573177c24def0b9200438c7 |
| `Carlito-Regular.ttf` (replaces Source Sans 3 400) | Debian `fonts-crosextra-carlito` 20230309-2, upstream github.com/googlefonts/carlito, v1.104 | SIL OFL 1.1, Reserved Font Name "Carlito" (`OFL-Carlito.txt`) | f6418f708baede9789daef5d458c0f53d2a888af9820e8062934e504fedc6595 |
| `Carlito-Italic.ttf` (400 italic) | same | same | 0b019225e58d702bfedcbd35c21696769f8ee115cb6343f84c2f240312450d1c |
| `Carlito-Bold.ttf` (600/700) | same | same | bb5d20f79b82599ec72983597437373a80f2d2085fa91fc144fd74e876a594db |

The files are unmodified: no subsetting or conversion, which avoids the OFL reserved-name issue. Pagella is a Palatino
design, so it matches the design's own declared fallback (`'Palatino Linotype'`). Carlito is a humanist sans from the Lato
family, with metrics close to Source Sans 3.

## C04 — Same-origin Discord avatar cache

**Requirement:** `discord-avatar-cache-acceptance-2026-11-29.md`, decision register 2026-11-29 "Discord avatar cache approved" (Option A).

**Implementation**
- New module `avatar-cache.js`:
  - It fetches only `<CDN origin>/avatars/<snowflake>/<(a_)?32-hex>.png?size=64`.
  - The id and hash are validated, and the hash comes only from the stored Discord metadata (`db.users[key].avatar`).
  - `redirect: 'manual'`, `credentials: 'omit'`, header `Accept` only: no cookie, session or auth header is ever sent.
  - It accepts only status 200 with `image/png`, a PNG signature plus IHDR, at most 1024×1024 and at most 128 KiB
    (streamed with a cap). Anything else means no image, and the page shows the local fallback.
  - Proposed limits (new, not pre-existing settings):
    - at most 500 entries and 8 MiB in total
    - refetch after 24 h
    - remember a failure for 10 min, so the provider is not hammered
    - 5 s timeout
    - at most 3 concurrent fetches and a queue of 50; beyond that, the fallback is used
  - `purge()` bumps a generation counter, so an in-flight fetch for a purged id is never stored or served (no resurrection).
  - The cache lives in memory only. It is never written to disk and never part of a backup or restore, and after a
    restart it is regenerated only for accounts that are still allowed.
  - `DISCORD_CDN_BASE` exists for test doubles only: an https origin, or http on localhost. A malformed value stops the server.
- `server.js`:
  - `GET /api/avatars/:key` goes through the normal dispatcher: authentication, Alliance route scoping, SupportAI policy,
    and the owner-visibility check (a resolver was added in `owner-visibility.js`).
  - Who may receive an avatar: the person themself; for roster accounts (non-applicant, non-support), any
    non-applicant viewer, which is the same set `/api/state.users` already exposes; for applicants, officers only.
  - Never served to Alliance or SupportAI sessions.
  - Never served for kicked, locked, banned, erased, restore-restricted or not-`active` accounts. Those cases also purge
    any cached copy.
  - Response headers: `private, no-store`, `Vary: Cookie, Authorization`, `nosniff`, sandbox CSP, CORP same-origin.
  - Purge triggers: every `revokeUserSessions` (lock, ban, kick, departure, …), the `identityErased` hook, an avatar
    change or removal, and a one-minute sweep. The sweep is protective and also runs in Safe Mode, where it empties the cache.
- Client:
  - `avatarUrl()` now builds `/api/avatars/<id>?v=<hash>`, only for valid hashes. The query string is ignored by the server.
  - A capture `error` listener replaces any failed avatar with the existing initials style (`.avatar-fallback`), so there is
    never a direct CDN request, including on failure, refresh or navigation.
  - Profile and application views pass the name for the initials.

**Tests**
- `test/c04-avatar-cache.test.js` 5/5. Covers: fixed path, invalid input never fetched, no credentials or redirects, a
  rejection matrix (302, 404, 500, svg, html, gif, oversize, header oversize, huge or zero dimensions, throw) with back-off,
  refresh on avatar change and on maximum age, LRU entry and byte bounds, concurrency 3 with queue and refusal, purge
  during flight, sweep.
- `test/c04-avatar-route.test.js` 5/5. Real server with a fake CDN. Covers: private headers, cache hit, roster/applicant
  authorization, unknown/malformed/unauthenticated/Alliance requests with no CDN call, a changed avatar refetched, a
  removed avatar dropped, provider failure without hammering, kick (lock + erasure) purging immediately (no fetch, not
  even for officers), and restart regenerating only what is allowed.
- Before: the module test could not load, and the route test had 4 of 5 failing (`c04-before.log`), for example
  `AssertionError … 200 !== 404` (no route). The "provider failure" case passed vacuously before, because the route did
  not exist (404).
- Browser (C04 part, 2/2): member and officer routes at 1440 and 390 make zero Discord CDN requests and zero external
  requests of any kind. Every avatar is `/api/avatars/…` and renders. A forced 404 produces the initials fallback.
  Screenshots: `c04-same-origin-avatar-*.png`, `c04-local-fallback-profile-desktop-1440.png`; request logs:
  `requests-avatars-*.json`.

## C05 — LOA sensitive data, human review of significant sanctions, loot eligibility

**Requirement:**
- `loa-sensitive-data-acceptance-2026-11-28.md`, `disciplinary-human-review-acceptance-2026-11-28.md`,
  `loot-warning-eligibility-acceptance-2026-11-28.md`
- Decision register 2026-11-28: LOA sensitive-data Option A, Automated compliance Option C, Automatic loot eligibility
  Option A, historical warning and LOA retention Option A.

**Implementation**
- LOA (`server-compliance.js`, `public/features.js`):
  - Dates required and reason optional were already true on every path (verified by the tests, unchanged).
  - Guidance now sits next to the reason field, asking for an optional brief general reason with no medical or other
    sensitive details. The approval detail states that a missing reason is not a ground for rejection. The rejection-note
    prompt warns against repeating sensitive details (the note goes out as a DM).
  - Restrict: `POST /api/leaves/:id/reason/restrict` (the person or an officer). The reason is then hidden from officers
    in `/api/state`; the person still sees it.
  - Remove: `DELETE /api/leaves/:id/reason` (the person, an officer or an administrator). This is a reason-only removal,
    recorded as `reasonRemoved {at, by: role}`. Dates, status, approval and attendance stay unchanged.
  - Administrators: `POST …/reason/release` and `GET /api/admin/leave-reason-reviews` (admin-only, live admin check via
    `featuresCtx.isAdmin`).
  - The reason text never goes into audit, DMs or notifications. Owner-visibility resolvers were extended to the sub-routes.
- Loot eligibility and warnings:
  - A warning counts only when it is `active` and not past `expiresAt`. This applies on the server (`counts()`; evidence
    and review) and on the client (`warnCounts` behind `activeWarn` and `isDisqualified`), so an expired warning stops
    counting immediately instead of at the next scheduler tick.
  - `reevaluateWarnings` is no longer gated by "rules active/paused", so corrections stay correctable. It now also runs
    after an approved leave is created or approved (approved LOA is considered), it saves, and the DM says that
    eligibility was recalculated.
  - The history labels distinguish Expired, Withdrawn (corrected) and Removed, each marked "does not count".
  - Members see the count, the threshold and an explanation of the rule.
  - New review path: `POST /api/warnings/:id/review-request` (the affected person only, once; officers get a DM without
    content). Officers either keep the warning (`PUT /api/warnings/:id/review {decision:'upheld'}`, no free text) or
    remove it (existing route, which answers the review).
  - No loot approval workflow was added, and no loot is reallocated.
- Significant sanctions:
  - No automatic path excludes anyone. The inventory is: warnings, loot eligibility and attendance calculations are
    automatic; guild exclusion happens only through `POST /api/admin/kick` by an officer. Confirmed Discord bans and the
    privacy lifecycle are unchanged.
  - New `GET /api/admin/kick-review/:owner` (officer) returns the evidence: counting vs ended warnings with
    correction/review history, the loot threshold state, leave dates and status (never reasons), the attendance window
    including events that are not final yet, the baseline flag, and pending explanations.
  - The member-editor "Kick" button now opens a review dialog that shows this evidence and requires a basis and an
    explicit confirmation. "Decide later" defers.
  - The kick route records `kickDecision {reviewed, basis}`: an enum, no free text, no officer key. The basis is
    validated when present.
- Erasure: `privacy-lifecycle.js` anonymizes the new `reviewedBy` officer name like the other officer attributions.

**Tests**
- `test/c05-loa-warnings-review.test.js` 6/6. Before: 5 fail and 1 pass (`c05-before.log`). The pass is the "dates
  required / reason optional" case, which was already true in R10 and is kept as a regression. Example failures before:
  - `POST /api/leaves/107/reason/restrict -> 404`
  - `AssertionError: withdrawn automatically` (paused rules plus a past approved LOA did not withdraw the warning)
  - `POST /api/warnings/118/review-request -> 404`
  - `members never see the review`
  - the `reviewedBy` erasure check
- Browser (C05 UI, 1/1, desktop and mobile): the guidance and the reason-only actions are visible, and the kick review
  dialog shows the evidence and blocks submission without a basis and confirmation. Screenshots: `c05-*.png`.

## C06 — Alliance data use

**Requirement:** `alliance-data-use-acceptance-2026-11-28.md`, decision register 2026-11-28 "Alliance data-use Option A approved".

**Implementation** (`server-alliance.js`)
- Partner responses are projected to what the portal needs:
  - `parties` keep `index, channelId, name, voiceState, connectionIssue, connected`. The per-participant
    `connectedUserIds` and `connectedStates` (mute/deaf per person) are dropped.
  - Callers and voice channels are reduced to `{id, name}`.
  - Diagnostics, telemetry, operations and presence keys are stripped from status, bridge and action results.
- The existing authorization was verified, not changed. Partner sessions reach only `alliance:true` routes (dispatcher),
  so they have no state, export, import, privacy export, audit, diagnostics, support, ticket, attendance, avatar, review
  or management path. No partner-side storage or forwarding was added.

**Tests**
- `test/c06-alliance-data-use.test.js` 2/2. Before: the minimization test fails (`AssertionError: status must not carry
  connectedUserIds`, `c06-before.log`). The export-path denial test passed before as well: that is existing
  authorization, now pinned as a regression.
- The existing alliance-ui, alliance-access, alliance-admin, alliance-verify and int1b tests are unchanged and green.

## Documentation

`DATA-INVENTORY.md` has a new section, "C03–C06 additions", covering the consent cookie, the avatar cache, the new
leave/warning fields and `kickDecision`.

## Open items (owner / later gates)

1. **Fonts — substitution.** Marcellus and Source Sans 3 were not available offline. TeX Gyre Pagella (GUST) and Carlito
   (OFL) are bundled unmodified instead.
   - The look differs from the approved design (the display face especially).
   - Owner: provide the verified upstream Marcellus and Source Sans 3 OFL files (google/fonts `ofl/marcellus`,
     `ofl/sourcesans3`), then swap the `@font-face` sources and `OFL.txt`. No other CSS change is needed: only the two
     family names change.
   - Size: Carlito is about 0.6 MB per face. Subsetting would require a reserved-name rename under the OFL.
2. **YouTube.**
   - The privacy-information link appears only once `config.privacyPolicyUrl` is set (the policy is unpublished).
   - Legal points remain open: consent and withdrawal wording, TDDDG §25, minors, and how consent is proven. The current
     proof is only the session-bound cookie, with no server record.
   - Browser interception cannot show the real YouTube script, cookie or storage behaviour, or a teardown of the real
     IFrame API (the test uses a local stub). This needs a controlled, authorized provider check.
   - "Session" means sign-in plus browser session. Some browsers restore session cookies when they "continue where you
     left off".
3. **Avatars.**
   - The Discord Developer Terms on caching and retention, and the actual Cloudflare cache behaviour (the app sends
     `private, no-store` and `Vary: Cookie`), still need verification on the target.
   - Limits for owner approval: 500 entries, 8 MiB, 24 h, 10 min, 3 concurrent fetches.
   - The legacy `adminPlayersList()` in `app.js` is dead code; it now uses the same safe `avatarImg`.
4. **C05.**
   - Server-side the kick API keeps `basis`/`reviewed` optional, for compatibility with about 50 existing test call sites
     and API callers; the UI enforces them. The owner can decide whether to make them mandatory server-side.
   - Article 9 and Article 22 assessments remain legal items.
   - Copies of removed LOA reasons that already sit in earlier backups expire with backup retention. No new mechanism was added.
   - Officers get a DM without content when a warning review is requested.
5. **C06.** The partner operational agreement is separate. Browser controls cannot prevent screenshots or manual copying.
   The bridge `sessions[].callers` list (Bridge & Comms) is still delivered because the function needs it.
6. **Integration.**
   - `RELEASE_FILES.sha256` and the archive manifests were not regenerated (C10).
   - Administration V4.1 wiring (C09) will need to keep the new account-menu entry ("Withdraw YouTube consent"), the
     kick review dialog and the LOA reason actions.
