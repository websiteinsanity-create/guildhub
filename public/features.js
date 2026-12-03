'use strict';
/* Features that sit on top of app.js: recurring events, the player profile (characters, builds, links), requests,
   approvals, tags, attendance filters, the personalised dashboard and the extra Admin panels.
   They register themselves in VIEWS / ACTIONS / CHANGES / FORMS, which app.js reads. */

Object.assign(UI, { attQ: '', attRole: '', attDays: '14', attMand: false, attBand: '', attSort: 'name', reqStatus: '', reqQ: '' });

/* ================= recurring events ================= */
const wdOrder = () => { const ws = S.cfg.weekStartsOn ?? 1; return Array.from({ length: 7 }, (_, i) => (ws + i) % 7); };
const wdName = (n, long) => new Date(2024, 0, 7 + n).toLocaleDateString('en-US', { weekday: long ? 'long' : 'short' });
const tzShort = (tz) => { try { return new Intl.DateTimeFormat('en-GB', { timeZone: tz, timeZoneName: 'short' }).formatToParts(new Date()).find((p) => p.type === 'timeZoneName').value; } catch { return tz; } };
// The full list (config.json's timezones, well over a hundred entries once every Europe/Asia zone is in it) is
// unusable as one flat, alphabetical dropdown - grouping it by continent (the part of the zone id before the
// slash) the same way every OS/phone timezone picker does makes picking a real country's zone actually findable.
// "current" (whatever is already selected, even a since-removed zone) is always included so an existing choice
// is never silently dropped from its own picker.
const TZ_GROUP_LABEL = { Europe: 'Europe', Asia: 'Asia', America: 'Americas', Australia: 'Australia', Africa: 'Africa', Pacific: 'Pacific', Atlantic: 'Atlantic', Indian: 'Indian Ocean' };
const TZ_GROUP_ORDER = ['Other', 'Europe', 'Asia', 'Americas', 'Africa', 'Australia', 'Pacific', 'Atlantic', 'Indian Ocean'];
function tzOptionsHtml(zones, current) {
  const list = [...new Set([current, ...zones])].filter(Boolean);
  const groups = {};
  for (const z of list) {
    const label = TZ_GROUP_LABEL[z.includes('/') ? z.split('/')[0] : ''] || 'Other';
    (groups[label] ??= []).push(z);
  }
  const labels = Object.keys(groups).sort((a, b) => { const ai = TZ_GROUP_ORDER.indexOf(a), bi = TZ_GROUP_ORDER.indexOf(b); return (ai < 0 ? 99 : ai) - (bi < 0 ? 99 : bi); });
  return labels.map((label) => `<optgroup label="${esc(label)}">${groups[label].map((z) => `<option value="${esc(z)}" ${z === current ? 'selected' : ''}>${esc(z)} (${esc(tzShort(z))})</option>`).join('')}</optgroup>`).join('');
}
function seriesText(se) {
  const days = se.weekdays.map((n) => wdName(n)).join(', ');
  return `${se.intervalWeeks > 1 ? `Every ${se.intervalWeeks} weeks on` : 'Every'} ${days} at ${se.time} (${tzShort(se.tz)})`;
}
const seriesLine = (ev) => { const se = S.series.find((x) => x.id === ev.seriesId); return se ? 'Repeats: ' + seriesText(se) : ''; };

function seriesPanel() {
  if (!isOfficer()) return '';
  const upcoming = (se) => S.events.filter((e) => e.seriesId === se.id && new Date(e.start) > Date.now()).length;
  return `<details class="panel fold" data-fold="series" ${(UI.fold || {}).series ? 'open' : ''}><summary>Recurring events <span class="count-pill">${S.series.length}</span></summary>
    <div class="fold-body">${S.series.length ? S.series.map((se) => `<div class="rule-row">
      <span style="flex:1"><b>${esc(se.title || se.type)}</b> <span class="type-pill">${esc(se.type)}</span><br>
        <span class="muted small">${esc(seriesText(se))} · ${upcoming(se)} upcoming${se.endDate ? ` · until ${fmtLootDate(se.endDate)}` : ''}</span></span>
      <button class="btn sm" data-act="series-edit" data-id="${se.id}">Edit</button></div>`).join('') : '<div class="muted small">No recurring events yet. A recurring event creates its dates by itself, for example every Monday at 21:00.</div>'}
      <button class="btn sm primary" data-act="series-new" style="margin-top:10px">New recurring event</button></div></details>`;
}

function seriesDialog(se) {
  const isNew = !se, st = S.settings, t0 = S.cfg.eventTypes[0];
  se = se || { title: '', type: t0.name, weekdays: [1], intervalWeeks: 1, time: '21:00', tz: S.cfg.defaultTimezone || 'UTC', startDate: todayTz(), endDate: '', description: '', points: t0.points, mandatory: !!t0.mandatory, pinEnabled: !!t0.mandatory, maxSignups: 0, signupCloseMinutes: st.signupCloseDefault, pinWindowMinutes: st.pinWindowDefault, reminders: true, shotcallerAutoStart: false };
  // A recurring event has no per-event "Attendance tracking" override of its own (every date it creates just
  // follows the guild default, same as a one-off event left on "Guild default") - so, unlike the per-event
  // dialog, there is no select to react to here: whether the PIN is used at all is simply whatever the guild
  // default says right now.
  const voice = st.attendanceMode === 'voice';
  openDialog(`
  <form data-form="series" data-id="${se.id || ''}">
    <h2>${isNew ? 'New recurring event' : 'Edit recurring event'}</h2>
    <div class="field"><label>Title (optional, the type is used when this is empty)</label><input name="title" value="${esc(se.title)}" maxlength="80" placeholder="For example: Boonstone fight"></div>
    <div class="row">
      <div class="field"><label>Type</label><select name="type" id="ev-type">${S.cfg.eventTypes.map((t) => `<option value="${esc(t.name)}" data-pts="${t.points}" data-mand="${t.mandatory ? 1 : 0}" ${t.name === se.type ? 'selected' : ''}>${esc(t.name)}</option>`).join('')}</select></div>
      <div class="field"><label>Repeats every</label><select name="intervalWeeks">${[1, 2, 3, 4].map((n) => `<option value="${n}" ${n === se.intervalWeeks ? 'selected' : ''}>${n === 1 ? 'week' : n + ' weeks'}</option>`).join('')}</select></div>
    </div>
    <div class="field"><label>On these days</label><div class="wd">${wdOrder().map((n) => `<label class="wdbox"><input type="checkbox" name="wd" value="${n}" ${se.weekdays.includes(n) ? 'checked' : ''}> ${wdName(n)}</label>`).join('')}</div></div>
    <div class="row">
      <div class="field"><label>At (time)</label><input name="time" type="time" value="${esc(se.time)}" required></div>
      <div class="field"><label>Time zone</label><select name="tz">${tzOptionsHtml(S.cfg.timezones, se.tz)}</select></div>
    </div>
    <div class="muted small" style="margin:-4px 0 10px">The time follows the time zone all year, so "21:00 Europe/Berlin" stays 21:00 there when the clocks change.</div>
    <div class="row">
      <div class="field"><label>First date</label><input name="startDate" type="date" value="${esc(se.startDate)}" required></div>
      <div class="field"><label>Last date (optional)</label><input name="endDate" type="date" value="${esc(se.endDate || '')}"></div>
    </div>
    <div class="row">
      ${pointsOn() ? `<div class="field"><label>Points for attending</label><input name="points" id="ev-pts" type="number" min="0" value="${se.points}"></div>` : ''}
      <div class="field"><label>Max sign-ups (0 = no limit)</label><input name="maxSignups" type="number" min="0" value="${se.maxSignups}"></div>
    </div>
    <div class="row">
      <div class="field"><label>Close sign-ups (minutes before start)</label><input name="signupCloseMinutes" type="number" min="0" max="10080" value="${se.signupCloseMinutes}"></div>
      <div class="field" ${voice ? 'style="display:none"' : ''}><label>PIN window (minutes)</label><input name="pinWindowMinutes" type="number" min="1" max="720" value="${se.pinWindowMinutes}"></div>
    </div>
    <label style="display:flex;gap:8px;align-items:center;color:var(--text);margin-bottom:8px"><input type="checkbox" name="reminders" ${se.reminders === false ? '' : 'checked'}> Remind players who have not answered</label>
    <label style="display:flex;gap:8px;align-items:center;color:var(--text);margin-bottom:8px"><input type="checkbox" name="mandatory" id="ev-mand" ${se.mandatory ? 'checked' : ''}> Mandatory (counts toward "Qualified for loot")</label>
    <label style="${voice ? 'display:none' : 'display:flex;gap:8px;align-items:center;color:var(--text);margin-bottom:12px'}"><input type="checkbox" name="pinEnabled" id="ev-pin" ${(se.pinEnabled ?? se.mandatory) ? 'checked' : ''}> Attendance PIN for these events (on by default for a mandatory event, off for an optional one)</label>
    ${S.cfg.shotcallerOn ? `<label style="display:flex;gap:8px;align-items:center;color:var(--text);margin-bottom:12px"><input type="checkbox" name="shotcallerAutoStart" ${se.shotcallerAutoStart ? 'checked' : ''}> Also start Shotcaller when posting these events' parties to Discord (can still be switched either way at post time)</label>` : ''}
    <div class="field"><label>Details</label><textarea name="description" maxlength="1500" placeholder="Where to meet, what to bring, voice channel">${esc(se.description)}</textarea></div>
    <div class="muted small">Dates are created about ${Math.round((S.cfg.recurrenceHorizonDays || 42) / 7)} weeks ahead. Changing the series changes all upcoming dates (sign-ups are kept). Deleting a single date only skips that date.</div>
    <div class="dlg-actions">
      ${isNew ? '' : '<button type="button" class="btn danger left" data-act="series-delete">Delete series</button>'}
      <button type="button" class="btn" data-act="dlg-close">Cancel</button><button class="btn primary">Save</button>
    </div>
  </form>`);
}
ACTIONS['series-new'] = () => seriesDialog();
ACTIONS['series-edit'] = (el, d) => seriesDialog(byId(S.series, d.id));
ACTIONS['series-delete'] = () => {
  const id = Number($('#dlg form').dataset.id), n = S.events.filter((e) => e.seriesId === id && new Date(e.start) > Date.now()).length;
  if (confirm(`Delete this recurring event and its ${n} upcoming ${n === 1 ? 'date' : 'dates'}? Events that already happened stay.`))
    act(async () => { await api('/api/series/' + id, 'DELETE'); closeDialog(); }, 'Recurring event deleted');
};
FORMS.series = (f, fd, id) => {
  const body = { ...fd, weekdays: [...f.querySelectorAll('input[name=wd]:checked')].map((i) => Number(i.value)), reminders: f.elements.reminders.checked, mandatory: f.elements.mandatory.checked, pinEnabled: f.elements.pinEnabled.checked };
  if (f.elements.shotcallerAutoStart) body.shotcallerAutoStart = f.elements.shotcallerAutoStart.checked;
  delete body.wd;
  let created = 0;
  act(async () => { const r = await api(id ? '/api/series/' + id : '/api/series', id ? 'PUT' : 'POST', body); created = r.created; closeDialog(); })
    .then((ok) => ok && toast(`Saved. ${created} new ${created === 1 ? 'date was' : 'dates were'} added.`));
};

/* ================= player profile: about me, characters, builds ================= */
const FIELD_LABEL = { name: 'Name', role: 'Role', primaryWeapon: 'Primary weapon', secondaryWeapon: 'Secondary weapon', mode: 'Mode', gearScore: 'Gear score', level: 'Watermark', specialization: 'Specialization', questlogs: 'Questlog links', discord: 'Discord', timezone: 'Time zone', notes: 'Notes', bio: 'Note', availability: 'Availability' };
const fmtVal = (v) => (Array.isArray(v) ? (v.length ? v.map((x) => (x && x.url ? x.url : x)).map(esc).join(', ') : '(none)') : v === '' || v == null ? '(empty)' : esc(String(v)));

function changeSummary(c) {
  const m = c.memberId ? byId(S.members, c.memberId) : null, who = m ? m.name : 'Profile';
  if (c.kind === 'newCharacter') return `<b>New character</b> ${esc(who)} wants to join.`;
  if (c.kind === 'build') return `<b>${esc(who)}</b>: ${c.op === 'add' ? 'add' : c.op === 'update' ? 'change' : 'remove'} the build <b>${esc((c.data && c.data.name) || '')}</b>${c.op !== 'delete' && c.data ? ` (${esc(c.data.mode)}, ${esc(c.data.role)}, ${esc(classFor(c.data.primaryWeapon, c.data.secondaryWeapon) || 'no class')})` : ''}`;
  return `<b>${esc(who)}</b><div class="diff">${Object.entries(c.changes).map(([f, v]) => `<div><span class="muted">${esc(FIELD_LABEL[f] || f)}:</span> ${fmtVal(v.from)} <span class="arrow">→</span> <b>${fmtVal(v.to)}</b></div>`).join('')}</div>`;
}

VIEWS.profile = (key) => viewProfile(key);
// A quick "is this player okay" glance for officers: active warnings and leave status, right on their profile,
// so checking someone over does not mean a separate trip to the Warnings and Leave of absence pages first.
// Shown to officers only (for anyone's profile, including their own); normal members already get their own
// status on the Warnings and Leave pages themselves.
function profileStanding(key) {
  const wn = activeWarn(key);
  const leaves = (S.leaves || []).filter((l) => l.ownerKey === key).sort((a, b) => b.from.localeCompare(a.from));
  const today = guildDate(Date.now());
  const current = leaves.find((l) => l.status === 'approved' && l.from <= today && today <= l.to);
  const pendingLeave = leaves.find((l) => l.status === 'pending');
  const c = S.settings.compliance || {};
  return `<div class="panel" style="margin-bottom:16px"><h3>Standing</h3>
    <div class="rule-row"><span>Active warnings</span><span><b>${wn.length}</b>${isDisqualified(key) ? ' <span class="qtag warn">Disqualified from loot</span>' : (c.disqualifyAt > 0 && wn.length ? ` <span class="muted small">(disqualified from ${c.disqualifyAt})</span>` : '')}</span></div>
    ${wn.length ? wn.map((w) => `<div class="muted small" style="margin:2px 0 0">${fmtShort(w.at)}: ${esc(w.reason)}</div>`).join('') : ''}
    <div class="rule-row" style="margin-top:10px"><span>Leave of absence</span><span>${current ? `<span class="type-pill">Away until ${fmtLootDate(current.to)}</span>` : pendingLeave ? '<span class="st-pill st-open">Waiting for approval</span>' : '<span class="muted small">Not away</span>'}</span></div>
    <div class="muted small" style="margin-top:10px"><a href="#/warnings">All warnings</a> · <a href="#/leave">Leave entries</a></div>
  </div>`;
}
function viewProfile(key) {
  const off = isOfficer();
  // A coach can open their own linked student's profile too, not just an officer - this was the actual bug
  // behind "coaches can't see the full profile": anyone who was neither an officer nor looking at their own
  // profile was silently sent back to their own, with no exception for a coach looking at their own student.
  const canOpen = off || (S.myStudents || []).includes(key);
  if (!key || (!canOpen && key !== S.user.key)) key = S.user.key;
  const own = key === S.user.key, u = S.users.find((x) => x.id === key);
  const name = own ? S.user.name : (u ? u.name : key);
  const profile = S.profiles[key] || {};
  const chars = S.members.filter((m) => m.owner === key).sort((a, b) => Number(b.active) - Number(a.active) || a.name.localeCompare(b.name));
  const pending = S.changes.filter((c) => c.ownerKey === key && c.status === 'pending');
  const recent = S.changes.filter((c) => c.ownerKey === key && c.status !== 'pending').sort((a, b) => (b.decidedAt || '').localeCompare(a.decidedAt || '')).slice(0, 4);
  const need = (g) => !!S.settings.approvals[g] && !off;
  const openReq = S.requests.filter((r) => chars.some((m) => m.id === r.memberId) && ['open', 'approved'].includes(r.status)).length;
  return `
  <div class="page-head"><div class="profile-head">${avatarImg({ id: key, avatar: (u || (own ? S.user : {})).avatar, key, name })}<div><h1>${own ? 'My profile' : esc(name)}</h1>
      <div class="muted">${own ? esc(S.user.name) : 'Player profile'}${u && u.role === 'officer' ? ' <span class="badge-officer">Officer</span>' : ''}${off ? tagsOf(key).map(tagChip).join('') : ''}</div></div></div>
    ${!own ? '<a class="btn" href="#/member">Back to Member</a>' : ''}</div>

  ${pending.length ? `<div class="panel pending-banner"><h3>Waiting for the leadership</h3>${pending.map((c) => `<div class="rule-row"><span style="flex:1">${changeSummary(c)}</span><button class="btn sm" data-act="change-cancel" data-id="${c.id}">${own ? 'Take back' : 'Remove'}</button></div>`).join('')}
      <div class="muted small" style="margin-top:6px">These changes take effect as soon as an officer approves them. You get a Discord message with the answer.</div></div>` : ''}
  ${recent.length && own ? `<div class="muted small" style="margin-bottom:12px">Latest answers: ${recent.map((c) => `${c.status === 'approved' ? 'approved' : 'not approved'}${c.note ? ` (${esc(c.note)})` : ''}`).join(' · ')}</div>` : ''}
  ${off ? profileStanding(key, own) : ''}

  ${own ? `<div class="panel"><h3>Time zone</h3>
    <div class="muted small" style="margin:-6px 0 10px">All times in the app (calendar, events, PIN windows) are shown in this time zone. Nobody else is affected.</div>
    <form data-form="tzpref" class="link-row"><select name="timezone" aria-label="Time zone" style="min-width:260px">${tzOptionsHtml(S.cfg.timezones, TZ())}</select>
      <button class="btn primary">Save</button><span class="muted small">Now: ${esc(fmtTime(new Date().toISOString()))} ${esc(tzAbbr(Date.now()))}${S.prefs && S.prefs.timezone ? '' : ' (default)'}</span></form></div>` : ''}

  <div class="panel"><h3>Note</h3>
    <form data-form="profile" data-key="${esc(key)}">
      <div class="field"><label for="pf-bio">Note</label><textarea id="pf-bio" name="bio" maxlength="600" placeholder="Anything the leadership should know about you">${esc(profile.bio || '')}</textarea></div>
      <button class="btn primary">Save</button>${need('profile') ? '<span class="muted small" style="margin-left:10px">Changes to your note are checked by the leadership first.</span>' : ''}
    </form></div>

  <div class="page-head" style="margin:24px 0 12px"><h2>${own ? 'My characters' : 'Characters'}</h2>
    ${chars.length ? '' : `<button class="btn primary" data-act="member-new-for" data-key="${esc(key)}">Add character</button>`}</div>
  ${chars.length ? chars.map(charCard).join('') : '<div class="empty">No characters yet. Add your first one with "Add character".</div>'}

  <div class="panel"><h3>${own ? 'My' : 'Their'} numbers</h3>
    <div class="cols">${chars.filter((m) => m.active).map((m) => { const a = attendanceStats(m.id), ln = S.loot.filter((l) => l.memberId === m.id).length;
      return `<div class="col" style="--c:${roleColor(m.role)}"><h3><span>${esc(m.name)}</span></h3><div class="mini"><span>Attendance</span><small>${a.of ? `${a.n}/${a.of} (${a.pct}%)` : 'no data yet'}</small></div>
        <div class="mini"><span>Loot received</span><small>${ln}</small></div>${pointsOn() ? `<div class="mini"><span>Points</span><small>${balance(m.id)}</small></div>` : ''}</div>`; }).join('') || '<div class="muted">Nothing to show yet.</div>'}</div>
    <p class="small" style="margin:12px 0 0"><span class="muted">Open requests:</span> ${openReq} ${!hiddenFromMembers('requests') || off ? '· <a href="#/requests">Lucent and item requests</a>' : ''}</p></div>`;
}

function charCard(m) {
  const canChange = canEdit(m);
  return `<div class="panel char-card ${m.active ? '' : 'dim'}">
    <div class="ev-title"><div><h3 style="margin:0">${esc(m.name)} ${roleChip(m.role)}${m.pendingApproval ? ' <span class="type-pill">waiting for approval</span>' : m.active ? '' : ' <span class="type-pill">inactive</span>'}</h3>
        <div class="muted small">${esc(m.rank)} · ${esc(m.mode || 'PvE')} · Gear score ${m.gearScore || '-'} · Watermark ${m.level || '-'}</div></div>
      ${canChange ? `<span class="seg"><button class="btn sm" data-act="member-edit" data-id="${m.id}">Edit</button>${(m.builds || []).length < 6 ? `<button class="btn sm" data-act="build-new" data-m="${m.id}">Add build</button>` : ''}</span>` : ''}</div>
    <div style="margin-top:8px">${weaponLine(m)}</div>
    <div class="small" style="margin-top:6px"><span class="muted">Questlog:</span> ${questlogLinks(m, ' · ')}</div>
    ${m.notes ? `<div class="small muted" style="margin-top:6px">${esc(m.notes)}</div>` : ''}
    ${(m.builds || []).length ? `<div class="builds"><div class="muted small" style="margin-bottom:4px">Other builds</div>${m.builds.map((b) => `<div class="build-row"><span class="type-pill">${esc(b.mode)}</span> <b>${esc(b.name)}</b> ${roleChip(b.role)}
        <span class="muted">${esc([classFor(b.primaryWeapon, b.secondaryWeapon), b.specialization].filter(Boolean).join(' | ') || [b.primaryWeapon, b.secondaryWeapon].filter(Boolean).join(' / '))}</span>${b.gearScore ? ` <span class="muted small">GS ${b.gearScore}</span>` : ''}
        ${canChange ? `<button class="btn sm" data-act="build-edit" data-m="${m.id}" data-b="${b.id}">Edit</button>` : ''}</div>`).join('')}</div>` : ''}
  </div>`;
}
ACTIONS['member-new-for'] = (el, d) => { memberDialog(); if (d.key !== S.user.key && isOfficer()) { const o = $('#dlg [name=owner]'); if (o) o.value = d.key; } };
ACTIONS['ql-add'] = () => { const rows = $('#ql-rows'); if (rows.children.length < 6) rows.insertAdjacentHTML('beforeend', qlRow({})); };
ACTIONS['ql-remove'] = (el) => { const rows = $('#ql-rows'); if (rows.children.length > 1) el.closest('.ql-row').remove(); else el.closest('.ql-row').querySelectorAll('input').forEach((i) => (i.value = '')); };
ACTIONS['change-cancel'] = (el, d) => { if (confirm('Take this change back?')) act(() => api('/api/changes/' + d.id, 'DELETE'), 'Removed'); };
FORMS.profile = (f, fd) => {
  const body = { bio: fd.bio };
  let pending = [];
  act(async () => { const r = await api('/api/profile/' + enc(f.dataset.key), 'PUT', body); pending = r.approvalPending || []; })
    .then((ok) => ok && toast(pending.length ? 'Saved. The leadership has to approve it first.' : 'Saved'));
};
FORMS.tzpref = (f, fd) => act(() => api('/api/prefs', 'PUT', { timezone: fd.timezone }), 'Time zone saved. All times now use it.');

function buildDialog(memberId, b) {
  const isNew = !b, m = byId(S.members, memberId);
  b = b || { name: '', mode: (S.cfg.buildModes || ['PvE'])[0], role: m.role, primaryWeapon: '', secondaryWeapon: '', specialization: '', gearScore: '', notes: '' };
  openDialog(`
  <form data-form="build" data-m="${m.id}" data-b="${b.id || ''}">
    <h2>${isNew ? 'Add a build' : 'Edit build'} <span class="muted small">for ${esc(m.name)}</span></h2>
    <div class="row">
      <div class="field"><label>Name of the build</label><input name="name" value="${esc(b.name)}" maxlength="30" placeholder="For example: PvP healer"></div>
      <div class="field"><label>Used for</label><select name="mode">${opts(S.cfg.buildModes || ['PvE'], b.mode)}</select></div>
    </div>
    <div class="row">
      <div class="field"><label>Role</label><select name="role">${opts(S.cfg.roles, b.role)}</select></div>
      <div class="field"><label>Gear score</label><input name="gearScore" type="number" min="0" value="${b.gearScore}"></div>
    </div>
    <div class="row">
      <div class="field"><label>Primary weapon</label><select name="primaryWeapon">${opts(S.cfg.weapons, b.primaryWeapon, 'None')}</select></div>
      <div class="field"><label>Secondary weapon</label><select name="secondaryWeapon">${opts(S.cfg.weapons, b.secondaryWeapon, 'None')}</select></div>
    </div>
    <div class="muted small" id="class-preview" style="margin:-4px 0 10px">${esc(classPreviewText(b.primaryWeapon, b.secondaryWeapon))}</div>
    <div class="field"><label>Specialization (type anything)</label><input name="specialization" value="${esc(b.specialization || '')}" maxlength="40"></div>
    <div class="field"><label>Notes</label><input name="notes" value="${esc(b.notes || '')}" maxlength="200"></div>
    ${!isOfficer() && S.settings.approvals.builds ? '<div class="muted small">Builds are checked by the leadership before they show up.</div>' : ''}
    <div class="dlg-actions">${isNew ? '' : '<button type="button" class="btn danger left" data-act="build-delete">Delete</button>'}
      <button type="button" class="btn" data-act="dlg-close">Cancel</button><button class="btn primary">Save</button></div>
  </form>`);
}
ACTIONS['build-new'] = (el, d) => buildDialog(Number(d.m));
ACTIONS['build-edit'] = (el, d) => buildDialog(Number(d.m), byId(byId(S.members, d.m).builds, d.b));
ACTIONS['build-delete'] = () => {
  const f = $('#dlg form');
  if (!confirm('Delete this build?')) return;
  let pending = false;
  act(async () => { const r = await api(`/api/members/${f.dataset.m}/builds/${f.dataset.b}`, 'DELETE'); pending = !!r.approvalPending; closeDialog(); })
    .then((ok) => ok && toast(pending ? 'Sent to the leadership for approval' : 'Build deleted'));
};
FORMS.build = (f, fd) => {
  const b = f.dataset.b;
  let pending = false;
  act(async () => { const r = await api(`/api/members/${f.dataset.m}/builds${b ? '/' + b : ''}`, b ? 'PUT' : 'POST', fd); pending = !!r.approvalPending; closeDialog(); })
    .then((ok) => ok && toast(pending ? 'Sent to the leadership for approval' : 'Build saved'));
};

/* ================= tags (leadership only) ================= */
ACTIONS['tags-edit'] = (el, d) => {
  const key = d.key, have = new Set(S.playerTags[key] || []);
  openDialog(`<form data-form="playertags" data-key="${esc(key)}"><h2>Tags for ${esc(ownerName(key))}</h2>
    <div class="muted small" style="margin:-8px 0 12px">Only the leadership sees tags. They belong to the player, so they show on all of their characters.</div>
    ${S.tags.length ? S.tags.map((t) => `<label class="tagpick"><input type="checkbox" name="tag" value="${t.id}" ${have.has(t.id) ? 'checked' : ''}> ${tagChip(t)}</label>`).join('') : '<div class="muted">There are no tags yet. Create them in Admin under "Player tags".</div>'}
    <div class="dlg-actions"><button type="button" class="btn" data-act="dlg-close">Cancel</button><button class="btn primary">Save</button></div></form>`);
};
FORMS.playertags = (f) => act(async () => { await api('/api/player-tags/' + enc(f.dataset.key), 'PUT', { tags: [...f.querySelectorAll('input[name=tag]:checked')].map((i) => Number(i.value)) }); closeDialog(); }, 'Tags saved');

/* ================= requests: Lucent and items ================= */
const buildOptionsFor = (m) => `<option value="main">Main: ${esc(classOf(m) || 'no class')} (${esc(m.role)})</option>${(m.builds || []).map((b) => `<option value="${b.id}">${esc(b.name)}: ${esc(classFor(b.primaryWeapon, b.secondaryWeapon) || 'no class')} (${esc(b.mode)})</option>`).join('')}`;
const buildName = (m, key) => { if (!m) return ''; if (key === 'main') return 'Main build'; const b = (m.builds || []).find((x) => String(x.id) === String(key)); return b ? b.name : '(deleted build)'; };
const REQ_STATUS = { open: 'Open', approved: 'Approved', rejected: 'Not approved', given: 'Handed over' };

// Shared presentation helpers; Requests and Leave of absence keep separate routes and data.
const opsDrafts = new Map(), opsSending = new Set();
const opsDraftKey = kind => JSON.stringify([S.user.key, S.user.role, kind]);
const opsDraft = kind => opsDrafts.get(opsDraftKey(kind)) || {};
function opsCapture(e) {
  const el = e.target, form = el.closest?.('form[data-form]');
  if (!form || !['request','leave','warn-new'].includes(form.dataset.form) || !el.name) return;
  const key = opsDraftKey(form.dataset.form);
  opsDrafts.set(key,{...opsDrafts.get(key),[el.name]:el.value});
}
document.addEventListener('input',opsCapture,true);
document.addEventListener('change',opsCapture,true);
const opsMetrics = entries => `<div class="ops-metrics">${entries.map(([label,value,state])=>`<div class="ops-metric ${state || ''}"><span>${esc(label)}</span><strong>${value}</strong></div>`).join('')}</div>`;
ACTIONS['ops-compose-focus'] = el => {
  const form = document.querySelector(`form[data-form="${el.dataset.kind === 'leave' ? 'leave' : 'request'}"]`);
  if (form) { form.scrollIntoView({block:'start',behavior:window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth'}); form.querySelector('select,input,textarea')?.focus({preventScroll:true}); }
};
async function opsSubmit(kind, f, fd) {
  const key = opsDraftKey(kind);
  if (opsSending.has(key)) return;
  opsSending.add(key); const button = f.querySelector('[type="submit"]'); if (button) button.disabled = true;
  try {
    const r = await api(kind === 'leave' ? '/api/leaves' : kind === 'warn-new' ? '/api/warnings' : '/api/requests','POST',fd);
    const draft = opsDrafts.get(key);
    if (draft) { for (const [field,value] of Object.entries(fd)) if (draft[field] === value) delete draft[field]; if (!Object.keys(draft).length) opsDrafts.delete(key); }
    toast(kind === 'warn-new' ? 'Warning given. The player gets a Discord message.' : kind === 'request' ? 'Request sent' : r.status === 'pending' ? 'Sent. The leadership has to approve it.' : 'Saved');
    await refresh(true);
  } catch (e) { toast(e.message,true); }
  finally { opsSending.delete(key); const current = document.querySelector(`form[data-form="${kind}"] [type="submit"]`); if (current) current.disabled = opsSending.has(opsDraftKey(kind)); }
}
function requestComposer(own) {
  if (!own.length) return '<div class="empty">An active character is required to make a request.</div>';
  const d = opsDraft('request'), member = own.find(m=>String(m.id)===String(d.memberId)) || own[0];
  const build = d.buildKey === 'main' || (member.builds || []).some(b=>String(b.id)===String(d.buildKey)) ? d.buildKey : 'main';
  const kinds = S.cfg.requestKinds || ['Lucent','Item'], kind = kinds.includes(d.kind) ? d.kind : kinds[0], lucent = kind === 'Lucent';
  return `<form data-form="request" class="ops-form">
    <div class="field"><label for="rq-m">Character</label><select id="rq-m" name="memberId" data-act="req-char">${own.map(m=>`<option value="${m.id}" ${m.id === member.id ? 'selected' : ''}>${esc(m.name)}</option>`).join('')}</select></div>
    <div class="field"><label for="rq-b">Build</label><select id="rq-b" name="buildKey">${buildOptionsFor(member).replace(`value="${build}"`,`value="${build}" selected`)}</select></div>
    <div class="field"><label for="rq-k">I need</label><select id="rq-k" name="kind" data-act="req-kind">${opts(kinds,kind)}</select></div>
    <div class="field ${lucent ? '' : 'hidden'}" id="rq-lucent"><label for="rq-a">Amount of Lucent</label><input id="rq-a" name="amount" type="number" min="1" max="1000000000" step="1" placeholder="1000" value="${esc(d.amount || '')}" ${lucent ? 'required' : 'disabled'}></div>
    <div class="field ${lucent ? 'hidden' : ''}" id="rq-item"><label for="rq-lt">Item type</label><select id="rq-lt" name="lootType">${opts(S.cfg.lootTypes.filter(t=>t!=='Lucent'),d.lootType || S.cfg.lootDefaultType)}</select><label for="rq-i">Item</label><input id="rq-i" name="item" maxlength="120" placeholder="Item name" value="${esc(d.item || '')}" ${lucent ? 'disabled' : 'required'}></div>
    <div class="field"><label for="rq-r">Reason <span class="muted small">(optional)</span></label><textarea id="rq-r" name="reason" maxlength="300" placeholder="What do you need this for?">${esc(d.reason || '')}</textarea></div>
    <button type="submit" class="btn primary" ${opsSending.has(opsDraftKey('request')) ? 'disabled' : ''}>Send request</button>
  </form>`;
}
VIEWS.requests = () => {
  const off = isOfficer(), own = mine(), q = (UI.reqQ || '').trim().toLowerCase();
  const list = S.requests.filter(r => (!UI.reqStatus || r.status === UI.reqStatus) && (!q || [r.item,r.reason,r.kind,r.amount,byId(S.members,r.memberId)?.name,buildName(byId(S.members,r.memberId),r.buildKey)].join(' ').toLowerCase().includes(q)))
    .sort((a,b)=>(a.status === 'open' ? 0 : 1)-(b.status === 'open' ? 0 : 1) || b.at.localeCompare(a.at));
  return `<section class="ops-workspace requests-workspace"><div class="page-head"><div><h1>Requests</h1><div class="muted">Lucent and item requests, organised by player and build.${off ? '' : ' Only your requests are visible.'}</div></div>${own.length ? '<button class="btn primary ops-mobile-compose" data-act="ops-compose-focus" data-kind="request">+ New request</button>' : ''}</div>
    <div class="ops-grid"><div class="ops-ledger">
    ${opsMetrics([['Open',S.requests.filter(r=>r.status==='open').length,'waiting'],['Approved',S.requests.filter(r=>r.status==='approved').length,'approved'],['Handed over',S.requests.filter(r=>r.status==='given').length,'completed']])}
    <div class="panel ops-list-panel"><div class="ops-list-heading"><h2>Request history</h2><span class="muted small">${list.length} of ${S.requests.length} requests</span></div>
    <div class="ops-filters"><input type="search" data-ui="reqQ" placeholder="Search player, item or build…" value="${esc(UI.reqQ || '')}" aria-label="Search requests"><select data-ui="reqStatus" aria-label="Request status"><option value="">All statuses</option>${Object.entries(REQ_STATUS).map(([k,v])=>`<option value="${k}" ${UI.reqStatus===k?'selected':''}>${v}</option>`).join('')}</select></div>
  ${list.length ? `<div class="tbl-wrap"><table>
    <thead><tr><th>Sent</th><th>Character and build</th><th>Request</th><th>Status</th><th></th></tr></thead>
    <tbody>${list.map((r) => { const m = byId(S.members, r.memberId); return `<tr>
      <td data-label="Sent" class="nowrap muted small">${fmtShort(r.at)}</td>
      <td data-label="Character and build"><b>${esc(m ? m.name : '(removed)')}</b> ${m ? roleChip(m.role) : ''}<div class="muted small">${esc(buildName(m, r.buildKey))}${off && m ? ` · ${esc(ownerName(m.owner))}` : ''}</div></td>
      <td data-label="Request">${r.kind === 'Lucent' ? `<b>${Number(r.amount).toLocaleString()}</b> Lucent` : `${esc(r.item)} <span class="type-pill t-${esc(r.lootType)}">${esc(r.lootType)}</span>`}${r.reason ? `<div class="muted small">${esc(r.reason)}</div>` : ''}</td>
      <td data-label="Status"><span class="st-pill st-${r.status}">${REQ_STATUS[r.status]}</span>${r.note ? `<div class="muted small">${esc(r.note)}${r.decidedBy ? ` (${esc(r.decidedBy)})` : ''}</div>` : ''}</td>
      <td data-label="Actions" class="ops-actions-cell">${off && (r.status === 'open' || r.status === 'approved') ? `${r.status === 'open' ? `<button class="btn sm" data-act="req-set" data-id="${r.id}" data-s="approved">Approve</button> ` : ''}<button class="btn sm" data-act="req-set" data-id="${r.id}" data-s="given">${r.kind === 'Item' ? 'Handed over' : 'Paid out'}</button> <button class="btn sm danger" data-act="req-set" data-id="${r.id}" data-s="rejected">Reject</button>` : ''}
        ${((r.status === 'open' && r.byKey === S.user.key) || off) ? `<button class="btn sm ${off ? 'danger' : ''}" data-act="req-del" data-id="${r.id}">${off ? 'Delete' : 'Withdraw'}</button>` : ''}</td></tr>`; }).join('')}</tbody></table></div>`
    : `<div class="empty">${S.requests.length ? 'Nothing matches.' : 'No requests yet.'}</div>`}

    ${off ? '<p class="ops-hint muted small">Marking a request as handed over or paid out adds it to Loot. Decisions notify the player on Discord.</p>' : ''}</div></div>
    <aside class="panel ops-composer"><h2>New request</h2><p class="muted small">Choose your build and what you need.</p>${requestComposer(own)}</aside></div></section>`;
};
CHANGES['req-char'] = el => {
  const m = byId(S.members,el.value); $('#rq-b').innerHTML = m ? buildOptionsFor(m) : '';
  const key = opsDraftKey('request'); opsDrafts.set(key,{...opsDrafts.get(key),memberId:el.value,buildKey:'main'});
};
CHANGES['req-kind'] = el => {
  const lucent = el.value === 'Lucent';
  $('#rq-lucent').classList.toggle('hidden',!lucent); $('#rq-item').classList.toggle('hidden',lucent);
  $('#rq-a').disabled = !lucent; $('#rq-a').required = lucent;
  $('#rq-i').disabled = lucent; $('#rq-i').required = !lucent;
};
// Any number of days the guild wants, not just the fixed presets this used to offer - 14 is just the starting
// point for a new session. "All time" disables the day box rather than clearing it, so flipping it back off
// goes back to a sensible number instead of an empty field.
CHANGES['att-days'] = (el) => { UI.attDays = String(Math.max(1, Math.min(3650, Math.round(Number(el.value)) || 14))); render(); };
CHANGES['att-alltime'] = (el) => { UI.attDays = el.checked ? 'all' : '14'; render(); };
FORMS.request = (f, fd) => opsSubmit('request',f,fd);
ACTIONS['req-set'] = (el, d) => {
  const note = d.s === 'rejected' ? prompt('Reason for the player (optional)', '') : '';
  if (note === null) return;
  act(() => api('/api/requests/' + d.id, 'PUT', { status: d.s, note }), 'Saved');
};
ACTIONS['req-del'] = (el, d) => { if (confirm('Remove this request?')) act(() => api('/api/requests/' + d.id, 'DELETE'), 'Removed'); };

/* ================= approvals (leadership) ================= */
const LEAD_APPROVAL_TYPES = [['all','All'],['application','Applications'],['change','Changes'],['leave','Leave'],['explanation','Explanations']];
const leadValue = value => esc(value == null || value === '' ? '(empty)' : typeof value === 'object' ? JSON.stringify(value,null,2) : String(value));
function approvalQueue() {
  const items = [
    ...(S.applications || []).filter(x=>x.status==='pending').map(x=>({kind:'application',label:'Application',name:x.character?.name || x.name,data:x})),
    ...(S.changes || []).filter(x=>x.status==='pending').map(x=>({kind:'change',label:'Character / profile change',name:byId(S.members,x.memberId)?.name || ownerName(x.ownerKey),data:x})),
    ...(S.leaves || []).filter(x=>x.status==='pending').map(x=>({kind:'leave',label:'Leave request',name:x.name,data:x})),
    ...(S.explanations || []).filter(x=>x.status==='pending').map(x=>({kind:'explanation',label:'Attendance explanation',name:x.name,data:x}))
  ];
  return items.map(x=>({...x,key:x.kind+':'+x.data.id})).sort((a,b)=>(a.data.at || '').localeCompare(b.data.at || ''));
}
function approvalDetail(item) {
  const x = item.data;
  let content = '', actions = '';
  if (item.kind === 'application') {
    const m = x.character || {};
    content = `<div class="leader-identity">${avatarImg({id:x.userKey,avatar:x.avatar,name:x.name})}<div><strong>${esc(x.name)}</strong><div class="muted small">${esc(x.username || '')}</div></div></div><div class="leader-detail-box"><h3>Character</h3><strong>${esc(m.name)}</strong> ${roleChip(m.role)}<p>${esc(classFor(m.primaryWeapon,m.secondaryWeapon) || [m.primaryWeapon,m.secondaryWeapon].filter(Boolean).join(' / '))}${m.specialization ? ' · ' + esc(m.specialization) : ''}</p><p class="muted small">Gear score ${m.gearScore || '-'} · Watermark ${m.level || '-'}</p>${(m.questlogs || []).length ? questlogLinks(m,' · ') : ''}</div><div class="leader-detail-box"><h3>Application</h3><div class="leader-text">${esc(x.about || '')}</div></div>`;
    actions = `<button class="btn primary" data-act="app-decide" data-id="${x.id}" data-d="accept">Accept application</button><button class="btn danger" data-act="app-decide" data-id="${x.id}" data-d="reject">Reject</button>`;
  } else if (item.kind === 'change') {
    if (x.changes && Object.keys(x.changes).length) {
      content = `<div class="leader-diff"><div class="leader-diff-head"><span>Field</span><span>Current</span><span>Requested</span></div>${Object.entries(x.changes).map(([field,v])=>`<div class="leader-diff-row"><strong>${esc(FIELD_LABEL[field] || field)}</strong><span>${leadValue(v.from)}</span><span>${leadValue(v.to)}</span></div>`).join('')}</div>`;
    } else {
      content = `<div class="leader-detail-box">${changeSummary(x)}</div>${x.data ? `<div class="leader-detail-box"><h3>Requested details</h3><dl class="leader-facts">${Object.entries(x.data).map(([k,v])=>`<dt>${esc(FIELD_LABEL[k] || k)}</dt><dd>${leadValue(v)}</dd>`).join('')}</dl></div>` : ''}`;
    }
    actions = `<button class="btn primary" data-act="change-decide" data-id="${x.id}" data-d="approve">Approve</button><button class="btn danger" data-act="change-decide" data-id="${x.id}" data-d="reject">Reject</button>`;
  } else if (item.kind === 'leave') {
    content = `<div class="leader-detail-box"><h3>Requested dates</h3><div class="leader-date-range">${fmtLootDate(x.from)} → ${fmtLootDate(x.to)}</div><p class="muted small">${dayCount(x)} days · first and last day included</p></div><div class="leader-detail-box"><h3>Reason</h3><div class="leader-text">${x.reasonRestricted ? 'Hidden for a privacy review.' : esc(x.reason || 'No reason provided.')}</div><p class="muted small">The reason is optional: a missing reason is not a ground for rejection. Do not ask for medical or other sensitive details.</p></div>`;
    actions = `<button class="btn primary" data-act="leave-decide" data-id="${x.id}" data-d="approved">Approve</button><button class="btn danger" data-act="leave-decide" data-id="${x.id}" data-d="rejected">Reject</button>`;
  } else {
    content = `<div class="leader-detail-box"><h3>Attendance triggers</h3>${(x.triggers || []).map(t=>`<p>${esc(triggerText(t))}</p>`).join('')}</div><div class="leader-detail-box"><h3>Player explanation</h3><div class="leader-text">${esc(x.reason)}</div></div>`;
    actions = `<button class="btn primary" data-act="expl-decide" data-id="${x.id}" data-d="approved">Accept explanation</button><button class="btn danger" data-act="expl-decide" data-id="${x.id}" data-d="rejected">Reject</button>`;
  }
  return `<header class="leader-detail-head"><span class="leader-kicker">${esc(item.label)}</span><h2>${esc(item.name)}</h2><span class="muted small">Submitted ${fmtShort(x.at)}</span></header>${content}<div class="leader-decision-actions">${actions}</div>`;
}
VIEWS.approvals = () => {
  if (!isOfficer()) return '<div class="empty">Officers only.</div>';
  const all = approvalQueue(), q = (UI.approvalQ || '').trim().toLowerCase();
  const items = all.filter(x=>(!UI.approvalType || UI.approvalType==='all' || x.kind===UI.approvalType) && (!q || [x.name,x.label,JSON.stringify(x.data)].join(' ').toLowerCase().includes(q)));
  const selected = items.find(x=>x.key===UI.approvalSelected) || items[0];
  const done = S.changes.filter(c=>c.status!=='pending').sort((a,b)=>(b.decidedAt || '').localeCompare(a.decidedAt || '')).slice(0,15);
  const appsDone = S.applications.filter(a=>a.status!=='pending' && a.status!=='withdrawn').sort((a,b)=>(b.decidedAt || '').localeCompare(a.decidedAt || '')).slice(0,6);
  return `<section class="leader-workspace approvals-workspace"><div class="page-head"><div><h1>Approvals</h1><div class="muted">Review applications, changes, leave and attendance explanations.</div></div><span class="leader-pending-count">${all.length} waiting</span></div>
    <div class="leader-split"><aside class="panel leader-queue-panel"><div class="leader-type-tabs" role="group" aria-label="Approval type">${LEAD_APPROVAL_TYPES.map(([key,label])=>`<button class="btn sm ${((UI.approvalType || 'all')===key)?'active':''}" aria-pressed="${(UI.approvalType || 'all')===key}" data-act="approval-type" data-type="${key}">${label} <span>${key==='all'?all.length:all.filter(x=>x.kind===key).length}</span></button>`).join('')}</div><input type="search" data-ui="approvalQ" value="${esc(UI.approvalQ || '')}" aria-label="Search approvals" placeholder="Search player or details…"><div class="leader-queue">${items.map(x=>`<button class="leader-queue-item ${x===selected?'active':''}" aria-pressed="${x===selected}" data-act="approval-select" data-key="${x.key}"><strong>${esc(x.name)}</strong><span>${esc(x.label)}</span><small>${fmtShort(x.data.at)}</small></button>`).join('') || '<div class="empty">No pending items match.</div>'}</div></aside><article class="panel leader-detail" aria-label="Approval details">${selected ? approvalDetail(selected) : `<div class="empty">${all.length ? 'Choose another filter to see pending items.' : 'Nothing is waiting for approval.'}</div>`}</article></div>
    <details class="panel leader-history" data-fold="approval-history" ${UI.fold?.['approval-history']?'open':''}><summary>Recent decisions</summary>
  ${appsDone.length ? `<h3 class="sec" style="margin-top:28px">Recent applications</h3><div class="tbl-wrap"><table><tbody>${appsDone.map((a) => `<tr><td class="muted small nowrap">${fmtShort(a.decidedAt)}</td><td><b>${esc(a.name)}</b> <span class="muted">(${esc(a.character.name)})</span></td><td><span class="st-pill ${a.status === 'accepted' ? 'st-approved' : 'st-rejected'}">${a.status === 'accepted' ? 'Accepted' : 'Rejected'}</span>${a.note ? `<div class="muted small">${esc(a.note)}</div>` : ''}${a.roleResult && a.roleResult !== 'given' ? `<div class="small" style="color:var(--danger)">Discord role: ${esc(a.roleResult)}</div>` : a.roleResult === 'given' ? '<div class="muted small">Discord member role given</div>' : ''}</td></tr>`).join('')}</tbody></table></div>` : ''}
  ${done.length ? `<h3 class="sec" style="margin-top:28px">Recently decided</h3><div class="tbl-wrap"><table><tbody>${done.map((c) => `<tr><td class="muted small nowrap">${fmtShort(c.decidedAt)}</td><td>${esc(ownerName(c.ownerKey))}</td><td>${changeSummary(c)}</td>
      <td><span class="st-pill st-${c.status === 'approved' ? 'approved' : 'rejected'}">${c.status === 'approved' ? 'Approved' : 'Not approved'}</span>${c.note ? `<div class="muted small">${esc(c.note)}</div>` : ''}</td></tr>`).join('')}</tbody></table></div>` : ''}
    ${!done.length && !appsDone.length ? '<div class="empty">No recent decisions.</div>' : ''}</details></section>`;
};
ACTIONS['approval-select'] = (el,d) => { UI.approvalSelected=d.key; render(); document.querySelector('[data-act="approval-select"][data-key="'+d.key+'"]')?.focus({preventScroll:true}); };
ACTIONS['approval-type'] = (el,d) => { UI.approvalType=LEAD_APPROVAL_TYPES.some(([key])=>key===d.type)?d.type:'all'; UI.approvalSelected=null; render(); };
const dayCount = (l) => Math.round((Date.parse(l.to) - Date.parse(l.from)) / 864e5) + 1;
const triggerText = (t) => ({ noshow: `${t.value} no-shows (limit ${t.limit})`, noreply: `${t.value} events without an answer (limit ${t.limit})`, attendance: `attendance ${t.value}% (minimum ${t.limit}%)` }[t.kind] || t.kind);
ACTIONS['change-decide'] = (el, d) => {
  const note = d.d === 'reject' ? prompt('Reason for the player (optional)', '') : '';
  if (note === null) return;
  act(() => api(`/api/changes/${d.id}/decide`, 'POST', { decision: d.d, note }), d.d === 'approve' ? 'Approved' : 'Rejected');
};
ACTIONS['expl-decide'] = (el, d) => {
  const note = d.d === 'rejected' ? prompt('What should the player know? (optional)', '') : '';
  if (note === null) return;
  act(() => api('/api/explanations/' + d.id, 'PUT', { status: d.d, note }), d.d === 'approved' ? 'Accepted' : 'Rejected. The player is asked again.');
};
ACTIONS['leave-decide'] = (el, d) => {
  const note = d.d === 'rejected' ? prompt('Note for the player (optional). Do not repeat health or other sensitive details - the player receives it as a Discord message.', '') : '';
  if (note === null) return;
  act(() => api('/api/leaves/' + d.id, 'PUT', { status: d.d, note }), d.d === 'approved' ? 'Approved' : 'Rejected');
};

/* ================= attendance: how often did a player come, not show up, or not answer ================= */
Object.assign(UI, { attFlag: '' });
const ATT_STATUS = { attended: ['Came', 'st-approved'], noshow: ['No-show', 'st-rejected'], declined: ["Said can't", 'st-given'], noreply: ['No reply', 'st-open'], leave: ['On leave', ''] };

// Past events where an officer took roll, within the chosen period.
function attEvents() {
  const days = UI.attDays === 'all' ? null : Number(UI.attDays);
  return S.events.filter((e) => new Date(e.start) < Date.now() && rolled(e) && (!UI.attMand || e.mandatory) && (!days || new Date(e.start) >= Date.now() - days * 864e5));
}
// The Attendance page's own window (UI.attDays/UI.attMand) doesn't match either window already cached in
// refresh() (the compliance window, or the loot panel's window) - it changes freely as someone drags the day
// count or flips "mandatory only," so it's fetched lazily here, against the server's custom-window mode of
// the same /api/attendance-stats endpoint, the moment a window shows up that nothing cached yet covers. This
// also carries the server's own per-event resolution (the `list` array) for the per-player drill-down below,
// instead of the client resolving going/no-show/declined/no-reply itself.
let attStatsKey = null, attStatsFetching = null, attStatsError = null;
function attendanceStatsKey() { return `${S.user?.key||''}:${S.user?.role||''}:${UI.attDays}:${UI.attMand?1:0}`; }
function attendanceStatsUrl() { return `/api/attendance-stats?windowDays=${encodeURIComponent(UI.attDays)}&mandatoryOnly=${UI.attMand?1:0}`; }
function attStatsByOwner() {
 const key=attendanceStatsKey();
 if(attStatsKey!==key && attStatsFetching!==key && attStatsError!==key){
  attStatsFetching=key;
  api(attendanceStatsUrl()).then(rows=>{
   if(attendanceStatsKey()!==key)return;
   S.attStatsByOwner=Object.fromEntries(rows.map(r=>[r.owner,r]));attStatsKey=key;attStatsError=null;render();
  }).catch(()=>{if(attendanceStatsKey()===key){attStatsError=key;render();}}).finally(()=>{if(attStatsFetching===key)attStatsFetching=null;});
 }
 return attStatsKey===key?(S.attStatsByOwner||{}):{};
}
// One row per player (all of their active characters together), read from the server's own resolution of
// each event (going/no-show/declined/no-reply, leave-of-absence, join-date, and the percentage itself,
// baseline blend included) instead of recomputing any of that here.
//   Came      = one of their characters attended
//   No-show   = said Going with a character, but none of them attended
//   No reply  = never answered Going or Can't with any character
function attRows() {
  const off = isOfficer(), ls = lootSettings(), byOwner = new Map();
  for (const m of S.members.filter((x) => x.active && !x.mercenary && (off || x.owner === S.user.key))) { if (!byOwner.has(m.owner)) byOwner.set(m.owner, []); byOwner.get(m.owner).push(m); }
  const stats = attStatsByOwner();
  return [...byOwner].map(([owner, chars]) => {
    const ids = chars.map((c) => c.id);
    const s = stats[owner];
    const list = (s ? s.list : [])
      .map((x) => ({ e: byId(S.events, x.id), status: x.status, answer: x.status==='leave'?'On leave':chars.some(c=>byId(S.events,x.id)?.rsvps[c.id]==='yes')?'Attending':chars.some(c=>byId(S.events,x.id)?.rsvps[c.id]==='no')?'Not attending':'No reply' }))
      .filter((x) => x.e);
    const n = s ? s.came : 0, total = s ? s.counted : 0, noshow = s ? s.noshow : 0, noreply = s ? s.noreply : 0;
    const declined = list.filter((x) => x.status === 'declined').length;
    const pct = s ? s.pct : null;
    const last = S.events.filter((e) => ids.some((id) => e.attended.includes(id))).map((e) => e.start).sort().pop();
    return { owner, name: ownerName(owner), chars, n, total, noshow, noreply, declined, pct, band: pct === null ? 'none' : bandOf(pct, ls), last, bal: ids.reduce((a, id) => a + balance(id), 0), virtualActive: !!s?.virtualActive, list };
  });
}

// A one-time migration aid: lets the leadership carry over each player's attendance reputation from
// wherever they tracked it before, instead of everyone starting from a blank "-". Only ever fills in for a
// player with no real counted events yet - see playerStats() server-side and attendanceStats()/attRows()
// client-side, all three of which fall back to this the same way.
function attendanceStartingPanel(active) {
  const owners = [...new Map(active.map((m) => [m.owner, m])).values()].sort((a, b) => ownerName(a.owner).localeCompare(ownerName(b.owner)));
  const starting = S.attendanceStarting || {};
  const field = (owner, name, attrs, val) => `<input ${attrs} name="${name}__${esc(owner)}" value="${val ?? ''}">`;
  return `<details class="panel fold" style="margin-top:16px" data-fold="att-starting">
    <summary>Starting attendance % <span class="muted small">(a migration aid)</span></summary>
    <div class="muted small" style="margin:-4px 0 10px">For a guild moving its whole history onto Guild Hall: give a player a starting baseline instead of
      everyone showing a blank "-" until real events build up - for example "50% over their last 30 events across 14 days, starting Oct 1". It decays
      away linearly, day by day, rather than vanishing the moment one real event happens (which would let a single event swing someone from 5% to 100%
      overnight) - by the start date plus the day count, it is gone entirely and only real attendance counts from then on. It never triggers a
      compliance warning by itself either, for as long as any of it is still "in effect". Leave the percentage blank to clear a player's baseline.</div>
    <form data-form="att-starting">
      <div class="att-start-grid">
        <div class="att-start-head"><span>Player</span><div class="att-start-fields"><span>%</span><span>Events</span><span>Days</span><span>Start date</span></div></div>
        ${owners.map((m) => { const c = starting[m.owner] || {}; return `<div class="att-start-row">
          <span>${esc(ownerName(m.owner))}</span>
          <div class="att-start-fields">
            ${field(m.owner, 'pct', 'type="number" min="0" max="100" placeholder="-" aria-label="Starting percentage"', c.pct)}
            ${field(m.owner, 'events', 'type="number" min="1" max="1000" placeholder="events" aria-label="Based on this many events"', c.events)}
            ${field(m.owner, 'days', 'type="number" min="1" max="1000" placeholder="days" aria-label="Spread across this many days"', c.days)}
            ${field(m.owner, 'fromDate', 'type="date" aria-label="Starting from this date"', c.fromDate)}
          </div>
        </div>`; }).join('')}
      </div>
      <button class="btn primary" style="margin-top:10px">Save all</button>
    </form>
  </details>`;
}
FORMS['att-starting'] = (f, fd) => {
  // Reassemble the flat "pct__<owner>" form fields this had to be submitted as into the {owner: {pct, events,
  // days, fromDate}} shape the API actually wants - a blank percentage clears that player's baseline entirely,
  // even if the other three fields still have values left over in them from before.
  const values = {};
  for (const [key, val] of Object.entries(fd)) {
    const sep = key.indexOf('__');
    if (sep < 0) continue;
    const field = key.slice(0, sep), owner = key.slice(sep + 2);
    (values[owner] ??= {})[field] = val;
  }
  for (const owner of Object.keys(values)) if (values[owner].pct === '') values[owner] = null;
  return act(async()=>{await api('/api/admin/attendance-starting','PUT',{values});attStatsKey=null;attStatsError=null;},'Saved');
};
function attendancePeriodLabel() { return UI.attDays==='all'?'All time':`Last ${UI.attDays} days`; }
function attendancePlayerMeta(r) { return r.chars.map(c=>[classOf(c),c.role].filter(Boolean).join(' · ')).filter(Boolean).join(' / '); }
VIEWS.points = () => {
 const off=isOfficer(),ls=lootSettings(),q=UI.attQ.toLowerCase(),evs=attEvents(),showPts=pointsOn();
 const tab=showPts && UI.attView==='points'?'points':'attendance';
 const rows=attRows().filter(r=>(!UI.attRole||r.chars.some(c=>c.role===UI.attRole))&&(!UI.attBand||r.band===UI.attBand)&&(!UI.attFlag||(UI.attFlag==='noshow'?r.noshow>0:r.noreply>0))&&(!q||`${r.name} ${r.chars.map(c=>`${c.name} ${classOf(c)}`).join(' ')}`.toLowerCase().includes(q)));
 const sorts={name:(a,b)=>a.name.localeCompare(b.name),rateDesc:(a,b)=>(b.pct??-1)-(a.pct??-1),rateAsc:(a,b)=>(a.pct??101)-(b.pct??101),attended:(a,b)=>b.n-a.n,noshow:(a,b)=>b.noshow-a.noshow,noreply:(a,b)=>b.noreply-a.noreply,points:(a,b)=>b.bal-a.bal,last:(a,b)=>(b.last||'').localeCompare(a.last||'')};
 rows.sort((a,b)=>(sorts[UI.attSort]||sorts.name)(a,b)||a.name.localeCompare(b.name));
 const focus=UI.pointsFocus?byId(S.members,UI.pointsFocus):null;
 const ledger=S.points.filter(p=>!focus||p.memberId===focus.id).sort((a,b)=>new Date(b.at)-new Date(a.at)).slice(0,60);
 const active=S.members.filter(m=>m.active).sort((a,b)=>a.name.localeCompare(b.name));
 const ready=attStatsKey===attendanceStatsKey(),bad=n=>`<span class="attendance-count ${n?'has-value':''}">${n}</span>`;
 const periodPresets=['7','14','30','60','90','all'];
 return `<section class="attendance-workspace"><header class="page-head"><div><div class="attendance-eyebrow">OUR GUILD · ATTENDANCE</div><h1>Attendance</h1><p class="muted">Recorded attendance, clear accountability.${off?'':' You only see your own results.'}</p></div><div class="attendance-period"><select aria-label="Attendance period" data-act="att-period">${periodPresets.map(v=>`<option value="${v}" ${!UI.attCustom&&String(UI.attDays)===v?'selected':''}>${v==='all'?'All time':`Last ${v} days`}</option>`).join('')}<option value="custom" ${UI.attCustom||!periodPresets.includes(String(UI.attDays))?'selected':''}>Custom period</option></select><label>Days<input type="number" min="1" max="3650" data-act="att-days" aria-label="Number of days" value="${UI.attDays==='all'?'':UI.attDays}" ${UI.attDays==='all'?'disabled':''}></label></div></header>
 ${showPts?`<nav class="attendance-tabs" aria-label="Attendance sections"><button data-act="att-view" data-tab="attendance" class="${tab==='attendance'?'active':''}" aria-pressed="${tab==='attendance'}">Attendance</button><button data-act="att-view" data-tab="points" class="${tab==='points'?'active':''}" aria-pressed="${tab==='points'}">Points</button></nav>`:''}
 <div class="attendance-context">${evs.length} recorded ${evs.length===1?'event':'events'} · ${esc(attendancePeriodLabel())}${UI.attMand?' · Mandatory only':''} · Approved leave excluded</div>
 ${tab==='attendance'?`<div class="attendance-summary"><div><span>${off?'Members in view':'Your characters'}</span><strong>${ready?rows.length:'—'}</strong></div><div><span>With no-shows</span><strong class="attention">${ready?rows.filter(r=>r.noshow>0).length:'—'}</strong></div><div><span>With no reply</span><strong>${ready?rows.filter(r=>r.noreply>0).length:'—'}</strong></div></div>`:''}
 <div class="attendance-toolbar">${off?`<input type="search" placeholder="Search player or class…" aria-label="Search player, character or class" data-ui="attQ" value="${esc(UI.attQ)}"><select aria-label="Role" data-ui="attRole">${opts(S.cfg.roles,UI.attRole,'All roles')}</select><select data-ui="attBand" aria-label="Attendance range"><option value="">Any attendance</option>${[['red',`0–${ls.redMax}%`],['orange',`${ls.redMax+1}–${ls.orangeMax}%`],['green',`${ls.orangeMax+1}–100%`]].map(([v,l])=>`<option value="${v}" ${UI.attBand===v?'selected':''}>${l}</option>`).join('')}</select><select data-ui="attFlag" aria-label="Attendance problems">${[['','Everybody'],['noshow','With no-shows'],['noreply','With no reply']].map(([v,l])=>`<option value="${v}" ${UI.attFlag===v?'selected':''}>${l}</option>`).join('')}</select>`:''}<label><input type="checkbox" data-ui="attMand" ${UI.attMand?'checked':''}> Mandatory only</label><select data-ui="attSort" aria-label="Sort attendance">${[['name','Name A–Z'],['rateDesc','Best attendance'],['rateAsc','Lowest attendance'],['attended','Most events'],['noshow','Most no-shows'],['noreply','Most unanswered'],['last','Last seen'],...(showPts?[['points','Points']]:[])].map(([v,l])=>`<option value="${v}" ${UI.attSort===v?'selected':''}>Sort: ${l}</option>`).join('')}</select></div>
 ${!ready?`<div class="empty" role="status">${attStatsError===attendanceStatsKey()?`Could not load attendance. <button class="btn sm" data-act="att-retry">Try again</button>`:'Loading recorded attendance…'}</div>`:rows.length?`<div class="tbl-wrap attendance-roster"><table><thead><tr><th>Player</th>${tab==='attendance'?'<th>Attendance</th><th class="num">Attended</th><th class="num">No-shows</th><th class="num">No reply</th><th>Last seen</th>':'<th class="num">Points</th><th>Attendance</th>'}<th><span class="sr-only">Details</span></th></tr></thead><tbody>${rows.map(r=>`<tr class="click" data-act="att-detail" data-key="${esc(r.owner)}"><td data-label="Player"><strong>${esc(r.chars.length===1?r.chars[0].name:r.name)}</strong><small>${esc(attendancePlayerMeta(r))}</small>${r.name!==(r.chars[0]?.name||'')?`<small class="attendance-owner">${esc(r.name)}</small>`:''}</td>${tab==='attendance'?`<td data-label="Attendance"><div class="attendance-rate ${r.band}"><strong>${r.pct===null?'—':r.pct+'%'}</strong><span class="attendance-rate-track"><i style="width:${r.pct??0}%"></i></span></div>${r.virtualActive?'<small class="attendance-baseline">Starting baseline included</small>':''}</td><td class="num" data-label="Attended">${r.total?`${r.n} / ${r.total}`:'—'}${r.list.filter(x=>x.status==='leave').length?`<small>${r.list.filter(x=>x.status==='leave').length} on leave</small>`:''}</td><td class="num attendance-noshow" data-label="No-shows">${bad(r.noshow)}</td><td class="num" data-label="No reply">${bad(r.noreply)}</td><td data-label="Last seen"><small>${r.last?fmtShort(r.last):'Not recorded'}</small></td>`:`<td class="num" data-label="Points">${r.bal}</td><td data-label="Attendance">${r.pct===null?'—':r.pct+'%'}</td>`}<td class="attendance-arrow"><button class="btn sm" data-act="att-detail" data-key="${esc(r.owner)}" aria-label="View attendance details for ${esc(r.name)}">›</button></td></tr>`).join('')}</tbody></table></div><div class="attendance-count-note">${rows.length} ${rows.length===1?'player':'players'} shown</div>`:'<div class="empty">Nobody matches these filters.</div>'}
 ${tab==='attendance'&&off?`<details class="panel fold attendance-officer" data-fold="attendance-officer" ${UI.fold?.['attendance-officer']?'open':''}><summary>Officer tools <small>Starting attendance</small></summary>${attendanceStartingPanel(active)}</details>`:''}
 ${tab==='points'?`${showPts && off ? `<div class="panel" style="margin-top:20px"><h3>Adjust points</h3>
    <form data-form="points" class="toolbar" style="margin:0">
      <select name="memberId" required aria-label="Character" style="min-width:180px">${active.map((m) => `<option value="${m.id}" ${focus && focus.id === m.id ? 'selected' : ''}>${esc(m.name)}</option>`).join('')}</select>
      <input name="delta" type="number" placeholder="+5 or -10" required style="width:110px" aria-label="Amount">
      <input name="reason" list="reasons" placeholder="Reason" style="flex:1;min-width:160px" aria-label="Reason">
      <datalist id="reasons">${S.cfg.pointReasons.map((r) => `<option value="${esc(r)}">`).join('')}</datalist>
      <button class="btn primary">Add entry</button></form></div>` : ''}
  ${showPts ? `<div class="panel" style="margin-top:16px"><div class="ev-title"><h3>${off ? 'Points ledger' : 'Your points'}</h3>
    ${off ? `<select data-ui="pointsFocus" aria-label="Ledger of" style="width:auto"><option value="">Everybody</option>${active.map((m) => `<option value="${m.id}" ${focus && focus.id === m.id ? 'selected' : ''}>${esc(m.name)}</option>`).join('')}</select>` : ''}</div>
    ${ledger.length ? `<div class="tbl-wrap" style="border:0"><table><tbody>${ledger.map((p) => { const m = byId(S.members, p.memberId);
      return `<tr><td class="muted small" style="white-space:nowrap">${fmtShort(p.at)}</td><td>${esc(m ? m.name : '?')}</td><td>${esc(p.reason)}</td><td class="num ${p.delta > 0 ? 'pos' : 'neg'}">${p.delta > 0 ? '+' : ''}${p.delta}</td>
        <td>${off && !p.eventId ? `<button class="btn sm" data-act="points-del" data-id="${p.id}" aria-label="Delete entry">×</button>` : ''}</td></tr>`; }).join('')}</tbody></table></div>` : '<div class="muted">No entries yet.</div>'}</div>` : ''}`:''}
 </section>`;
};
CHANGES['att-period']=el=>{
 if(el.value==='custom'){UI.attCustom=true;if(UI.attDays==='all')UI.attDays='14';render();document.querySelector('.attendance-period input')?.focus();return;}
 UI.attCustom=false;UI.attDays=el.value;render();
};
ACTIONS['att-view']=(el,d)=>{UI.attView=d.tab==='points'&&pointsOn()?'points':'attendance';render();};
ACTIONS['att-retry']=()=>{attStatsError=null;attStatsKey=null;render();};
// Corrections keep the existing four-result server workflow. Leave comes from approved leave records.
const ATT_EDIT_OPTIONS = [['attended','Present'],['noshow','No-show'],['declined','Not attending'],['noreply','No reply']];
const ATT_REVIEW_LABEL={attended:'Present',noshow:'No-show',declined:'Not attending',noreply:'No reply',leave:'On leave'};
function attendanceReviewHtml(r,pending={}) {
 const off=isOfficer(),dirty=Object.keys(pending).length;
 return `<section class="attendance-review" data-owner="${esc(r.owner)}"><header class="attendance-review-head"><div><h2>${esc(r.chars.length===1?r.chars[0].name:r.name)}</h2><p>${esc(attendancePlayerMeta(r))}</p></div><button type="button" class="btn attendance-review-close" data-act="dlg-close" aria-label="Close attendance details">×</button><div class="attendance-review-period">${esc(attendancePeriodLabel())}${UI.attMand?' · Mandatory events':''}</div></header>
 <div class="attendance-review-summary"><div><strong class="${r.band}">${r.pct===null?'—':r.pct+'%'}</strong><span>attendance</span></div><div><strong>${r.n} / ${r.total}</strong><span>eligible events</span></div><div><strong class="attention">${r.noshow}</strong><span>no-shows</span></div><div><strong>${r.noreply}</strong><span>no reply</span></div></div>
 <p class="attendance-review-note">Approved leave is excluded.${r.virtualActive?' A starting attendance baseline is included in the percentage.':''}</p>
 <div class="attendance-review-body">${r.list.length?`<table class="attendance-history"><thead><tr><th>Date</th><th>Event</th><th>Signup</th><th>Recorded result</th><th><span class="sr-only">Changes</span></th></tr></thead><tbody>${r.list.slice().sort((a,b)=>b.e.start.localeCompare(a.e.start)).map(x=>{
  const staged=pending[x.e.id],value=staged||x.status;
  return `<tr class="${staged?'is-edited':''}"><td data-label="Date">${fmtShort(x.e.start)}</td><td data-label="Event"><strong>${esc(x.e.title)}</strong>${x.e.mandatory?'<small>Mandatory event</small>':''}</td><td data-label="Signup"><span class="attendance-answer">${esc(x.answer)}</span></td><td data-label="Recorded result">${off&&x.status!=='leave'?`<select class="status-pick" data-act="attdetail-stage" data-ev="${x.e.id}" data-rst="${value}" data-orig="${x.status}" aria-label="Recorded result for ${esc(x.e.title)}">${ATT_EDIT_OPTIONS.map(([k,label])=>`<option value="${k}" ${value===k?'selected':''}>${label}</option>`).join('')}</select>`:`<span class="attendance-result" data-rst="${x.status}">${esc(ATT_REVIEW_LABEL[x.status]||x.status)}</span>${x.status==='leave'?'<small>From approved leave</small>':''}`}</td><td class="attendance-change"><span class="attendance-edited" ${staged?'':'hidden'}>Edited</span></td></tr>`;
 }).join('')}</tbody></table>`:'<div class="empty">No events with recorded attendance in this period.</div>'}</div>
 <footer class="attendance-review-footer"><span id="attdetail-dirty" role="status">${dirty?`${dirty} unsaved ${dirty===1?'change':'changes'}`:'No unsaved changes'}</span><div>${off?`<button class="btn" data-act="attdetail-discard" ${dirty?'':'disabled'}>Discard changes</button><button class="btn primary" id="attdetail-save" data-act="attdetail-save" data-owner="${esc(r.owner)}" ${dirty?'':'disabled'}>Save changes</button>`:'<button class="btn" data-act="dlg-close">Close</button>'}</div></footer></section>`;
}
function openAttendanceReview(owner,pending={}) {
 const r=attRows().find(x=>x.owner===owner);if(!r)return;
 openDialog(attendanceReviewHtml(r,pending),true);
}
ACTIONS['att-detail']=async(el,d)=>{
 try{
  const key=attendanceStatsKey();
  if(attStatsKey!==key){
   const stats=await api(attendanceStatsUrl());if(attendanceStatsKey()!==key)return;
   S.attStatsByOwner=Object.fromEntries(stats.map(r=>[r.owner,r]));attStatsKey=key;attStatsError=null;render();
  }
  openAttendanceReview(d.key);
 }catch(error){toast(error.message,true);}
};
function attendanceReviewChanges() { return [...document.querySelectorAll('#dlg select[data-act="attdetail-stage"]')].filter(s=>s.value!==s.dataset.orig); }
function paintAttendanceReviewChanges() {
 const rows=attendanceReviewChanges(),dirty=rows.length;
 document.querySelectorAll('#dlg select[data-act="attdetail-stage"]').forEach(s=>{
  s.dataset.rst=s.value;const changed=s.value!==s.dataset.orig;
  s.closest('tr')?.classList.toggle('is-edited',changed);
  const badge=s.closest('tr')?.querySelector('.attendance-edited');if(badge)badge.hidden=!changed;
 });
 const status=document.getElementById('attdetail-dirty');if(status)status.textContent=dirty?`${dirty} unsaved ${dirty===1?'change':'changes'}`:'No unsaved changes';
 const save=document.getElementById('attdetail-save');if(save)save.disabled=!dirty||!!UI.attDetailSaving;
 const discard=document.querySelector('#dlg [data-act="attdetail-discard"]');if(discard)discard.disabled=!dirty||!!UI.attDetailSaving;
}
CHANGES['attdetail-stage']=paintAttendanceReviewChanges;
ACTIONS['attdetail-discard']=()=>{
 if(UI.attDetailSaving)return;
 document.querySelectorAll('#dlg select[data-act="attdetail-stage"]').forEach(s=>s.value=s.dataset.orig);
 paintAttendanceReviewChanges();
};
function canCloseAttendanceReview() {
 if(!document.querySelector('#dlg .attendance-review'))return true;
 if(UI.attDetailSaving)return false;
 return !attendanceReviewChanges().length||confirm('Discard unsaved attendance changes?');
}
$('#dlg').addEventListener('cancel',event=>{if(!canCloseAttendanceReview())event.preventDefault();});
ACTIONS['attdetail-save']=async(el,d)=>{
 if(!isOfficer()||UI.attDetailSaving)return;
 const rows=attendanceReviewChanges();if(!rows.length)return;
 const owner=d.owner;
 UI.attDetailSaving=true;paintAttendanceReviewChanges();
 document.querySelectorAll('#dlg select[data-act="attdetail-stage"]').forEach(s=>s.disabled=true);
 let error=null;
 try{
  for(const select of rows){
   await api(`/api/events/${select.dataset.ev}/attendance-status`,'POST',{owner,status:select.value});
   select.dataset.orig=select.value;
  }
 }catch(e){error=e;}
 const pending=Object.fromEntries(attendanceReviewChanges().map(s=>[s.dataset.ev,s.value]));
 try{
  await refresh(true);
  const key=attendanceStatsKey();
  S.attStatsByOwner=Object.fromEntries((await api(attendanceStatsUrl())).map(r=>[r.owner,r]));
  attStatsKey=key;attStatsError=null;render();
 }catch(e){error=error||e;}
 UI.attDetailSaving=false;
 if(error){
  document.querySelectorAll('#dlg select[data-act="attdetail-stage"]').forEach(s=>s.disabled=false);
  paintAttendanceReviewChanges();
  toast(error.message,true);
  // Keep failed edits visible. Successful requests have their new original value and will not be repeated.
 }else{openAttendanceReview(owner,pending);toast('Attendance updated');}
};

/* ================= dashboard you can personalise ================= */
// Shown in the Announcement banner whenever no admin has posted anything.
const GUILD_MOTTO = 'Different by nature. Dangerous by choice. We are Insanity.';
// Picks one quote from the admin-typed list to show on the dashboard banner when "quotes mode" is on,
// changing once per guild-day (the same 4am-cutover gameDay() the Daily Schedule panel uses) rather than
// on every page load or every visitor seeing something different. Deterministic from the day string alone
// (a small string hash, same idea as a simple PRNG seed) so every browser lands on the same quote for the
// same guild-day with nothing to poll or store server-side - the list itself already reaches every signed-in
// member as part of S.settings, same as the rest of Admin's settings.
function quoteOfDay(list) {
  const day = gameDay(Date.now());
  let h = 0;
  for (let i = 0; i < day.length; i++) h = (h * 31 + day.charCodeAt(i)) | 0;
  return list[Math.abs(h) % list.length];
}
const DASH_PANELS = [
  { key: 'announcement', label: 'Announcement' }, { key: 'stats', label: 'Guild name and numbers' },
  { key: 'leadership', label: 'Leadership' }, { key: 'next', label: 'Daily schedule' },
  { key: 'loot', label: 'Qualified for loot' }, { key: 'attendance', label: 'Attendance Tracking' },
  { key: 'info', label: 'Info section (stays under Next event)', fixed: true },
];
function dashPrefs() {
  const p = isOfficer() ? (S.prefs || {}) : {}, keys                       // only the leadership arranges the dashboard; everybody else sees the standard layout
  = DASH_PANELS.filter((x) => !x.fixed).map((x) => x.key);
  const order = [...(p.dashboardOrder || []).filter((k) => keys.includes(k)), ...keys.filter((k) => !(p.dashboardOrder || []).includes(k))];
  return { order, hidden: new Set(p.dashboardHidden || []) };
}
function heroHtml() {
  const b = brand();
  return `<div class="guild-hero">${b.icon ? `<img class="hero-icon" src="${esc(b.icon)}" alt="">` : ''}<div><div class="hero-name">${esc(guildName())}</div>${guildTag() ? `<div class="hero-tag">${esc(guildTag())}</div>` : ''}</div></div>`;
}
// Only Tank/Healer/DPS have matching artwork - a guild that renamed or added roles in Admin still
// gets the plain colored tile for anything outside this set, rather than a missing/broken image.
const ROLE_ART = { Tank: 'stat-tank', Healer: 'stat-healer', DPS: 'stat-dps' };
function statsHtml() {
  const active = S.members.filter((m) => m.active), players = new Set(active.map((m) => m.owner)).size, cap = S.cfg.guildCap || 0;
  const tiles = S.cfg.roles.map((r) => { const n = active.filter((m) => m.role === r).length; return { r, n, pct: active.length ? Math.round(100 * n / active.length) : 0 }; });
  return `<div class="stats" style="margin:0">
    <div class="stat stat-art stat-members"><h3 class="sr-only">Members</h3><div class="stat-art-body"><div class="v">${active.length}${cap ? `<small> / ${cap}</small>` : ''}</div>${cap ? `<div class="bar"><i style="width:${Math.min(100, 100 * active.length / cap)}%"></i></div>` : ''}<div class="s">${players} ${players === 1 ? 'player' : 'players'}</div></div></div>
    ${tiles.map((t) => ROLE_ART[t.r]
      ? `<div class="stat stat-art ${ROLE_ART[t.r]}"><h3 class="sr-only">${esc(t.r)}</h3><div class="stat-art-body"><div class="v">${t.n}</div><div class="bar"><i style="width:${t.pct}%"></i></div><div class="s">${t.pct}% of the guild</div></div></div>`
      : `<div class="stat" style="--c:${roleColor(t.r)}"><div class="k">${esc(t.r)}</div><div class="v">${t.n}</div><div class="bar"><i style="width:${t.pct}%"></i></div><div class="s">${t.pct}% of the guild</div></div>`).join('')}</div>`;
}

// Reworked "Guild name and numbers" panel, officers only (see statsOrHeroHtml below) - a slim
// Member bar plus five role columns, each listing active members alphabetically instead of just
// a count. Which subclass falls into which column will eventually be a manual pick on Admin >
// Appearance; until that exists this is a sensible default built from the class each character's
// weapon pair already resolves to (classOf), falling back to their plain role for anything the
// weapon pairing doesn't resolve. Tanks and Healers map 1:1 - DPS splits into Caster / Melee /
// Ranged by weapon type, and every healer currently in the game is an Oracle or a Seeker, so the
// healer column is labelled for both.
const DASH_COLUMNS = [
  { key: 'tanks', label: 'Tanks', color: 'var(--role0)' },
  { key: 'caster', label: 'Caster', color: 'var(--role3)' },
  { key: 'melee', label: 'Melee', color: 'var(--role2)' },
  { key: 'ranged', label: 'Ranged', color: 'var(--role4)' },
  { key: 'oracleSeeker', label: 'Oracle and Seeker', color: 'var(--role1)' },
];
const CASTER_WEAPONS = new Set(['Staff', 'Wand & Tome', 'Orb']);
const RANGED_WEAPONS = new Set(['Longbow', 'Crossbow']);
function dashColumnFor(m) {
  if (m.role === 'Tank') return 'tanks';
  if (m.role === 'Healer') return 'oracleSeeker';
  if (CASTER_WEAPONS.has(m.primaryWeapon) || CASTER_WEAPONS.has(m.secondaryWeapon)) return 'caster';
  if (RANGED_WEAPONS.has(m.primaryWeapon) || RANGED_WEAPONS.has(m.secondaryWeapon)) return 'ranged';
  return 'melee';
}
// Groups a column's members by their weapon-pair "class" (classOf, e.g. "Crusader", "Warden" -
// see app.js), in the guild's admin-chosen order (settings.classOrder; falls back to config.json's
// own class order for anything not yet placed in that list), with names sorted alphabetically
// inside each group. A member whose weapon pair doesn't resolve to a named class (classOf returns
// '') is grouped under "Other", always last regardless of the chosen order.
function groupBySubclass(members) {
  const order = (S.settings.classOrder && S.settings.classOrder.length) ? S.settings.classOrder : (S.cfg.classes || []).map((c) => c.name);
  const groups = new Map();
  for (const m of members) {
    const k = classOf(m) || 'Other';
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(m);
  }
  for (const arr of groups.values()) arr.sort((a, b) => a.name.localeCompare(b.name));
  const keys = [...groups.keys()].sort((a, b) => {
    if (a === 'Other' || b === 'Other') return a === 'Other' ? 1 : -1;
    const ia = order.indexOf(a), ib = order.indexOf(b);
    if (ia === -1 && ib === -1) return a.localeCompare(b);
    if (ia === -1) return 1;
    if (ib === -1) return -1;
    return ia - ib;
  });
  return keys.map((k) => ({ name: k, members: groups.get(k) }));
}
function memberBarHtml() {
  const active = S.members.filter((m) => m.active), cap = S.cfg.guildCap || 0;
  const byColumn = DASH_COLUMNS.map((c) => ({ ...c, members: active.filter((m) => dashColumnFor(m) === c.key) }));
  return `<div class="member-bar">
    <div class="member-bar-head"><h3 class="sr-only">Member</h3>${isOfficer() ? '<button class="btn sm sc-gear" data-act="classorder-edit" aria-label="Edit class order">⚙</button>' : ''}
      <div class="member-bar-stats">
        <div class="member-bar-count">${active.length}${cap ? `<small> / ${cap}</small>` : ''}</div>
        ${cap ? `<div class="member-bar-bar"><i style="width:${Math.min(100, Math.round(100 * active.length / cap))}%"></i></div>` : ''}
      </div>
    </div>
    <div class="member-bar-cols">${byColumn.map((c) => `<div class="member-col member-col-${c.key}">
      <div class="member-col-list">
        <div class="member-col-count">${c.members.length} ${c.members.length === 1 ? 'member' : 'members'}</div>
        ${c.members.length ? groupBySubclass(c.members).map((g) => `<div class="member-col-group"><div class="member-col-sub">${esc(g.name)}</div><div class="member-col-names">${g.members.map((m) => `<div>${esc(m.name)}</div>`).join('')}</div></div>`).join('') : '<div class="muted small" style="text-align:center">None yet</div>'}
      </div>
    </div>`).join('')}</div>
    <div class="member-bar-note">Each column is grouped by class (admin-ordered), names sorted alphabetically within each.</div></div>`;
}
// Lets an officer choose which class (subclass) is listed first, second, and so on, within each
// dashboard class column - e.g. Crusader before Warden in the Tanks column, or the other way
// round. One single order applies across every column, since a class only ever shows up in the
// one column its role maps to anyway. Reuses the same checkbox-less up/down-button reorder pattern
// as "Customize your dashboard" (dash-item/dash-move), just against a different list and a
// guild-wide setting instead of a per-player preference - opened from the same kind of gear icon
// as "Your Leadership" and "Info", right on the panel it affects, rather than tucked away in Admin.
ACTIONS['classorder-edit'] = () => {
  const all = (S.cfg.classes || []).map((c) => c.name);
  const saved = (S.settings.classOrder || []).filter((n) => all.includes(n));
  const order = [...saved, ...all.filter((n) => !saved.includes(n))];
  openDialog(`<form data-form="classorder"><h2>Class order</h2>
    <div class="muted small" style="margin:-8px 0 12px">Inside each class column below, members are grouped by class (e.g. Crusader, Warden) in this order, alphabetically by name within each group.</div>
    <div id="class-order-list" class="scrollbox" style="max-height:50vh">${order.map((n) => `<div class="dash-item" data-k="${esc(n)}"><label>${esc(n)}</label><span class="seg"><button type="button" class="btn sm" data-act="classorder-move" data-dir="-1" aria-label="Move up">Up</button><button type="button" class="btn sm" data-act="classorder-move" data-dir="1" aria-label="Move down">Down</button></span></div>`).join('')}</div>
    <div class="dlg-actions"><button type="button" class="btn" data-act="dlg-close">Cancel</button><button class="btn primary">Save</button></div></form>`, true);
};
ACTIONS['classorder-move'] = (el, d) => {
  const item = el.closest('.dash-item'), dir = Number(d.dir);
  if (dir < 0 && item.previousElementSibling) item.parentNode.insertBefore(item, item.previousElementSibling);
  if (dir > 0 && item.nextElementSibling) item.parentNode.insertBefore(item.nextElementSibling, item);
};
FORMS.classorder = (f) => act(async () => { await api('/api/admin/options', 'PUT', { classOrder: [...f.querySelectorAll('.dash-item')].map((i) => i.dataset.k) }); closeDialog(); }, 'Class order saved');
// Officers get the new Member bar + columns under the guild hero (useful for management - it
// names names); everybody else keeps the original compact tile row, which is all a regular
// member needs to see.
function statsOrHeroHtml() { return `${heroHtml()}${isOfficer() ? memberBarHtml() : statsHtml()}`; }

// Small section under "Next event": categories with buttons; each button opens a popup with text the leadership wrote.
function infoPanel() {
  const cats = (S.infoBoard && S.infoBoard.categories) || [];
  const title = (S.infoBoard && S.infoBoard.title) || 'Info';
  return `<div class="panel info-card"><h3 class="sr-only">${esc(title)}</h3>${isOfficer() ? `<button class="btn sm sc-gear" data-act="info-edit" aria-label="Edit ${esc(title)}">⚙</button>` : ''}
    <div class="info-card-body">${cats.length ? cats.map((c, ci) => `<div class="info-cat"><div class="info-title">${esc(c.title)}</div><div class="info-btns">${c.buttons.map((b, bi) => `<button class="btn sm" data-act="info-open" data-c="${ci}" data-b="${bi}">${esc(b.label)}</button>`).join('')}</div></div>`).join('')
      : '<div class="muted small">Add categories and buttons with "Edit". Every button opens a popup with your own text.</div>'}</div></div>`;
}
// Each upcoming event gets its own little card inside the "Daily schedule" panel: title, a live
// countdown, your own sign-up state (or two Sign up / Sign off buttons when you haven't answered
// yet), and the attending count. Closed sign-ups (same signupClosesAt rule the day view uses) drop
// the buttons for anyone but an officer, same as elsewhere.
function scheduleItem(ev) {
  const going = Object.values(ev.rsvps).filter((s) => s === 'yes').length;
  const closed = Date.now() >= Date.parse(ev.signupClosesAt);
  const locked = closed && !isOfficer();
  const my = mine();
  const rsvpHtml = my.length ? my.map((m) => {
    const s = ev.rsvps[m.id] || 'none';
    const name = my.length > 1 ? `<span class="muted small">${esc(m.name)}: </span>` : '';
    if (s === 'yes') return `<div class="sched-status">${name}<span class="sched-yes">Signed up</span></div>`;
    if (s === 'no') return `<div class="sched-status">${name}<span class="sched-no">Signed off</span></div>`;
    if (locked) return `<div class="sched-status">${name}<span class="muted small">Sign-ups closed</span></div>`;
    return `<div class="sched-status">${name}<button class="btn sm sched-attend" data-act="rsvp" data-ev="${ev.id}" data-m="${m.id}" data-s="yes">Sign up</button><button class="btn sm sched-decline" data-act="rsvp" data-ev="${ev.id}" data-m="${m.id}" data-s="no">Sign off</button></div>`;
  }).join('') : '';
  return `<div class="sched-item">
    <a class="sched-title" href="#/events/${ev.id}">${esc(ev.title)}</a>
    <div class="sched-countdown">${until(ev.start)}</div>
    ${rsvpHtml}
    <div class="sched-going"><b>${going}</b> going${ev.maxSignups ? ` of ${ev.maxSignups}` : ''}</div>
  </div>`;
}
function schedulePanel(events) {
  return `<div class="panel sched-card"><h3 class="sr-only">Daily schedule</h3>
    <div class="sched-card-body"><div class="sched-list">${events.length ? events.map(scheduleItem).join('') : '<div class="muted">Nothing scheduled.</div>'}</div></div></div>`;
}
ACTIONS['info-open'] = (el, d) => {
  const b = S.infoBoard.categories[d.c].buttons[d.b];
  openDialog(`<h2>${esc(b.label)}</h2><div class="info-text">${linkify(b.text) || '<span class="muted">(no text yet)</span>'}</div><div class="dlg-actions"><button class="btn primary" data-act="dlg-close">Close</button></div>`);
};
const ieBtn = (b) => `<div class="ie-btn"><div class="ie-row"><input class="ie-label" maxlength="40" value="${esc(b.label || '')}" placeholder="Button label" aria-label="Button label"><button type="button" class="x" data-act="info-del-btn" aria-label="Remove button">×</button></div>
  <textarea class="ie-text" maxlength="3000" placeholder="Text shown in the popup" aria-label="Popup text">${esc(b.text || '')}</textarea></div>`;
const ieCat = (c) => `<div class="ie-cat"><div class="ie-row"><input class="ie-title" maxlength="40" value="${esc(c.title || '')}" placeholder="Category name" aria-label="Category name"><button type="button" class="x" data-act="info-del-cat" aria-label="Remove category">×</button></div>
  <div class="ie-btns">${(c.buttons || []).map(ieBtn).join('')}</div><button type="button" class="btn sm" data-act="info-add-btn">+ Add button</button></div>`;
ACTIONS['info-edit'] = () => openDialog(`<form data-form="infoboard"><h2>Info section</h2>
  <div class="field"><label for="ie-name">Name of this section</label><input id="ie-name" name="title" value="${esc((S.infoBoard && S.infoBoard.title) || 'Info')}" maxlength="40" placeholder="Info" required></div>
  <div class="muted small" style="margin:-8px 0 12px">A category groups buttons. Every button opens a popup with its text. Web addresses starting with https:// become clickable.</div>
  <div id="ie-cats">${S.infoBoard.categories.map(ieCat).join('')}</div><button type="button" class="btn sm" data-act="info-add-cat">+ Add category</button>
  <div class="dlg-actions"><button type="button" class="btn" data-act="dlg-close">Cancel</button><button class="btn primary">Save</button></div></form>`, true);
ACTIONS['info-add-cat'] = () => $('#ie-cats').insertAdjacentHTML('beforeend', ieCat({ buttons: [{}] }));
ACTIONS['info-add-btn'] = (el) => el.closest('.ie-cat').querySelector('.ie-btns').insertAdjacentHTML('beforeend', ieBtn({}));
ACTIONS['info-del-cat'] = (el) => el.closest('.ie-cat').remove();
ACTIONS['info-del-btn'] = (el) => el.closest('.ie-btn').remove();
FORMS.infoboard = (f) => {
  const categories = [...f.querySelectorAll('.ie-cat')].map((c) => ({ title: c.querySelector('.ie-title').value.trim(), buttons: [...c.querySelectorAll('.ie-btn')].map((b) => ({ label: b.querySelector('.ie-label').value.trim(), text: b.querySelector('.ie-text').value })) }));
  act(async () => { await api('/api/info-board', 'PUT', { title: f.elements.title.value.trim() || 'Info', categories }); closeDialog(); }, 'Saved');
};

// Compact Shotcaller summary for the dashboard's side column - officers only, shown even when
// Shotcaller isn't configured yet (mirrors viewShotcaller()'s own not-set-up message) so officers
// always know where to find it. A live session can change within seconds from somewhere else entirely (an
// officer on the full Shotcaller page changing the dedicated caller, a /shotcaller command run directly in
// Discord, people simply joining or leaving voice) - a card showing "Shotcaller in charge" and a connected
// count has to track that, not just reflect whatever was true the moment it first loaded. So this polls every
// 5s while the officer is actually sitting on the Dashboard, same lifecycle (and the same request-coalescing
// cachedSession() on the server, see server-shotcaller.js) the full Shotcaller page's own 5s poll already
// uses - the two together cost the bot no more than either one polling alone, since a second reader within the
// cache window gets the same in-flight answer instead of asking again. Stops the instant the officer leaves
// the Dashboard, so nothing polls in the background for a tab nobody is looking at.
UI.dashShotcaller = null;
let dashScTimer = null, dashScActive = false;
async function loadDashShotcaller() {
  try { UI.dashShotcaller = await api('/api/shotcaller/status'); UI.dashShotcallerError=''; } catch(e) { UI.dashShotcallerError=e.message; }
  if (route().page === 'dashboard' && !$('#dlg').open) {
    const panel = document.getElementById('dashboard-shotcaller');
    if (panel) panel.innerHTML = shotcallerDashPanel();
  }
}
AFTER_RENDER.push((page) => {
  if (page !== 'dashboard' || !isOfficer() || !S.cfg.shotcallerOn) { clearInterval(dashScTimer); dashScTimer = null; dashScActive = false; return; }
  if (dashScActive) return;
  dashScActive = true;
  loadDashShotcaller();
  dashScTimer = setInterval(loadDashShotcaller, 5000);
});
// Left+top "lightbar" border - red while inactive, orange while a session is starting, green once
// live - so an officer can read the state at a glance without opening the panel. scStarting is the
// same flag the full Shotcaller page sets the instant its Start form submits (shotcaller.js); reusing
// it here means this card lights up orange immediately for a start kicked off from this page or there.
// The gear in the corner is separate from this panel's own state - it just edits the per-officer
// quickstart defaults (S.prefs.quickShotcaller) that the Start button below uses, so it's shown
// whenever Shotcaller is configured at all, regardless of whether a session is currently running.
const scGearBtn = () => `<button class="btn sm sc-gear" data-act="sc-dash-settings" aria-label="Shared Shotcaller session setup">⚙</button>`;
// The artwork (with "SHOTCALLER" already lettered into it) is the full card background now, behind
// everything - status text, the Start/Stop button, the data panels - not just a strip up top. A
// visually-hidden heading is kept so the card still announces itself to screen readers.
const scBanner = () => `<h3 class="sr-only">Shotcaller</h3>`;
function shotcallerDashPanel() {
  if (!isOfficer()) return '';
  if (!S.cfg.shotcallerOn) {
    return `<div class="panel"><h3>Shotcaller</h3><div class="muted small">Not set up on this server yet. Set <code>SHOTCALLER_URL</code> and <code>SHOTCALLER_API_KEY</code> to turn this on.</div></div>`;
  }
  const d = UI.dashShotcaller;
  if(UI.dashShotcallerError)return `<div class="panel"><h3>Shotcaller</h3><p role="status">Status unavailable: ${esc(UI.dashShotcallerError)}</p><a href="#/shotcaller">Open Shotcaller</a></div>`;
  if (!d) return `<div class="panel"><h3>Shotcaller</h3><div class="muted small">Loading…</div></div>`;
  if(['stopping','stop-failed'].includes(d.sessionState))return `<div class="panel"><h3>Shotcaller</h3><p>${d.sessionState==='stopping'?'Stopping session…':'Session cleanup needs attention'}</p><a href="#/shotcaller">Open Shotcaller</a></div>`;
  const starting = (typeof scStarting !== 'undefined' && scStarting) || d.sessionState==='starting';
  const state = starting ? 'starting' : d.active ? 'active' : 'inactive';
  const label = { inactive: 'Inactive', starting: 'Starting…', active: scConnectionIssue(d)?'Connection issue':d.paused?'Paused':'Active' }[state];
  if (starting) {
    // Same button, now an icon instead of the word "Start" - same circle-ish slot, orange like the
    // lightbar instead of green. The CSS keyframe on .sc-starting-btn plays once on mount (green pill
    // -> orange circle) to read as the Start button morphing into this, since a full re-render swaps
    // the actual DOM node rather than animating it in place.
    return `<div class="panel sc-card sc-${state}">${scBanner()}${scGearBtn()}<div class="sc-card-body">
      <div class="muted small">${label}</div>
      <button class="btn sc-start-btn sc-starting-btn" disabled aria-label="Starting session"><span class="sc-spinner"></span></button></div></div>`;
  }
  if (!d.active) {
    // The fast path: one click here starts a session straight away using this officer's own
    // quickstart defaults (gear icon above) instead of opening the full Start dialog - "nothing much
    // to set up" because the setup already happened, once, in that dialog. The full Shotcaller page's
    // own Start dialog (and the guild-wide Admin > Shotcaller defaults it uses) are untouched by this.
    return `<div class="panel sc-card sc-${state}">${scBanner()}${scGearBtn()}<div class="sc-card-body">
      <div class="muted small">${label} · No session running.</div>
      <button class="btn sc-start-btn" data-act="sc-dash-start" ${scStartLoading?'disabled':''}>▶ ${scStartLoading?'Loading setup…':'Start'}</button>
      <div class="muted small" style="margin-top:10px"><a href="#/shotcaller">Open Shotcaller</a></div></div></div>`;
  }
  const connected = (d.parties || []).reduce((n, p) => n + (p.connected || 0), 0);
  const dedicated = (d.dedicated || []).map((id) => scName(id)).join(', ');
  // Stage 3: the icon morphs again (sc-stop-btn's keyframe), orange circle -> red "Stop" pill, same
  // trick as stage 1->2. Three small data panels then cascade in underneath - each one's label fades
  // in on its own (slow opacity-only animation) while its value box pops up a beat later, staggered
  // per panel via the --d custom property so they arrive left-to-right rather than all at once.
  const dataItem = (i, label, value) => `<div class="sc-data-item" style="--d:${i * .15}s">
    <div class="sc-data-label">${esc(label)}</div>
    <div class="sc-data-box">${value}</div></div>`;
  return `<div class="panel sc-card sc-${state}">${scBanner()}${scGearBtn()}<div class="sc-card-body">
    <div class="muted small">${label}${d.muted ? ' · 🔇 Muted' : ''}</div>
    <button class="btn sc-stop-btn" data-act="sc-dash-stop">■ Stop</button>
    <div class="muted small" style="margin-top:10px"><a href="#/shotcaller">Open Shotcaller</a></div>
    <div class="sc-data-grid">
      ${dataItem(0, 'Shotcaller in charge', esc(dedicated || '—'))}
      ${dataItem(1, 'Voice channels', (d.parties || []).length)}
      ${dataItem(2, 'Players connected', connected)}
    </div></div></div>`;
}
ACTIONS['sc-dash-stop'] = () => {
  if (!confirm('Stop this Shotcaller session? The relay bots and dedicated caller will disconnect from voice. Party channels stay up until everyone leaves them.')) return;
  act(async () => { await api('/api/shotcaller/stop', 'POST',{sessionId:UI.dashShotcaller?.sessionId}); await loadDashShotcaller(); }, 'Shotcaller session stopped');
};
// Both entry points use the shared form and per-officer persisted session setup.
ACTIONS['sc-dash-start'] = button => scStartDialog(button);
ACTIONS['sc-dash-settings'] = button => scStartDialog(button,true);

/* ================= Attendance Tracking (dashboard panel, officer only) =================
   A direct, one-event-at-a-time front end for the voice-attendance engine that already runs continuously in
   the background (server-shotcaller.js's pollVoiceAttendance, started the moment Shotcaller runs for an
   event) - pick which event to watch, flip it between automatic and manual tracking (the very same toggle as
   "Voice channel tracking and Reminders" on that event's own page - this is the same field, just reachable
   from here too), start the watch, and see live numbers while it runs, all without first having to find the
   right event. Nothing here invents a second attendance system: every sighting is already permanent (saved to
   ev.attended) the instant it's confirmed - "Save track" and its 15-minute auto-save are a bookkeeping
   close-out once the watch itself has ended, never where the data lives, so a refresh mid-track never loses
   anything. */
let AT = { eventId: null, live: null, animSeen: {} };
let atTimer = null, atTimerFor = null;
// "Happening now" has no real end time in this app's event model (events are a single start instant, no
// duration field) - a reasonable stand-in is "started within the last 3 hours and hasn't been superseded by a
// later pick", long enough to cover a typical raid/siege without still calling something from yesterday
// "ongoing".
const ATT_ONGOING_MS = 3 * 3600000;
function attGroups() {
  const now = Date.now();
  const sorted = [...S.events].sort((a, b) => new Date(a.start) - new Date(b.start));
  const ongoing = sorted.filter((e) => { const t = new Date(e.start).getTime(); return t <= now && now - t < ATT_ONGOING_MS; });
  const upcoming = sorted.filter((e) => new Date(e.start).getTime() > now);
  const past = sorted.filter((e) => new Date(e.start).getTime() <= now && !ongoing.includes(e)).reverse();
  return { ongoing, upcoming, past };
}
// Default pick, only when nothing has been chosen yet (or the chosen event disappeared) - an officer's own
// pick always sticks across re-renders instead of snapping back every time S.events refreshes.
function attDefaultEvent() {
  if (AT.eventId && S.events.some((e) => e.id === AT.eventId)) return;
  const { ongoing, upcoming, past } = attGroups();
  const pick = ongoing[0] || upcoming[0] || past[0];
  AT.eventId = pick ? pick.id : null;
}
function attStopPoll() { if (atTimer) { clearInterval(atTimer); atTimer = null; atTimerFor = null; } }
let attPollFlight=false;
async function attPollOnce(){
 if(!AT.eventId || document.hidden || attPollFlight)return;
 const id=AT.eventId,epoch=refreshEpoch;attPollFlight=true;
 try{
  const [live,event]=await Promise.all([api(`/api/events/${id}/voice-track/live`),api(`/api/events/${id}/tracking-state`)]);
  if(AT.eventId!==id || route().page!=='dashboard' || refreshFlight || epoch!==refreshEpoch)return;
  AT.live=live;const old=byId(S.events,id),finished=old?.voiceTracking?.active && !event.voiceTracking?.active;
  if(old)Object.assign(old,event);
  const a=document.activeElement;
  if(!$('#dlg').open && !(a && $('#main').contains(a) && /INPUT|SELECT|TEXTAREA/.test(a.tagName))){const panel=document.querySelector('.att-wrap');if(panel)panel.outerHTML=attendanceTrackPanel();}
  if(finished){attStopPoll();await refresh();}
 }catch{}finally{attPollFlight=false;}
}
// Polls every 5s while this event's track is either running or finished-but-not-yet-saved (the two states
// that actually change on their own without an officer doing anything) - stops the moment neither is true, or
// the officer leaves the page, same lifecycle AFTER_RENDER already uses for Shotcaller's own 5s poll.
AFTER_RENDER.push((page) => {
  if (page !== 'dashboard' || !isOfficer()) { attStopPoll(); return; }
  attDefaultEvent();
  const ev = AT.eventId ? byId(S.events, AT.eventId) : null;
  const vt = ev && ev.voiceTracking;
  const shouldPoll = !!(vt && (vt.active || (vt.startedAt && !vt.finishedAt)));
  if (!shouldPoll) { attStopPoll(); AT.live = null; return; }
  if (atTimerFor === AT.eventId && atTimer) return;
  attStopPoll();
  atTimerFor = AT.eventId;
  attPollOnce();
  atTimer = setInterval(attPollOnce, 5000);
});
function attendanceTrackPanel() {
  if (!isOfficer()) return '';
  attDefaultEvent();
  const mode = S.settings.attendanceMode === 'voice' ? 'voice' : 'pin';           // the guild default - only shown as a label here
  const ev = AT.eventId ? byId(S.events, AT.eventId) : null;
  // Which controls to actually show follows the SELECTED event's own effective mode (its own override, if it
  // has one, else the guild default above) - not just the guild default - so an event that overrides the
  // guild's usual mode shows the right set of controls instead of a mismatched one.
  const evMode = ev ? (ev.effectiveAttendanceMode === 'voice' ? 'voice' : 'pin') : mode;
  const { ongoing, upcoming, past } = attGroups();
  // A leading check mark on an option makes it obvious, scanning the whole list, which events already have a
  // saved attendance record (rolled(e), the same test the roster page and Attendance stats already use) without
  // having to pick each one just to find out.
  const group = (label, list) => (list.length ? `<optgroup label="${esc(label)}">${list.map((e) => `<option value="${e.id}" ${AT.eventId === e.id ? 'selected' : ''}>${rolled(e) ? '✓ ' : ''}${esc(e.title)} - ${fmtShort(e.start)}</option>`).join('')}</optgroup>` : '');
  const evTracked = ev && rolled(ev);
  return `<div class="att-wrap">
    <div class="panel att-card">
      <h3 class="sr-only">Attendance Tracking</h3>
      <div class="att-card-body">
        <div class="att-sect">
          <div class="att-mode-row">
            <div><div class="muted small">Tracking method (guild default)</div><div class="att-mode-label">${mode === 'voice' ? 'Voice Attendance Track' : 'PIN Attendance Track'}</div></div>
          </div>
          <div class="muted small" style="margin-top:4px">Changed in Admin, under "Events: sign-ups, attendance and reminders" - this panel just follows whatever's set there.</div>
        </div>
        <div class="att-sect">
          <div class="field" style="margin:0"><label for="att-event-select">Event to track</label>
            <select id="att-event-select" data-act="att-event-pick" aria-label="Event to track">${S.events.length ? `${group('Happening now', ongoing)}${group('Upcoming', upcoming)}${group('Past', past)}` : '<option>No events yet</option>'}</select>
          </div>
          ${ev ? `<div style="margin-top:8px"><span class="st-pill ${evTracked ? 'st-approved' : 'st-open'}">${evTracked ? '✓ Attendance already tracked for this event' : 'Not yet tracked for this event'}</span></div>` : ''}
        </div>
        ${!ev ? '<div class="att-sect muted small">No events to track yet - create one on the Events page.</div>' : evMode === 'voice' ? attVoiceControls(ev) : attPinControls(ev)}
      </div>
    </div>
  </div>`;
}
const attendanceChannelDrafts = new Map();
document.addEventListener('change', e => {
 const form = e.target.closest?.('form[data-form="att-extra"]');
 if (form && e.target.name === 'vtxc') attendanceChannelDrafts.set(String(form.dataset.id), [...form.querySelectorAll('input[name=vtxc]:checked')].map(i => i.value));
});
function attVoiceControls(ev) {
  const { vt, running, finished, checksDone, checksTotal } = voiceTrackStatus(ev);
  const auto = ev.voiceTrackAuto !== false;
  const live = AT.live || { trackedCount: 0, deafenedCount: 0, noShowCount: 0 };
  // The dashboard's 5s attendance poll (attPollOnce) re-renders the whole page while a track is running,
  // which tears this button and data grid down and rebuilds them from scratch every single time - without
  // this, the one-time "just switched to this state" entrance animation below (the button's green-to-orange
  // morph, the data boxes popping in) would replay in full on every one of those re-renders. Play the
  // animation only the first time this event is seen in a given state (running / not); a later re-render of
  // the exact same state settles straight into its end look, no animation.
  const state = running ? 'running' : null;
  const firstSeen = AT.animSeen[ev.id] !== state;
  AT.animSeen[ev.id] = state;
  const settled = firstSeen ? '' : ' settled';
  const dataItem = (i, label, value) => `<div class="sc-data-item${settled}" style="--d:${i * .15}s">
    <div class="sc-data-label">${esc(label)}</div>
    <div class="sc-data-box">${value}</div></div>`;
  return `<div class="att-sect">
      <label style="display:flex;gap:8px;align-items:center;color:var(--text)">
        <input type="checkbox" data-act="att-auto-toggle" data-id="${ev.id}" ${auto ? 'checked' : ''}> Automatic tracking
      </label>
      <div class="muted small" style="margin:4px 0 0">${auto
        ? 'Automatic attendance tracking starts at the configured time when an active Shotcaller session and the required voice channels are available. The Shotcaller session does not need to be linked to this event.'
        : 'Off - start tracking by hand below, and add any extra channels to watch first if you need to.'}</div>
      <div class="att-reveal ${auto ? '' : 'att-reveal-open'}">
        <div class="field" style="margin-top:12px"><label>Extra channels tracked for this event</label>
          <form data-form="att-extra" data-id="${ev.id}">
            ${typeof voiceExtraChannelsField === 'function' ? voiceExtraChannelsField(attendanceChannelDrafts.get(String(ev.id)) || ev.voiceTrackExtraChannelIds || []) : ''}
            <button class="btn sm" style="margin-top:8px">Save channels</button>
          </form>
        </div>
      </div>
    </div>
    ${voiceAutomaticStatus(ev)}
    ${running && vt && vt.presenceUnsupported ? `<div class="att-sect att-warn">⚠ This Shotcaller bot build only reports how many people are in each channel, not who - nobody can be credited for attendance until the bot reports per-user voice presence. Party management (start/stop/mute/dedicated) still works fine either way.</div>` : ''}
    ${vt?.incomplete?'<div class="att-sect att-warn">Tracking incomplete. Review attendance or run Track again; missing players are not finalized as no-shows.</div>':''}
    ${vt?.lastError && running?`<div class="att-sect att-warn">${esc(vt.lastError)}</div>`:''}
    <div class="att-sect att-action">
      ${running
        ? `<button class="btn att-running-btn${settled}" disabled><span class="sc-spinner"></span> Running - check ${checksDone + 1} of ${checksTotal}</button>
           <button class="btn sm" data-act="voicetrack-finish" data-id="${ev.id}" style="margin-left:6px">Finish tracking now</button>`
        : `<button class="btn sc-start-btn" data-act="att-start" data-id="${ev.id}">▶ Start tracking</button>
             ${finished && !vt?.incomplete ? '<div class="muted small att-save-hint">✓ Finished tracking. Open the next event above and repeat the cycle whenever you\'re ready - no need to restart the bot.</div>' : ''}`}
    </div>
    ${running ? `<div class="att-sect"><div class="sc-data-grid">
        ${dataItem(0, 'Players tracked', live.trackedCount)}
        ${dataItem(1, 'Deafened', live.deafenedCount ?? 'Unknown')}
        ${dataItem(2, 'Not yet seen', live.noShowCount)}
      </div></div>` : ''}`;
}
// PIN mode's counterpart to attVoiceControls above - used to be a dead end here ("the PIN lives on the
// event's own page"), now it actually shows and drives the PIN for whichever event is picked above, through
// the same pinControlsBlock(ev) the event's own page uses (app.js), so the two surfaces never drift apart.
function attPinControls(ev) {
  return `<div class="att-sect">${pinControlsBlock(ev)}</div>`;
}
CHANGES['att-event-pick'] = (el) => { AT.eventId = Number(el.value); AT.live = null; render(); };
CHANGES['att-auto-toggle'] = (el) => {
  const evn = byId(S.events, Number(el.dataset.id));
  if (!evn) return;
  act(() => patchEvent(evn, { voiceTrackAuto: el.checked }), el.checked ? 'Automatic tracking is on' : 'Automatic tracking is off');
};
FORMS['att-extra'] = (f, fd, id) => {
  const evn = byId(S.events, Number(id));
  if (!evn) return;
  const ids = [...f.querySelectorAll('input[name=vtxc]:checked')].map((i) => i.value);
  act(async () => { await patchEvent(evn, { voiceTrackExtraChannelIds: ids }); attendanceChannelDrafts.delete(String(id)); }, 'Channels saved');
};
ACTIONS['att-start'] = (el, d) => act(() => api(`/api/events/${d.id}/voice-track/start`, 'POST', {}), 'Tracking started');

VIEWS.dashboard = () => {
  const { order, hidden } = dashPrefs(), off = isOfficer();
  const active = S.members.filter((m) => m.active);
  const leaders = active.filter((m) => LEAD().includes(m.rank)).sort((a, b) => rankIdx(a.rank) - rankIdx(b.rank) || a.name.localeCompare(b.name));
  // Daily Schedule only ever shows today's events, "today" meaning the guild's own 4am-cutover game day
  // (gameDay, app.js) rather than each viewer's local midnight - otherwise a guild spread across time zones
  // would each see a different cutoff, and everyone with events days out would see them creep onto the panel.
  const upcoming = S.events.filter((e) => gameDay(new Date(e.start).getTime()) === gameDay(Date.now())).sort((a, b) => new Date(a.start) - new Date(b.start));
  const ann = brand().announcement;
  const quotes = S.settings.quotes || {};
  const announceText = (quotes.enabled && quotes.list && quotes.list.length) ? quoteOfDay(quotes.list) : (ann || GUILD_MOTTO);
  const showLeadership = !hidden.has('leadership') && (off || !hiddenFromMembers('leadership'));
  const showNext = !hidden.has('next');
  const showInfo = !hidden.has('info') && (off || ((S.infoBoard.categories || []).length > 0));
  const showShotcaller = off;
  // A member (not an officer) gets Guild info stacked under Your Leadership instead of over in the
  // side column - only when Leadership is actually showing here to stack it under.
  const infoInLeadership = showInfo && !off && showLeadership;
  const sideHasInfo = showInfo && !infoInLeadership;
  const side = showNext || sideHasInfo || showShotcaller;
  const panels = {
    announcement: hidden.has('announcement') ? '' : `<div class="full"><div class="announce2"><img class="announce2-art" src="/img/announce-banner.png" alt="Announcement"><div class="announce2-box"><div class="announce2-text" data-announce-text>${esc(announceText)}</div></div></div></div>`,
    stats: hidden.has('stats') ? '' : `<div class="full">${statsOrHeroHtml()}</div>`,
    loot: hidden.has('loot') || (!off && hiddenFromMembers('lootpanel')) ? '' : `<div class="full">${lootPanel()}</div>`,
    attendance: off && !hidden.has('attendance') ? `<div class="full">${attendanceTrackPanel()}</div>` : '',
    leadership: showLeadership ? leadershipPanel(leaders, side, infoInLeadership) : '',
    next: side ? `<div class="side ${showLeadership ? '' : 'full'}">${showShotcaller ? '<div id="dashboard-shotcaller">' + shotcallerDashPanel() + '</div>' : ''}${showNext ? schedulePanel(upcoming) : ''}${sideHasInfo ? infoPanel() : ''}</div>` : '',
  };
  return `
  <div class="page-head"><div><h1>Dashboard</h1><div class="muted">Welcome, ${esc(S.user.name)}.</div></div>${off ? '<button class="btn" data-act="dash-customize">Customize</button>' : ''}</div>
  <div class="dash-panels">${myStatusBanner()}${order.map((k, i) => (panels[k] ? panels[k].replace('class="', `style="order:${i}" class="`) : '')).join('')}</div>`;
};
// The banner's text box has a fixed height (a % of the banner), so a long announcement
// needs a smaller font to still fit without spilling out. clamp(...cqw) in style.css
// already scales the font with the banner's own width; this only steps it down further
// when the actual text is tall enough to overflow the box, then restores the CSS size
// for anything that already fits. Runs after every dashboard render and on resize.
function fitAnnounceText() {
  const el = $('[data-announce-text]');
  if (!el) return;
  el.style.fontSize = '';
  const box = el.parentElement;
  const max = parseFloat(getComputedStyle(el).fontSize);
  let size = max;
  while (el.scrollHeight > box.clientHeight && size > 9) {
    size -= 0.5;
    el.style.fontSize = size + 'px';
  }
}
AFTER_RENDER.push((page) => { if (page === 'dashboard') fitAnnounceText(); });
window.addEventListener('resize', () => { if (route().page === 'dashboard') fitAnnounceText(); });
// Two separate panels, stacked in one column: "Tasks" (leadership only - their open/done duties)
// and "Your Leadership" (everyone - who holds which rank, plus a one-line blurb per leader that
// only an officer can set, via the gear icon, rather than the inline per-card input this used to be).
// showInfoHere: a member (not an officer) gets "Guild info" stacked right below "Your Leadership"
// in this same column, rather than over in the side column with Shotcaller/Daily schedule - an
// officer's layout is unchanged (Guild info stays in the side column, since this column is already
// busy with Tasks). Only passed as true when the caller has decided Guild info belongs here.
function leadershipPanel(leaders, side, showInfoHere) {
  const off = isOfficer();
  const overview = leaders.length
    ? leaders.map((m) => `<div class="ov-row"><b>${esc(m.name)}</b>: ${esc(m.rank)}. <span class="muted">Jobs:</span> ${m.jobs ? esc(m.jobs) : '<span class="muted">-</span>'}</div>`).join('')
    : `<div class="muted">Nobody holds a leadership rank yet.${off ? ` Give a character the rank ${LEAD().map((r) => `"${esc(r)}"`).join(' or ')} on the Member page.` : ''}</div>`;
  return `<div class="${side ? '' : 'full'}">
    ${off ? `<div class="panel tasks-card"><h3 class="sr-only">Tasks</h3><div class="tasks-card-body">${leaders.length ? leaders.map(leaderCard).join('') : '<div class="muted small">No leaders yet.</div>'}</div></div>` : ''}
    <div class="panel lead-card"><h3 class="sr-only">Your Leadership</h3>${off ? '<button class="btn sm sc-gear" data-act="leadership-text-edit" aria-label="Edit leadership text">⚙</button>' : ''}<div class="lead-card-body">${overview}</div></div>
    ${showInfoHere ? infoPanel() : ''}
  </div>`;
}
ACTIONS['leadership-text-edit'] = () => {
  const leaders = S.members.filter((m) => m.active && LEAD().includes(m.rank)).sort((a, b) => rankIdx(a.rank) - rankIdx(b.rank) || a.name.localeCompare(b.name));
  openDialog(`<form data-form="leadershipJobs"><h2>Your Leadership text</h2>
    <div class="muted small" style="margin:-8px 0 12px">Shown next to each leader's name under "Your Leadership". Visible to everyone.</div>
    ${leaders.length ? leaders.map((m) => `<div class="field"><label>${esc(m.name)} <span class="muted small">(${esc(m.rank)})</span></label><input name="jobs-${m.id}" value="${esc(m.jobs || '')}" maxlength="120" placeholder="For example: Managing the Wargames"></div>`).join('') : '<div class="muted small">No leaders yet.</div>'}
    <div class="dlg-actions"><button type="button" class="btn" data-act="dlg-close">Cancel</button><button class="btn primary">Save</button></div></form>`, true);
};
FORMS.leadershipJobs = (f) => act(async () => {
  const leaders = S.members.filter((m) => m.active && LEAD().includes(m.rank));
  await Promise.all(leaders.map((m) => {
    const el = f.elements[`jobs-${m.id}`];
    return el ? api(`/api/members/${m.id}/jobs`, 'PUT', { jobs: el.value }) : null;
  }));
  closeDialog();
}, 'Saved');

// A player's own warnings, disqualification and leave, always on top of their dashboard while they exist.
function myStatusBanner() {
  if (isOfficer()) return '';
  const warns = activeWarn(S.user.key), disq = isDisqualified(S.user.key), c = S.settings.compliance || {};
  const away = (S.leaves || []).find((l) => l.ownerKey === S.user.key && l.status === 'approved' && l.from <= guildDate(Date.now()) && guildDate(Date.now()) <= l.to);
  if (!warns.length && !away) return '';
  return `<div class="warn-banner full" style="order:-1" role="note">
    ${warns.length ? `<b>You have ${warns.length} active ${warns.length === 1 ? 'warning' : 'warnings'}</b>${disq ? ` <span class="qtag warn">Disqualified from loot</span>` : c.disqualifyAt > 0 ? ` <span class="muted small">(at ${c.disqualifyAt} you are disqualified from loot)</span>` : ''}
      <ul>${warns.map((w) => `<li>${esc(w.reason)} <span class="muted small">· ${fmtLootDate(w.at.slice(0, 10))}${w.expiresAt ? ` · goes away ${fmtLootDate(w.expiresAt.slice(0, 10))}` : ''}</span></li>`).join('')}</ul><a href="#/warnings">All warnings</a>` : ''}
    ${away ? `<div>${warns.length ? '<br>' : ''}<b>You are on leave of absence</b> until ${fmtLootDate(away.to)}. Events in that time do not count against you.</div>` : ''}</div>`;
}

ACTIONS['dash-customize'] = () => {
  const { order, hidden } = dashPrefs();
  const item = (k, fixed) => `<div class="dash-item" data-k="${k}" ${fixed ? 'data-fixed="1"' : ''}><label><input type="checkbox" name="show" value="${k}" ${hidden.has(k) ? '' : 'checked'}> ${esc(DASH_PANELS.find((x) => x.key === k).label)}</label>
    ${fixed ? '' : '<span class="seg"><button type="button" class="btn sm" data-act="dash-move" data-dir="-1" aria-label="Move up">Up</button><button type="button" class="btn sm" data-act="dash-move" data-dir="1" aria-label="Move down">Down</button></span>'}</div>`;
  openDialog(`<form data-form="dashprefs"><h2>Customize your dashboard</h2>
    <div class="muted small" style="margin:-8px 0 12px">Choose what you see and in which order. This is only for you.</div>
    <div id="dash-list">${order.map((k) => item(k, false)).join('')}${DASH_PANELS.filter((x) => x.fixed).map((x) => item(x.key, true)).join('')}</div>
    <div class="dlg-actions"><button type="button" class="btn danger left" data-act="dash-reset">Reset</button><button type="button" class="btn" data-act="dlg-close">Cancel</button><button class="btn primary">Save</button></div></form>`);
};
ACTIONS['dash-move'] = (el, d) => {
  const item = el.closest('.dash-item'), dir = Number(d.dir);
  if (dir < 0 && item.previousElementSibling && !item.previousElementSibling.dataset.fixed) item.parentNode.insertBefore(item, item.previousElementSibling);
  if (dir > 0 && item.nextElementSibling && !item.nextElementSibling.dataset.fixed) item.parentNode.insertBefore(item.nextElementSibling, item);
};
ACTIONS['dash-reset'] = () => act(async () => { await api('/api/prefs', 'PUT', { dashboardHidden: [], dashboardOrder: [] }); closeDialog(); }, 'Dashboard reset');
FORMS.dashprefs = (f) => {
  const items = [...f.querySelectorAll('.dash-item')];
  act(async () => { await api('/api/prefs', 'PUT', { dashboardOrder: items.filter((i) => !i.dataset.fixed).map((i) => i.dataset.k), dashboardHidden: items.filter((i) => !i.querySelector('input').checked).map((i) => i.dataset.k) }); closeDialog(); }, 'Saved');
};

/* ================= Admin: appearance, who sees what, approvals, tags ================= */
// Admin is composed below (search "VIEWS.admin =" near the bottom of this section) from the small panel
// functions in this file plus the ones in app.js, in the order the leadership actually wants to see them -
// most used at the top, set-and-forget settings further down. Reordering the page in the future just means
// reordering that one list, not moving code around.
function appearanceAdmin() {
  const st = S.settings, b = st.branding || {};
  const file = (kind, name) => `<div class="upload"><div class="img-prev ${kind}">${name ? `<img src="/uploads/${esc(name)}" alt="">` : '<span class="muted small">none</span>'}</div>
    <div><label class="btn sm" style="margin:0;color:var(--text)">${name ? 'Replace' : 'Upload'}<input type="file" accept="image/png,image/jpeg,image/gif,image/webp" data-act="upload" data-kind="${kind}" class="hidden"></label>
    ${name ? `<button class="btn sm danger" data-act="upload-remove" data-kind="${kind}">Remove</button>` : ''}</div></div>`;
  return `<div class="panel"><h3>Appearance</h3>
    <form data-form="appearance" class="rules-grid" style="padding-bottom:0">
      <div class="field"><label for="ap-name">Guild name</label><input id="ap-name" name="name" value="${esc(b.name || '')}" maxlength="40" placeholder="${esc(S.cfg.guildName)}"></div>
      <div class="field"><label for="ap-tag">Tagline</label><input id="ap-tag" name="tagline" value="${esc(b.tagline || '')}" maxlength="80" placeholder="${esc(S.cfg.tagline)}"></div>
      <div class="field"><label for="ap-col">Accent colour</label><div style="display:flex;gap:8px;align-items:center"><input id="ap-col" name="accent" type="color" value="${esc(b.accent || '#ac2d4c')}" style="width:56px;padding:2px"><label style="margin:0;display:flex;gap:6px;align-items:center"><input type="checkbox" name="defaultAccent" ${b.accent ? '' : 'checked'}> Use the default</label></div></div>
      <div class="field"><label for="ap-dim">Background dimming: <span id="ap-dim-v">${b.bgDim ?? 82}</span>%</label><input id="ap-dim" name="bgDim" type="range" min="0" max="95" value="${b.bgDim ?? 82}" data-act="dim-live"></div>
      <div class="field" style="grid-column:1/-1"><label for="ap-ann">Announcement on the dashboard (leave empty for none)</label><textarea id="ap-ann" name="announcement" maxlength="500" placeholder="Siege on Sunday 20:00. Be in voice chat 15 minutes early.">${esc(b.announcement || '')}</textarea></div>
      <button class="btn primary">Save appearance</button>
    </form>
    <div class="uploads"><div><div class="k">Guild icon</div>${file('icon', b.iconFile)}<div class="muted small">PNG, JPEG, GIF or WebP, up to 1.5 MB. Square works best.</div></div>
      <div><div class="k">Background picture</div>${file('background', b.bgFile)}<div class="muted small">Up to 6 MB. It is dimmed so the text stays readable.</div></div></div>
  </div>`;
}
function quotesAdmin() {
  const q = S.settings.quotes || {};
  return `<div class="panel"><h3>Quotes</h3>
    <div class="muted small" style="margin:-6px 0 10px">An alternative to the single announcement above: switch this on and the dashboard banner shows one quote from this list instead, picked at random once per guild-day (everyone sees the same one until the day rolls over) - the announcement text itself is kept, just not shown, so switching this off again brings it straight back.</div>
    <form data-form="quotes">
      <label class="tagpick" style="margin-bottom:8px"><input type="checkbox" name="enabled" ${q.enabled ? 'checked' : ''}> Show a random quote instead of the announcement</label>
      <textarea name="list" rows="8" placeholder="One quote per line.">${esc((q.list || []).join('\n'))}</textarea>
      <button class="btn primary" style="margin-top:8px">Save quotes</button>
    </form>
  </div>`;
}
function accessAdmin() {
  const hidden = new Set((S.settings.hiddenSections || []));
  return `<div class="panel"><h3>What normal members can see</h3>
    <div class="muted small" style="margin:-6px 0 10px">Untick a section to hide it from normal members. The leadership always sees everything, and the data of a hidden section is not sent to normal members either.</div>
    <form data-form="access">${S.cfg.sections.map((s) => `<label class="tagpick"><input type="checkbox" name="show" value="${esc(s.key)}" ${hidden.has(s.key) ? '' : 'checked'}> ${esc(s.label)}</label>`).join('')}<button class="btn primary" style="margin-top:8px">Save</button></form>
    <p class="muted small" style="margin:10px 0 0">In the sections they can open, members only ever see their own loot, their own attendance and their own requests.</p>
  </div>`;
}
function approvalRulesAdmin() {
  const st = S.settings;
  return `<div class="panel"><h3>Changes that need approval by the leadership</h3>
    <div class="muted small" style="margin:-6px 0 10px">When a normal member changes one of these, it waits under "Approvals" until an officer accepts it. Everything else applies at once. Officers are never held back.</div>
    <form data-form="approvals">${S.cfg.approvalGroups.map((g) => `<label class="tagpick"><input type="checkbox" name="g" value="${esc(g.key)}" ${st.approvals[g.key] ? 'checked' : ''}> ${esc(g.label)}</label>`).join('')}<button class="btn primary" style="margin-top:8px">Save</button></form>
  </div>`;
}
function tagsAdmin() {
  return `<div class="panel"><h3>Player tags</h3>
    <div class="muted small" style="margin:-6px 0 10px">Only the leadership sees tags. Give them to players on the Member page.</div>
    ${S.tags.map((t) => `<form data-form="tag-save" data-id="${t.id}" class="link-row"><input name="color" type="color" value="${esc(t.color)}" style="width:48px;padding:2px" aria-label="Colour"><input name="name" value="${esc(t.name)}" maxlength="30" style="max-width:220px" aria-label="Tag name">${tagChip(t)}
      <button class="btn sm">Save</button><button type="button" class="btn sm danger" data-act="tag-delete" data-id="${t.id}">Delete</button></form>`).join('') || '<div class="muted small">No tags yet.</div>'}
    <form data-form="tag-new" class="link-row" style="margin-top:8px"><input name="color" type="color" value="#7cc4b8" style="width:48px;padding:2px" aria-label="Colour"><input name="name" maxlength="30" placeholder="New tag, for example Trial" style="max-width:220px" required aria-label="New tag name"><button class="btn primary sm">Add tag</button></form>
  </div>`;
}
const options = (body, msg) => act(() => api('/api/admin/options', 'PUT', body), msg || 'Saved');
FORMS.appearance = (f, fd) => options({ branding: { name: fd.name, tagline: fd.tagline, announcement: fd.announcement, accent: f.elements.defaultAccent.checked ? '' : fd.accent, bgDim: fd.bgDim } });
FORMS.quotes = (f, fd) => options({ quotes: { enabled: f.elements.enabled.checked, list: fd.list.split('\n').map((s) => s.trim()).filter(Boolean) } });
FORMS.access = (f) => options({ hiddenSections: S.cfg.sections.map((s) => s.key).filter((k) => !f.querySelector(`input[value="${k}"]`).checked) });
FORMS.approvals = (f) => options({ approvals: Object.fromEntries(S.cfg.approvalGroups.map((g) => [g.key, f.querySelector(`input[value="${g.key}"]`).checked])) });
FORMS['tag-new'] = (f, fd) => act(() => api('/api/tags', 'POST', fd), 'Tag added');
FORMS['tag-save'] = (f, fd, id) => act(() => api('/api/tags/' + id, 'PUT', fd), 'Tag saved');
ACTIONS['tag-delete'] = (el, d) => { if (confirm('Delete this tag? It is removed from all players.')) act(() => api('/api/tags/' + d.id, 'DELETE'), 'Tag deleted'); };
CHANGES['dim-live'] = (el) => { $('#ap-dim-v').textContent = el.value; };
CHANGES['upload'] = (el) => {
  const file = el.files[0]; if (!file) return;
  const limit = el.dataset.kind === 'icon' ? 1.5e6 : 6e6;
  if (file.size > limit) { toast(`That picture is too large (limit ${limit / 1e6} MB).`, true); el.value = ''; return; }
  const r = new FileReader();
  r.onload = () => act(() => api('/api/admin/upload', 'POST', { kind: el.dataset.kind, data: r.result }), 'Picture saved');
  r.readAsDataURL(file);
};
ACTIONS['upload-remove'] = (el, d) => act(() => api('/api/admin/upload', 'POST', { kind: d.kind, remove: true }), 'Picture removed');


/* ================= login notices (leadership) ================= */
// A search box and a list of players with tick boxes.
const playerPicker = (selected = []) => `<div class="pp"><input type="search" class="pp-filter" placeholder="Search players" aria-label="Search players"><div class="scrollbox">${allPlayers().sort((a, b) => a.name.localeCompare(b.name)).map((p) => `<label class="tagpick" data-n="${esc(p.name.toLowerCase())}"><input type="checkbox" name="rcpt" value="${esc(p.key)}" ${selected.includes(p.key) ? 'checked' : ''}> ${esc(p.name)}</label>`).join('') || '<span class="muted small">No players yet.</span>'}</div></div>`;
const audienceFields = (recipients) => `<div class="field"><label>Send to</label>
  <label class="tagpick"><input type="radio" name="audience" value="all" data-act="aud" ${recipients ? '' : 'checked'}> Everybody</label>
  <label class="tagpick"><input type="radio" name="audience" value="selected" data-act="aud" ${recipients ? 'checked' : ''}> Only chosen players</label>
  <div class="pp-wrap ${recipients ? '' : 'hidden'}">${playerPicker(recipients || [])}</div></div>`;
const audienceOf = (f) => (f.querySelector('input[name=audience]:checked').value === 'selected' ? { audience: 'selected', recipients: [...f.querySelectorAll('input[name=rcpt]:checked')].map((i) => i.value) } : { audience: 'all' });
CHANGES['aud'] = (el) => { el.closest('form').querySelector('.pp-wrap').classList.toggle('hidden', el.value !== 'selected'); };
document.addEventListener('input', (e) => {                                   // filter the player list while typing
  if (!e.target.classList || !e.target.classList.contains('pp-filter')) return;
  const q = e.target.value.toLowerCase();
  e.target.closest('.pp').querySelectorAll('label[data-n]').forEach((l) => l.classList.toggle('hidden', q && !l.dataset.n.includes(q)));
});
function noticesAdmin() {
  const people = allPlayers();
  return `<div class="panel"><h3>Login notices</h3>
    <div class="muted small" style="margin:-6px 0 10px">A notice covers the whole screen when a player opens the app and stays until they press "I have read this and accept". Players who are already signed in get it within a minute.</div>
    ${S.notices.map((n) => { const acked = new Set((n.acks || []).map((a) => a.key)), audience = n.recipients ? people.filter((p) => n.recipients.includes(p.key)) : people, missing = audience.filter((p) => !acked.has(p.key));
      return `<div class="rule-row"><span style="flex:1;min-width:220px"><b>${esc(n.title)}</b> <span class="st-pill ${n.active ? 'st-approved' : ''}">${n.active ? 'Active' : 'Off'}</span><br>
        <span class="muted small">${fmtShort(n.at)} · to ${n.recipients ? `${n.recipients.length} chosen ${n.recipients.length === 1 ? 'player' : 'players'}` : 'everybody'} · ${audience.filter((p) => acked.has(p.key)).length} of ${audience.length} accepted</span>
        ${missing.length && n.active ? `<details style="margin-top:4px"><summary class="small" style="cursor:pointer;color:var(--accent-text)">Who has not accepted yet (${missing.length})</summary><div class="small muted">${missing.map((p) => esc(p.name)).join(', ')}</div></details>` : ''}</span>
        <span class="seg"><button class="btn sm" data-act="notice-preview" data-id="${n.id}">Preview</button><button class="btn sm" data-act="notice-edit" data-id="${n.id}">Edit</button>
        <button class="btn sm" data-act="notice-toggle" data-id="${n.id}">${n.active ? 'Turn off' : 'Turn on'}</button><button class="btn sm danger" data-act="notice-delete" data-id="${n.id}">Delete</button></span></div>`; }).join('') || '<div class="muted small">No notices yet.</div>'}
    <form data-form="notice-new" style="margin-top:12px"><div class="field"><label for="nt-title">Title</label><input id="nt-title" name="title" maxlength="80" required placeholder="For example: New siege rules"></div>
      <div class="field"><label for="nt-text">Text</label><textarea id="nt-text" name="text" maxlength="2000" required placeholder="What the players have to read" style="min-height:110px"></textarea></div>
      ${audienceFields(null)}
      <button class="btn primary">Send notice</button></form></div>`;
}
FORMS['notice-new'] = (f, fd) => act(async () => { await api('/api/notices', 'POST', { title: fd.title, text: fd.text, ...audienceOf(f) }); f.reset(); }, 'Notice created. It shows up when the players open the app.');
ACTIONS['notice-toggle'] = (el, d) => { const n = byId(S.notices, d.id); act(() => api('/api/notices/' + d.id, 'PUT', { title: n.title, text: n.text, active: !n.active }), n.active ? 'Turned off' : 'Turned on'); };
ACTIONS['notice-delete'] = (el, d) => { if (confirm('Delete this notice?')) act(() => api('/api/notices/' + d.id, 'DELETE'), 'Deleted'); };
ACTIONS['notice-preview'] = (el, d) => {
  const n = byId(S.notices, d.id);
  openDialog(`<div class="notice-card" style="border:0;padding:0"><div class="notice-count">Preview: this is how players see it</div><h1>${esc(n.title)}</h1><div class="notice-text">${linkify(n.text)}</div>
    <button class="btn" data-act="dlg-close">Close preview</button></div>`, true);
};
ACTIONS['notice-edit'] = (el, d) => {
  const n = byId(S.notices, d.id);
  openDialog(`<form data-form="notice-save" data-id="${n.id}"><h2>Edit notice</h2>
    <div class="field"><label>Title</label><input name="title" value="${esc(n.title)}" maxlength="80" required></div>
    <div class="field"><label>Text</label><textarea name="text" maxlength="2000" required style="min-height:160px">${esc(n.text)}</textarea></div>
    ${audienceFields(n.recipients)}
    <label style="display:flex;gap:8px;align-items:center;color:var(--text)"><input type="checkbox" name="resetAcks"> Everybody it goes to has to accept it again</label>
    <div class="dlg-actions"><button type="button" class="btn" data-act="dlg-close">Cancel</button><button class="btn primary">Save</button></div></form>`);
};
FORMS['notice-save'] = (f, fd, id) => act(async () => { await api('/api/notices/' + id, 'PUT', { title: fd.title, text: fd.text, resetAcks: f.elements.resetAcks.checked, ...audienceOf(f) }); closeDialog(); }, 'Saved');


/* ================= one preset for several event types and events ================= */
FORMS['preset-use'] = (f, fd, id) => {
  const p = byId(S.presets, id);
  const types = [...f.querySelectorAll('input[name=rt]:checked')].map((i) => i.value);
  const ids = [...f.querySelectorAll('input[name=re]:checked')].map((i) => Number(i.value));
  const removeTypes = S.presetRules.filter((r) => r.presetId === p.id && !types.includes(r.type)).map((r) => r.type);     // were ticked before, are not any more
  if (!types.length && !ids.length && !removeTypes.length) return toast('Tick at least one event type or event.', true);
  const targets = S.events.filter((e) => new Date(e.start) > Date.now() && (types.includes(e.type) || ids.includes(e.id)));
  const filled = targets.filter((e) => e.parties.length).length;
  const lines = [];
  if (types.length || ids.length) lines.push(`Use "${p.name}" for ${targets.length} upcoming ${targets.length === 1 ? 'event' : 'events'}${types.length ? `, and for every new ${types.join(' / ')} event from now on` : ''}.`);
  if (removeTypes.length) lines.push(`Stop using it for new ${removeTypes.join(' / ')} events (events that already have parties keep them).`);
  if (!confirm(lines.join('\n\n'))) return;
  const overwrite = filled && targets.length ? confirm(`${filled} of the upcoming events already have parties.\n\nOK = replace those too.\nCancel = keep them and only fill the empty ones.`) : false;
  act(async () => {
    const r = await api(`/api/presets/${id}/use-for`, 'POST', { types, eventIds: ids, removeTypes, overwrite });
    toast(`${r.applied} ${r.applied === 1 ? 'event' : 'events'} updated${r.skipped ? `, ${r.skipped} kept as they were` : ''}${r.removed ? `, ${r.removed} ${r.removed === 1 ? 'type' : 'types'} unlinked` : ''}.`);
  });
};

CHANGES['preset-hidden'] = (el) => act(() => api('/api/presets/' + el.dataset.id, 'PUT', { hidden: el.checked }), el.checked ? 'Hidden from normal members' : 'Visible to everybody');


/* ================= the chart in the "Going" area of an event ================= */
const CH = { yes: ['Attending', '#34e394'], no: ['Not attending', '#ff667a'], none: ['No reply', '#a4a9b4'], leave: ['On leave', '#46c9ff'] };
const ZERO = { yes: 0, no: 0, none: 0, leave: 0 };
const SIGNUP_CHART_KEYS = ['yes', 'no', 'none', 'leave'];
function chartModeKey() { return 'gh_event_chart_v2_' + (S.user?.key || S.user?.name || 'guest'); }
function signupChartMode() {
  let mode = (UI.signupChartModes || {})[chartModeKey()] || 'bar';
  try { mode = localStorage.getItem(chartModeKey()) || mode; } catch {}
  return ['table', 'bar', 'pie'].includes(mode) ? mode : 'bar';
}
const chartCount = c => SIGNUP_CHART_KEYS.reduce((n, k) => n + (Number(c[k]) || 0), 0);
function chartBars(rows, keys) {
  return `<div class="signup-bars">${rows.map(r => {
    const total = chartCount(r.c);
    return `<div class="signup-bar-row ${r.all ? 'is-total' : ''}" style="--role-color:${r.color || '#d8c5a0'}">
      <div class="signup-role"><i></i>${esc(r.label)}</div>
      <div class="signup-track" role="img" aria-label="${esc(r.label)}: ${keys.map(k => `${CH[k][0]} ${r.c[k] || 0}`).join(', ')}">${total ? keys.filter(k => r.c[k]).map(k => `<span style="--segment-color:${CH[k][1]};width:${100*r.c[k]/total}%" title="${CH[k][0]}: ${r.c[k]}">${r.c[k]/total >= .07 ? `<b>${r.c[k]}</b>` : ''}</span>`).join('') : '<span class="signup-empty">No players</span>'}</div>
      <div class="signup-ratio"><strong>${r.c.yes || 0}</strong><span> / ${total}</span></div></div>`;
  }).join('')}</div>`;
}
function donutSvg(c, keys, size = 160) {
  const total = chartCount(c), radius = 62, width = 15, circumference = 2*Math.PI*radius, center = size/2;
  const live = keys.filter(k => c[k]);
  let offset = 0;
  const arcs = live.map(k => {
    const length = c[k]/total*circumference;
    // Keep the gap relative for tiny segments so even one of 100 players stays visible.
    const gap = live.length > 1 ? Math.min(2.5,length*.18) : 0;
    const arc = `<circle cx="${center}" cy="${center}" r="${radius}" fill="none" stroke="${CH[k][1]}" stroke-width="${width}" stroke-dasharray="${length-gap} ${circumference-length+gap}" stroke-dashoffset="${-offset}" transform="rotate(-90 ${center} ${center})"><title>${CH[k][0]}: ${c[k]}</title></circle>`;
    offset += length; return arc;
  }).join('');
  return `<svg width="${size}" height="${size}" viewBox="0 0 ${size} ${size}" role="img" aria-label="${keys.map(k => `${CH[k][0]} ${c[k] || 0}`).join(', ')}">
    <circle cx="${center}" cy="${center}" r="${radius}" fill="none" stroke="#302938" stroke-width="${width}"/>${arcs}
    <text x="${center}" y="${center-3}" text-anchor="middle" class="signup-ring-count">${c.yes || 0}<tspan class="signup-ring-denominator"> / ${total}</tspan></text>
    <text x="${center}" y="${center+17}" text-anchor="middle" class="signup-ring-caption">attending</text>
    <text x="${center}" y="${center+36}" text-anchor="middle" class="signup-ring-percent">${total ? Math.round(100*(c.yes || 0)/total) : 0}%</text></svg>`;
}
function signupChartTable(rows, keys) {
 return `<div class="signup-table-wrap"><table class="signup-table"><caption class="sr-only">Event signup counts by role and response</caption><thead><tr><th scope="col">Role</th>${keys.map(k=>`<th scope="col" style="--status-color:${CH[k][1]}"><i></i>${CH[k][0]}</th>`).join('')}<th scope="col">Total</th></tr></thead><tbody>${rows.map(r=>`<tr class="${r.all?'is-total':''}"><th scope="row"><span class="signup-role" style="--role-color:${r.color || '#d8c5a0'}"><i></i>${esc(r.label)}</span></th>${keys.map(k=>`<td style="--status-color:${CH[k][1]}" class="${r.c[k]?'has-count':''}">${r.c[k] || 0}</td>`).join('')}<td>${chartCount(r.c)}</td></tr>`).join('')}</tbody></table></div>`;
}
function goingChart(ev) {
  const c = ev.chart;
  if (!c) return '';
  const rows = [...S.cfg.roles.map(r => ({ label:r, c:c.roles[r] || ZERO, color:roleColor(r) })), {label:'Total',c:c.total,all:true}];
  const keys = SIGNUP_CHART_KEYS, mode = signupChartMode(), total = chartCount(c.total);
  const totalRow = rows[rows.length-1];
  return `<section class="signup-analytics" aria-label="Event signup overview">
    <div class="signup-chart-head"><div><h3>Sign-up overview</h3><p>Responses by role</p></div><div class="signup-chart-total"><strong>${c.total.yes || 0}</strong><span>of ${total} attending<b>${total ? Math.round(100*(c.total.yes || 0)/total) : 0}%</b></span></div>
    <div class="signup-chart-switch" role="group" aria-label="Chart display">${[['table','Table'],['bar','Bars'],['pie','Rings']].map(([key,label])=>`<button class="btn sm ${mode===key?'active':''}" aria-pressed="${mode===key}" data-act="chart-mode" data-m="${key}">${label}</button>`).join('')}</div></div>
    ${mode==='table' ? signupChartTable(rows,keys) : mode==='pie' ? `<div class="signup-rings">${[totalRow,...rows.slice(0,-1)].map(r=>`<figure class="signup-ring ${r.all?'is-total':''}">${donutSvg(r.c,keys)}<figcaption class="signup-role" style="--role-color:${r.color || '#d8c5a0'}"><i></i>${esc(r.label)}</figcaption></figure>`).join('')}</div>` : chartBars(rows,keys)}
    <div class="signup-chart-legend">${keys.map(k=>`<span style="--status-color:${CH[k][1]}"><i></i>${CH[k][0]} <b>${c.total[k] || 0}</b></span>`).join('')}</div>
    ${c.total.leave ? '<p class="signup-chart-note">On leave is shown separately and is not counted as attending.</p>' : ''}
  </section>`;
}
ACTIONS['chart-mode'] = (el,d) => {
 if (!['table','bar','pie'].includes(d.m)) return;
 (UI.signupChartModes ||= {})[chartModeKey()] = d.m;
 try { localStorage.setItem(chartModeKey(),d.m); } catch {}
 render();
 document.querySelector('.signup-chart-switch [data-m="'+d.m+'"]')?.focus({preventScroll:true});
};

/* ================= leave of absence ================= */
UI.leaveStatus = '';
const LEAVE_STATUS = { pending: ['Waiting', 'st-open'], approved: ['Approved', 'st-approved'], rejected: ['Not approved', 'st-rejected'] };
const allPlayers = () => (S.cfg.authMode === 'discord' ? S.users.map((u) => ({ key: u.id, name: u.name })) : [...new Set(S.members.filter((m) => m.active).map((m) => m.owner))].map((o) => ({ key: o, name: o })));
function leaveComposer(off, today, c) {
  const d = opsDraft('leave');
  return `<form data-form="leave" class="ops-form">
    ${off ? `<div class="field"><label for="lv-p">Player</label><select id="lv-p" name="ownerKey">${allPlayers().sort((a,b)=>a.name.localeCompare(b.name)).map(p=>`<option value="${esc(p.key)}" ${d.ownerKey===p.key?'selected':''}>${esc(p.name)}</option>`).join('')}</select></div>` : ''}
    <div class="field"><label for="lv-f">First day</label><input id="lv-f" name="from" data-act="leave-from" type="date" value="${esc(d.from || today)}" ${off ? '' : `min="${today}"`} required></div>
    <div class="field"><label for="lv-t">Last day</label><input id="lv-t" name="to" type="date" value="${esc(d.to || addDayStr(today,6))}" min="${esc(off ? d.from || '' : d.from && d.from > today ? d.from : today)}" required></div>
    <div class="field"><label for="lv-r">Reason <span class="muted small">(optional)</span></label><textarea id="lv-r" name="reason" maxlength="200" placeholder="Holiday, exams, personal time…" aria-describedby="lv-r-hint">${esc(d.reason || '')}</textarea><p class="muted small" id="lv-r-hint">Optional. If you add one, keep it brief and general. Do not enter medical information, diagnoses or other sensitive personal details. Leave can be approved without a reason.</p></div>
    <button type="submit" class="btn primary" ${opsSending.has(opsDraftKey('leave')) ? 'disabled' : ''}>${off ? 'Add leave' : 'Request leave'}</button>
  </form><p class="ops-policy muted small">${off ? 'Entries added by leadership are approved immediately and may start in the past.' : c.loaNeedsApproval ? 'Your leave must be approved by leadership.' : 'Leave is approved automatically.'}</p><p class="ops-policy muted small">Approved leave excludes these dates from missed attendance. Event reminders are paused.</p>`;
}
// C05 (owner decision 2026-11-28, LOA sensitive data Option A): reason-only privacy actions. Removing or restricting a
// reason never changes the leave's dates, status or attendance effect.
function leaveReasonCell(l, off) {
  if (l.reasonRestricted && l.ownerKey !== S.user.key) return '<span class="muted small">Hidden for a privacy review</span>';
  const txt = l.reason ? esc(l.reason) + (l.reasonRestricted ? ' <span class="muted small">(hidden from leadership for a privacy review)</span>' : '') : '<span class="muted">-</span>';
  return txt + (l.reasonRemoved ? '<div class="muted small">Reason removed</div>' : '');
}
function leaveReasonActions(l, off) {
  const mine = l.ownerKey === S.user.key, out = [];
  if ((l.reason || l.reasonRestricted) && (mine || off || S.user.isAdmin)) out.push(`<button class="btn sm" data-act="leave-reason-remove" data-id="${l.id}" title="Deletes only the reason text. Dates, status and attendance stay unchanged.">Remove reason</button>`);
  if (l.reason && !l.reasonRestricted && (mine || off)) out.push(`<button class="btn sm" data-act="leave-reason-restrict" data-id="${l.id}" title="Hides the reason from leadership until it is removed or an administrator releases it.">Report sensitive</button>`);
  if (l.reasonRestricted && S.user.isAdmin) out.push(`<button class="btn sm" data-act="leave-reason-release" data-id="${l.id}" title="Not sensitive: make the reason visible to leadership again.">Release reason</button>`);
  return out.length ? ' ' + out.join(' ') : '';
}
ACTIONS['leave-reason-remove'] = (el, d) => { if (confirm('Remove only the reason text of this leave? Dates, status and attendance stay unchanged. This cannot be undone.')) act(() => api(`/api/leaves/${d.id}/reason`, 'DELETE'), 'Reason removed'); };
ACTIONS['leave-reason-restrict'] = (el, d) => { if (confirm('Hide this reason from leadership because it may contain sensitive details? It stays hidden until it is removed or an administrator releases it.')) act(() => api(`/api/leaves/${d.id}/reason/restrict`, 'POST', {}), 'Reason hidden for review'); };
ACTIONS['leave-reason-release'] = (el, d) => act(() => api(`/api/leaves/${d.id}/reason/release`, 'POST', {}), 'Reason released');
UI.leaveQ = '';
VIEWS.leave = () => {
  const off = isOfficer(), c = S.settings.compliance || {}, today = guildDate(Date.now()), q = (UI.leaveQ || '').trim().toLowerCase();
  const list = S.leaves.filter(l=>(!UI.leaveStatus || l.status === UI.leaveStatus) && (!q || [l.name,l.reason,l.note].join(' ').toLowerCase().includes(q))).sort((a,b)=>b.from.localeCompare(a.from));
  const away = S.leaves.filter(l=>l.status==='approved' && l.from <= today && today <= l.to);
  const people = new Map(); for (const l of away) { const key = l.ownerKey || l.name; if (!people.has(key) || people.get(key).to < l.to) people.set(key,l); }
  return `<section class="ops-workspace leave-workspace"><div class="page-head"><div><h1>Leave of absence</h1><div class="muted">Plan time away and keep leadership informed.${off ? '' : ' Only your leave entries are visible.'}</div></div><button class="btn primary ops-mobile-compose" data-act="ops-compose-focus" data-kind="leave">+ ${off ? 'Add leave' : 'Request leave'}</button></div>
    <div class="ops-grid"><div class="ops-ledger">
    ${opsMetrics([['Away now',people.size,'approved'],['Upcoming leaves',S.leaves.filter(l=>l.status==='approved' && l.from>today).length,'completed'],['Waiting',S.leaves.filter(l=>l.status==='pending').length,'waiting']])}
    ${away.length ? `<div class="panel ops-away-panel"><h2>${off ? 'Away now' : 'Your current leave'}</h2><div class="ops-away-list">${[...people.values()].sort((a,b)=>a.to.localeCompare(b.to)).map(l=>`<div class="ops-away-person"><strong>${esc(l.name)}</strong><span class="muted small">Through ${fmtLootDate(l.to)}</span></div>`).join('')}</div></div>` : ''}
    <div class="panel ops-list-panel"><div class="ops-list-heading"><h2>Leave history</h2><span class="muted small">${list.length} of ${S.leaves.length} entries</span></div><div class="ops-filters"><input type="search" data-ui="leaveQ" placeholder="Search player or reason…" aria-label="Search leave entries" value="${esc(UI.leaveQ || '')}"><select data-ui="leaveStatus" aria-label="Leave status"><option value="">All statuses</option>${Object.entries(LEAVE_STATUS).map(([k,v])=>`<option value="${k}" ${UI.leaveStatus===k?'selected':''}>${v[0]}</option>`).join('')}</select></div>
  ${list.length ? `<div class="tbl-wrap"><table><thead><tr>${off ? '<th>Player</th>' : ''}<th>From</th><th>To</th><th>Reason</th><th>Status</th><th></th></tr></thead><tbody>${list.map((l) => {
    const running = l.from <= today && today <= l.to;
    return `<tr>${off ? `<td data-label="Player"><b>${esc(l.name)}</b></td>` : ''}<td data-label="From" class="nowrap">${fmtLootDate(l.from)}</td><td data-label="To" class="nowrap">${fmtLootDate(l.to)}${running && l.status === 'approved' ? ' <span class="type-pill">now</span>' : ''}</td><td data-label="Reason">${leaveReasonCell(l, off)}</td>
      <td data-label="Status"><span class="st-pill ${LEAVE_STATUS[l.status][1]}">${LEAVE_STATUS[l.status][0]}</span>${l.note ? `<div class="muted small">${esc(l.note)}</div>` : ''}</td>
      <td data-label="Actions" class="ops-actions-cell">${off && l.status === 'pending' ? `<button class="btn sm" data-act="leave-decide" data-id="${l.id}" data-d="approved">Approve</button> <button class="btn sm danger" data-act="leave-decide" data-id="${l.id}" data-d="rejected">Reject</button> ` : ''}
        ${off && running && l.status === 'approved' ? `<button class="btn sm" data-act="leave-end" data-id="${l.id}">End today</button> ` : ''}
        ${off || l.status === 'pending' || l.from > today ? `<button class="btn sm" data-act="leave-del" data-id="${l.id}">${off ? 'Delete' : 'Take back'}</button>` : ''}${leaveReasonActions(l, off)}</td></tr>`; }).join('')}</tbody></table></div>` : '<div class="empty">No leave entries.</div>'}
    </div></div><aside class="panel ops-composer"><h2>${off ? 'Add leave' : 'Request leave'}</h2><p class="muted small">First and last day are both included.</p>${leaveComposer(off,today,c)}</aside></div></section>`;
};
CHANGES['leave-from'] = el => { const end = $('#lv-t'); if (end) end.min = !isOfficer() && el.value < guildDate(Date.now()) ? guildDate(Date.now()) : el.value; };
FORMS.leave = (f, fd) => opsSubmit('leave',f,fd);
ACTIONS['leave-del'] = (el, d) => { if (confirm('Remove this leave entry?')) act(() => api('/api/leaves/' + d.id, 'DELETE'), 'Removed'); };
ACTIONS['leave-end'] = (el, d) => act(() => api('/api/leaves/' + d.id, 'PUT', { to: addDayStr(guildDate(Date.now()), -1) }), 'The leave ended');

/* ================= warnings ================= */
UI.warnFilter = 'active'; UI.warnQ = '';
const WARN_KIND = { noshow: 'No-shows', noreply: 'No reply', manual: 'From the leadership' };
const rulesText = () => {
  const c = S.settings.compliance || {}, parts = [];
  if (!c.enabled) return 'Automatic warnings are switched off.';
  if (c.noShowLimit) parts.push(`${c.noShowLimit} no-shows (said Going, did not come)`);
  if (c.noReplyLimit) parts.push(`${c.noReplyLimit} events without an answer`);
  const out = [parts.length ? `A warning is given for ${parts.join(' or ')} within ${c.windowDays} days${c.mandatoryOnly ? ' (mandatory events)' : ''}.` : 'No automatic warning limits are set.'];
  if (c.minAttendance) out.push(`Below ${c.minAttendance}% attendance you are asked for a reason.`);
  if (c.expiryDays) out.push(`Every warning goes away after ${c.expiryDays} days.`);
  if (c.quietDays) out.push(`After ${c.quietDays} days without a new warning ${c.quietRemove ? `${c.quietRemove} of your warnings go away` : 'all your warnings go away'}.`);
  if (c.disqualifyAt) out.push(`With ${c.disqualifyAt} active warnings you are disqualified from loot until some are gone.`);
  return out.join(' ');
};
VIEWS.warnings = () => {
  const off = isOfficer(), q = UI.warnQ.toLowerCase();
  const list = S.warnings.filter((w) => (UI.warnFilter === 'all' || warnCounts(w)) && (!q || `${w.name} ${w.reason}`.toLowerCase().includes(q))).sort((a, b) => b.at.localeCompare(a.at));
  const perPlayer = [...new Set(S.warnings.filter(warnCounts).map((w) => w.ownerKey))].map((k) => ({ k, n: activeWarn(k).length, name: ownerName(k) })).sort((a, b) => b.n - a.n || a.name.localeCompare(b.name));
  const mineActive = activeWarn(S.user.key).length, c = S.settings.compliance || {};
  // C05: ended warnings are clearly separated from counting ones and never count for loot or later decisions.
  const status = (w) => (warnCounts(w) ? `<span class="st-pill st-rejected">Active</span>${w.reviewRequestedAt && !w.reviewedAt ? '<div class="muted small">Review requested</div>' : w.reviewDecision === 'upheld' ? '<div class="muted small">Reviewed: kept</div>' : ''}` : `<span class="st-pill">${w.status === 'active' ? 'Expired' : w.status === 'removed' ? (w.endedBy === 'system' ? 'Withdrawn (corrected)' : 'Removed') : 'Ended'}</span><div class="muted small">${w.status === 'active' || w.endedBy === 'timer' ? 'ran out' : w.endedBy === 'quiet' ? 'quiet period' : w.endedBy === 'system' ? 'attendance corrected' : w.endedBy ? 'by ' + esc(w.endedBy) : ''} · does not count</div>`);
  const warnActions = (w) => !warnCounts(w) ? '' : off ? `<button class="btn sm" data-act="warn-remove" data-id="${w.id}">Remove</button>${w.reviewRequestedAt && !w.reviewedAt ? ` <button class="btn sm" data-act="warn-uphold" data-id="${w.id}" title="Reviewed: the warning is correct and stays">Keep</button>` : ''}` : w.ownerKey === S.user.key && (!w.reviewRequestedAt || w.reviewedAt) && w.reviewDecision !== 'upheld' ? `<button class="btn sm" data-act="warn-review-request" data-id="${w.id}" title="Ask the leadership to check this warning">Request review</button>` : '';
  const draft = opsDraft('warn-new');
  return `<section class="ops-workspace leader-workspace warnings-workspace"><div class="page-head"><div><h1>Warnings</h1><div class="muted">${off ? 'Attendance and manual warnings, with a clear record of each decision.' : 'Your warnings. Only you and leadership can see them.'}</div></div>${off ? '<button class="btn" data-act="warn-run">Check attendance now</button>' : ''}</div>
    <details class="panel leader-rules" data-fold="warning-rules" ${UI.fold?.['warning-rules']?'open':''}><summary>Warning rules</summary><p>${esc(rulesText())}</p></details>
    <div class="ops-grid ${off?'':'leader-readonly'}"><div class="ops-ledger">${opsMetrics([['Active warnings',S.warnings.filter(w=>w.status==='active').length,'waiting'],['Affected players',perPlayer.length,''],['Ended / removed',S.warnings.filter(w=>w.status!=='active').length,'completed']])}
    ${!off ? `<div class="panel leader-member-status">${isDisqualified(S.user.key) ? `<span class="qtag warn">Disqualified from loot</span> <span class="small">${mineActive} active warnings, the limit is ${c.disqualifyAt}.</span>` : c.disqualifyAt>0 ? `<span class="muted small">${mineActive} active warnings. Disqualification starts at ${c.disqualifyAt} active warnings.</span>` : '<span class="muted small">No disqualification threshold is set.</span>'}<p class="muted small" style="margin:6px 0 0">Only active warnings count. Expired, removed and corrected warnings never count, and your loot eligibility is recalculated automatically when one ends. Think a warning is wrong? Use "Request review" next to it and the leadership will check it.</p></div>` : ''}
    ${off && perPlayer.length ? `<details class="panel leader-affected"><summary>Players with active warnings (${perPlayer.length})</summary>${perPlayer.map(p=>`<div class="rule-row"><strong>${esc(p.name)}</strong><span>${p.n} active</span>${isDisqualified(p.k)?'<span class="qtag warn">Disqualified from loot</span>':''}<button class="btn sm" data-act="warn-clear-all" data-owner="${esc(p.k)}" data-name="${esc(p.name)}">Clear all</button></div>`).join('')}</details>` : ''}
    <div class="panel ops-list-panel"><div class="ops-list-heading"><h2>Warning history</h2><span class="muted small">${list.length} shown</span></div><div class="ops-filters">${off?`<input type="search" data-ui="warnQ" value="${esc(UI.warnQ)}" placeholder="Search player or reason…" aria-label="Search warnings">`:''}<select data-ui="warnFilter" aria-label="Warning status"><option value="active" ${UI.warnFilter==='active'?'selected':''}>Active warnings</option><option value="all" ${UI.warnFilter==='all'?'selected':''}>All, including ended</option></select></div>
  ${list.length ? `<div class="tbl-wrap"><table><thead><tr>${off ? '<th>Player</th>' : ''}<th>Given</th><th>Type</th><th>Reason</th><th>Ends</th><th>Status</th><th></th></tr></thead><tbody>${list.map((w) => `<tr>${off ? `<td data-label="Player"><b>${esc(w.name)}</b></td>` : ''}
    <td data-label="Given" class="nowrap muted small">${fmtShort(w.at)}</td><td data-label="Type">${esc(WARN_KIND[w.kind] || w.kind)}</td><td data-label="Reason">${esc(w.reason)}${w.note ? `<div class="muted small">${esc(w.note)}</div>` : ''}</td>
    <td data-label="Ends" class="nowrap muted small">${w.status === 'active' ? (w.expiresAt ? fmtLootDate(w.expiresAt.slice(0, 10)) : 'never') : (w.endedAt ? fmtLootDate(w.endedAt.slice(0, 10)) : '-')}</td><td data-label="Status">${status(w)}</td>
    <td data-label="Actions">${warnActions(w)}</td></tr>`).join('')}</tbody></table></div>`
    : '<div class="empty">No warnings.</div>'}
  ${S.explanations.length ? `<h3 class="sec" style="margin-top:24px">${off ? 'Reasons players sent' : 'Your explanations'}</h3><div class="tbl-wrap"><table><tbody>${S.explanations.slice().sort((a, b) => b.at.localeCompare(a.at)).slice(0, 15).map((x) => `<tr><td class="nowrap muted small">${fmtShort(x.at)}</td>${off ? `<td><b>${esc(x.name)}</b></td>` : ''}<td style="white-space:pre-wrap">${esc(x.reason)}</td>
      <td><span class="st-pill ${x.status === 'approved' ? 'st-approved' : x.status === 'rejected' ? 'st-rejected' : 'st-open'}">${x.status === 'approved' ? 'Accepted' : x.status === 'rejected' ? 'Not accepted' : 'Waiting'}</span>${x.note ? `<div class="muted small">${esc(x.note)}</div>` : ''}</td></tr>`).join('')}</tbody></table></div>` : ''}
    </div></div>${off ? `<aside class="panel ops-composer"><h2>Give warning</h2><p class="muted small">Record the reason clearly. The player is notified on Discord.</p><form data-form="warn-new" class="ops-form"><div class="field"><label for="wn-p">Player</label><select id="wn-p" name="ownerKey">${allPlayers().sort((a,b)=>a.name.localeCompare(b.name)).map(p=>`<option value="${esc(p.key)}" ${draft.ownerKey===p.key?'selected':''}>${esc(p.name)}</option>`).join('')}</select></div><div class="field"><label for="wn-r">Reason</label><textarea id="wn-r" name="reason" maxlength="300" required placeholder="What happened?">${esc(draft.reason || '')}</textarea></div><button type="submit" class="btn primary" ${opsSending.has(opsDraftKey('warn-new'))?'disabled':''}>Give warning</button></form></aside>` : ''}</div></section>`;
};
FORMS['warn-new'] = (f, fd) => opsSubmit('warn-new',f,fd);
ACTIONS['warn-review-request'] = (el, d) => { if (confirm('Ask the leadership to review this warning?')) act(() => api(`/api/warnings/${d.id}/review-request`, 'POST', {}), 'Review requested'); };
ACTIONS['warn-uphold'] = (el, d) => { if (confirm('Keep this warning after your review? The player is told it stays.')) act(() => api(`/api/warnings/${d.id}/review`, 'PUT', { decision: 'upheld' }), 'Reviewed: warning kept'); };
ACTIONS['warn-remove'] = (el, d) => { const note = prompt('Why is it removed? (optional)', ''); if (note === null) return; act(() => api('/api/warnings/' + d.id, 'PUT', { note }), 'Warning removed'); };
ACTIONS['warn-clear-all'] = (el, d) => {
  if (!confirm(`Clear every active warning for ${d.name}?`)) return;
  const note = prompt('Why are they all being cleared? (optional)', '') || '';
  act(async () => { const r = await api(`/api/warnings/clear/${encodeURIComponent(d.owner)}`, 'POST', { note }); toast(`Cleared ${r.cleared} ${r.cleared === 1 ? 'warning' : 'warnings'} for ${d.name}.`); }, null);
};
ACTIONS['warn-run'] = () => act(async () => { const r = await api('/api/admin/compliance/run', 'POST', {}); toast(`Checked. ${r.issued} new ${r.issued === 1 ? 'warning' : 'warnings'}, ${r.expired} ended.`); });

/* ================= Admin: attendance rules ================= */
function complianceAdmin() {
  const c = S.settings.compliance || {};
  const num = (id, name, label, min, max, desc) => `<div class="rule-field"><label for="${id}">${label}</label><div class="muted small" style="margin:2px 0 6px">${desc}</div><input id="${id}" name="${name}" type="number" min="${min}" max="${max}" value="${c[name] ?? 0}" required></div>`;
  const check = (name, label, desc) => `<div class="rule-field"><label class="tagpick"><input type="checkbox" name="${name}" ${c[name] ? 'checked' : ''}> ${label}</label><div class="muted small" style="margin:2px 0 0 26px">${desc}</div></div>`;
  return `<div class="panel"><h3>Attendance rules, warnings and disqualification</h3>
    <div class="muted small" style="margin:-6px 0 10px"><b>Put 0 in any limit below to switch it off.</b> The leadership itself is never judged by any of this.</div>
    <form data-form="compliance" class="rules-stack">
      ${num('cp-fa', 'finalAfterMinutes', 'Count an event\'s attendance after (minutes)', 5, 1440, 'How long after an event starts its attendance is treated as final and counted for warnings and the attendance percentage. The PIN entry window itself is a separate setting below and is not affected by this.')}
      ${num('cp-w', 'windowDays', 'Attendance window (days)', 7, 365, 'How far back to look when counting no-shows, unanswered events, and the attendance percentage below. Anything older than this does not count.')}
      ${num('cp-ns', 'noShowLimit', 'No-shows that trigger a warning', 0, 50, 'A no-show is saying Going and then not showing up. Once a player reaches this many within the window above, they get the pop-up and an automatic warning.')}
      ${num('cp-nr', 'noReplyLimit', 'Unanswered events that trigger a warning', 0, 50, "Counts events where a player never answered Going or Can't. Once they reach this many within the window above, they get the pop-up and an automatic warning.")}
      ${num('cp-ma', 'minAttendance', 'Minimum attendance (%)', 0, 100, 'If attendance over the window above drops below this, the player gets the pop-up asking them to explain. This one does not give an automatic warning by itself.')}
      ${num('cp-me', 'minEvents', 'Events needed before judging attendance %', 1, 50, 'The attendance rule above only applies once a player has had at least this many events to attend, so someone brand new is not judged on one or two events.')}
      ${num('cp-ex', 'expiryDays', 'A warning goes away after (days)', 0, 730, 'Automatically removes a warning this many days after it was given. Set to 0 to make warnings permanent until an officer removes them.')}
      ${num('cp-qd', 'quietDays', 'Quiet period (days)', 0, 730, 'If a player goes this many days in a row without earning another warning, some of their oldest warnings are automatically cleared. How many get cleared is set in the next field.')}
      ${num('cp-qr', 'quietRemove', 'Warnings removed by the quiet period', 0, 50, 'How many warnings disappear once the quiet period above is reached. 0 clears every active warning at once; any other number clears just that many, oldest first.')}
      ${num('cp-dq', 'disqualifyAt', 'Disqualified from loot at (active warnings)', 0, 20, 'Once a player has this many active warnings at the same time, they are disqualified from loot until enough of those warnings expire or get removed.')}
      ${check('mandatoryOnly', 'Only mandatory events count', 'When on, only events marked Mandatory count toward no-shows, unanswered events and attendance percentage. Optional events are ignored for every rule above.')}
      ${check('loaNeedsApproval', 'Leave of absence needs approval', "When on, a player's requested leave of absence has to be approved by an officer before it excuses them from these rules. When off, leave is approved automatically.")}
      ${check('enabled', 'Rules switched on', 'Turns this whole system on or off. When off, nothing on this page does anything: no pop-ups, no automatic warnings, no disqualification.')}
      <button class="btn primary">Save rules</button>
    </form>
    <div style="margin-top:16px;padding-top:14px;border-top:1px solid var(--line)">
      ${c.pausedUntil && Date.parse(c.pausedUntil) > Date.now()
        ? `<div class="rule-row"><span>Paused until <b>${fmtShort(c.pausedUntil)}</b> - resumes on its own, or now:</span><button class="btn sm" data-act="warn-resume">Resume now</button></div>`
        : `<form data-form="warn-pause" class="link-row"><label for="cp-pause-h" class="muted small" style="margin:0">Pause everything above for</label>
            <input id="cp-pause-h" name="hours" type="number" min="1" max="720" value="24" style="max-width:90px"><span class="muted small">hours</span>
            <button class="btn sm">Pause</button></form>
           <div class="muted small" style="margin-top:4px">Resumes on its own once that time is up - no need to remember to switch it back on.</div>`}
    </div></div>`;
}
FORMS['warn-pause'] = (f, fd) => act(() => api('/api/admin/compliance/pause', 'POST', { hours: fd.hours }), 'Paused');
ACTIONS['warn-resume'] = () => act(() => api('/api/admin/compliance/resume', 'POST', {}), 'Resumed');
FORMS.compliance = (f, fd) => {
  const body = { ...fd, mandatoryOnly: f.elements.mandatoryOnly.checked, loaNeedsApproval: f.elements.loaNeedsApproval.checked, enabled: f.elements.enabled.checked };
  act(() => api('/api/admin/compliance', 'PUT', body), 'Saved');
};

ACTIONS['app-decide'] = (el, d) => {
  const note = prompt(d.d === 'accept' ? 'A welcome note for the new member (optional)' : 'What should the applicant know? (optional)', '');
  if (note === null) return;
  act(async () => { const r = await api('/api/applications/' + d.id, 'PUT', { decision: d.d, note }); if (r.roleResult && r.roleResult !== 'given') toast('Accepted, but the Discord role could not be given: ' + r.roleResult, true); }, d.d === 'accept' ? 'Accepted. They are a member now and their character is on the roster.' : 'Rejected');
};

/* ================= applying to the guild (for people who are not members yet) ================= */
VIEWS.apply = () => {
  const a = S.application, ap = S.settings.applications || {};
  const head = `<div class="page-head"><div><h1>Apply to ${esc(guildName())}</h1><div class="muted">You are signed in as ${esc(S.user.name)}. Members of the guild see everything here, you can only send an application for now.</div></div></div>`;
  if (a && a.status === 'pending') {
    return `${head}<div class="panel"><h3>Your application is with the leadership</h3><div class="muted small" style="margin:-4px 0 10px">Sent ${fmtShort(a.at)}. This page updates by itself when they have decided.</div>
      <div><b>${esc(a.character.name)}</b> ${roleChip(a.character.role)} <span class="muted">${esc(classFor(a.character.primaryWeapon, a.character.secondaryWeapon) || '')}</span></div>
      <div style="white-space:pre-wrap;margin:8px 0 14px">${esc(a.about)}</div><button class="btn" data-act="app-withdraw" data-id="${a.id}">Withdraw the application</button></div>`;
  }
  if (!ap.enabled) return `${head}<div class="empty">Applications are closed at the moment.</div>`;
  return `${head}
  ${a && a.status === 'rejected' ? `<div class="warn-banner" style="margin-bottom:16px"><b>Your last application was not accepted.</b>${a.note ? `<div>${esc(a.note)}</div>` : ''}<div class="muted small">You can send a new one.</div></div>` : ''}
  ${ap.intro ? `<div class="panel" style="margin-bottom:16px;white-space:pre-wrap">${esc(ap.intro)}</div>` : ''}
  <div class="panel"><h3>Your application</h3>
    <form data-form="application">
      <div class="row"><div class="field"><label for="ap-c">Character name</label><input id="ap-c" name="characterName" required minlength="2" maxlength="40"></div>
        <div class="field"><label for="ap-r">Role</label><select id="ap-r" name="role">${opts(S.cfg.roles, S.cfg.roles[0])}</select></div></div>
      <div class="row"><div class="field"><label for="ap-p">Primary weapon</label><select id="ap-p" name="primaryWeapon">${opts(S.cfg.weapons, '', 'None')}</select></div>
        <div class="field"><label for="ap-s">Secondary weapon</label><select id="ap-s" name="secondaryWeapon">${opts(S.cfg.weapons, '', 'None')}</select></div></div>
      <div class="muted small" id="class-preview" style="margin:-4px 0 10px">Class: pick two different weapons</div>
      <div class="row"><div class="field"><label for="ap-g">Gear score</label><input id="ap-g" name="gearScore" type="number" min="0"></div>
        <div class="field"><label for="ap-l">Watermark</label><input id="ap-l" name="level" type="number" min="0" max="99"></div></div>
      <div class="field"><label for="ap-q">Questlog link (optional)</label><input id="ap-q" name="questlog" type="url" maxlength="300" placeholder="https://..."></div>
      <div class="field"><label for="ap-a">About you</label><textarea id="ap-a" name="about" required minlength="10" maxlength="1000" style="min-height:130px" placeholder="Who you are, what you play, how much time you have, why our guild"></textarea></div>
      <button class="btn primary">Send application</button></form></div>`;
};
FORMS.application = (f, fd) => act(async () => { await api('/api/applications', 'POST', fd); }, 'Sent. The leadership will look at it.');
ACTIONS['app-withdraw'] = (el, d) => { if (confirm('Withdraw your application?')) act(() => api('/api/applications/' + d.id, 'DELETE'), 'Withdrawn'); };

/* ================= Mercenary signup: a non-member who followed a "Get mercenaries" Discord link ================= */
Object.assign(UI, { mercInfo: null, mercInfoFor: null, mercEditing: false });
async function loadMercEvent(id) {
  try { UI.mercInfo = await api('/api/merc-event/' + id); } catch (e) { UI.mercInfo = { error: e.message }; }
  UI.mercInfoFor = id; render();
}
AFTER_RENDER.push((page) => { if (page === 'merc') { const { id } = route(); if (UI.mercInfoFor !== id) loadMercEvent(id); } });
VIEWS.merc = (id) => {
  const info = UI.mercInfoFor === id ? UI.mercInfo : null;
  const head = `<div class="page-head"><div><h1>Join as a mercenary</h1><div class="muted">Signed in as ${esc(S.user.name)}. This does not make you a guild member - you only show up for the one event below.</div></div></div>`;
  if (!info) return `${head}<div class="empty">Loading…</div>`;
  if (info.error) return `${head}<div class="empty">${esc(info.error)}</div>`;
  if (info.alreadyMember) return `${head}<div class="empty">This Discord account already belongs to one of our guild's characters - no need to sign up as a mercenary too.</div>`;
  const ev = info.event, m = info.character || { name: '', role: S.cfg.roles[0], primaryWeapon: '', secondaryWeapon: '', specialization: '' };
  const r = ev.mercRequest;
  const eventPanel = `<div class="panel" style="margin-bottom:16px"><h3>${esc(ev.title)}</h3>
    <div class="muted small">${fmtDate(ev.start)} · ${esc(ev.type)}</div>
    ${r ? `<div style="margin-top:8px">Looking for: ${r.overall ? `${r.overall} player${r.overall === 1 ? '' : 's'}, any class` : (r.needs || []).map((n) => `${n.count}× ${esc(n.cls)}`).join(', ')}</div>${r.note ? `<div class="muted small" style="margin-top:4px;white-space:pre-wrap">${esc(r.note)}</div>` : ''}` : ''}
  </div>`;
  // Already joined this event: a waiting hall instead of the signup form - just their status, and once an
  // officer places them, just their own party, not the full roster or anyone else's party.
  if (info.joinedThisEvent && !UI.mercEditing) {
    return `${head}${eventPanel}
    <div class="panel"><h3>You're in</h3>
      <div class="muted small" style="margin:-4px 0 10px">Signed up as <b>${esc(m.name)}</b> (${esc(m.role)}).</div>
      ${info.myParty ? `
      <div class="rule-row"><span>Party</span><b>${esc(info.myParty.name)}</b></div>
      <div class="muted small" style="margin:6px 0 2px">With you:</div>
      ${info.myParty.members.map((p) => `<div class="rule-row">${p.leader ? '👑 ' : ''}<b>${esc(p.name)}</b><span class="muted small">${esc(p.role)}</span></div>`).join('')}`
        : `<div class="muted small">Waiting to be placed into a party. Check back here, or watch for a Discord message once parties are posted.</div>`}
      <button class="btn sm" style="margin-top:12px" data-act="merc-edit-toggle">Change my details</button>
    </div>`;
  }
  return `${head}${eventPanel}
  <div class="panel"><h3>${info.character ? 'Welcome back - confirm your character' : 'Your character for this event'}</h3>
    ${info.character ? '<div class="muted small" style="margin:-4px 0 10px">You signed up with us before. Change anything that is different, or just join as-is.</div>' : ''}
    <form data-form="merc-signup" data-id="${ev.id}">
      <div class="row"><div class="field"><label>Character name</label><input name="name" value="${esc(m.name)}" required maxlength="40"></div>
        <div class="field"><label>Role</label><select name="role">${opts(S.cfg.roles, m.role)}</select></div></div>
      <div class="row"><div class="field"><label>Primary weapon</label><select name="primaryWeapon">${opts(S.cfg.weapons, m.primaryWeapon, 'None')}</select></div>
        <div class="field"><label>Secondary weapon</label><select name="secondaryWeapon">${opts(S.cfg.weapons, m.secondaryWeapon, 'None')}</select></div></div>
      <div class="muted small" id="class-preview" style="margin:-4px 0 10px">${esc(classPreviewText(m.primaryWeapon, m.secondaryWeapon))}</div>
      <div class="field"><label>Specialization (optional)</label><input name="specialization" value="${esc(m.specialization || '')}" maxlength="40"></div>
      <div class="row"><div class="field"><label>Gear score</label><input name="gearScore" type="number" min="0" value="${m.gearScore || ''}"></div>
        <div class="field"><label>Watermark</label><input name="level" type="number" min="0" max="99" value="${m.level || ''}"></div></div>
      <div class="link-row">${info.joinedThisEvent ? '<button type="button" class="btn" data-act="merc-edit-toggle">Cancel</button>' : ''}<button class="btn primary">${info.character ? 'Confirm and join' : 'Join this event'}</button></div>
    </form>
  </div>`;
};
ACTIONS['merc-edit-toggle'] = () => { UI.mercEditing = !UI.mercEditing; render(); };
FORMS['merc-signup'] = (f, fd, id) => act(async () => { await api('/api/merc-signup/' + id, 'POST', fd); UI.mercInfoFor = null; UI.mercEditing = false; }, 'Joined. The officers can see you in the party board now.');

// A guest class coach: someone outside the guild entirely, here only to review VODs for one class. B04 (hotfix.3):
// joining needs a personal, single-use invitation from an officer; the class is set by that invitation and only an
// officer can change it afterwards.
VIEWS['guest-coach'] = () => {
  const head = `<div class="page-head"><div><h1>Guest class coach</h1><div class="muted">Signed in as ${esc(S.user.name)}. This does not make you a guild member - you only get access to VODs for your class.</div></div></div>`;
  if (S.isCoach && S.myGuestCoachClass) {
    return `${head}<div class="panel"><h3>You're coaching ${esc(S.myGuestCoachClass)} players</h3>
      <div class="muted small" style="margin:-4px 0 10px">You can see their VODs, add coaching points and drawings, and write review notes. To coach a different class, ask an officer.</div>
      <div class="link-row"><a href="#/vods" class="btn sm primary">Go to VODs</a></div>
    </div>`;
  }
  return `${head}<div class="panel"><h3>You need an invitation</h3>
    <div class="muted small" style="margin:-4px 0 10px">Guest coaches join through a personal invitation link from one of our officers. Open the link you were sent and sign in with Discord.</div>
  </div>`;
};
// Someone already signed in who opens an invitation link: the same Discord sign-in, started from here.
VIEWS['guest-invite'] = () => `<div class="page-head"><div><h1>Guest coach invitation</h1></div></div><div class="panel"><p class="muted">Sign in with Discord through this invitation to become a guest coach. The invitation can be used once.</p>
  <div class="link-row"><button class="btn primary" data-act="guest-invite-start">Continue with Discord</button></div><p class="muted small" id="login-err"></p></div>`;

/* ================= Admin: the Discord bot, the channel for party pictures, applications ================= */
UI.dcheck = null;
const okMark = (ok, text, bad, optional) => `<div class="chk ${ok ? 'good' : optional ? 'info' : 'bad'}"><span>${ok ? '✓' : optional ? 'i' : '✗'}</span><div>${text}${!ok && bad ? `<div class="muted small">${esc(bad)}</div>` : ''}</div></div>`;
function discordAdmin() {
  const st = S.settings, pp = st.partyPost || {}, ap = st.applications || {}, c = UI.dcheck;
  const chans = c ? c.channels : [];
  const selected = pp.channelId;
  const options = [...(selected && !chans.some((x) => x.id === selected) ? [{ id: selected, name: pp.channelName || selected }] : []), ...chans];
  const mentioned = pp.mentionRoleIds || [];
  // c is null until the roles have actually been checked (either by hand or by the auto-check below), so a saved
  // role must not be called "not found" before that - that only means "not found yet", not "this role is gone".
  const roleOptions = !c ? mentioned.map((id) => ({ id, name: id + ' (checking...)' }))
    : [...c.roles, ...mentioned.filter((id) => !c.roles.some((r) => r.id === id)).map((id) => ({ id, name: id + ' (not found on the server - a deleted role?)' }))];
  return `<div class="panel"><h3>Discord: bot, party pictures and applications</h3>
    <div class="muted small" style="margin:-6px 0 10px">The bot is the Discord account this app uses. It is a <b>bot user</b> you create for free in the Discord Developer Portal (see the README, "Discord setup"). An ordinary Discord account cannot be used, because Discord forbids that.</div>
    <div class="link-row"><button class="btn" data-act="dcheck">Check the connection</button><span class="muted small">Looks up the bot, your server, its channels and its roles.</span></div>
    ${c ? `<div class="chk-list">
      ${okMark(c.login, 'Sign in with Discord is set up', 'Set DISCORD_CLIENT_ID, DISCORD_CLIENT_SECRET, DISCORD_GUILD_ID and PUBLIC_URL in the .env file.')}
      ${okMark(c.bot, 'Bot token is set', 'Set DISCORD_BOT_TOKEN in the .env file.')}
      ${c.bot ? okMark(!!c.botUser, c.botUser ? `The bot is <b>${esc(c.botUser.name)}</b>` : 'The bot token was not accepted', c.botError) : ''}
      ${c.bot ? okMark(!!c.guild, c.guild ? `The bot is in your server <b>${esc(c.guild.name)}</b>` : 'The bot is not in your server yet', c.guildError) : ''}
      ${c.bot && c.guild ? okMark(chans.length > 0, `${chans.length} text ${chans.length === 1 ? 'channel' : 'channels'} found`, c.channelsError || 'The bot sees no text channels. Check its role permissions.') : ''}
      ${okMark(c.memberRole, c.memberRole ? 'A member role is set (DISCORD_MEMBER_ROLE_ID): accepted applicants in the server get it' : 'No member role set: being in the Discord server is enough to be a member', '', true)}
      ${okMark(c.publicKeySet, c.publicKeySet ? `Public Key is set (reminder/test buttons can answer in Discord) - fingerprint <code>${esc(c.publicKeyFingerprint)}</code>` : 'No Public Key set: reminder and test buttons will show "This interaction failed" until DISCORD_PUBLIC_KEY is set (see README "Discord setup" step 8)', '', !c.publicKeySet)}
      ${c.redirectUri ? `<div class="small muted">Redirect address for the Discord application: <code>${esc(c.redirectUri)}</code></div>` : ''}
      ${c.inviteUrl ? `<div class="small" style="margin-top:6px">Invite the bot to your server: <a href="${esc(c.inviteUrl)}" target="_blank" rel="noopener noreferrer">invite link</a> (view channels, send messages, attach files) · <a href="${esc(c.inviteUrlWithRoles)}" target="_blank" rel="noopener noreferrer">the same plus "Manage Roles"</a> if the bot should give the member role to accepted applicants.</div>` : ''}</div>` : ''}
    <h4 class="sub-head" style="margin-top:18px">Party pictures</h4>
    <form data-form="dpost"><div class="row"><div class="field"><label for="dc-ch">Channel</label><select id="dc-ch" name="channelId"><option value="">${chans.length || selected ? 'No channel chosen' : 'Press "Check the connection" to load your channels'}</option>${options.map((x) => `<option value="${esc(x.id)}" ${x.id === selected ? 'selected' : ''}>#${esc(x.name)}</option>`).join('')}</select></div></div>
      <div class="field"><label for="dc-tx">Text that goes with the picture</label><textarea id="dc-tx" name="text" maxlength="1500" style="min-height:90px">${esc(pp.text || '')}</textarea>
        <div class="muted small">You can use {event}, {type}, {date}, {time}, {parties} and {link} (the link to the event). Whoever posts can still change the text.</div></div>
      <div class="field"><label>@-mention these roles on every party announcement (optional)</label>
        ${roleOptions.length ? roleOptions.map((r) => `<label class="tagpick"><input type="checkbox" name="mrole" value="${esc(r.id)}" ${mentioned.includes(r.id) ? 'checked' : ''}> ${esc(r.name)}</label>`).join('')
          : '<div class="muted small">Press "Check the connection" above to see your server\'s roles.</div>'}
        <div class="muted small" style="margin-top:2px">Up to 10. None ticked = no mention, exactly as before.</div></div>
      <label class="tagpick"><input type="checkbox" name="deletePrevious" ${pp.deletePrevious ? 'checked' : ''}> Delete the last party announcement message before posting a new one, so the channel only ever shows the latest one</label>
      <div class="link-row" style="margin-top:10px"><button class="btn primary">Save</button><button type="button" class="btn" data-act="dtest">Send a test message to this channel</button></div></form>
    <h4 class="sub-head" style="margin-top:18px">Applications</h4>
    <form data-form="dapps">
      <label class="tagpick"><input type="checkbox" name="enabled" ${ap.enabled ? 'checked' : ''}> People who are not in our Discord server (or lack the member role) can sign in with Discord and apply. Without this they are turned away.</label>
      <div class="field"><label for="da-in">Text above the application form</label><textarea id="da-in" name="intro" maxlength="1500" style="min-height:80px">${esc(ap.intro || '')}</textarea></div>
      <div class="field"><label for="da-iv">Invite link to your Discord server (sent to accepted people who are not in it yet)</label><input id="da-iv" name="inviteUrl" type="url" value="${esc(ap.inviteUrl || '')}" maxlength="300" placeholder="https://discord.gg/..."></div>
      <button class="btn primary">Save</button></form>
  </div>`;
}
// The daily schedule post's own settings - its own top-level panel (not nested inside the Discord panel above),
// so the "every admin section is a dropdown" pass near the bottom of this file turns it into its own separate
// collapsible entry. Reuses the same channel/role data "Check the connection" (in the Discord panel) already
// loaded (UI.dcheck), same as mercenariesAdmin below does for its own, separate settings.
function dailyScheduleAdmin() {
  const dp = S.settings.dailySchedulePost || {}, c = UI.dcheck;
  const chans = c ? c.channels : [];
  const selected = dp.channelId;
  const options = [...(selected && !chans.some((x) => x.id === selected) ? [{ id: selected, name: dp.channelName || selected }] : []), ...chans];
  const mentioned = dp.mentionRoleIds || [];
  const roleOptions = !c ? mentioned.map((id) => ({ id, name: id + ' (checking...)' }))
    : [...c.roles, ...mentioned.filter((id) => !c.roles.some((r) => r.id === id)).map((id) => ({ id, name: id + ' (not found on the server - a deleted role?)' }))];
  const hours = Array.from({ length: 24 }, (_, h) => h);
  return `<div class="panel"><h3>Daily schedule post</h3>
    <div class="muted small" style="margin:-6px 0 10px">A banner message, then one message per event for that game day, each with its own ✅/❌ buttons directly below it. Everyone sees the same live going/can't/no-reply counts on each event's message, updated the moment anyone answers; each click also gets a private confirmation only that person sees. "Today" flips over at 4am (the game's own daily reset), same as the Daily Schedule dashboard panel. Press "Check the connection" in the Discord panel above to load your channels and roles here.</div>
    <form data-form="dschedpost"><div class="row"><div class="field"><label for="ds-ch">Channel</label><select id="ds-ch" name="channelId"><option value="">${chans.length || selected ? 'No channel chosen' : 'Press "Check the connection" above to load your channels'}</option>${options.map((x) => `<option value="${esc(x.id)}" ${x.id === selected ? 'selected' : ''}>#${esc(x.name)}</option>`).join('')}</select></div>
      <div class="field"><label for="ds-hr">Post automatically at</label><select id="ds-hr" name="postHour">${hours.map((h) => `<option value="${h}" ${h === (dp.postHour ?? 8) ? 'selected' : ''}>${String(h).padStart(2, '0')}:00</option>`).join('')}</select></div></div>
    <div class="field"><label>@-mention these roles on the banner message (optional)</label>
      ${roleOptions.length ? roleOptions.map((r) => `<label class="tagpick"><input type="checkbox" name="dsrole" value="${esc(r.id)}" ${mentioned.includes(r.id) ? 'checked' : ''}> ${esc(r.name)}</label>`).join('')
        : '<div class="muted small">Press "Check the connection" above to see your server\'s roles.</div>'}
      <div class="muted small" style="margin-top:2px">Up to 10. None ticked = no mention.</div></div>
    <label class="tagpick"><input type="checkbox" name="enabled" ${dp.enabled ? 'checked' : ''}> Post automatically every day</label>
    <div class="muted small" style="margin:4px 0 10px">${dp.lastPostedDay ? `Last posted/refreshed for game day ${esc(dp.lastPostedDay)}.` : 'Never posted yet.'}</div>
    <div class="link-row"><button class="btn primary">Save</button><button type="button" class="btn" data-act="dschedpost-now">Post today's schedule now</button></div></form>
  </div>`;
}
FORMS.dschedpost = (f, fd) => act(() => api('/api/admin/discord', 'PUT', {
  dailySchedulePost: {
    channelId: fd.channelId, channelName: f.elements.channelId.selectedOptions[0] ? f.elements.channelId.selectedOptions[0].textContent.replace(/^#/, '') : '',
    mentionRoleIds: [...f.querySelectorAll('input[name=dsrole]:checked')].map((i) => i.value),
    enabled: f.elements.enabled.checked, postHour: Number(fd.postHour),
  },
}), 'Saved');
ACTIONS['dschedpost-now'] = () => act(async () => {
  const r = await api('/api/admin/discord/daily-schedule/post-now', 'POST');
  if (!r.ok) throw new Error(r.error || 'The post was not sent.');
}, 'Posted. Look in that channel.');
// Mercenaries: outside players who help fill a roster for one event. They carry a different Discord role from
// regular guild members - picking it here is what "Get mercenaries" (on an event) pings when asking for help.
// Reuses the same channel/role data "Check the connection" above already loaded (UI.dcheck); no separate check.
function mercenariesAdmin() {
  const mc = S.settings.mercenaries || {}, c = UI.dcheck;
  const chans = c ? c.channels : [];
  const chanOptions = [...(mc.channelId && !chans.some((x) => x.id === mc.channelId) ? [{ id: mc.channelId, name: mc.channelName || mc.channelId }] : []), ...chans];
  const roles = !c ? (mc.roleId ? [{ id: mc.roleId, name: mc.roleName || (mc.roleId + ' (checking...)') }] : [])
    : (mc.roleId && !c.roles.some((r) => r.id === mc.roleId) ? [{ id: mc.roleId, name: (mc.roleName || mc.roleId) + ' (not found on the server - a deleted role?)' }] : []).concat(c.roles);
  return `<div class="panel"><h3>Mercenaries</h3>
    <div class="muted small" style="margin:-6px 0 10px">Players from other guilds who help fill the roster for one event. They sign in with Discord but are never guild
      members: they do not appear on the Member page or anywhere else, only in the party board of the event they signed up for, marked "Merc". An officer removes them
      whenever they like; nothing happens automatically.</div>
    <form data-form="mercset" class="rules-stack">
      <div class="rule-field"><label for="mc-ch">Channel to ask in</label><select id="mc-ch" name="channelId"><option value="">${chans.length || mc.channelId ? 'No channel chosen' : 'Press "Check the connection" above to load your channels'}</option>${chanOptions.map((x) => `<option value="${esc(x.id)}" ${x.id === mc.channelId ? 'selected' : ''}>#${esc(x.name)}</option>`).join('')}</select></div>
      <div class="rule-field"><label for="mc-role">Role to @-mention</label><div class="muted small" style="margin:2px 0 6px">The role your mercenaries carry on this Discord server - not the regular member role.</div><select id="mc-role" name="roleId"><option value="">${roles.length ? 'No role chosen' : 'Press "Check the connection" above to load your roles'}</option>${roles.map((r) => `<option value="${esc(r.id)}" ${r.id === mc.roleId ? 'selected' : ''}>${esc(r.name)}</option>`).join('')}</select></div>
      <button class="btn primary">Save</button>
    </form>
  </div>`;
}
// Officer status comes from .env (DISCORD_OFFICER_ROLE_IDS / DISCORD_OFFICER_USER_IDS) and is checked once at
// sign-in. This panel adds two more ways to grant it, without touching .env or restarting the server - a
// Discord role (reuses the same role data "Check the connection" above loaded) or specific players directly.
function officersAdmin() {
  const st = S.settings, roleIds = st.officerRoleIds || [], userIds = st.officerUserIds || [], c = UI.dcheck;
  const allRoles = !c ? roleIds.map((id) => ({ id, name: id + ' (checking...)' }))
    : [...c.roles, ...roleIds.filter((id) => !c.roles.some((r) => r.id === id)).map((id) => ({ id, name: id + ' (not found on the server - a deleted role?)' }))];
  // P1 (r8 item 11): officer grant management is administrator-only. Visibility only - the server enforces needAdmin.
  if (!(S.user && S.user.isAdmin === true)) return `<div class="panel"><h3>Officers</h3>
    <div class="muted small" style="margin:-6px 0 10px">Only GuildHub administrators can change which Discord roles and players are officers.</div>
    <div class="muted small">${roleIds.length} extra officer role(s) and ${userIds.length} individually chosen officer(s) are set here, plus anything set in the server's .env file.</div>
  </div>`;
  // r9 item 9: a non-officer administrator may not receive every player (an applicant-state account gets none); saving a
  // picker that does not list every chosen officer would silently drop them, so the form is shown only when it is complete.
  { const known = new Set(allPlayers().map((p) => p.key));
    if (userIds.some((id) => !known.has(id))) return `<div class="panel"><h3>Officers</h3>
    <div class="muted small">${roleIds.length} extra officer role(s) and ${userIds.length} individually chosen officer(s) are set here. Not every chosen officer is in this account's player list, so the form cannot be edited from this view.</div>
  </div>`; }
  return `<div class="panel"><h3>Officers</h3>
    <div class="muted small" style="margin:-6px 0 10px">Officer status is decided when someone signs in, from Discord roles or players picked here, plus anything set in the
      server's .env file. A change here applies the next time that person signs in, not immediately to someone already signed in.</div>
    <form data-form="officers">
      <label><b>Discord roles that make someone an officer</b></label>
      ${allRoles.length ? allRoles.map((r) => `<label class="tagpick"><input type="checkbox" name="orole" value="${esc(r.id)}" ${roleIds.includes(r.id) ? 'checked' : ''}> ${esc(r.name)}</label>`).join('')
        : '<div class="muted small">Press "Check the connection" above to see your server\'s roles.</div>'}
      <div class="muted small" style="margin:4px 0 14px">Up to 10. None ticked here just means nothing extra beyond .env.</div>
      <label><b>Specific players who are always officers</b></label>
      <div class="muted small" style="margin:2px 0 6px">Only players who have signed in before can be picked.</div>
      ${playerPickerFor('ouser', userIds)}
      <button class="btn primary" style="margin-top:10px">Save</button>
    </form>
  </div>`;
}
// A coach is a narrower role than officer: granted the same way (role or specific player), but only ever
// matters for VOD review - linking a coach to the students they review happens right below it, since the two
// settings are only ever useful together.
function coachesAdmin() {
  const st = S.settings, roleIds = st.coachRoleIds || [], userIds = st.coachUserIds || [], c = UI.dcheck;
  const allRoles = !c ? roleIds.map((id) => ({ id, name: id + ' (checking...)' }))
    : [...c.roles, ...roleIds.filter((id) => !c.roles.some((r) => r.id === id)).map((id) => ({ id, name: id + ' (not found on the server - a deleted role?)' }))];
  const coaches = (S.users || []).filter((u) => u.coach).sort((a, b) => a.name.localeCompare(b.name));
  const classes = (S.cfg.classes || []).map((c) => c.name).sort((a, b) => a.localeCompare(b));
  const links = st_coachLinks();
  return `<div class="panel"><h3>Coaches</h3>
    <div class="muted small" style="margin:-6px 0 10px">Coach status is decided when someone signs in, from Discord roles or players picked here, plus anything set in the
      server's .env file. Specific-player coach assignments take effect immediately, including for people already signed in. Discord-role assignments are refreshed when Discord sign-in updates their roles. A coach does not get officer
      permissions from this alone - it only ever matters for reviewing the VODs of the students linked to them below.</div>
    <form data-form="coaches">
      <label><b>Discord roles that make someone a coach</b></label>
      ${allRoles.length ? allRoles.map((r) => `<label class="tagpick"><input type="checkbox" name="crole" value="${esc(r.id)}" ${roleIds.includes(r.id) ? 'checked' : ''}> ${esc(r.name)}</label>`).join('')
        : '<div class="muted small">Press "Check the connection" above (in the Discord panel) to see your server\'s roles.</div>'}
      <div class="muted small" style="margin:4px 0 14px">Up to 10. None ticked here just means nothing extra beyond .env.</div>
      <label><b>Specific players who are always coaches</b></label>
      <div class="muted small" style="margin:2px 0 6px">Only players who have signed in before can be picked.</div>
      ${playerPickerFor('cuser', userIds)}
      <button class="btn primary" style="margin-top:10px">Save</button>
    </form>
    <div class="muted small" style="margin:16px 0 8px;padding-top:14px;border-top:1px solid var(--line)"><b>Which classes each coach reviews</b></div>
    <div class="muted small" style="margin:-4px 0 10px">Linked by class, not by player - whoever is currently playing that class is automatically that coach's student, so this never needs updating as people join, leave, or switch classes.</div>
    ${coaches.length ? `<form data-form="coach-link" class="link-row">
      <select name="coach" aria-label="Coach">${coaches.map((u) => `<option value="${esc(u.id)}">${esc(u.name)}</option>`).join('')}</select>
      <select name="class" aria-label="Class">${classes.map((c) => `<option value="${esc(c)}">${esc(c)}</option>`).join('')}</select>
      <button class="btn sm primary">Link</button>
    </form>` : '<div class="muted small">No coaches yet - grant coach status above first.</div>'}
    ${links.length ? links.map((l) => `<div class="rule-row"><span><b>${esc(nameOfUser(l.coach))}</b> coaches <b>${esc(l.class)}</b> players</span><button class="btn sm danger" data-act="coach-unlink" data-id="${l.id}">Remove</button></div>`).join('')
      : (coaches.length ? '<div class="muted small">No classes linked yet.</div>' : '')}
  </div>`;
}
// ---------------------------------------------------------------- Gear Threads: screenshot topics
// The admin-configurable list the user asked for ("I want to add more and more over time") - each topic gets
// its own screenshot+note slot on the swipeable strip at the top of every player's gear thread (see
// gearScreensHtml() in geargear.js). Kept by stable id (not label) server-side specifically so a rename here
// never orphans a screenshot already uploaded under the old name - see server-geargear.js's own comment.
function gearSectionsAdmin() {
  const list = S.gearSectionTypes || [];
  return `<div class="panel"><h3>Gear Threads: screenshot topics</h3>
    <div class="muted small" style="margin:-6px 0 10px">Each topic below gets its own screenshot + note slot on every player's gear thread. Renaming a topic keeps whatever is already uploaded under it; removing one deletes it everywhere, for every player, for good.</div>
    ${list.length ? list.map((t, i) => `<form data-form="gear-section-rename" data-id="${t.id}" class="rule-row">
      <input name="label" value="${esc(t.label)}" maxlength="40" required style="flex:1" aria-label="Topic name">
      <button class="btn sm" type="button" data-act="gear-section-move" data-id="${t.id}" data-dir="up" ${i === 0 ? 'disabled' : ''} aria-label="Move up">&uarr;</button>
      <button class="btn sm" type="button" data-act="gear-section-move" data-id="${t.id}" data-dir="down" ${i === list.length - 1 ? 'disabled' : ''} aria-label="Move down">&darr;</button>
      <button class="btn sm primary">Save</button>
      <button class="btn sm danger" type="button" data-act="gear-section-remove" data-id="${t.id}">Remove</button>
    </form>`).join('') : '<div class="muted small" style="margin-bottom:10px">No screenshot topics yet - add the first one below.</div>'}
    <form data-form="gear-section-add" class="link-row" style="margin-top:10px">
      <input name="label" maxlength="40" placeholder="New topic name (e.g. Skillbar)" required>
      <button class="btn sm primary">Add topic</button>
    </form>
  </div>`;
}
FORMS['gear-section-add'] = (f, fd) => act(() => api('/api/admin/gear-sections', 'POST', { label: fd.label }), 'Topic added').then((ok) => ok && f.reset());
FORMS['gear-section-rename'] = (f, fd) => act(() => api(`/api/admin/gear-sections/${f.dataset.id}`, 'PUT', { label: fd.label }), 'Saved');
ACTIONS['gear-section-move'] = (el, d) => act(() => api(`/api/admin/gear-sections/${d.id}/move`, 'POST', { dir: d.dir }));
ACTIONS['gear-section-remove'] = (el, d) => {
  if (confirm("Remove this topic? Every player's screenshot and note under it is deleted too. This cannot be undone."))
    act(() => api(`/api/admin/gear-sections/${d.id}`, 'DELETE'), 'Removed');
};

const st_coachLinks = () => S.coachLinks || [];
const nameOfUser = (id) => { const u = (S.users || []).find((x) => x.id === id); return u ? u.name : id; };
FORMS.coaches = (f) => act(() => api('/api/admin/coaches', 'PUT', {
  roleIds: [...f.querySelectorAll('input[name=crole]:checked')].map((i) => i.value),
  userIds: [...f.querySelectorAll('input[name=cuser]:checked')].map((i) => i.value),
}), 'Saved');
FORMS['coach-link'] = (f, fd) => act(() => api('/api/admin/coach-links', 'POST', { coach: fd.coach, class: fd.class }), 'Linked');
ACTIONS['coach-unlink'] = (el, d) => act(() => api(`/api/admin/coach-links/${d.id}`, 'DELETE'), 'Removed');
// Same idea as playerPicker() (used for login notices), with its own checkbox name so the two never collide if
// both forms were ever open at once.
const playerPickerFor = (name, selected = []) => `<div class="pp"><input type="search" class="pp-filter" placeholder="Search players" aria-label="Search players"><div class="scrollbox">${allPlayers().sort((a, b) => a.name.localeCompare(b.name)).map((p) => `<label class="tagpick" data-n="${esc(p.name.toLowerCase())}"><input type="checkbox" name="${name}" value="${esc(p.key)}" ${selected.includes(p.key) ? 'checked' : ''}> ${esc(p.name)}</label>`).join('') || '<span class="muted small">No players yet.</span>'}</div></div>`;
FORMS.officers = (f) => act(() => api('/api/admin/officers', 'PUT', {
  roleIds: [...f.querySelectorAll('input[name=orole]:checked')].map((i) => i.value),
  userIds: [...f.querySelectorAll('input[name=ouser]:checked')].map((i) => i.value),
}), 'Saved');
ACTIONS['dcheck'] = () => act(async () => { UI.dcheck = await api('/api/admin/discord-check'); }, 'Checked');
FORMS.mercset = (f, fd) => act(() => api('/api/admin/mercenaries', 'PUT', {
  channelId: fd.channelId, channelName: f.elements.channelId.selectedOptions[0] ? f.elements.channelId.selectedOptions[0].textContent.replace(/^#/, '') : '',
  roleId: fd.roleId, roleName: f.elements.roleId.selectedOptions[0] ? f.elements.roleId.selectedOptions[0].textContent : '',
}), 'Saved');
FORMS.dpost = (f, fd) => act(() => api('/api/admin/discord', 'PUT', {
  partyPost: {
    channelId: fd.channelId, channelName: f.elements.channelId.selectedOptions[0] ? f.elements.channelId.selectedOptions[0].textContent.replace(/^#/, '') : '',
    text: fd.text, mentionRoleIds: [...f.querySelectorAll('input[name=mrole]:checked')].map((i) => i.value), deletePrevious: f.elements.deletePrevious.checked,
  },
}), 'Saved');
ACTIONS['dtest'] = () => {
  const sel = $('#dc-ch');
  if (!sel.value) return toast('Pick a channel first.', true);
  act(async () => { const r = await api('/api/admin/discord-test', 'POST', { channelId: sel.value }); if (!r.ok) throw new Error(r.error || 'The test message was not sent.'); }, 'Sent. Look in that channel.');
};
FORMS.dapps = (f, fd) => act(() => api('/api/admin/discord', 'PUT', { applications: { enabled: f.elements.enabled.checked, intro: fd.intro, inviteUrl: fd.inviteUrl } }), 'Saved');

/* ================= "Post to Discord": draw the parties as a picture and send it to a channel ================= */
let PARTY_IMG = '';
// maxCols caps how many party cards sit side by side. The Discord post (the default, 4) is viewed on a normal
// screen or can be zoomed in Discord itself; the mobile "View parties" popup instead forces 1 (see ACTIONS
// below), so each card gets the image's full width and the text stays a readable size once the dialog scales
// the image down to fit a phone screen - cramming 3-4 narrow columns into a 340px-wide dialog would make the
// player names and classes too small to read, which defeats the entire point of a mobile-friendly view.
async function renderPartiesImage(ev, { maxCols = 4, showUnplaced = true } = {}) {
  if (document.fonts && document.fonts.ready) await document.fonts.ready;
  const css = getComputedStyle(document.documentElement);
  const roleCol = (role) => css.getPropertyValue('--role' + (Math.max(0, S.cfg.roles.indexOf(role)) % 5)).trim() || '#8b95a7';
  const accent = css.getPropertyValue('--accent').trim() || '#ac2d4c';
  const sans = '"Source Sans 3", system-ui, "Segoe UI", Arial, sans-serif', serif = 'Marcellus, "Palatino Linotype", Georgia, serif';   // C03/O15: the locally hosted original fonts
  const parties = ev.parties;
  const wIcons = {};
  await Promise.all(Object.keys(WEAPON_ICONS).map((n) => new Promise((res) => { const im = new Image(); im.onload = () => { wIcons[n] = im; res(); }; im.onerror = () => res(); im.src = WEAPON_ICONS[n]; })));
  // A member only counts as locked in for THIS event once they've confirmed (mercenaries are always treated as
  // confirmed, same rule the live board's partyCard() uses) - everyone else in the preset's member list is still
  // just a placeholder slot, not a real attendee, so the picture posted to Discord shows ONLY attending players:
  // no row, no footer, nothing naming them at all - a clean view of who is actually locked in. Precomputed per
  // party so both the card body and its "X/Y" header count agree.
  const attendingOf = (p) => p.members.filter((id) => { const m = byId(S.members, id); return m && (m.mercenary || ev.rsvps[m.id] === 'yes'); });
  const cols = Math.min(maxCols, Math.max(1, parties.length)), cardW = 300, gap = 16, pad = 28, rowH = 54, slotH = 36, headH = 42, titleH = 108;
  const W = pad * 2 + cols * cardW + (cols - 1) * gap;
  const gridRows = Math.ceil(parties.length / cols);
  const measure = document.createElement('canvas').getContext('2d');
  const wrap = (g, text, max) => { const out = []; let line = ''; for (const w of text.split(' ')) { const t = line ? line + ' ' + w : w; if (g.measureText(t).width > max && line) { out.push(line); line = w; } else line = t; } if (line) out.push(line); return out; };
  const cardH = (p) => { const a = attendingOf(p).length; return headH + 4 + a * rowH + Math.max(0, (S.cfg.partySize || 6) - a) * slotH + 6; };
  const rowHeights = Array.from({ length: gridRows }, (_, r) => Math.max(...parties.slice(r * cols, r * cols + cols).map(cardH)));
  // going, but not in a party
  const placed = new Set(parties.flatMap((p) => p.members));
  const unplaced = showUnplaced ? S.members.filter((m) => m.active && ev.rsvps[m.id] === 'yes' && !placed.has(m.id)).map((m) => m.name) : [];
  measure.font = `400 15px ${sans}`;
  const unLines = unplaced.length ? wrap(measure, 'Going, but not in a party: ' + unplaced.join(', '), W - 2 * pad) : [];
  const H = pad + titleH + rowHeights.reduce((a, b) => a + b, 0) + (gridRows - 1) * gap + (unLines.length ? 16 + unLines.length * 21 : 0) + 42 + pad;
  const scale = W > 1300 ? 1.6 : 2;
  const c = document.createElement('canvas'); c.width = Math.round(W * scale); c.height = Math.round(H * scale);
  const g = c.getContext('2d'); g.scale(scale, scale); g.textBaseline = 'alphabetic';
  const fit = (text, max) => { if (g.measureText(text).width <= max) return text; let t = text; while (t.length > 1 && g.measureText(t + '…').width > max) t = t.slice(0, -1); return t + '…'; };
  const rr = (x, y, w, h, r) => { g.beginPath(); if (g.roundRect) g.roundRect(x, y, w, h, r); else g.rect(x, y, w, h); };
  g.fillStyle = '#101015'; g.fillRect(0, 0, W, H);
  // title. A single narrow column (the mobile "View parties" popup) has no room to also reserve space for the
  // guild name on the same line without crushing the title down to a couple of letters - so a narrow canvas
  // drops the guild name (the app already makes it obvious whose parties these are) and uses a smaller title
  // font instead, rather than truncating the event's own title into something unreadable.
  const narrow = cols === 1;
  g.fillStyle = accent; g.fillRect(pad, pad, 52, 4);
  g.fillStyle = '#ebe5e3'; g.font = `400 ${narrow ? 26 : 34}px ${serif}`; g.fillText(fit(ev.title, W - 2 * pad - (narrow ? 0 : 200)), pad, pad + (narrow ? 38 : 46));
  g.fillStyle = '#a39499'; g.font = `400 17px ${sans}`;
  const total = parties.reduce((a, p) => a + attendingOf(p).length, 0);
  g.fillText(`${fmtDate(ev.start)}  ·  ${ev.type}  ·  ${parties.length} ${parties.length === 1 ? 'party' : 'parties'}, ${total} players`, pad, pad + 76);
  if (!narrow) { g.textAlign = 'right'; g.fillStyle = '#a39499'; g.font = `400 16px ${sans}`; g.fillText(guildName(), W - pad, pad + 20); g.textAlign = 'left'; }
  // parties
  let y0 = pad + titleH;
  const rowTop = []; rowHeights.forEach((h, i) => { rowTop[i] = y0; y0 += h + gap; });
  parties.forEach((p, i) => {
    const attending = attendingOf(p), size = S.cfg.partySize || 6, open = Math.max(0, size - attending.length);
    const x = pad + (i % cols) * (cardW + gap), y = rowTop[Math.floor(i / cols)], h = cardH(p);
    g.fillStyle = '#14141b'; rr(x, y, cardW, h, 12); g.fill(); g.strokeStyle = '#35323f'; g.lineWidth = 1; rr(x + .5, y + .5, cardW - 1, h - 1, 12); g.stroke();
    g.fillStyle = '#ece5f4'; g.font = `650 18px ${sans}`; g.fillText(fit(p.name, cardW - 120), x + 14, y + 27);
    const full = attending.length === size;
    g.textAlign = 'right'; g.font = `400 15px ${sans}`; g.fillStyle = full ? '#e4cf91' : '#a39cad'; g.fillText(`${full ? 'Full  ·  ' : ''}${attending.length}/${size}`, x + cardW - 14, y + 27); g.textAlign = 'left';
    g.fillStyle = '#35323f'; g.fillRect(x + 1, y + headH - 1, cardW - 2, 1);
    attending.forEach((id, j) => {
      const m = byId(S.members, id); if (!m) return;
      const eff = effectiveBuild(m, p), ry = y + headH + 4 + j * rowH, col = roleCol(eff.role), rx = x + 8, rw = cardW - 16, rh = rowH - 6;
      g.fillStyle = '#252631'; rr(rx, ry, rw, rh, 8); g.fill();
      g.globalAlpha = 0.11; g.fillStyle = col; rr(rx, ry, rw, rh, 8); g.fill(); g.globalAlpha = 1;
      g.strokeStyle = '#4a4356'; g.lineWidth = 1; rr(rx + .5, ry + .5, rw - 1, rh - 1, 8); g.stroke();
      g.fillStyle = col; rr(rx, ry + 1, 4, rh - 2, 2); g.fill();
      let nx = rx + 14;
      if (p.leader === id) {                                                       // crown
        g.fillStyle = '#e6d08a'; g.beginPath(); g.moveTo(nx, ry + 24); g.lineTo(nx, ry + 14); g.lineTo(nx + 5, ry + 19); g.lineTo(nx + 9, ry + 12); g.lineTo(nx + 13, ry + 19); g.lineTo(nx + 18, ry + 14); g.lineTo(nx + 18, ry + 24); g.closePath(); g.fill(); nx += 24;
      }
      const tag = eff.isBuild ? eff.label : '';
      g.font = `600 12px ${sans}`; const tagW = tag ? g.measureText(tag).width + 14 : 0;
      const icons = [eff.primaryWeapon, eff.secondaryWeapon].filter((n) => wIcons[n]);
      const iconsW = icons.length ? icons.length * 22 + 4 : 0;
      g.font = `650 16px ${sans}`; g.fillStyle = '#f3eff7';
      const nm = fit(m.name, rx + rw - 10 - nx - tagW - iconsW); g.fillText(nm, nx, ry + 21);
      let ix = nx + g.measureText(nm).width + 8;
      icons.forEach((n) => { g.save(); rr(ix, ry + 7, 18, 18, 4); g.clip(); g.drawImage(wIcons[n], ix, ry + 7, 18, 18); g.restore(); ix += 22; });
      if (tag) { g.font = `600 12px ${sans}`; const tw = g.measureText(tag).width; g.strokeStyle = '#ece5f4'; g.globalAlpha = .6; rr(rx + rw - 10 - tw - 10, ry + 8, tw + 10, 17, 8); g.stroke(); g.globalAlpha = 1; g.fillStyle = '#ece5f4'; g.fillText(tag, rx + rw - 10 - tw - 5, ry + 21); }
      const cls = classFor(eff.primaryWeapon, eff.secondaryWeapon), meta = [cls, eff.specialization].filter(Boolean).join(' | ') || [eff.primaryWeapon, eff.secondaryWeapon].filter(Boolean).join(' / ');
      g.fillStyle = '#ddd5e6'; g.font = `400 13px ${sans}`; g.fillText(fit(meta, rx + rw - 10 - nx), nx, ry + 39);
    });
    for (let k = 0; k < open; k++) {
      const sy = y + headH + 4 + attending.length * rowH + k * slotH, rx = x + 8, rw = cardW - 16;
      g.save(); g.setLineDash([4, 4]); g.strokeStyle = '#38313f'; rr(rx + .5, sy + .5, rw - 1, slotH - 7, 7); g.stroke(); g.restore();
      g.fillStyle = '#888092'; g.font = `400 12px ${sans}`; g.textAlign = 'center'; g.fillText(attending.length || p.members.length ? '+  Open slot' : (k === 0 ? 'Empty' : '+  Open slot'), x + cardW / 2, sy + 22); g.textAlign = 'left';
    }
  });
  let yy = y0 - gap + 16;
  if (unLines.length) { g.fillStyle = '#a39499'; g.font = `400 15px ${sans}`; unLines.forEach((l, i) => g.fillText(l, pad, yy + 14 + i * 21)); yy += unLines.length * 21 + 14; }
  g.fillStyle = '#6f6268'; g.font = `400 13px ${sans}`; g.fillText(`Made with Guild Hall · ${new Date().toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short', timeZone: TZ() })} ${tzAbbr(Date.now())}`, pad, H - pad + 6);
  return new Promise((resolve, reject) => c.toBlob((b) => (b ? resolve(b) : reject(new Error('the browser could not make the picture'))), 'image/png'));
}
const blobToDataUrl = (blob) => new Promise((res) => { const r = new FileReader(); r.onload = () => res(r.result); r.readAsDataURL(blob); });
// A read-only, single-column picture of the parties - open to every member, not just officers, since this is
// about being able to actually read the line-up on a phone, not about editing it.
// "Get mercenaries": one row per role (Tank/Healer/DPS), each with an optional class and a count - 0 means "not
// needed", so the officer only fills in what actually matters. A separate "any role" count covers "just send
// warm bodies" without having to split it across roles. Kept to fixed rows (no add/remove-row JS) on purpose -
// there are only ever three roles, so a dynamic list would be more code for no real benefit here.
// Each need is its own row (role + class + count), freely repeatable - so "2 healers: 1 Oracle, 1 Seeker" is
// two separate rows with the same role and different classes, not one row trying to cover both at once.
// No separate Tank/Healer/DPS picker here - the class name itself (Oracle, Crusader, ...) already says what it
// is, and there is no reliable "which role is this class" data to filter by anyway, so a second dropdown would
// just be guesswork dressed up as a filter.
const mercNeedRow = (cls, count) => `<div class="row merc-need-row" style="align-items:end;margin-bottom:8px">
  <div class="field" style="flex:1"><label>Class</label><select class="mn-cls" aria-label="Class">${opts(S.cfg.classes.map((c) => c.name).sort(), cls)}</select></div>
  <div class="field" style="flex:0 0 80px"><label>Count</label><input class="mn-count" type="number" min="1" max="20" value="${count}" aria-label="Count"></div>
  <button type="button" class="btn sm danger" data-act="merc-need-remove" title="Remove this row" aria-label="Remove this row">×</button>
</div>`;
ACTIONS['merc-ask'] = (el, d) => {
  const ev = byId(S.events, d.id), mc = S.settings.mercenaries || {};
  if (!mc.channelId || !mc.roleId) return toast('Set the mercenary channel and role in Admin first.', true);
  openDialog(`<form data-form="merc-ask" data-id="${ev.id}"><h2>Get mercenaries for ${esc(ev.title)}</h2>
    <div class="field"><label for="ma-overall">Just need players, any class</label><input id="ma-overall" name="overall" type="number" min="0" max="50" value="0"></div>
    <div class="muted small" style="margin:4px 0 10px">Or ask for specific classes below. Add a row for each class you need.</div>
    <div id="merc-needs"></div>
    <button type="button" class="btn sm" data-act="merc-need-add" style="margin-bottom:10px">+ Add a class you need</button>
    <div class="field"><label for="ma-note">Note (optional)</label><textarea id="ma-note" name="note" maxlength="300" style="min-height:60px" placeholder="Anything else they should know"></textarea></div>
    <div class="muted small" style="margin-bottom:10px">Posts in #${esc(mc.channelName || mc.channelId)} and pings ${esc(mc.roleName || 'the mercenary role')}, with a link for them to sign in and join.</div>
    <div class="dlg-actions"><button type="button" class="btn" data-act="dlg-close">Cancel</button><button class="btn primary">Ask for help</button></div></form>`);
};
ACTIONS['merc-need-add'] = (el) => { $('#merc-needs').insertAdjacentHTML('beforeend', mercNeedRow(S.cfg.classes[0].name, 1)); };
ACTIONS['merc-need-remove'] = (el) => { el.closest('.merc-need-row').remove(); };
FORMS['merc-ask'] = (f, fd, id) => {
  const needs = [...f.querySelectorAll('.merc-need-row')].map((row) => ({
    cls: row.querySelector('.mn-cls').value, count: Number(row.querySelector('.mn-count').value) || 0,
  })).filter((n) => n.count > 0);
  const overall = Number(fd.overall) || 0;
  if (!overall && !needs.length) return toast('Say how many players you need, or add at least one class.', true);
  act(async () => { await api(`/api/events/${id}/merc-request`, 'POST', { overall, needs, note: fd.note }); closeDialog(); }, 'Asked for mercenaries');
};
ACTIONS['parties-view'] = async (el, d) => {
  const ev = byId(S.events, d.id);
  if (!ev || !ev.parties.length) return;
  toast('Drawing the picture...');
  let img;
  try { img = await blobToDataUrl(await renderPartiesImage(ev, { maxCols: 1 })); } catch (e) { return toast('Could not draw the picture: ' + e.message, true); }
  openDialog(`<h2>${esc(ev.title)}</h2>
    <img class="post-preview" src="${img}" alt="Parties for ${esc(ev.title)}">
    <div class="dlg-actions"><button type="button" class="btn" data-act="dlg-close">Close</button></div>`);
};
// Every party that goes out should end up with a leader - picking who relays the Shotcaller channel and the
// Attendance PIN to the rest of their party. A placeholder (partyIsPlaceholder - 3 or fewer members, same rule
// as everywhere else) never goes through the leader-check dialog below (there's no one to really ask about for
// a stand-in party), so it gets one assigned automatically and silently instead, in this same priority order:
// whichever role shows up first in the party, Tank, then DPS, then Healer.
function autoAssignLeader(p) {
  for (const role of ['Tank', 'DPS', 'Healer']) {
    const id = p.members.find((mid) => { const m = byId(S.members, mid); return m && m.role === role; });
    if (id) return id;
  }
  return p.members[0] || null;
}
// Assigns a leader (autoAssignLeader above) to every party that still needs one: placeholders always, and the
// rest too when includeNonPlaceholder is true (the officer chose "Assign leaders automatically" in the
// leader-check dialog, FORMS.postparties below). Saves through commitParties, the same optimistic-concurrency
// save every other party edit uses, so this is safe even if someone else is mid-edit on the same event. Returns
// the event with the save applied, or null if there was nothing to assign (commitParties already reported any
// failure with its own toast).
async function autoAssignMissingLeaders(ev, includeNonPlaceholder) {
  const needsAny = ev.parties.some((p) => !p.leader && (partyIsPlaceholder(p) || includeNonPlaceholder));
  if (!needsAny) return ev;
  const ok = await commitParties('event', ev.id, (parties) => {
    for (const p of parties) if (!p.leader && (partyIsPlaceholder(p) || includeNonPlaceholder)) p.leader = autoAssignLeader(p);
    return parties;
  });
  return ok ? byId(S.events, ev.id) : null;
}
ACTIONS['parties-post'] = async (el, d) => {
  let ev = byId(S.events, d.id);
  if (!ev) return;
  if (!S.cfg.botOn) return toast('The Discord bot is not set up yet. See Admin > Discord.', true);
  ev = await autoAssignMissingLeaders(ev, false);
  if (!ev) return;
  toast('Drawing the picture...');
  try { PARTY_IMG = await blobToDataUrl(await renderPartiesImage(ev)); } catch (e) { return toast('Could not draw the picture: ' + e.message, true); }
  const pp = S.settings.partyPost || {};
  let channels = [], selected = pp.channelId || '', problem = '', mentionNames = [];
  try {
    const [rc, rr] = await Promise.all([api('/api/discord/channels'), (pp.mentionRoleIds || []).length ? api('/api/discord/roles') : null]);
    channels = rc.channels;
    if (rr) mentionNames = (pp.mentionRoleIds || []).map((id) => (rr.roles.find((r) => r.id === id) || { name: id }).name);
  } catch (e) { problem = e.message; }
  // Shotcaller fields are optional and fetched separately, so a failure loading its voice-channel list only
  // turns the checkbox off (with an explanation) rather than blocking the plain Discord post above.
  let scChannels = [], scProblem = '', scLast = null;
  if (S.cfg.shotcallerOn) {
    try {
      const [rv, rs] = await Promise.all([api('/api/shotcaller/voice-channels'), api('/api/shotcaller/status')]);
      scChannels = rv.channels; scLast = rs.lastVoiceChannel || null;
    } catch (e) { scProblem = e.message; }
    if (!scChannels.length && !scProblem) scProblem = 'Could not load the voice channel list.';
  }
  // Missing leaders no longer disable the checkbox here - submitting the form (FORMS.postparties below) checks
  // for them itself and, if Shotcaller is ticked, the leader-check dialog it opens only offers "assign
  // automatically" (never "continue without them"), so a real party without a leader can no longer reach the
  // server still missing one when Shotcaller is about to need it. Party 1 (the anchor) is skipped here too -
  // see the matching comment in server-community.js's post-parties route.
  const missingLeaders = ev.parties.slice(1).filter((p) => !partyIsPlaceholder(p) && !p.leader);
  const st = S.settings.shotcaller || {};
  const candidates = (st.candidateUserIds || []).map((id) => ({ key: id, name: scName(id) })).sort((a, b) => a.name.localeCompare(b.name));
  const scLastId = scLast && scChannels.some((c) => c.id === scLast.channelId) ? scLast.channelId : (scChannels[0] || {}).id;
  const scAvailable = S.cfg.shotcallerOn && !scProblem;
  const scChecked = scAvailable && !!ev.shotcallerAutoStart;
  const when = new Date(ev.start);
  const text = (pp.text || '📋 **{event}**: parties for {date} at {time}\n{link}')
    .replace(/\{event\}/g, ev.title).replace(/\{type\}/g, ev.type).replace(/\{parties\}/g, ev.parties.length)
    .replace(/\{date\}/g, when.toLocaleDateString('en-US', { weekday: 'long', day: 'numeric', month: 'long', timeZone: TZ() })).replace(/\{time\}/g, `${fmtTime(ev.start)} ${tzAbbr(when.getTime())}`);
  openDialog(`<form data-form="postparties" data-id="${ev.id}"><h2>Post the parties to Discord</h2>
    <img class="post-preview" src="${PARTY_IMG}" alt="Preview of the picture that will be posted">
    ${problem ? `<div class="warn-line" style="margin:10px 0">Could not load your channels: ${esc(problem)} Check Admin > Discord.</div>` : ''}
    <div class="field" style="margin-top:12px"><label for="pp-ch">Channel</label><select id="pp-ch" name="channelId" required><option value="">Choose a channel</option>${channels.map((x) => `<option value="${esc(x.id)}" ${x.id === selected ? 'selected' : ''}>#${esc(x.name)}</option>`).join('')}</select></div>
    <div class="field"><label for="pp-tx">Text</label><textarea id="pp-tx" name="text" maxlength="1900" style="min-height:90px">${esc(text)}</textarea><div class="muted small">{link} becomes the link to this event.</div></div>
    ${mentionNames.length ? `<div class="muted small" style="margin:-4px 0 12px">Will also @-mention: <b>${mentionNames.map(esc).join(', ')}</b> (set in Admin > Discord).</div>` : ''}
    ${pp.deletePrevious ? `<div class="muted small" style="margin:-4px 0 12px">The last party announcement will be deleted right before this one posts (Admin > Discord).</div>` : ''}
    ${S.cfg.shotcallerOn ? `<hr style="border-color:var(--line);margin:14px 0">
    <label style="display:flex;gap:8px;align-items:center;color:var(--text);margin-bottom:10px"><input type="checkbox" name="scEnabled" id="pp-sc-on" data-act="pp-sc-toggle" ${scChecked ? 'checked' : ''} ${scAvailable ? '' : 'disabled'}> Also start Shotcaller for this event</label>
    ${scProblem ? `<div class="muted small" style="margin:-4px 0 10px">${esc(scProblem)}</div>` : ''}
    ${missingLeaders.length ? `<div class="muted small" style="margin:-4px 0 10px">${missingLeaders.map((p) => `"${esc(p.name)}"`).join(', ')} ${missingLeaders.length === 1 ? 'has' : 'have'} no leader yet. Leaders are optional for Shotcaller and attendance tracking. You can assign them before posting or continue without them.</div>` : ''}
    <div id="pp-sc-fields" class="${scChecked ? '' : 'hidden'}">
      <div class="field"><label>Voice channel (becomes Party 1 - yours)</label>
        <select name="scChannelId">${scChannels.map((c) => `<option value="${esc(c.id)}" ${c.id === scLastId ? 'selected' : ''}>🔊 ${esc(c.name)}${scLast && c.id === scLast.channelId ? ' (last used)' : ''}</option>`).join('')}</select></div>
      <div class="field"><label>Shotcaller</label>
        <select name="scDedicatedCallerId">
          <option value="">No dedicated caller - anyone can call out</option>
          ${candidates.map((c) => `<option value="${esc(c.key)}" ${c.key === st.defaultCallerId ? 'selected' : ''}>${esc(c.name)}${c.key === st.defaultCallerId ? ' (default)' : ''}</option>`).join('')}
        </select></div>
      <div class="muted small" style="margin:-4px 0 12px">Party count and channel names come from this event's parties (as they are right now). If a Shotcaller session is already running, it is stopped and replaced automatically.</div>
    </div>` : ''}
    <div class="dlg-actions"><button type="button" class="btn" data-act="dlg-close">Cancel</button><button class="btn primary" ${problem ? 'disabled' : ''}>Post it</button></div></form>`, true);
};
CHANGES['pp-sc-toggle'] = (el) => { $('#pp-sc-fields').classList.toggle('hidden', !el.checked); };
// Holds what's needed to actually post once the leader-check dialog below (or no dialog at all, when nothing's
// missing) has decided whether to auto-assign leaders first - set just before that dialog opens, read and
// cleared by its two choices, ACTIONS['leader-check-continue'] / ACTIONS['leader-check-auto'].
let PENDING_POST_PARTIES = null;
function openLeaderCheckDialog(ev, missingLeaders, scOn) {
  // "Continue without them" isn't offered at all when Shotcaller is also being started with this post - the bot
  // needs a leader for every real party to name its voice channel, so the server would refuse the whole post
  // anyway (server-community.js). Rather than let an officer pick that option and then get a confusing failure,
  // it's simply not on offer here: this post can only continue by assigning the missing ones automatically.
  openDialog(`<h2>Missing party leaders</h2>
    <p>${missingLeaders.map((p) => `"${esc(p.name)}"`).join(', ')} ${missingLeaders.length === 1 ? 'has' : 'have'} no leader yet. A party's leader is who the Shotcaller channel is named for and who relays the event's
      Attendance PIN to the rest of their party, so an unled party may not get the word in time.
      ${scOn ? "Shotcaller is being started with this post, and it needs a leader for every real party - so this can only continue by assigning the missing ones automatically." : 'Pick one of the two options below, or cancel and assign leaders yourself first.'}</p>
    <div class="dlg-actions" style="flex-wrap:wrap;justify-content:flex-end">
      <button type="button" class="btn" data-act="dlg-close">Cancel - let me assign them</button>
      ${scOn ? '' : '<button type="button" class="btn" data-act="leader-check-continue">Continue without them</button>'}
      <button type="button" class="btn primary" data-act="leader-check-auto">Assign leaders automatically</button>
    </div>`, true);
}
ACTIONS['leader-check-continue'] = () => { const fn = PENDING_POST_PARTIES; PENDING_POST_PARTIES = null; closeDialog(); if (fn) fn(false); };
ACTIONS['leader-check-auto'] = () => { const fn = PENDING_POST_PARTIES; PENDING_POST_PARTIES = null; closeDialog(); if (fn) fn(true); };
FORMS.postparties = (f, fd, id) => {
  const ev = byId(S.events, Number(id));
  if (!ev) return;
  const sel = f.elements.channelId, name = sel.selectedOptions[0] ? sel.selectedOptions[0].textContent.replace(/^#/, '') : '';
  const scOn = f.elements.scEnabled && f.elements.scEnabled.checked;
  const shotcaller = scOn ? { enabled: true, channelId: fd.scChannelId, dedicatedCallerId: fd.scDedicatedCallerId || null } : undefined;
  const opts = { text: fd.text, channelId: fd.channelId, channelName: name, scOn, shotcaller };
  // Placeholder (empty) parties are never part of this check - there's no one to really ask about for a
  // stand-in party, they always get a leader assigned silently (finishPostParties -> autoAssignMissingLeaders
  // handles that unconditionally). Party 1 (the anchor) is skipped too - see the matching comment in
  // server-community.js's post-parties route. This only asks about real parties an officer actually built.
  const missingLeaders = ev.parties.slice(1).filter((p) => !partyIsPlaceholder(p) && !p.leader);
  if (missingLeaders.length) {
    PENDING_POST_PARTIES = (autoAssign) => finishPostParties(Number(id), opts, autoAssign);
    openLeaderCheckDialog(ev, missingLeaders, false);
    return;
  }
  finishPostParties(Number(id), opts, false);
};
async function finishPostParties(id, opts, autoAssign) {
  let ev = byId(S.events, id);
  if (!ev) return;
  // Close right away and drop the old preview - nothing from here on (auto-assigning leaders, redrawing the
  // picture, the Discord post itself, or - the slow part - Shotcaller's own up-to-a-minute start) should leave
  // the dialog sitting there looking stuck. The standalone Start dialog (public/shotcaller.js) uses the same
  // close-first, report-the-outcome-in-a-toast-later approach, including flipping the shared scStarting flag so
  // the Shotcaller page shows its "Starting…" animation if that's where the officer is or goes next.
  closeDialog();
  PARTY_IMG = '';
  ev = await autoAssignMissingLeaders(ev, autoAssign);
  if (!ev) return;
  // Redraw the picture so the posted screenshot shows the crown for whoever was just assigned, instead of the
  // preview drawn before the officer made this choice.
  let image;
  try { image = await blobToDataUrl(await renderPartiesImage(ev)); } catch (e) { return toast('Could not draw the picture: ' + e.message, true); }
  if (opts.scOn) { toast('Checking relays, posting parties and starting Shotcaller…'); scStarting = true; render(); }
  try {
    const r = await api(`/api/events/${id}/post-parties`, 'POST', { image, text: opts.text, channelId: opts.channelId, channelName: opts.channelName, shotcaller: opts.shotcaller });
    dmMercsTheirParty(byId(S.events, id));   // best-effort, does not block or affect the toast above
    toast(`Posted in #${opts.channelName}`);
    if (r.shotcaller) toast(r.shotcaller.ok ? (r.shotcaller.warning || 'Shotcaller started') : `Shotcaller could not start: ${r.shotcaller.error}`, !r.shotcaller.ok);
  } catch (e) {
    toast(e.message, true);
  } finally {
    if (opts.scOn) { scStarting = false; await pollShotcaller().catch(() => {}); }
    await refresh(true).catch(() => {});
  }
}
// Every mercenary currently placed in a party gets a DM with just that one party - same picture style as the
// channel post, cropped to the one party they are actually in. One failed DM (closed DMs, etc.) does not stop
// the others; each is reported with its own quiet toast rather than one popup for the whole batch.
async function dmMercsTheirParty(ev) {
  if (!ev) return;
  const mercsPlaced = ev.parties.flatMap((p) => p.members).map((id) => byId(S.members, id)).filter((m) => m && m.mercenary);
  for (const merc of mercsPlaced) {
    const party = ev.parties.find((p) => p.members.includes(merc.id));
    // showUnplaced: false - renderPartiesImage also lists everyone "going but not placed" using the full guild's
    // RSVPs, which has nothing to do with this mercenary's own party and would otherwise leak the rest of the
    // roster into what is meant to be just their own picture. Keep the real ev.rsvps (not wiped) so the
    // attending/not-confirmed split still works correctly for this merc's own actual teammates.
    const cropped = { ...ev, parties: [party] };
    try {
      const img = await blobToDataUrl(await renderPartiesImage(cropped, { maxCols: 1, showUnplaced: false }));
      const r = await api(`/api/events/${ev.id}/merc-dm/${merc.id}`, 'POST', { image: img });
      if (!r.ok) toast(`Could not DM ${merc.name}: ${r.error}`, true);
    } catch (e) { toast(`Could not DM ${merc.name}: ${e.message}`, true); }
  }
}


/* ================= Admin: every section is a dropdown ================= */
AFTER_RENDER.push((page) => {
  if (page !== 'admin') return;
  const main = $('#main');
  for (const p of [...main.querySelectorAll('.leader-admin-pane > .panel')]) {
    if (!p.classList.contains('panel') || !p.firstElementChild || p.firstElementChild.tagName !== 'H3') continue;
    const title = p.firstElementChild.textContent.trim(), key = 'adm:' + title;
    const d = document.createElement('details'); d.className = 'panel fold adm'; d.dataset.fold = key;
    if ((UI.fold || {})[key] ?? !p.previousElementSibling?.classList.contains('panel')) d.open = true;
    const sum = document.createElement('summary'); sum.textContent = title;
    const body = document.createElement('div'); body.className = 'fold-body';
    p.firstElementChild.remove(); while (p.firstChild) body.appendChild(p.firstChild);
    d.append(sum, body); p.replaceWith(d);
  }
  const head = main.querySelector('.page-head');
  if (head && !head.querySelector('[data-act=adm-all]')) head.insertAdjacentHTML('beforeend', '<span class="seg"><button class="btn sm" data-act="adm-all" data-open="1">Open all</button><button class="btn sm" data-act="adm-all" data-open="0">Close all</button></span>');
});
ACTIONS['adm-all'] = (el, d) => document.querySelectorAll('.leader-admin-pane:not([hidden]) details.adm').forEach((x) => { x.open = d.open === '1'; (UI.fold = UI.fold || {})[x.dataset.fold] = x.open; });

/* ================= audit log (leadership only): who changed what, searchable and paginated ================= */
Object.assign(UI, { auditQ: { user: '', action: '', target: '', from: '', to: '', page: 1 }, auditResult: null, auditActions: null });
const ACTION_LABELS = {
  'member.create': 'Character created', 'member.update': 'Character edited', 'member.delete': 'Character removed',
  'event.create': 'Event created', 'event.update': 'Event edited', 'event.delete': 'Event deleted',
  'attendance.record': 'Attendance recorded', 'party.update': 'Parties set on an event',
  'party.preset.create': 'Party preset created', 'party.preset.update': 'Party preset edited', 'party.preset.delete': 'Party preset deleted',
  'points.adjust': 'Points adjusted', 'points.delete': 'Points entry deleted',
  'settings.update': 'Guild settings changed', 'discord.settings.update': 'Discord settings changed',
  'application.accept': 'Application accepted', 'application.reject': 'Application rejected', 'owner.link': 'Characters linked to a player',
};
const actionLabel = (a) => ACTION_LABELS[a] || a;

let auditLoadSerial = 0;
async function loadAudit() {
  if (!isOfficer()) return;
  const serial = ++auditLoadSerial, viewer = S.user.key, q = {...UI.auditQ};
  const qs = Object.entries({...q,limit:50}).filter(([,v])=>v!=='' && v!=null).map(([k,v])=>`${k}=${encodeURIComponent(v)}`).join('&');
  UI.auditLoading = true; render();
  try {
    const result = await api('/api/admin/audit?' + qs);
    if (serial !== auditLoadSerial || viewer !== S.user.key || !isOfficer()) return;
    UI.auditResult=result; UI.auditSelected=null;
  } catch(e) { if (serial === auditLoadSerial && viewer === S.user.key) UI.auditResult={error:e.message}; }
  if (serial !== auditLoadSerial) return;
  if (!UI.auditActions) { try { UI.auditActions=await api('/api/admin/audit/actions'); } catch { UI.auditActions=[]; } }
  if (serial === auditLoadSerial) { UI.auditLoading=false; if (route().page==='auditlog') render(); }
}
AFTER_RENDER.push((page) => { if (page === 'auditlog' && UI.auditResult === null && !UI.auditLoading) loadAudit(); });
// Quietly re-check the Discord connection (channels, roles) the moment Admin is opened, rather than only when
// "Check the connection" is clicked by hand - otherwise a saved @-mention role looks "not found" on every fresh
// visit until that button is pressed again, even though the role is perfectly fine.
async function loadDcheck() { try { UI.dcheck = await api('/api/admin/discord-check'); } catch { UI.dcheck = { channels: [], roles: [] }; } render(); }
AFTER_RENDER.push((page) => { if (page === 'admin' && UI.dcheck === null) loadDcheck(); });

const diffRow = (label, before, after) => `<div><span class="muted">${esc(label)}:</span> ${esc(String(before ?? ''))} <span class="arrow">→</span> <b>${esc(String(after ?? ''))}</b></div>`;
function auditRow(e) {
  const hasDiff = e.before && e.after && Object.keys(e.before).length;
  return `<tr>
    <td class="muted small nowrap">${fmtShort(e.at)}</td>
    <td><b>${esc(e.byName || 'System')}</b></td>
    <td><span class="type-pill">${esc(actionLabel(e.action))}</span></td>
    <td>${e.targetName ? `${esc(e.targetName)}${e.targetType ? ` <span class="muted small">(${esc(e.targetType)})</span>` : ''}` : '<span class="muted">-</span>'}</td>
    <td>${esc(e.description)}${hasDiff ? `<details class="ql-drop"><summary>What changed</summary><div class="diff">${Object.keys(e.before).map((k) => diffRow(k, e.before[k], e.after[k])).join('')}</div></details>` : ''}</td>
  </tr>`;
}
function auditDetail(e) {
  const keys = [...new Set([...Object.keys(e.before || {}),...Object.keys(e.after || {})])];
  return `<header class="leader-detail-head"><span class="leader-kicker">Log entry · read only</span><h2>${esc(actionLabel(e.action))}</h2></header><dl class="leader-facts"><dt>When</dt><dd>${fmtShort(e.at)}</dd><dt>Who</dt><dd>${esc(e.byName || 'System')}</dd><dt>Target</dt><dd>${esc(e.targetName || '—')}${e.targetType?` <span class="muted small">(${esc(e.targetType)})</span>`:''}</dd><dt>Action</dt><dd>${esc(e.action)}</dd></dl><div class="leader-detail-box"><h3>Details</h3><div class="leader-text">${esc(e.description || 'No additional details recorded.')}</div></div>${keys.length?`<h3 class="leader-subheading">Recorded changes</h3><div class="leader-diff"><div class="leader-diff-head"><span>Field</span><span>Before</span><span>After</span></div>${keys.map(k=>`<div class="leader-diff-row"><strong>${esc(k)}</strong><span>${leadValue(e.before?.[k])}</span><span>${leadValue(e.after?.[k])}</span></div>`).join('')}</div>`:'<p class="muted small">No before/after values were recorded for this action.</p>'}`;
}
VIEWS.auditlog = () => {
  if (!isOfficer()) return '<div class="empty">Officers only.</div>';
  const q = UI.auditQ, r = UI.auditResult;
  const selected = r?.entries?.find(x=>String(x.id)===String(UI.auditSelected)) || r?.entries?.[0];
  return `<section class="leader-workspace audit-workspace"><div class="page-head"><div><h1>Audit log</h1><div class="muted">Who changed what, and when. A read-only record for leadership.</div></div></div><div class="panel leader-audit-filters">
  <div class="toolbar">
    <input type="search" placeholder="Search player" value="${esc(q.user)}" data-act="audit-user" aria-label="Filter by player">
    <select data-act="audit-action" aria-label="Filter by action"><option value="">All actions</option>${(UI.auditActions || []).map((a) => `<option value="${esc(a)}" ${q.action === a ? 'selected' : ''}>${esc(actionLabel(a))}</option>`).join('')}</select>
    <input type="search" placeholder="Search target (character, event...)" value="${esc(q.target)}" data-act="audit-target" aria-label="Filter by target">
    <label class="small muted" style="margin:0">From <input type="date" value="${esc(q.from)}" data-act="audit-from" aria-label="From date" style="width:auto"></label>
    <label class="small muted" style="margin:0">To <input type="date" value="${esc(q.to)}" data-act="audit-to" aria-label="To date" style="width:auto"></label>
    ${(q.user || q.action || q.target || q.from || q.to) ? '<button class="btn sm" data-act="audit-clear">Clear filters</button>' : ''}
  </div>

  </div>${UI.auditLoading || !r ? '<div class="panel empty" role="status">Loading audit entries…</div>' : r.error ? `<div class="panel empty">${esc(r.error)}<br><button class="btn sm" data-act="audit-retry">Try again</button></div>` : r.entries.length ? `<div class="leader-split audit-split"><aside class="panel leader-queue-panel"><div class="leader-queue audit-queue">${r.entries.map(e=>`<button class="leader-queue-item ${e===selected?'active':''}" data-act="audit-select" data-id="${e.id}" aria-pressed="${e===selected}"><strong>${esc(e.byName || 'System')}</strong><span>${esc(actionLabel(e.action))}</span><span class="muted small">${esc(e.targetName || '—')}</span><small>${fmtShort(e.at)}</small></button>`).join('')}</div><div class="leader-pagination"><span class="muted small">${r.total} entries · page ${r.page} of ${r.pages}</span><div class="seg"><button class="btn sm" data-act="audit-page" data-p="${r.page-1}" ${r.page<=1?'disabled':''}>Previous</button><button class="btn sm" data-act="audit-page" data-p="${r.page+1}" ${r.page>=r.pages?'disabled':''}>Next</button></div></div></aside><article class="panel leader-detail" aria-label="Audit entry details">${auditDetail(selected)}</article></div>` : '<div class="panel empty">Nothing matches these filters.</div>'}</section>`;
};
ACTIONS['audit-select'] = (el,d) => { UI.auditSelected=d.id; render(); document.querySelector('[data-act="audit-select"][data-id="'+d.id+'"]')?.focus({preventScroll:true}); };
ACTIONS['audit-retry'] = () => loadAudit();
const auditRefetch = (field) => (el) => { UI.auditQ = { ...UI.auditQ, [field]: el.value, page: 1 }; loadAudit(); };
CHANGES['audit-user'] = auditRefetch('user');
CHANGES['audit-action'] = auditRefetch('action');
CHANGES['audit-target'] = auditRefetch('target');
CHANGES['audit-from'] = auditRefetch('from');
CHANGES['audit-to'] = auditRefetch('to');
ACTIONS['audit-clear'] = () => { UI.auditQ = { user: '', action: '', target: '', from: '', to: '', page: 1 }; loadAudit(); };
ACTIONS['audit-page'] = (el, d) => { UI.auditQ = { ...UI.auditQ, page: Number(d.p) }; loadAudit(); };

/* ================= Admin: one character per player (clean up duplicates from before this rule existed) =================
   This tool stays in the code (it is reachable again if old data ever needs it) but is no longer shown on the
   Admin page by request, since every player's data is already down to one character. */
Object.assign(UI, { dupes: null });
function oneCharAdmin() {
  const d = UI.dupes;
  return `<div class="panel"><h3>One character per player</h3>
    <div class="muted small" style="margin:-6px 0 10px">Every player can only have one character now. This finds anyone who still has more than one from before that rule existed, and removes the extra ones - keeping each player's oldest character and cleaning up everywhere else it is referenced (parties, loot, points, sign-ups), the same as a normal delete.</div>
    <button class="btn" data-act="dupes-check">Check for players with more than one character</button>
    ${d === null ? '' : !d.length ? '<div class="muted small" style="margin-top:10px">Nobody has more than one character. Nothing to do.</div>' : `
    <div style="margin-top:12px">${d.map((g) => `<div class="rule-row"><span style="flex:1"><b>${esc(g.name)}</b>:
      keep <span class="type-pill">${esc(g.keep.name)}</span> (${esc(g.keep.role)}) · remove ${g.remove.map((m) => `${esc(m.name)} (${esc(m.role)})`).join(', ')}</span></div>`).join('')}</div>
    ${S.user && S.user.isAdmin === true ? '<button class="btn danger" style="margin-top:10px" data-act="dupes-apply">Remove the extra characters listed above</button>' : '<div class="muted small" style="margin-top:10px">Only GuildHub administrators can remove characters with this repair.</div>'}`}
  </div>`;
}
ACTIONS['dupes-check'] = () => act(async () => { UI.dupes = await api('/api/admin/duplicate-characters'); }, 'Checked');
ACTIONS['dupes-apply'] = () => {
  const n = (UI.dupes || []).reduce((a, g) => a + g.remove.length, 0);
  if (!confirm(`Remove ${n} extra ${n === 1 ? 'character' : 'characters'} across ${UI.dupes.length} ${UI.dupes.length === 1 ? 'player' : 'players'}? Each player keeps their oldest character. This cannot be undone.`)) return;
  act(async () => { const r = await api('/api/admin/enforce-one-character', 'POST', {}); UI.dupes = []; toast(`Removed ${r.removed} extra ${r.removed === 1 ? 'character' : 'characters'}.`); });
};

/* ================= Admin: the final page, in the order the leadership wants it ================= */
const ADMIN_CATEGORIES = [
  ['appearance','Appearance',[appearanceAdmin,quotesAdmin]],
  ['discord','Discord',[discordAdmin,dailyScheduleAdmin,mercenariesAdmin]],
  ['people','People & access',[officersAdmin,coachesAdmin,adminPlayersList,approvalRulesAdmin,accessAdmin,adminSignIn]],
  ['gear','Gear threads',[gearSectionsAdmin,()=>typeof gearSkillCatalogAdmin==='function'?gearSkillCatalogAdmin():'']],
  ['shotcaller','Shotcaller',[()=>shotcallerAdmin()]],
  ['events','Events & attendance',[complianceAdmin,adminEventRules,adminPointsToggle]],
  ['experience','Notices & tags',[noticesAdmin,tagsAdmin]],
  ['tools','Tools & data',[adminBackup,adminCustomizingText,()=>typeof testingAdmin==='function'?testingAdmin():'']]
];
// r9 item 9 (K2/P1/P4): panels whose server routes are administrator-only. An administrator who is not an officer sees
// these (in their usual categories) plus Privacy & Recovery; every officer panel stays hidden from them. Visibility only:
// the server enforces admin.needAdmin. A panel that needs guild data the account does not receive degrades to a note.
const ADMIN_ONLY_PANELS = new Set([officersAdmin, adminBackup]);
const adminOnlyPanel = (fn) => { try { return fn(); } catch { return '<div class="panel"><div class="muted small">This panel needs guild data that this account does not receive.</div></div>'; } };
VIEWS.admin = () => {
  // K2 (integration): an administrator who is not an officer sees only the administrator-only panels (r9 item 9).
  const adminOnly = !isOfficer() && S.user?.isAdmin === true;
  if (!isOfficer() && !adminOnly) return '<div class="empty">Officers only.</div>';
  const CATS = adminOnly ? ADMIN_CATEGORIES.map(([key,label,renderers])=>[key,label,key==='privacy'?renderers:renderers.filter((fn)=>ADMIN_ONLY_PANELS.has(fn)).map((fn)=>()=>adminOnlyPanel(fn))]).filter(([key,,renderers])=>key==='privacy'||renderers.length) : ADMIN_CATEGORIES;
  if (!CATS.length) return '<div class="empty">Officers only.</div>';
  const category = CATS.some(([key])=>key===UI.adminCategory) ? UI.adminCategory : adminOnly && CATS.some(([key])=>key==='privacy') ? 'privacy' : CATS[0][0];
  return `<section class="leader-workspace leader-admin"><div class="page-head"><div><h1>Admin</h1><div class="muted">Guild settings, organised by topic. Save changes in each section.</div></div></div><div class="leader-admin-grid"><nav class="panel leader-admin-nav" aria-label="Settings categories">${CATS.map(([key,label])=>`<button class="leader-admin-category ${key===category?'active':''}" data-act="admin-category" data-key="${key}" aria-controls="admin-pane-${key}" aria-expanded="${key===category}">${esc(label)}</button>`).join('')}</nav><div class="leader-admin-content">${CATS.map(([key,label,renderers])=>`<section class="leader-admin-pane" id="admin-pane-${key}" data-admin-pane="${key}" aria-label="${esc(label)}" ${key===category?'':'hidden'}><h2 class="leader-admin-pane-title">${esc(label)}</h2>${renderers.map(fn=>fn()).join('')}</section>`).join('')}</div></div></section>`;
};
ACTIONS['admin-category'] = (el,d) => {
  if (!ADMIN_CATEGORIES.some(([key])=>key===d.key)) return;
  UI.adminCategory=d.key;
  document.querySelectorAll('.leader-admin-pane').forEach(p=>{p.hidden=p.dataset.adminPane!==d.key;});
  document.querySelectorAll('[data-act="admin-category"]').forEach(button=>{const active=button.dataset.key===d.key;button.classList.toggle('active',active);button.setAttribute('aria-expanded',String(active));});
  const pane=document.getElementById('admin-pane-'+d.key); if (pane) autosizeAll(pane);
};
// Retain individual unsaved named fields when connection checks or saves redraw Admin.
// No passwords or files are captured. Drafts live only in this browser session's memory.
const adminDrafts = new Map();
function adminFieldKey(el) {
  const form=el.closest?.('form[data-form]'), pane=el.closest?.('[data-admin-pane]');
  if (!form || !pane || !el.name || ['file','password','submit','button'].includes(el.type)) return null;
  const siblings=[...form.elements].filter(x=>x.name===el.name && x.type===el.type);
  const slot=['checkbox','radio'].includes(el.type)?el.value:siblings.indexOf(el);
  return JSON.stringify([S.user.key,pane.dataset.adminPane,form.dataset.form,form.dataset.id || '',el.name,el.type,slot]);
}
function captureAdminDraft(e) {
  if (!isOfficer()) return;
  const el=e.target,key=adminFieldKey(el);if (!key) return;
  const check=['checkbox','radio'].includes(el.type);
  if (el.type==='radio') { const pane=el.closest('[data-admin-pane]');pane.querySelectorAll('input[type="radio"]').forEach(r=>{if(r.name===el.name && r.form===el.form){const k=adminFieldKey(r);if(k)adminDrafts.set(k,{value:r.checked});}}); }
  else adminDrafts.set(key,{value:check?el.checked:el.value});
}
document.addEventListener('input',captureAdminDraft,true);
document.addEventListener('change',captureAdminDraft,true);
AFTER_RENDER.push(page=>{
  if (page!=='admin' || !isOfficer()) return;
  document.querySelectorAll('.leader-admin-pane input,.leader-admin-pane select,.leader-admin-pane textarea').forEach(el=>{
    const key=adminFieldKey(el), draft=key&&adminDrafts.get(key);if(!draft)return;
    const check=['checkbox','radio'].includes(el.type), current=check?el.checked:el.value;
    if(current===draft.value){adminDrafts.delete(key);return;}
    if(el.tagName==='SELECT' && ![...el.options].some(o=>o.value===draft.value)){adminDrafts.delete(key);return;}
    if(check)el.checked=draft.value;else el.value=draft.value;
    if(el.dataset.act==='attendance-mode-change')CHANGES['attendance-mode-change'](el);
  });
});
