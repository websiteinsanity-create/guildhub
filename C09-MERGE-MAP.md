# C09 merge map - Administration V4.1 + SupportAI UI handovers onto the intermediate candidate

Target: `/home/ubuntu/dev/work` (copy of frozen `ic-gh`). Handovers read-only:
`/home/ubuntu/dev/handovers/admin-v41` (MANIFEST.sha256 + source-change-verification-v41.json) and
`/home/ubuntu/dev/handovers/support-ui` (frontend.diff, SHA256SUMS).

Base used for hunk extraction: `/home/ubuntu/dev/r10-frozen` (R10). For every file touched below the current
candidate differs from R10 only where noted, so each hunk was re-applied by hand at its current location.

## A. Administration V4.1 (source-change-verification-v41.json: modified index.html, privacy-admin.js; added administration-ui.js/css)

| # | Handover file / hunk | Current tree | Action | Conflict / note |
|---|---|---|---|---|
| A1 | `public/administration-ui.js` (new, 347 lines) | absent | ADD as separate file | Depends on `ADMIN_CATEGORIES`, `adminFieldKey`, `adminDrafts`, `autosizeAll`, `options`, `canSee`, `isOfficer` - all unchanged since R10 in features.js/app.js. **C1** (see below) |
| A2 | `public/administration-ui.css` (new, 60 lines) | absent | ADD as separate file, byte-identical (sha256 13a81bb7...) | **C2** font family `Marcellus` (Google Fonts, removed by C03) |
| A3 | `index.html` +`<link rel="stylesheet" href="/administration-ui.css">` after privacy-admin.css | index.html is C03 version (no Google Fonts) | MERGE line only | **C3** handover index.html still carries the 3 Google-Fonts lines removed by C03 - NOT copied |
| A4 | `index.html` +`<script src="/administration-ui.js"></script>` after tickets-review.js (last loader) | same loader order as R10 | MERGE line only (stays last, so it sees the complete `ADMIN_CATEGORIES` incl. privacy panels) | none |
| A5 | `privacy-admin.js` retention input `data-iau-saved="${esc(c[k].days)}"` (server-returned days) | identical line at retentionPanel() | MERGE hunk | none |
| A6 | `privacy-admin.js` `ACTIONS['pa-discard-draft'] = () => { PA.draft = {}; };` | after `ACTIONS['pa-reload']` | MERGE hunk | none (clears only the local draft, no request) |
| A7 | `privacy-admin.js` other differences (header comment, banner(), safeModePanel rows `overrideBlocked`/`overrideEffective`, override dialog text) | current = R8/R9 O1/O4 versions | **NOT merged** | **C4** the handover file is older than R8 for these hunks; copying it would regress O1 (banner for everyone while override effective), O4 (override blocked while restore pending) |

### Conflicts and resolutions (V4.1)
- **C1 - non-officer administrator scope (R9 item 9, K2/P1/P4).** V4.1 `categories()` gives a non-officer admin only
  Overview/Data Protection/Maintenance and `allowedRenderer()` renders only `privacy` panels for them, i.e. the
  administrator-only Officers form (`people:0`) and Backup panel (`tools:0`) would disappear; `exportBackup()` also
  required `officer()`. Current requirement: they see exactly `ADMIN_ONLY_PANELS` (officersAdmin, adminBackup) plus
  Privacy & Recovery. Resolution (minimal, inside administration-ui.js): for a non-officer admin, also render renderers
  in `ADMIN_ONLY_PANELS` through the existing `adminOnlyPanel()` wrapper, show the Access category with only the
  "Officers & Coaches" tile, keep Maintenance > Backup; `exportBackup()` requires `admin()` only (server: `/api/export`
  is `{admin:true}`). Officers without admin still never get people:0/tools:0 (P1/P4 unchanged). Server stays authoritative.
- **C2 - fonts.** `Marcellus` is no longer loaded (C03 local fonts, Google Fonts removed). Per owner instruction 30.11.
  20:02 (Identity & Branding / Backup Management visually approved 29.11.; integrate exactly as delivered, no visual
  changes) the stylesheet is kept byte-identical; the browser falls back to the declared `Georgia,serif`. No external
  request. Listed as open item (font fallback differs from the Google-Fonts rendering in the delivered screenshots).
- **C3 - Google Fonts in handover index.html.** Not taken (C03).
- **C4 - stale privacy-admin.js.** Only the two documented hooks merged.
- **C5 - handover test `independent admin ... !PANEL-tools:0`.** Contradicts R9 P4. In the integrated copy of the test
  the assertion is replaced by the current rule (admin-only panels people:0/tools:0 present, every officer panel absent;
  stricter, not weaker).

## B. SupportAI UI (frontend.diff, base = R10 public/app.js, public/diagnostics.js)

| # | Hunk | Current location | Action | Conflict / note |
|---|---|---|---|---|
| B1 | app.js `logout()`: capture `wasSupport` before `S.user=null`; `resetDiagScope()` for support; use `wasSupport` in the logout-POST condition | app.js ~L341, now also contains C03 `ytTeardown()` | MERGE, keep `ytTeardown()` | trivial context conflict (C03 line) - both kept |
| B2 | app.js `refreshOnce()`: skip `/api/attendance-stats` for `st.user.support` | ~L365 | MERGE | none |
| B3 | app.js `route()`: support -> always `diagnostics` | ~L390 | MERGE | none |
| B4 | app.js `canSee()`: support -> only `diagnostics` | ~L426 | MERGE (first line) | none |
| B5 | app.js `render()`: fallback page `diagnostics` for support | ~L584 | MERGE | none |
| B6 | app.js `start()`: support -> `#/diagnostics`, drop pending hash | ~L2675 | MERGE | none |
| B7 | diagnostics.js: `DIAG.owner/epoch`, `diagScope()`, `resetDiagScope()`; scoped `readDiagnostics()` (cleared on failed read) | top of diagnostics.js (unchanged since R10) | MERGE | **C6** below |
| B8 | diagnostics.js view: `resetDiagScope()`, support variant of tracks (no event links, no run/session ids, error as flag) and coverage (no Shotcaller link) | VIEWS.diagnostics | MERGE | none |
| B9 | diagnostics.js `diag-export`: `resetDiagScope()` first | ACTIONS['diag-export'] | MERGE | none |

- **C6 - 409 handling.** The handover shows every failed support read as "Technical diagnostics unavailable." The
  backend contract (INS-026) requires a 409 to be shown as *blocked* without override or preview. Resolution: support
  409 -> "Blocked: anonymization of this technical view is not established (INS-026). No override or preview is
  available."; other support errors keep the handover text. Data is cleared in both cases (as delivered).
- Existing SupportAI access panel (code generation) and read-only banner (AFTER_RENDER in diagnostics.js) unchanged.

## C. Shotcaller resolve UI - SKIPPED (owner instruction 30.11. 20:02)

Step 4 is not performed: Work implements the Resolve UI against the published backend contract
(/mnt/user-data/outputs/int/BACKEND-API-CONTRACT-UI.md). No resolve/end-persisted controls were added to the frontend
(none had been written before the instruction arrived, so nothing had to be removed). `public/shotcaller.js` is unchanged.
Backend routes (resolve-party-add, resolve-pending-create, end-persisted, extended /stop) already exist in
server-shotcaller.js and are untouched.

## D. Found during integration testing

- **C7 - SupportAI boot when a technical view is blocked.** If `/api/config` (or `/api/state`) answers 409 to SupportAI,
  the delivered boot code showed a bare sign-in screen with no explanation. This happens with real data: a character
  named "Astra" matches "Europe/Astrakhan" in the time-zone list, so the detector blocks the configuration view.
  Resolution, kept minimal and limited to app.js boot: `showSupportBlocked()` shows the INS-026 blocked text, hides
  the sign-in options and loads nothing else. There is no override and no preview.
- **C8 - legacy test `support-visibility.test.js`.** It asserted SupportAI could see shotcaller/auditlog/admin/
  approvals/loot/requests (before R10). The approved SupportAI UI limits navigation to diagnostics. The assertion is
  inverted to that scope and extended (12 pages hidden, route and menu diagnostics only).
