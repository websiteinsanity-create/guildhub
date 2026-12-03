// Admin > Privacy & Recovery: Retention settings (UI concept 14) and Safe Mode / emergency override (UI concept 15),
// plus the global integrity banner shown to administrators while Safe Mode or the override is active, and (O1) to everyone
// using the app while the override is effective.
// Visibility only: `S.user.isAdmin` comes from /api/state; the server enforces admin.needAdmin on every route. Uses the
// existing GuildHub design system (.panel, .btn, .stats/.stat, openDialog, .dlg-actions, .field). No personal data.
(function () {
  const PA = { ret: null, mnt: null, error: '', busy: false, loaded: false, draft: {} };
  const LABEL = {
    memberData: ['Member Data', 'Departed, kicked or banned members: data stays locked, then is erased'],
    officerAttribution: ['Former Officer Attribution', 'Ticket Center attribution after officer status ends'],
    unreviewedAttachments: ['Unreviewed Ticket Attachments', 'Restricted attachments without a completed privacy review'],
    appBackups: ['Application Backups', 'Ordinary application backups'],
    auditLogs: ['Audit Logs', 'Minimized audit log entries'],
  };
  const KIND = { 'personal-data-job': 'Personal-data jobs', 'attendance-write': 'Attendance writes', 'erasure-job': 'Scheduled erasures', backup: 'Ordinary backups', 'discord-notify': 'Automatic Discord messages' };
  const isAdmin = () => !!(typeof S !== 'undefined' && S.user && S.user.isAdmin === true);

  async function load(force) {
    if (PA.busy || !isAdmin()) return;
    PA.busy = true;
    try {
      const [ret, mnt] = await Promise.all([api('/api/admin/retention'), api('/api/admin/maintenance')]);
      PA.ret = ret; PA.mnt = mnt; PA.error = ''; PA.draft = {};
    } catch (e) { PA.error = e.message || 'Could not load the privacy settings.'; }
    finally { PA.busy = false; PA.loaded = true; }
    if (force !== false) render();
  }
  const status = (text, tone) => `<span class="pa-status${tone ? ' pa-' + tone : ''}">${esc(text)}</span>`;
  const row = (title, help, right) => `<div class="panel pa-row"><div class="pa-row-text"><b>${title}</b><div class="muted small">${help}</div></div>${right}</div>`;

  function retentionPanel() {
    if (!isAdmin()) return '';
    if (!PA.loaded) { load(); return '<div class="panel"><h3>Data Retention Settings</h3><p class="muted">Loading&hellip;</p></div>'; }
    if (PA.error) return `<div class="panel"><h3>Data Retention Settings</h3><p class="muted">${esc(PA.error)}</p><button class="btn sm" data-act="pa-reload">Try again</button></div>`;
    const c = PA.ret.categories;
    const rows = Object.keys(LABEL).filter((k) => c[k]).map((k) => {
      const v = PA.draft[k] ?? c[k].days;
      return row(esc(LABEL[k][0]), `${esc(LABEL[k][1])} &bull; Minimum ${c[k].min} / Maximum ${c[k].max} &bull; default ${c[k].default}`,
        `<label class="pa-days"><span class="sr-only">${esc(LABEL[k][0])} in days</span><input type="number" name="${k}" min="${c[k].min}" max="${c[k].max}" step="1" value="${esc(v)}" data-iau-saved="${esc(c[k].days)}" required> days</label>`);
    }).join('');
    return `<div class="panel"><h3>Data Retention Settings</h3>
      <p class="muted" style="margin-top:0">Administrative data lifecycle configuration &bull; values in days. ${esc(PA.ret.note || '')}</p>
      <form data-form="pa-retention">${rows}
        ${row('Ban records &amp; tombstones', esc(PA.ret.policyManaged.activeBans) + ' ' + esc(PA.ret.policyManaged.tombstones), status('Policy managed'))}
        ${row('Technical tickets', esc(PA.ret.policyManaged.technicalTickets), status('Policy managed'))}
        <div class="dlg-actions"><button type="button" class="btn" data-act="pa-defaults">Restore Defaults</button><button class="btn primary">Save Settings</button></div>
      </form></div>`;
  }

  function safeModePanel() {
    if (!isAdmin()) return '';
    if (!PA.loaded || PA.error || !PA.mnt) return PA.error ? '' : '<div class="panel"><h3>Privacy Safe Mode</h3><p class="muted">Loading&hellip;</p></div>';
    const m = PA.mnt;
    const ov = m.override;
    const sub = !m.safeMode ? 'Normal operation &bull; the privacy store is healthy' : `Integrity warning active &bull; protected maintenance mode (${esc(m.code)})`;
    const jobs = m.safeMode && !m.overrideEffective ? status('Paused', 'warn') : status(m.safeMode ? 'Running (override)' : 'Running', m.safeMode ? 'warn' : '');
    let overrideRight;
    if (!m.safeMode) overrideRight = status('Not needed');
    else if (m.restrictedRecovery) overrideRight = status('Restricted recovery', 'warn');
    else if (m.overrideBlocked && !ov) overrideRight = status('Not available (restore pending)', 'warn');
    else if (ov) overrideRight = `<button class="btn sm danger" data-act="pa-override-end">End override</button>`;
    else overrideRight = `<button class="btn sm danger" data-act="pa-override">Override Safe Mode</button>`;
    return `<div class="panel"><h3>Privacy Safe Mode</h3>
      <p class="muted" style="margin-top:0">${sub}</p>
      ${row('Administrator access', 'Full access for independently verified GuildHub administrators (Discord admin role, checked live, or the emergency allowlist)', status('Available'))}
      ${row('Members &amp; Officers', 'Normal access is restricted while Safe Mode is active. An active override reopens normal access for signed-in officers and members (restricted restored accounts stay blocked; sign-in stays administrator-only)', status(!m.safeMode ? 'Normal' : m.overrideEffective ? 'Normal (override)' : 'Restricted', m.safeMode ? 'warn' : ''))}
      ${row('Background processing', esc(Object.values(KIND).join(', ')) + (m.scheduler ? ` &bull; ${m.scheduler.ticks} scheduler passes since start` : ''), jobs)}
      ${row('Shotcaller Voice', 'Independent voice operation continues', status('Operational'))}
      ${row('Recovery actions', m.diagnostic ? esc(m.diagnostic.message) : 'Integrity check and diagnostic report', `<button class="btn sm" data-act="pa-reload">Run integrity check</button>`)}
      ${row('Temporary Emergency Override', ov ? `Active since ${esc(new Date(ov.at).toLocaleString())} &bull; reason: ${esc(ov.reason)}` : m.overrideBlocked ? esc(m.overrideBlocked.message) : 'First release only &bull; explicit reason, confirmation and audit', overrideRight)}
      ${m.safeMode ? '<div class="panel pa-note"><b>Warning remains visible &bull; override resets on restart &bull; remove in next patch</b></div>' : ''}
    </div>`;
  }

  // Global integrity banner: administrators in Safe Mode, louder while the override is active; O1 (r8 item 8b): everyone
  // using the app while the override is effective (the server sends non-admins only { override: { active } }).
  function banner() {
    const old = document.getElementById('pa-banner');
    const sm = typeof S !== 'undefined' && S.maintenance;
    const m = isAdmin() ? sm : sm && sm.override && sm.overrideEffective ? sm : null;
    if (!m || !m.safeMode) { if (old) old.remove(); return; }
    const el = old || Object.assign(document.createElement('div'), { id: 'pa-banner' });
    el.className = 'pa-banner' + (m.override ? ' pa-banner-override' : '');
    el.setAttribute('role', 'alert');
    el.innerHTML = !isAdmin()
      ? '<b>Emergency override active</b> &bull; GuildHub runs in a temporary emergency mode until an administrator ends it or the server restarts. Some data may be unavailable.'
      : m.override
      ? `<b>Emergency override active</b> &bull; Safe Mode (${esc(m.code)}) is bypassed until the server restarts: background jobs run and officers and members have normal app access. Integrity is not guaranteed. <a href="#/admin" data-act="pa-open">Privacy &amp; Recovery</a>`
      : `<b>Privacy Safe Mode</b> &bull; ${esc(m.code)}: members and officers are restricted and background processing is paused. <a href="#/admin" data-act="pa-open">Privacy &amp; Recovery</a>`;
    const main = document.getElementById('main');
    if (!old && main && main.parentNode) main.parentNode.insertBefore(el, main);
  }

  ACTIONS['pa-reload'] = () => load();
  ACTIONS['pa-discard-draft'] = () => { PA.draft = {}; };   // C09 (Administration V4.1): Discard clears only the local draft; no request
  ACTIONS['pa-open'] = () => { if (typeof UI !== 'undefined') UI.adminCategory = 'privacy'; };
  ACTIONS['pa-defaults'] = () => { for (const [k, v] of Object.entries(PA.ret.categories)) PA.draft[k] = v.default; render(); };
  FORMS['pa-retention'] = async (f, fd) => {
    const values = {};
    for (const [k, v] of Object.entries(fd)) if (PA.ret.categories[k] && Number(v) !== PA.ret.categories[k].days) values[k] = Number(v);
    if (!Object.keys(values).length) { toast('Nothing changed.'); return; }
    try { await api('/api/admin/retention', 'PUT', { values }); toast('Retention settings saved. Existing deadlines are unchanged.'); }
    catch (e) { toast(e.message, true); }
    await load();
  };
  // INS-032: emergency override (first release only) - warning, typed confirmation and a mandatory reason.
  ACTIONS['pa-override'] = () => openDialog(`<h2>Override Safe Mode?</h2>
    <p><b>Warning:</b> the privacy store is not in a trustworthy state. The override resumes automatic background processing
    (reminders, attendance writes, scheduled erasures, backups, Discord messages) and reopens normal app access for signed-in
    officers and members until you end it or the server restarts. Known erasures, bans, locks and restored-account
    restrictions stay in force, people whose status cannot be verified get no automatic messages or attendance credit, and
    sign-in is not bypassed (only administrators can sign in during Safe Mode). The activation is recorded in the audit log.</p>
    <form data-form="pa-override">
      <div class="field"><label for="pa-reason">Reason (required, 10&ndash;500 characters)</label><textarea id="pa-reason" name="reason" minlength="10" maxlength="500" required></textarea></div>
      <div class="field"><label for="pa-confirm">Type OVERRIDE to confirm</label><input id="pa-confirm" name="confirm" required autocomplete="off"></div>
      <div class="dlg-actions"><button type="button" class="btn" data-act="dlg-close">Cancel</button><button class="btn danger">Activate override</button></div>
    </form>`);
  FORMS['pa-override'] = async (f, fd) => {
    if (String(fd.confirm || '').trim() !== 'OVERRIDE') { toast('Type OVERRIDE to confirm.', true); return; }
    closeDialog();
    try { await api('/api/admin/maintenance/override', 'POST', { reason: String(fd.reason || ''), confirm: true }); toast('Emergency override active until restart.'); }
    catch (e) { toast(e.message, true); }
    await load(); try { await refresh(true); } catch { /* banner updates with the next refresh */ }
  };
  ACTIONS['pa-override-end'] = async () => {
    try { await api('/api/admin/maintenance/override/end', 'POST', {}); toast('Override ended; background processing paused again.'); } catch (e) { toast(e.message, true); }
    await load(); try { await refresh(true); } catch { /* next refresh */ }
  };
  AFTER_RENDER.push((page) => { banner(); if (page !== 'admin') { PA.loaded = false; PA.ret = null; PA.mnt = null; } });

  // The single "Privacy & Recovery" group inside Admin (ARCHITECTURE-FREEZE-R 1), find-or-create (any load order).
  if (typeof ADMIN_CATEGORIES !== 'undefined') {
    let cat = ADMIN_CATEGORIES.find((c) => c[0] === 'privacy');
    if (!cat) { cat = ['privacy', 'Privacy & Recovery', []]; ADMIN_CATEGORIES.push(cat); }
    cat[2].push(safeModePanel, retentionPanel);
  }
})();
