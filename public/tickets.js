// Ticket Center (officers only). Server: server-tickets.js. Every permission is enforced server-side; the UI only
// hides what an officer cannot do anyway.
(() => {
'use strict';
const E = esc;
const PAGE_SIZE = 5;
const OPEN_GROUP = ['Open', 'Reopened'];
const TABS = [['All', null], ['Open', OPEN_GROUP], ['In Progress', ['In Progress']], ['Planned', ['Planned']], ['Resolved', ['Resolved']], ['On Hold', ['On Hold']]];
const ST = {
  list: null, error: '', id: '', detail: null, tab: 'All', search: '', filters: {}, page: 0, mobileDetail: false, menu: '',
  thumbs: new Map(),   // attachment id -> object URL (revoked when the ticket changes)
  // GH-X10: unsent note drafts per ticket. Every repaint rebuilds the detail pane (status/detail refresh, list reload,
  // ticket switch), so the textarea is always rendered from here and typing updates it at once.
  drafts: new Map(),
};
const isAdmin = () => !!(typeof S !== 'undefined' && S.user && S.user.isAdmin === true);   // visibility only; the server decides
const slug = (s) => String(s || '').toLowerCase().replace(/[^a-z]+/g, '-');
const icon = (d, size = 20) => `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${d}"/></svg>`;
const I = {
  ticket: 'M3 7h18v3a2 2 0 0 0 0 4v3H3v-3a2 2 0 0 0 0-4z M15 7v2 M15 11v2 M15 15v2',
  hourglass: 'M6 3h12 M6 21h12 M7 3c0 5 10 5 10 9s-10 4-10 9 M17 3c0 5-10 5-10 9s10 4 10 9',
  progress: 'M20 12a8 8 0 0 1-14.3 4.9 M4 12A8 8 0 0 1 18.3 7.1 M18 3v4.5h-4.5 M6 21v-4.5h4.5',
  check: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18z M8 12l3 3 5-6',
  hold: 'M7 5v14 M12 5v14 M17 5v14',
  shield: 'M12 3l8 3v6c0 5-8 9-8 9s-8-4-8-9V6z M9 12l2 2 4-4',
  search: 'M11 18a7 7 0 1 0 0-14 7 7 0 0 0 0 14z M21 21l-5-5',
  filter: 'M3 5h18l-7 8v6l-4 2v-8z',
  plus: 'M12 5v14 M5 12h14',
  download: 'M12 4v11 M7 10l5 5 5-5 M5 20h14',
  more: 'M5 12h.01 M12 12h.01 M19 12h.01',
  status: 'M20 12a8 8 0 1 1-3-6.2 M20 4v5h-5',
  priority: 'M5 20v-4 M10 20v-8 M15 20v-12 M20 20V4',
  tag: 'M3 12V4h8l10 10-8 8z M7.5 8.5h.01',
  calendar: 'M4 5h16v16H4z M16 3v4 M8 3v4 M4 11h16',
  doc: 'M6 3h9l4 4v14H6z M14 3v5h5 M9 13h7 M9 17h5',
  list: 'M9 6h12 M9 12h12 M9 18h12 M4 6h.01 M4 12h.01 M4 18h.01',
  chat: 'M4 5h16v11H9l-5 4z',
  code: 'M8 7l-5 5 5 5 M16 7l5 5-5 5 M14 4l-4 16',
  clip: 'M20 11l-8.5 8.5a5 5 0 0 1-7-7L13 4a3.5 3.5 0 0 1 5 5l-8.5 8.5a2 2 0 0 1-3-3L14 7',
  file: 'M6 3h9l4 4v14H6z M14 3v5h5',
  back: 'M15 6l-6 6 6 6',
  user: 'M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8z M4 21a8 8 0 0 1 16 0',
  eye: 'M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z',
  lock: 'M6 11h12v10H6z M8 11V8a4 4 0 0 1 8 0v3',
};
const ANON = 'Not Available Officer';
const fmtDate = (s) => (s ? new Date(s).toLocaleString(undefined, { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '—');
const ago = (s) => {
  const m = Math.max(0, Math.floor((Date.now() - Date.parse(s)) / 60000));
  return m < 1 ? 'just now' : m < 60 ? m + ' min ago' : m < 1440 ? Math.floor(m / 60) + ' h ago' : m < 2880 ? 'yesterday' : Math.floor(m / 1440) + ' days ago';
};
const size = (n) => (n >= 1048576 ? (n / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(n / 1024)) + ' KB');
const badge = (cls, txt) => `<span class="tc-badge ${cls}">${E(txt)}</span>`;
const statusBadge = (s) => badge('tc-st-' + slug(s), s);
const initials = (n) => String(n || '?').trim().split(/\s+/).map((x) => x[0]).join('').slice(0, 2).toUpperCase();
const root = () => document.querySelector('#ticket-center');

async function fileFetch(path) {
  const res = await fetch(path, { credentials: 'same-origin', headers: token ? { Authorization: 'Bearer ' + token } : {} });
  if (!res.ok) { let msg = 'The file could not be loaded.'; try { msg = (await res.json()).error || msg; } catch {} throw Object.assign(new Error(msg), { status: res.status }); }
  return res.blob();
}
function dropThumbs() { for (const u of ST.thumbs.values()) URL.revokeObjectURL(u); ST.thumbs.clear(); }

// ------------------------------------------------------------------ data
async function loadList() {
  try { ST.list = await api('/api/tickets'); ST.error = ''; } catch (e) { ST.error = e.message; }
  if (ST.list && !ST.id && ST.list.tickets.length && window.innerWidth > 760) ST.id = visible()[0]?.id || ST.list.tickets[0].id;
  if (ST.id && (!ST.detail || ST.detail.id !== ST.id)) await loadDetail(ST.id); else paint();
}
async function loadDetail(id) {
  ST.id = id;
  try { const d = await api('/api/tickets/' + encodeURIComponent(id)); if (!ST.detail || ST.detail.id !== d.id || ST.detail.rev !== d.rev) dropThumbs(); ST.detail = d; }
  catch (e) { ST.detail = null; toast(e.message, true); }
  paint();
}
function adopt(d) {       // a mutation returned the new state of the ticket
  if (!ST.detail || ST.detail.rev !== d.rev) dropThumbs();
  ST.detail = d; ST.id = d.id;
  return loadList();
}
const conflict = async (e) => { toast(e.message, true); if (e.status === 409 && ST.id) await loadDetail(ST.id); };

function visible() {
  const L = ST.list; if (!L) return [];
  const groups = Object.fromEntries(TABS), q = ST.search.trim().toLowerCase();
  return L.tickets.filter((t) => (!groups[ST.tab] || groups[ST.tab].includes(t.status))
    && Object.entries(ST.filters).every(([k, v]) => !v || (k === 'assignee' ? (v === '—' ? !t.assignee : t.assignee === v) : t[k] === v))
    && (!q || [t.id, t.title, t.type, t.project, t.assignee || ''].join(' ').toLowerCase().includes(q)));
}

// ------------------------------------------------------------------ render
function paint() {
  const r = root(); if (!r) return;
  if (ST.error && !ST.list) { r.innerHTML = `<div class="tc-empty">${E(ST.error)}</div>`; return; }
  if (!ST.list) { r.innerHTML = '<div class="tc-empty">Loading tickets…</div>'; return; }
  const L = ST.list, c = L.counts, rows = visible();
  const pages = Math.max(1, Math.ceil(rows.length / PAGE_SIZE));
  ST.page = Math.min(ST.page, pages - 1);
  const count = (g) => (g ? g.reduce((n, s) => n + (c[s] || 0), 0) : L.total);
  const stats = [['Total', L.total, I.ticket, 'total'], ['Open', count(OPEN_GROUP), I.hourglass, 'open'], ['In Progress', c['In Progress'], I.progress, 'progress'], ['Resolved', c.Resolved, I.check, 'resolved'], ['On Hold', c['On Hold'], I.hold, 'hold']];
  const nFilters = Object.values(ST.filters).filter(Boolean).length;
  const focused = document.activeElement?.id === 'tc-search' ? document.activeElement.selectionStart : null;
  const ae = document.activeElement, noteFocus = ae && ae.matches && ae.matches('#ticket-center [data-ticket-note] textarea')
    ? { id: ae.form.dataset.ticketNote, start: ae.selectionStart, end: ae.selectionEnd } : null;
  r.innerHTML = `
  <header class="tc-head">
    <span class="tc-head-icon">${icon(I.ticket, 34)}</span>
    <div class="tc-head-text"><h1>Ticket &amp; Feedback System <span class="tc-scope">${icon(I.shield, 15)} Officers &amp; Admins only</span></h1>
    <p>Internal handling of bug reports, problems and feedback from the community.</p></div>
    <div class="tc-head-menu"><button class="tc-icon-btn" data-tc="page-menu" aria-label="Ticket Center options" aria-expanded="${ST.menu === 'page'}">${icon(I.more)}</button>
      ${ST.menu === 'page' ? `<div class="tc-menu" role="menu"><button role="menuitem" data-tc="settings">Ticket intake: ${L.enabled ? 'on' : 'off'}…</button>${isAdmin() ? '<button role="menuitem" data-tc="backup">Download operator backup (protected)…</button>' : ''}<button role="menuitem" data-tc="privacy">Former officers…</button><button role="menuitem" data-tc="retention">Retention…</button></div>` : ''}</div>
  </header>
  <div class="tc-stats">${stats.map(([label, n, d, cls]) => `<div class="tc-stat tc-stat-${cls}"><span>${icon(d, 30)}</span><div><strong>${n || 0}</strong><small>${label}</small></div></div>`).join('')}</div>
  <div class="tc-bar">
    <nav class="tc-tabs" aria-label="Ticket status">${TABS.map(([name, g]) => `<button data-tab="${name}" class="${name === ST.tab ? 'active' : ''}" aria-pressed="${name === ST.tab}">${name === 'All' ? 'All Tickets' : name} (${count(g)})</button>`).join('')}</nav>
    <div class="tc-tools"><label class="tc-search">${icon(I.search, 17)}<input id="tc-search" aria-label="Search tickets" placeholder="Search tickets…" value="${E(ST.search)}"></label>
      <button class="tc-filter-btn ${nFilters ? 'on' : ''}" data-tc="filter">${icon(I.filter, 17)} Filter${nFilters ? ' (' + nFilters + ')' : ''}</button></div>
  </div>
  <div class="tc-grid ${ST.mobileDetail ? 'tc-show-detail' : ''}">
    <aside class="tc-list" aria-label="Tickets">
      <button class="tc-new" data-tc="new" ${L.enabled ? '' : 'disabled title="Ticket intake is switched off"'}>${icon(I.plus, 18)} New Ticket</button>
      <div class="tc-cards">${rows.slice(ST.page * PAGE_SIZE, ST.page * PAGE_SIZE + PAGE_SIZE).map(card).join('') || `<p class="tc-none">${L.total ? 'No ticket matches.' : 'No tickets yet.'}</p>`}</div>
      ${pages > 1 ? pager(pages) : ''}
    </aside>
    <article class="tc-detail" aria-live="polite">${ST.detail && ST.detail.id === ST.id ? details(ST.detail) : `<div class="tc-empty">${ST.id ? 'Loading…' : 'Select a ticket or create a new one.'}</div>`}</article>
  </div>`;
  if (focused !== null) { const i = document.querySelector('#tc-search'); i.focus(); i.setSelectionRange(focused, focused); }
  if (noteFocus) { const ta = document.querySelector(`#ticket-center [data-ticket-note="${CSS.escape(noteFocus.id)}"] textarea`); if (ta) { ta.focus(); ta.setSelectionRange(noteFocus.start, noteFocus.end); } }
  loadThumbs();
}
function card(t) {
  return `<button class="tc-card ${t.id === ST.id ? 'selected' : ''}" data-ticket="${E(t.id)}" aria-current="${t.id === ST.id}">
    <span class="tc-card-top"><b>${E(t.id)}</b>${statusBadge(t.status)}</span>
    <span class="tc-card-title">${E(t.title)}</span>
    <span class="tc-card-meta"><span>${icon(I.ticket, 14)} ${E(t.type)} <i>•</i> <span class="tc-pri-${slug(t.priority)}">${E(t.priority)}</span></span><span>${E(ago(t.updated))}</span></span>
  </button>`;
}
function pager(pages) {
  const cur = ST.page, from = Math.max(0, Math.min(cur - 2, pages - 5)), nums = [];
  for (let i = from; i < Math.min(pages, from + 5); i++) nums.push(`<button data-page="${i}" class="${i === cur ? 'active' : ''}" aria-label="Page ${i + 1}" aria-current="${i === cur}">${i + 1}</button>`);
  return `<nav class="tc-pager" aria-label="Pages"><button data-page="${cur - 1}" ${cur ? '' : 'disabled'} aria-label="Previous page">‹</button>${nums.join('')}<button data-page="${cur + 1}" ${cur < pages - 1 ? '' : 'disabled'} aria-label="Next page">›</button></nav>`;
}
const box = (ic, title, body, cls = '') => `<section class="tc-box ${cls}"><h3>${icon(ic, 19)} ${title}</h3>${body}</section>`;
const para = (s) => `<div class="tc-text">${E(s)}</div>`;
function details(t) {
  const L = ST.list, closed = t.status === 'Closed';
  const statusOpts = [t.status, ...t.transitions].map((s) => `<option ${s === t.status ? 'selected' : ''}>${E(s)}</option>`).join('');
  const opts = (vals, v) => vals.map((x) => `<option ${x === v ? 'selected' : ''}>${E(x)}</option>`).join('');
  const steps = t.steps.split('\n').map((s) => s.replace(/^\s*(?:\d+[.)]|[-*•])\s*/, '').trim()).filter(Boolean);
  const images = t.attachments.filter((a) => a.kind === 'image'), logs = t.attachments.filter((a) => a.kind === 'log');
  const people = L.assignable.some((p) => p.key === t.assignee?.key) || !t.assignee || t.assignee.anonymized ? L.assignable : [...L.assignable, t.assignee];
  return `
  <button class="tc-back" data-tc="back">${icon(I.back, 16)} Tickets</button>
  <div class="tc-dhead">
    <div class="tc-dtitle"><div class="tc-dbadges"><span class="tc-idbadge">${E(t.id)}</span>${badge('tc-type-' + slug(t.type), t.type)}</div><h2>${E(t.title)}</h2></div>
    <div class="tc-dactions">
      <button class="tc-download" data-tc="download">${icon(I.download, 19)}<span>Download<small>ZIP (ticket, attachments &amp; metadata)</small></span></button>
      <div class="tc-head-menu"><button class="tc-icon-btn" data-tc="ticket-menu" aria-label="More actions" aria-expanded="${ST.menu === 'ticket'}">${icon(I.more)}</button>
      ${ST.menu === 'ticket' ? `<div class="tc-menu" role="menu"><button role="menuitem" data-tc="edit" ${closed ? 'disabled' : ''}>Edit ticket</button><button role="menuitem" data-tc="history">History (${t.history.length})</button>${isAdmin() ? '<button role="menuitem" data-tc="delete-ticket" class="tc-danger">Delete ticket…</button>' : ''}</div>` : ''}</div>
    </div>
  </div>
  <div class="tc-meta">
    <label class="tc-field">${icon(I.status)}<span><small>Status</small><select data-field="status" class="tc-st-${slug(t.status)}">${statusOpts}</select></span></label>
    <label class="tc-field">${icon(I.priority)}<span><small>Priority</small><select data-field="priority" class="tc-pri-${slug(t.priority)}" ${closed ? 'disabled' : ''}>${opts(L.options.priorities, t.priority)}</select></span></label>
    <label class="tc-field">${icon(I.tag)}<span><small>Category</small><select data-field="project" ${closed ? 'disabled' : ''}>${opts(L.options.projects, t.project)}</select></span></label>
    <div class="tc-field">${icon(I.calendar)}<span><small>Created</small><b>${E(fmtDate(t.created))}</b></span></div>
    <div class="tc-field">${icon(I.calendar)}<span><small>Last update</small><b>${E(fmtDate(t.updated))}</b></span></div>
  </div>
  <div class="tc-columns">
    <div class="tc-col">
      ${box(I.doc, 'Description', para(t.description) + (t.notes ? `<div class="tc-sub"><b>Additional notes</b>${para(t.notes)}</div>` : ''))}
      ${box(I.list, 'Steps to reproduce', steps.length ? `<ol class="tc-steps">${steps.map((s) => `<li>${E(s)}</li>`).join('')}</ol>` : '<p class="tc-none">No steps provided.</p>')}
      ${t.expected || t.actual ? box(I.check, 'Expected &amp; actual behavior', `<div class="tc-ea"><div><b>Expected</b>${para(t.expected || '—')}</div><div><b>Actual</b>${para(t.actual || '—')}</div></div>`) : ''}
      ${box(I.chat, 'Notes', (t.comments.map((c) => `<div class="tc-note">${c.anonymized ? `<span class="tc-avatar tc-avatar-anon" aria-hidden="true">${icon(I.user, 16)}</span>` : `<span class="tc-avatar" aria-hidden="true">${E(initials(c.author))}</span>`}<div><p><b>${E(c.author)}</b> <span>– ${E(fmtDate(c.at))}${c.edited ? ' (edited)' : ''}</span></p>${para(c.text)}</div>${c.mine ? `<button class="tc-icon-btn" data-note="${E(c.id)}" aria-label="Edit note">${icon(I.more, 18)}</button>` : ''}</div>`).join('') || '<p class="tc-none">No notes yet.</p>')
        + `<form class="tc-note-form" data-ticket-note="${E(t.id)}"><textarea name="text" rows="2" maxlength="4000" required placeholder="Add an internal note…" aria-label="New note">${E(ST.drafts.get(t.id) || '')}</textarea><button class="tc-btn">Add note</button></form>`)}
    </div>
    <div class="tc-col">
      ${box(I.code, 'Technical details', `<dl class="tc-kv">
        <dt>GuildHub version</dt><dd>${E(t.guildhubVersion || '—')}</dd>
        <dt>Shotcaller version</dt><dd>${E(t.shotcallerVersion || '—')}</dd>
        <dt>Affected area</dt><dd>${E(t.module || '—')}</dd>
        <dt>Environment</dt><dd>${E(t.environment)}</dd>
        <dt>Assigned to</dt><dd><select data-field="assignee" aria-label="Assigned to" ${closed ? 'disabled' : ''}><option value="">Unassigned</option>${t.assignee?.anonymized ? `<option value="" selected disabled>${ANON}</option>` : ''}${people.map((p) => `<option value="${E(p.key)}" ${p.key === t.assignee?.key ? 'selected' : ''}>${E(p.name)}</option>`).join('')}</select></dd>
        <dt>Relevant logs</dt><dd>${logs.length ? logs.map((a) => `<button class="tc-logchip ${a.restricted ? 'tc-restricted' : ''}" data-file="${E(a.id)}">${icon(a.restricted ? I.lock : I.file, 14)} <span>${E(a.name)} (${size(a.size)})${a.restricted ? ' · Restricted' : ''}</span></button>`).join('') : '—'}</dd>
      </dl>${t.diagnostics ? `<pre class="tc-diag">${E(t.diagnostics)}</pre>` : ''}`)}
      ${privacyBox(t)}
      ${box(I.clip, `Attachments (${t.attachments.length})`, `<div class="tc-files">${images.map((a) => `<button class="tc-file" data-file="${E(a.id)}"><span class="tc-thumb">${a.missing ? '<em>File missing</em>' : a.restricted ? `<em class="tc-locked">${icon(I.lock, 22)}<span>Restricted</span></em>` : `<img alt="" data-thumb="${E(a.id)}">`}</span><span class="tc-fname">${E(a.name)}</span><small>${size(a.size)}${a.restricted ? ' · <b class="tc-review-flag">Privacy review</b>' : ''}</small></button>`).join('')}</div>
        ${closed ? '' : `<label class="tc-btn tc-upload">${icon(I.plus, 16)} Add screenshots or logs<input type="file" data-upload multiple accept="image/png,image/jpeg,.log,.txt,text/plain" hidden></label><small class="tc-hint">PNG/JPEG up to 2 MB, logs up to 512 KB, ${L.limits.attachments} files per ticket.</small>`}`)}
    </div>
  </div>`;
}
// UI concept 12: officer anonymization and privacy-review state of this ticket (existing Ticket Center boxes, no IDs).
const LOSS = { kicked: 'kicked', departed: 'left the Discord server', gone: 'account removed', locked: 'access locked', banned: 'banned', demoted: 'officer role removed' };
function privacyBox(t) {
  const P = t.privacy;
  if (!P || !(P.anonymizedReferences || P.formerOfficers.length || P.textReview || P.restrictedAttachments)) return '';
  const rows = [];
  if (P.anonymizedReferences) rows.push(['Not Available Officer', 'Personal attribution removed; technical content retained.', '']);
  for (const f of P.formerOfficers) rows.push([f.name, `No longer an officer (${LOSS[f.reason] || f.reason}). Ticket Center access revoked; attribution retained until ${fmtDate(f.until)}, then replaced by ${ANON}.`, `${P.attributionDays} days`]);
  if (P.textReview || P.restrictedAttachments) rows.push(['Privacy review', `${P.textReview ? 'Free-text mentions' : ''}${P.textReview && P.restrictedAttachments ? ' and ' : ''}${P.restrictedAttachments ? P.restrictedAttachments + ' linked attachment(s)' : ''} wait for an administrator review. Restricted files${P.textReview ? ' and withheld text' : ''} are left out of downloads and exports.${P.textReview && P.textReview.due ? ' Unreviewed flagged text is removed on ' + new Date(P.textReview.due).toLocaleDateString() + '; technical details stay.' : ''}`, isAdmin() ? 'review' : '']);   // r8 item 12
  return box(I.shield, 'Officer anonymization &amp; privacy', `<ul class="tc-plist">${rows.map(([h, d, x]) => `<li><div><b>${E(h)}</b><span>${E(d)}</span></div>${x === 'review' ? '<button class="tc-btn" data-tc="review-open">Review attachments</button>' : x ? `<span class="tc-pill">${E(x)}</span>` : ''}</li>`).join('')}</ul>`, 'tc-privacy-box');
}
async function loadThumbs() {
  const t = ST.detail;
  for (const img of document.querySelectorAll('#ticket-center img[data-thumb]')) {
    const id = img.dataset.thumb;
    if (t.attachments.find((a) => a.id === id)?.restricted) continue;      // never requested: restricted until reviewed
    if (!ST.thumbs.has(id)) {
      try { ST.thumbs.set(id, URL.createObjectURL(await fileFetch(`/api/tickets/${encodeURIComponent(t.id)}/attachments/${id}`))); } catch { continue; }
    }
    if (img.isConnected) img.src = ST.thumbs.get(id);
  }
}

// ------------------------------------------------------------------ dialogs
function dialog(title, html, onSave, { submit = 'Save', wide = false } = {}) {
  const d = document.createElement('dialog');
  d.className = 'tc-dialog' + (wide ? ' wide' : '');
  d.innerHTML = `<form><h2>${E(title)}</h2>${html}<p class="tc-err" role="alert"></p><footer><button type="button" class="tc-btn" data-cancel>${onSave ? 'Cancel' : 'Close'}</button>${onSave ? `<button class="tc-btn tc-primary">${E(submit)}</button>` : ''}</footer></form>`;
  document.body.append(d);
  d.addEventListener('close', () => d.remove());
  d.querySelector('[data-cancel]').onclick = () => d.close();
  d.querySelector('form').onsubmit = async (ev) => {
    ev.preventDefault();
    if (!onSave) return d.close();
    const btn = d.querySelector('.tc-primary'); btn.disabled = true;
    try { await onSave(new FormData(ev.target), d); d.close(); }
    catch (e) { d.querySelector('[role=alert]').textContent = e.message; }
    finally { btn.disabled = false; }
  };
  d.showModal();
  return d;
}
const field = (k, label, v, { multi = false, rows = 3, max = 8000, req = false } = {}) => `<label class="tc-dfield"><span>${label}${req ? ' *' : ''}</span>${multi ? `<textarea name="${k}" rows="${rows}" maxlength="${max}" ${req ? 'required' : ''}>${E(v || '')}</textarea>` : `<input name="${k}" value="${E(v || '')}" maxlength="${max}" ${req ? 'required' : ''}>`}</label>`;
const pick = (k, label, vals, v) => `<label class="tc-dfield"><span>${label}</span><select name="${k}">${vals.map((x) => `<option ${x === v ? 'selected' : ''}>${E(x)}</option>`).join('')}</select></label>`;

async function readFiles(list) {
  const lim = ST.list.limits;
  return Promise.all([...list].map((f) => new Promise((resolve, reject) => {
    const isImg = /^image\/(png|jpeg)$/.test(f.type), isLog = /\.(log|txt)$/i.test(f.name);
    if (!isImg && !isLog) return reject(new Error(`${f.name}: use PNG/JPEG screenshots or .log/.txt files.`));
    if (f.size > (isImg ? lim.imageBytes : lim.logBytes)) return reject(new Error(`${f.name} is too large (max ${size(isImg ? lim.imageBytes : lim.logBytes)}).`));
    const r = new FileReader();
    r.onload = () => resolve({ name: f.name, data: String(r.result).split(',')[1] || '' });
    r.onerror = () => reject(new Error(f.name + ' could not be read.'));
    r.readAsDataURL(f);
  })));
}
async function upload(t, files) {
  let cur = t;
  for (const f of files) cur = await api(`/api/tickets/${encodeURIComponent(cur.id)}/attachments`, 'POST', { rev: cur.rev, name: f.name, data: f.data });
  return cur;
}
function editor(t) {
  const L = ST.list, isNew = !t; t = t || {};
  dialog(isNew ? 'New Ticket' : 'Edit ' + t.id,
    field('title', 'Title', t.title, { max: 160, req: true })
    + `<div class="tc-drow">${pick('type', 'Type', L.options.types, t.type)}${pick('project', 'Category', L.options.projects, t.project)}${pick('priority', 'Priority', L.options.priorities, t.priority || 'Medium')}${pick('environment', 'Environment', L.options.environments, t.environment)}</div>`
    + field('description', 'Description', t.description, { multi: true, rows: 4, req: true })
    + field('steps', 'Steps to reproduce (one step per line)', t.steps, { multi: true, rows: 4 })
    + `<div class="tc-drow">${field('expected', 'Expected behavior', t.expected, { multi: true, max: 4000 })}${field('actual', 'Actual behavior', t.actual, { multi: true, max: 4000 })}</div>`
    + field('notes', 'Additional notes', t.notes, { multi: true, rows: 2 })
    + `<div class="tc-drow">${field('module', 'Affected area', t.module, { max: 120 })}${field('shotcallerVersion', 'Shotcaller version', t.shotcallerVersion, { max: 60 })}</div>`
    + field('diagnostics', 'Technical details / diagnostics', t.diagnostics, { multi: true, rows: 3, max: 16000 })
    + (isNew ? `<label class="tc-dfield"><span>Screenshots or logs (optional) — PNG/JPEG up to 2 MB, .log/.txt up to 512 KB</span><input type="file" name="files" multiple accept="image/png,image/jpeg,.log,.txt,text/plain"></label>` : '')
    + '<p class="tc-hint">Do not paste passwords, tokens or cookies. Exports are sanitised automatically, but stored tickets keep what you enter.</p>',
    async (fd) => {
      const files = isNew ? await readFiles(fd.getAll('files').filter((f) => f.size)) : [];
      if (isNew && files.length > L.limits.attachments) throw new Error(`At most ${L.limits.attachments} files per ticket.`);
      const body = {}; for (const k of ['title', 'type', 'project', 'priority', 'environment', 'description', 'steps', 'expected', 'actual', 'notes', 'module', 'shotcallerVersion', 'diagnostics']) body[k] = fd.get(k) ?? '';
      let saved = isNew ? await api('/api/tickets', 'POST', body) : await api('/api/tickets/' + encodeURIComponent(t.id), 'PUT', { ...body, rev: t.rev });
      if (files.length) { try { saved = await upload(saved, files); } catch (e) { toast('Ticket saved, but a file was not attached: ' + e.message, true); } }
      ST.mobileDetail = true;
      await adopt(saved);
    }, { submit: isNew ? 'Create ticket' : 'Save changes', wide: true });
}
// r9 item 10 (INS-026 Option A): the export for external AI tools carries technical content only and is blocked by the
// server when anything identifying or secret is still detected. The dialog only reports the outcome - there is no
// confirmation that could unlock a blocked export (the server refuses the download as well).
async function exportDialog(t) {
  const p = await api(`/api/tickets/${encodeURIComponent(t.id)}/export-preview`);
  const ex = p.excluded || {};
  const notIncluded = `<li>Never included: people (reporter, assignee, authors), internal notes (${ex.internalNotes ?? 0}), history (${ex.historyEntries ?? 0}), timestamps and attachments (${ex.attachments ?? 0}).</li>`;
  if (p.blocked) {
    return dialog('Export blocked', `
    <div class="tc-warn" role="alert"><p><b>This ticket cannot be exported for external AI tools.</b> Only fully anonymized technical content may leave GuildHub (INS-026). The technical fields still contain:</p>
    <ul class="tc-review">${(p.reasons || []).map((r) => `<li>${E(r.kind)} – ${E(r.field)}</li>`).join('')}</ul>
    <p>Edit the ticket to remove it from the technical fields. Pseudonymizing or confirming is not enough, so there is no override.</p></div>
    <ul class="tc-review">${notIncluded}</ul>`, null);
  }
  return dialog('Technical export', `
    <p>The ZIP <b>${E(p.filename)}</b> (${size(p.bytes)}) contains <code>ticket.md</code> and <code>manifest.json</code> with technical fields only.</p>
    <ul class="tc-review"><li>No identifier, name, credential, token or key pattern was found in the technical fields.</li>${notIncluded}</ul>`,
  async () => {
    const blob = await fileFetch(`/api/tickets/${encodeURIComponent(t.id)}/download?rev=${p.rev}`);
    const url = URL.createObjectURL(blob), a = document.createElement('a');
    a.href = url; a.download = p.filename; document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
    toast('Downloaded ' + p.filename);
  }, { submit: 'Download ZIP' });
}
async function openFile(t, a) {
  if (a.restricted) {
    dialog(a.name, `<div class="tc-warn tc-privacy-review"><p><b>Restricted – privacy review pending.</b> ${a.rewritePending ? 'An erasure rewrite of this file is not complete yet. ' : ''}This ${a.kind === 'image' ? 'screenshot' : 'log'} may show personal data of a former officer. Until an administrator keeps, redacts or deletes it, it cannot be opened, downloaded or exported.${a.reviewDue ? ` Unless it is reviewed, it is deleted on ${E(fmtDate(a.reviewDue))}.` : ''}</p>${isAdmin() ? '<button type="button" class="tc-btn" data-tc-review>Open the privacy review</button>' : ''}</div><p class="tc-hint">${size(a.size)} · added ${E(fmtDate(a.at))}${a.by ? ' by ' + E(a.by) : ''}</p>`, null);
    const b = document.querySelector('.tc-dialog [data-tc-review]');
    if (b) b.onclick = () => { b.closest('dialog').close(); openReview(); };
    return;
  }
  const blob = await fileFetch(`/api/tickets/${encodeURIComponent(t.id)}/attachments/${a.id}`);
  const closed = t.status === 'Closed';
  const body = a.kind === 'image' ? `<img class="tc-preview" alt="${E(a.name)}" src="${URL.createObjectURL(blob)}">` : `<pre class="tc-diag tc-logview">${E(await blob.text())}</pre>`;
  const d = dialog(a.name, `${body}<p class="tc-hint">${size(a.size)} · added ${E(fmtDate(a.at))}${a.by ? ' by ' + E(a.by) : ''}</p>${closed || !isAdmin() ? '' : '<button type="button" class="tc-btn tc-danger" data-del>Delete file</button>'}`, null, { wide: true });
  d.addEventListener('close', () => { const img = d.querySelector('img'); if (img) URL.revokeObjectURL(img.src); });
  const del = d.querySelector('[data-del]');
  if (del) del.onclick = async () => {
    if (!del.dataset.sure) { del.dataset.sure = '1'; del.textContent = 'Click again to delete permanently'; return; }
    try { const saved = await api(`/api/tickets/${encodeURIComponent(t.id)}/attachments/${a.id}?rev=${t.rev}`, 'DELETE'); d.close(); await adopt(saved); }
    catch (e) { d.querySelector('[role=alert]').textContent = e.message; if (e.status === 409) await loadDetail(t.id); }
  };
}

// The administrator review lives in Admin › Privacy & Recovery (public/tickets-review.js).
function openReview() { if (typeof UI !== 'undefined') UI.adminCategory = 'privacy'; location.hash = '#/admin'; }

// ------------------------------------------------------------------ events
VIEWS.tickets = () => '<section id="ticket-center" class="ticket-center"></section>';
AFTER_RENDER.push((p) => { if (p !== 'tickets') return; paint(); loadList(); });

document.addEventListener('input', (ev) => {
  const form = ev.target.closest && ev.target.closest('#ticket-center [data-ticket-note]');
  if (form) { const v = ev.target.value; if (v) ST.drafts.set(form.dataset.ticketNote, v); else ST.drafts.delete(form.dataset.ticketNote); return; }
  if (ev.target.id !== 'tc-search') return;
  ST.search = ev.target.value; ST.page = 0; paint();
});
document.addEventListener('change', async (ev) => {
  const el = ev.target, t = ST.detail;
  if (!el.closest('#ticket-center') || !t) return;
  try {
    if (el.matches('[data-upload]')) {
      const files = await readFiles(el.files); el.value = '';
      if (files.length) await adopt(await upload(t, files));
      return;
    }
    if (!el.dataset.field) return;
    await adopt(await api('/api/tickets/' + encodeURIComponent(t.id), 'PUT', { rev: t.rev, [el.dataset.field]: el.value }));
  } catch (e) { await conflict(e); paint(); }
});
document.addEventListener('submit', async (ev) => {
  if (!ev.target.matches('#ticket-center [data-ticket-note]')) return;
  ev.preventDefault();
  const t = ST.detail, ta = ev.target.querySelector('textarea'), sent = ta.value, tid = t.id;
  try {
    const saved = await api(`/api/tickets/${encodeURIComponent(tid)}/comments`, 'POST', { text: sent });
    if (ST.drafts.get(tid) === sent) ST.drafts.delete(tid);         // text typed meanwhile stays as the new draft
    await adopt(saved);
  } catch (e) { toast(e.message, true); }
});
document.addEventListener('keydown', (ev) => { if (ev.key === 'Escape' && ST.menu && root()) { ST.menu = ''; paint(); } });
document.addEventListener('click', async (ev) => {
  if (!root()) return;
  const b = ev.target.closest('#ticket-center button');
  if (ST.menu && !ev.target.closest('.tc-head-menu')) { ST.menu = ''; if (!b) return paint(); }
  if (!b) return;
  const t = ST.detail;
  try {
    if (b.dataset.ticket) { ST.mobileDetail = true; ST.menu = ''; if (b.dataset.ticket !== ST.id) { ST.detail = null; dropThumbs(); } await loadDetail(b.dataset.ticket); return; }
    if (b.dataset.tab) { ST.tab = b.dataset.tab; ST.page = 0; paint(); return; }
    if (b.dataset.page !== undefined) { ST.page = Number(b.dataset.page); paint(); return; }
    if (b.dataset.file) { const a = t.attachments.find((x) => x.id === b.dataset.file); if (a) await openFile(t, a); return; }
    if (b.dataset.note) {
      const c = t.comments.find((x) => x.id === b.dataset.note);
      dialog('Edit note', field('text', 'Note', c.text, { multi: true, rows: 5, max: 4000, req: true }), async (fd) => adopt(await api(`/api/tickets/${encodeURIComponent(t.id)}/comments/${c.id}`, 'PUT', { text: fd.get('text') })));
      return;
    }
    switch (b.dataset.tc) {
      case 'page-menu': ST.menu = ST.menu === 'page' ? '' : 'page'; paint(); break;
      case 'review-open': openReview(); break;
      case 'ticket-menu': ST.menu = ST.menu === 'ticket' ? '' : 'ticket'; paint(); break;
      case 'back': ST.mobileDetail = false; paint(); break;
      case 'new': editor(); break;
      case 'edit': ST.menu = ''; paint(); editor(ST.detail); break;
      case 'download': await exportDialog(t); break;
      case 'history': ST.menu = ''; paint();
        dialog('History of ' + t.id, `<ol class="tc-history">${[...t.history].reverse().map((h) => `<li><time>${E(fmtDate(h.at))}</time> <b>${E(h.author)}</b><span>${E(h.action)}</span></li>`).join('')}</ol>`, null, { wide: true }); break;
      case 'filter': {
        const L = ST.list;
        dialog('Filter tickets', [['type', 'Type', L.options.types], ['priority', 'Priority', L.options.priorities], ['project', 'Category', L.options.projects], ['status', 'Status', L.options.statuses], ['assignee', 'Assigned to', ['—', ...L.assignable.map((p) => p.name)]]]
          .map(([k, label, vals]) => pick(k, label, ['Any', ...vals], ST.filters[k] || 'Any')).join('') + '<button type="button" class="tc-btn" data-clear>Clear filters</button>',
        async (fd) => { ST.filters = Object.fromEntries([...fd].filter(([, v]) => v !== 'Any')); ST.page = 0; paint(); }, { submit: 'Apply' })
          .querySelector('[data-clear]').onclick = (e) => { e.target.closest('form').querySelectorAll('select').forEach((s) => { s.value = 'Any'; }); };
        break;
      }
      case 'settings': ST.menu = ''; paint();
        dialog('Ticket intake', `<p>When intake is off, no new tickets can be created. Existing tickets stay fully usable.</p>${pick('enabled', 'New tickets', ['Allowed', 'Not allowed'], ST.list.enabled ? 'Allowed' : 'Not allowed')}`,
          async (fd) => { await api('/api/tickets/settings', 'PUT', { enabled: fd.get('enabled') === 'Allowed' }); await loadList(); }); break;
      case 'privacy': {
        ST.menu = ''; paint();
        const P = await api('/api/tickets/privacy');
        const why = { kicked: 'Kicked', departed: 'Left the Discord server', gone: 'Account no longer exists', locked: 'Access locked', banned: 'Banned in Discord', demoted: 'Officer role removed (still a member)', member: 'No longer an officer (not confirmed)', unmanaged: 'Passcode mode – status unknown' };
        const rows = P.people.map((p) => `<tr><td>${E(p.name)}</td><td>${E(why[p.state] || p.state)}</td><td>${p.due ? E(fmtDate(p.due)) : '—'}</td><td>${p.tickets}</td><td><button type="button" class="tc-btn tc-danger" data-anon="${E(p.id)}">Anonymize now</button></td></tr>`).join('');
        const d = dialog('Former officers', `
          <p>Officers who lose officer access (kick, departure, ban, lock or a confirmed removal of the officer role) lose Ticket Center access at once. Their attribution is kept for ${P.attributionDays} day(s) from the loss; then they are shown as <b>${ANON}</b> in every ticket, note, history entry and export. Regaining the officer role before that cancels it. Being offline, on leave or a Discord check failing never counts.</p>
          ${P.managed ? '' : '<p class="tc-warn">Passcode mode: GuildHub has no Discord accounts here, so nobody is anonymized automatically.</p>'}
          ${rows ? `<div class="tc-table-wrap"><table class="tc-privacy"><thead><tr><th>Name</th><th>Status</th><th>Anonymized on</th><th>Tickets</th><th></th></tr></thead><tbody>${rows}</tbody></table></div>` : '<p class="tc-none">No former officers appear in tickets.</p>'}
          <p class="tc-hint">${P.anonymized} identit${P.anonymized === 1 ? 'y' : 'ies'} anonymized so far · ${P.reviewPending} attachment(s) waiting for an administrator privacy review. Anonymizing cannot be undone.</p>`, null, { wide: true });
        for (const btn of d.querySelectorAll('[data-anon]')) btn.onclick = async () => {
          if (!btn.dataset.sure) { btn.dataset.sure = '1'; btn.textContent = 'Click again – cannot be undone'; return; }
          try { await api('/api/tickets/privacy/anonymize', 'POST', { id: btn.dataset.anon, confirm: true }); d.close(); toast('Anonymized.'); ST.detail = null; dropThumbs(); await loadList(); }
          catch (e) { d.querySelector('[role=alert]').textContent = e.message; }
        };
        break;
      }
      case 'delete-ticket': {
        ST.menu = ''; paint();
        dialog('Delete ' + t.id, `<p>This permanently deletes <b>${E(t.id)}</b> with all notes, history and ${t.attachments.length} attachment(s). It cannot be undone. Ticket backups made earlier still contain it.</p>
          <label class="tc-dfield"><span>Type ${E(t.id)} to confirm</span><input name="confirm" required autocomplete="off"></label>`,
        async (fd) => {
          if (fd.get('confirm') !== t.id) throw new Error('Type the ticket ID exactly.');
          await api(`/api/tickets/${encodeURIComponent(t.id)}?rev=${t.rev}&confirm=${encodeURIComponent(t.id)}`, 'DELETE');
          toast('Deleted ' + t.id); ST.id = ''; ST.detail = null; dropThumbs(); ST.mobileDetail = false; await loadList();
        }, { submit: 'Delete permanently' });
        break;
      }
      case 'retention': {
        ST.menu = ''; paint();
        const R = await api('/api/tickets/retention'), P = R.policies;
        const st = (p) => (p.state === 'configured' ? `after ${p.days} day(s)` : 'awaiting policy (off)');
        const d = dialog('Retention', `
          <p>Restricted attachments are deleted at their privacy-review deadline unless an administrator recorded an exception. Other automatic clean-up runs only for periods the operator has configured.</p>
          <div class="tc-table-wrap"><table class="tc-privacy"><thead><tr><th>Data</th><th>Automatic deletion</th><th>Now</th></tr></thead><tbody>
            <tr><td>Closed tickets</td><td>${E(st(P.closedTickets))}</td><td>${P.closedTickets.closedTickets} closed${P.closedTickets.due ? ', ' + P.closedTickets.due + ' due' : ''}</td></tr>
            <tr><td>Attachments waiting for a privacy review</td><td>${E('at the review deadline (' + P.reviewScreenshots.days + ' day(s), retention setting)')}</td><td>${P.reviewScreenshots.pending} waiting${P.reviewScreenshots.exceptions ? ', ' + P.reviewScreenshots.exceptions + ' with exception' : ''}</td></tr>
            <tr><td>Unreferenced attachment files</td><td>${E(st(P.unreferencedFiles))}</td><td>${P.unreferencedFiles.files} file(s), ${size(P.unreferencedFiles.bytes)}</td></tr>
          </tbody></table></div>
          <p class="tc-hint">${isAdmin() ? 'Tickets are deleted one by one from their ⋯ menu. ' : 'Permanent deletion of tickets and purging unreferenced files are administrator actions; officers close and archive tickets. '}Unreferenced files are attachments no ticket points to (moved aside at start-up).</p>
          ${P.unreferencedFiles.folders && isAdmin() ? `<label class="tc-dfield"><span>Purge unreferenced files older than (days, 0 = all)</span><input name="days" type="number" min="0" max="36500" value="${P.unreferencedFiles.days ?? 0}"></label><button type="button" class="tc-btn tc-danger" data-purge>Purge unreferenced files</button>` : ''}`, null, { wide: true });
        const purge = d.querySelector('[data-purge]');
        if (purge) purge.onclick = async () => {
          if (!purge.dataset.sure) { purge.dataset.sure = '1'; purge.textContent = 'Click again – cannot be undone'; return; }
          try { const r = await api('/api/tickets/retention/purge-unreferenced', 'POST', { confirm: true, olderThanDays: Number(d.querySelector('[name=days]').value) }); d.close(); toast(`Purged ${r.files} file(s).`); }
          catch (e) { d.querySelector('[role=alert]').textContent = e.message; }
        };
        break;
      }
      case 'backup': {
        ST.menu = ''; paint();
        const blob = await fileFetch('/api/tickets/backup'), url = URL.createObjectURL(blob), a = document.createElement('a');
        a.href = url; a.download = 'guildhub-tickets-' + new Date().toISOString().slice(0, 10) + '.zip'; document.body.append(a); a.click(); a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 60000);
        break;
      }
    }
  } catch (e) { await conflict(e); }
});
})();
