// Backup Reconciliation (Decision 14, UI concept 11) - Admin > Privacy & Recovery.
// Administrator-only: the server enforces admin.needAdmin on every route; this file only renders what the server
// returns (an officer who is not an administrator sees the server's 403 message). Uses the GuildHub design system
// (.panel, .stats/.stat, .btn, openDialog, .dlg-actions). Synthetic labels only; no personal data is cached beyond the
// current Admin view.
(function () {
  const RC = { data: null, error: '', busy: false, loaded: false };
  const TRIGGER = { import: 'Application data import', restore: 'Application data restore (detected at start-up)' };
  async function load(force) {
    if (RC.busy) return;
    RC.busy = true;
    try { RC.data = await api('/api/admin/privacy/reconcile'); RC.error = ''; }
    catch (e) { RC.data = null; RC.error = e.message || 'Could not load the reconciliation state.'; }
    finally { RC.busy = false; RC.loaded = true; }
    if (force !== false) render();
  }
  const reasonLine = (it) => it.reasons.map((r) => esc(r.text)).join(' &bull; ');
  function row(it) {
    const extra = it.lockedAt ? ` &bull; original lock ${esc(fmtDateTime(it.lockedAt))}` : '';
    return `<div class="panel" style="display:flex;align-items:center;gap:12px;margin:0 0 10px">
      <div style="flex:1;min-width:0"><b>${esc(it.name)}</b><div class="muted small">${reasonLine(it)}${extra}</div></div>
      <button class="btn sm" data-act="rc-pick" data-id="${esc(it.id)}">${it.status === 'conflict' ? 'Select resolution' : 'Review individually'}</button></div>`;
  }
  function fmtDateTime(iso) { try { return new Date(iso).toLocaleString(); } catch { return iso; } }
  function panel() {
    if (!RC.loaded) { load(); return '<div class="panel"><h3>Backup Reconciliation</h3><p class="muted">Loading&hellip;</p></div>'; }
    if (RC.error) return `<div class="panel"><h3>Backup Reconciliation</h3><p class="muted">${esc(RC.error)}</p><button class="btn sm" data-act="rc-reload">Try again</button></div>`;
    const d = RC.data;
    if (!d || !d.pending) return `<div class="panel"><h3>Backup Reconciliation</h3><p class="muted" style="margin:0">No restore is waiting for reconciliation. After an import or a detected application-data restore, restored personal data stays restricted to administrators until Discord membership and known erasures are applied here.</p></div>`;
    const c = d.counts;
    const open = d.items;
    const conflicts = open.filter((i) => i.status === 'conflict');
    return `<div class="panel"><h3>Backup Reconciliation</h3>
      <p class="muted" style="margin-top:0">Post-restore membership verification &bull; ${esc(TRIGGER[d.trigger] || d.trigger)} &bull; started ${esc(fmtDateTime(d.startedAt))}</p>
      <div class="stats">
        <div class="stat"><div class="k">Checked</div><div class="v">${c.checked}</div><div class="s">${c.autoApplied} known erasures and bans applied automatically</div></div>
        <div class="stat"><div class="k">Verified</div><div class="v">${c.verified}</div><div class="s">Eligible people need no manual review</div></div>
        <div class="stat" style="--c:var(--danger, #c0504d)"><div class="k">Conflicts</div><div class="v">${c.conflicts}</div><div class="s">${c.unavailable ? `${c.unavailable} waiting for Discord (outage is not a conflict)` : 'Resolve below'}</div></div>
      </div>
      ${d.discord !== 'complete' ? `<p class="muted small">Discord check: <b>${d.discord === 'pending' ? 'pending' : 'unavailable'}</b>${d.discordCheckedAt ? ' (last attempt ' + esc(fmtDateTime(d.discordCheckedAt)) + ')' : ''}. Unverified restored data stays restricted until Discord can be checked. <button class="btn sm" data-act="rc-check">Check Discord again</button></p>` : `<p class="muted small">Discord checked ${esc(fmtDateTime(d.discordCheckedAt))}. <button class="btn sm" data-act="rc-check">Check again</button></p>`}
      ${open.length ? open.map(row).join('') : '<p class="muted">No open records.</p>'}
      <div class="panel" style="display:flex;align-items:center;gap:12px;margin:0 0 10px"><div style="flex:1"><b>Resolution options</b><div class="muted small">Delete now / remaining retention (only with the original lock time) / bounded locked review (up to ${d.reviewMaxDays} days, then deleted)</div></div></div>
      ${conflicts.length ? `<div class="panel" style="display:flex;align-items:center;gap:12px;margin:0 0 10px"><div style="flex:1"><b>Bulk resolution</b><div class="muted small">Delete all conflicting data after confirmation</div></div><button class="btn sm danger" data-act="rc-bulk">Delete conflicts</button></div>` : ''}
      <div class="panel" style="display:flex;align-items:center;gap:12px;margin:0"><div style="flex:1"><b>Confirm &amp; Continue</b> <span class="muted small">&bull; unresolved records remain locked (bounded review, then deleted)</span></div><button class="btn primary" data-act="rc-finish">Confirm &amp; Continue</button></div>
    </div>`;
  }
  function pick(id) {
    const it = RC.data && RC.data.items.find((x) => x.id === id);
    if (!it) return;
    const max = RC.data.reviewMaxDays;
    const opt = (v, label, help) => `<label style="display:flex;gap:8px;align-items:flex-start;color:var(--text);margin:0 0 10px"><input type="radio" name="action" value="${v}" ${v === 'delete' ? 'checked' : ''}><span><b>${label}</b><br><span class="muted small">${help}</span></span></label>`;
    openDialog(`<h2>Select resolution</h2><p class="muted" style="margin-top:0"><b>${esc(it.name)}</b> &bull; ${reasonLine(it)}</p>
      <form data-form="rc-resolve" data-id="${esc(id)}">
        ${opt('delete', 'Delete now', 'The restored personal data of this record is erased immediately.')}
        ${it.options.includes('retain') ? opt('retain', 'Remaining retention', `Keeps the original deadline from the privacy store (${esc(fmtDateTime(it.eraseAfter))}); an expired period is never restarted.`) : ''}
        ${opt('review', 'Bounded locked review', `Data stays locked for review, then it is erased. At most ${max} days.`)}
        <div class="field"><label for="rc-days">Review days (1&ndash;${max})</label><input id="rc-days" name="days" type="number" min="1" max="${max}" value="${max}"></div>
        <div class="dlg-actions"><button type="button" class="btn" data-act="dlg-close">Cancel</button><button class="btn primary">Apply</button></div>
      </form>`);
  }
  async function post(path, body, msg) {
    try { await api(path, 'POST', body); if (msg) toast(msg); } catch (e) { toast(e.message, true); }
    await load();
  }
  ACTIONS['rc-reload'] = () => load();
  ACTIONS['rc-check'] = () => post('/api/admin/privacy/reconcile/check', {}, 'Discord check finished.');
  ACTIONS['rc-pick'] = (el, d) => pick(d.id);
  ACTIONS['rc-bulk'] = () => openDialog(`<h2>Delete all conflicting data?</h2><p>This erases the restored personal data of every record that is still a conflict. It cannot be undone.</p>
      <form data-form="rc-bulk"><div class="field"><label for="rc-confirm">Type DELETE to confirm</label><input id="rc-confirm" name="confirm" required autocomplete="off"></div>
      <div class="dlg-actions"><button type="button" class="btn" data-act="dlg-close">Cancel</button><button class="btn danger">Delete conflicts</button></div></form>`);
  ACTIONS['rc-finish'] = () => openDialog(`<h2>Confirm &amp; Continue</h2><p>Unresolved records remain locked for a bounded review and are erased when it ends. Verified people are not affected.</p>
      <div class="dlg-actions"><button type="button" class="btn" data-act="dlg-close">Cancel</button><button class="btn primary" data-act="rc-finish-confirm">Confirm &amp; Continue</button></div>`);
  ACTIONS['rc-finish-confirm'] = async () => { closeDialog(); await post('/api/admin/privacy/reconcile/finish', { confirm: true }, 'Reconciliation finished.'); };
  FORMS['rc-resolve'] = async (f, fd, id) => {
    const body = { id, action: fd.action };
    if (fd.action === 'review') body.days = Number(fd.days);
    closeDialog();
    await post('/api/admin/privacy/reconcile/resolve', body, 'Resolution applied.');
  };
  FORMS['rc-bulk'] = async (f, fd) => { closeDialog(); await post('/api/admin/privacy/reconcile/bulk-delete', { confirm: String(fd.confirm || '') }, 'Conflicting records deleted.'); };
  AFTER_RENDER.push((page) => { if (page !== 'admin') { RC.loaded = false; RC.data = null; } });
  // One "Privacy & Recovery" group inside Admin (ARCHITECTURE-FREEZE-R 1). Find-or-create, so S1's privacy-admin.js and
  // this module can each add their panels in any load order.
  if (typeof ADMIN_CATEGORIES !== 'undefined') {
    let cat = ADMIN_CATEGORIES.find((c) => c[0] === 'privacy');
    if (!cat) { cat = ['privacy', 'Privacy & Recovery', []]; ADMIN_CATEGORIES.push(cat); }
    cat[2].push(panel);
  }
})();
