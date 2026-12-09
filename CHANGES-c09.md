# C09 - Administration V4.1 and SupportAI UI integrated into the intermediate GuildHub candidate (2026-11-30)

Tree: `/home/ubuntu/dev/work` (base: frozen `ic-gh`). Detailed hunk map: `C09-MERGE-MAP.md`. Release status: **NO-GO**.
There is no deployment, no Git, and Attendance and audio stay disabled.
The backend is unchanged: no server file was modified.

## Owner instruction 30.11.2026 20:02 (applied)
1. **Step 4 (Shotcaller resolve UI) skipped.** Work implements the Resolve UI against the published backend contract.
   No resolve or end-persisted control had been written before the instruction arrived, so nothing had to be removed.
   `public/shotcaller.js` is byte-identical to `ic-gh`. The browser tests contain no resolve-dialog cases.
2. **Identity & Branding and Backup Management** were visually approved on 29.11. and are integrated as delivered.
   `administration-ui.css` is byte-identical to the delivered file (sha256 13a81bb7...). An earlier local font-stack
   adjustment was reverted.
3. **No new features or scope expansion.** The only deviations are listed below. Each keeps a current permission rule
   or a contract requirement.

## Merge map summary
| Source | Taken | Not taken |
|---|---|---|
| V4.1 `administration-ui.js` / `.css` | Added as separate files. The CSS is byte-identical. The JS differs from the handover only by deviation D1 plus line-ending normalisation: the handover file has mixed line endings (11 CRLF lines), the integrated file is LF-only (CRLF→LF). With CR removed, `diff` shows only the D1 hunks (corrected in R11). | - |
| V4.1 `index.html` | Two loader lines: CSS after `privacy-admin.css`, JS after `tickets-review.js` (last). | 3 Google-Fonts lines (C03 local fonts kept). |
| V4.1 `privacy-admin.js` | `data-iau-saved` holds the server-returned days; `pa-discard-draft` clears only `PA.draft`. | Every other hunk. The handover file is older than R8 and would undo O1 (override banner for everyone) and O4 (override blocked while a restore is pending). |
| SupportAI `frontend.diff` (app.js, 6 hunks) | All 6: logout (`wasSupport`, `resetDiagScope`, C03 `ytTeardown` kept), no attendance-stats request for support, `route`, `canSee`, `render` fallback, `start` → `#/diagnostics`. | - |
| SupportAI `frontend.diff` (diagnostics.js) | Owner/epoch scope; data cleared on a failed read and on sign-out; technical track view without event links or run/session IDs; no Shotcaller link; export re-scoped. | - |

## Conflicts and resolutions / deviations from the delivered design
- **D1 (C1) Non-officer administrator scope (R9 item 9, K2/P1/P4).** The delivered `categories()` and
  `allowedRenderer()` would have hidden the administrator-only Officers form and Backup panel from a non-officer
  administrator. `exportBackup()` also required officer status.
  - Change in `administration-ui.js`: such an administrator gets Overview, Access (only the "Officers & Coaches" tile),
    Data Protection and Maintenance.
  - It renders only the `ADMIN_ONLY_PANELS` renderers, through the existing `adminOnlyPanel()` wrapper.
  - Export requires `admin()`, which matches the server's `/api/export {admin:true}`.
  - Officers without admin are unchanged: no people:0, no tools:0, no privacy panels.
  - This is not a visual change. The server stays authoritative.
- **D2 (C6) SupportAI 409.** The handover showed every failed support read as "Technical diagnostics unavailable."
  The contract (INS-026) requires a 409 to be shown as blocked. A 409 now shows: "Blocked: anonymization of this
  technical view is not established (INS-026). No override or preview is available." The data is cleared either way.
- **D3 (C7) SupportAI boot blocked.** A 409 on `/api/config` or `/api/state` used to leave SupportAI on an unexplained
  sign-in screen. This reproduces with real data: a character named "Astra" matches "Europe/Astrakhan".
  `showSupportBlocked()` in app.js shows the same blocked text and nothing else.
- **C3/C4 handled by not taking stale hunks** (see the table above).
- **C2 fonts (open, see below).** The CSS names `Marcellus`, which is no longer loaded since C03. It renders with its
  own declared `Georgia, serif` fallback. Kept byte-identical per the owner instruction.

## Preserved features (checked)
- **R8–R10 permissions:**
  - P1–P6 server tests are unchanged and green.
  - Admin-only panels stay visible to non-officer administrators (UI tests: r9 vm test, c09 role matrix, browser).
  - The owner-visibility and restore restrictions and Backup Reconciliation are untouched (privacy-reconcile.js
    unchanged; Backup Reconciliation is mapped into Maintenance > Restore).
  - The SupportAI 5 technical views are unchanged; a 409 is shown as blocked with no override.
- **C03 YouTube consent:** the account-menu "Withdraw YouTube consent" entry and local fonts are kept. The
  browser-privacy suite (7/7) and all C09 browser tests show zero external requests.
- **C04:** same-origin avatars kept.
- **C05:** the kick review dialog without a free-text reason (O18) and the LOA reason buttons are kept; app.js hunks
  untouched.
- **O13 / O16 / O17:** backend unchanged; the tests are green.
- **Safe Mode banner, override dialog (O1/O4 text) and privacy-admin retention panels:** unchanged except the two hooks.
- **Role provenance:** labelled "source unavailable". Backup history is labelled as browser-session export metadata
  only, with "Storage verification: Not verified". Both are asserted in the tests.

## Tests (Node 24.21.0, run as `ubuntu`)
| Suite | Run 1 | Run 2 |
|---|---|---|
| `npm test` | 1092/1092 | 1092/1092 |
| `npm run test:joint` | 22/22 | 22/22 |
| `npm run test:browser-privacy` | 7/7 | 7/7 |
| `npm run test:browser-c09` (new) | 4/4 | 4/4 |

`npm test` went from 1074 to 1092 (+18). The new and changed test files:
- **`test/c09-administration-ui-handover.test.js` (8):** the delivered V4.1 test against the integrated file. One
  assertion is replaced by a stricter one per D1: the admin-only panels must be present, every officer renderer must be
  absent, and the tabs and the Access tile are checked.
- **`test/c09-support-technical-ui.test.js` (9):** the 5 delivered SupportAI tests, unchanged. The only fixture change:
  `querySelector` reports no YouTube element. Plus 4 new cases:
  - a 409 is shown as blocked;
  - another failed read is cleared and generic;
  - sign-out clears the diagnostics;
  - the officer view is unchanged.
- **`test/c09-admin-roles.test.js` (1):** a real GuildHub process with 5 roles (admin+officer, officer, member,
  non-officer admin, SupportAI). The real `/api/state` and `/api/config` are rendered by the real integrated frontend.
  It checks that the menu and categories match the server: each offered control (export, Officers form, retention,
  Safe Mode, officer configuration, diagnostics) is offered exactly when the server allows the route.
- **`test/support-visibility.test.js`:** one assertion changed (C8). It now checks the approved diagnostics-only
  scope, which is stricter.
- **`test/c09-admin-support-browser.test.js` (4, Chromium, desktop 1440 and mobile 390):**
  - **Administrator + officer:**
    - seven categories; sidebar anchored at 0,0 and unchanged across tabs; content not shifted; mobile drawer;
    - branding draft, preview, draft kept across categories, discard, and save confirmed on the server;
    - the announcement form;
    - retention discard back to `data-iau-saved` with no write request;
    - management table, detail and return;
    - export, then the session-history row and its details.
  - **Scopes:** non-officer admin, officer without admin, member.
  - **SupportAI blocked (409):** blocked notice only, nothing else requested.
  - **SupportAI normal:** diagnostics only for every hash; no profile link; no attendance-stats, Shotcaller or privacy
    reads; sign-out clears the data and ends the session on the server.
  - Zero external requests and no page errors anywhere.
  - Note: the tests run in order. The blocked test renames the character to unblock the next one.

Logs: `/home/ubuntu/dev/c9-final-run{1,2}.log`, `c9-final-joint{1,2}.log`, `c9-final-browser-privacy{1,2}.log`,
`c9-final-browser-c09{1,2}.log`.

## Screenshots (`evidence/c09/`, 35)
For each of `desktop-1440-*` and `mobile-390-*`:
- `category-{overview,guild,access,operations,connectivity,protection,maintenance}`
- `identity-draft`, `dashboard-content`, `retention-draft`
- `management-table`, `management-detail`, `backup-management`
- `scope-admin-only`, `scope-officer`
- `supportai-blocked`, `supportai-diagnostics`

Plus `mobile-390-drawer-open`.

## Files changed
- **Added:**
  - `public/administration-ui.js`, `public/administration-ui.css`
  - 4 test files under `test/c09-*`
  - `C09-MERGE-MAP.md`, `CHANGES-c09.md`
- **Modified:**
  - `public/index.html` (+2 lines), `public/privacy-admin.js` (2 hooks)
  - `public/app.js` (SupportAI hunks + `showSupportBlocked`), `public/diagnostics.js` (SupportAI hunks + 409)
  - `test/support-visibility.test.js` (C8)
  - `package.json`: 3 test files added to `test`; new script `test:browser-c09`
- **Unchanged:** all server files, `public/shotcaller.js`, `public/features.js`, the Shotcaller tree, both handovers
  (MANIFEST and SHA256SUMS verified).

## Open items
1. **Shotcaller resolve / end-persisted UI:** Work owns it (owner instruction). The backend routes exist and are
   unchanged.
2. **Font fallback:** the Administration CSS names `Marcellus` (Google Fonts, removed by C03) and renders with
   Georgia. This differs from the delivered screenshots. Needs an owner decision; no change was made.
3. **D1–D3** need owner and independent review: they are deviations from the delivered files, made to keep R9 P1/P4
   and INS-026.
4. **Live data the UI does not have:** Overview, Connectivity and Access metrics stay "Unavailable" by design. The
   backend still does not supply role provenance or a server backup inventory (V4.1 handover items 3–4).
5. **Safe Mode banner link:** "Privacy & Recovery" opens Administration on the Overview, not directly on
   Maintenance > Safe Mode. The pre-existing `pa-open` action sets the old `UI.adminCategory`. Not changed (no scope
   expansion).
6. **A blocked SupportAI session** sees no sign-out control. The session expires after at most 2 h, or when an
   administrator revokes it.
7. **Independent review, then the C10 final validation.** NO-GO stands.
