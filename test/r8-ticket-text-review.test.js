'use strict';
// Remediation r8, item 12 (owner approval "Additional ticket privacy", 2026-11-26): flagged ticket free text shares the
// configurable attachment review deadline (retention 'unreviewedAttachments', default 14 days, fixed when the review
// obligation starts). Until an administrator resolved it, the flagged personal content is restricted (withheld from the
// officer views, edits and exports; administrators read it in the review). At the deadline ONLY that content is
// removed; privacy-safe technical content (title, steps the person did not write or mention, type/project/versions,
// status, history) is retained. Paused in Safe Mode. Fictional people and data only.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { inProcess, readZip } = require('./ticket-helpers');
const P = require('../tickets-privacy');

const DAY = 86400e3;
const L = '300000000000000111', O = '300000000000000222', K = '300000000000000777';
const people = () => ({ [L]: { name: 'Leadra', officer: true, admin: true }, [O]: { name: 'Otto', officer: true }, [K]: { name: 'Kira', officer: true } });
const get = (h, id, who = O) => h.ok('GET', `/api/tickets/${id}`, who);

function setup(settings = {}) {
  const h = inProcess({ people: people(), settings });
  let t = h.ok('POST', '/api/tickets', L, { title: 'Overlay bug', description: 'Kira saw it first.', steps: '1. Start session\n2. Reconnect', diagnostics: `user Kira (${K})` });
  t = h.ok('POST', `/api/tickets/${t.id}/comments`, K, { text: 'Kira here: confirmed on my client' });
  t = h.ok('POST', `/api/tickets/${t.id}/comments`, O, { text: 'Server side looks fine.' });
  // Kira loses officer status (authoritative), the 14-day attribution window passes -> anonymization + text review.
  h.people[K].officer = false;
  h.tc.authorizationChanged({ key: K, wasOfficer: true, isOfficer: false, authoritative: true, at: h.clock.t });
  h.clock.t += 14 * DAY + 1; h.tc.sweep();
  return { h, id: t.id, flaggedAt: h.clock.t };
}

test('r8 item 12: flagged free text is restricted, has the configurable fixed deadline, and only it is removed at the deadline', async () => {
  const { h, id, flaggedAt } = setup({ unreviewedAttachments: 10 });
  try {
    // ---- flagged with the configured deadline (10 days, fixed at the obligation start)
    let t = get(h, id);
    assert.ok(t.privacy.textReview, 'text review pending');
    assert.equal(t.privacy.textReview.due, new Date(flaggedAt + 10 * DAY).toISOString(), 'due = obligation start + unreviewedAttachments');
    // ---- restricted: officers do not see the flagged personal content; technical content stays visible
    assert.ok(!/saw it first|Kira here|confirmed on my client/.test(JSON.stringify(t)), 'flagged personal content withheld from the officer view');
    assert.match(t.description, /privacy review/i);
    assert.equal(t.steps, '1. Start session\n2. Reconnect', 'technical content the person did not write or mention stays visible');
    assert.equal(t.title, 'Overlay bug');
    assert.equal(t.comments[1].text, 'Server side looks fine.', 'other officers\' notes stay visible');
    assert.equal(t.comments[0].withheld, true);
    // export preview and download leave it out as well
    // r9 item 10 (INS-026 Option A): text awaiting the privacy review cannot be anonymized, so the external-AI export is
    // blocked (was: exported with the withheld marker and the technical steps). Nothing flagged leaves either way.
    const pv = h.ok('GET', `/api/tickets/${id}/export-preview`, O);
    assert.equal(pv.blocked, true);
    assert.ok(pv.reasons.some((r) => r.kind === 'free text awaiting privacy review'));
    const x = h.call('GET', `/api/tickets/${id}/download?rev=${t.rev}`, O);
    assert.equal(x.status, 409, 'blocked, no override');
    assert.ok(!/saw it first|Kira here|confirmed on my client/.test(JSON.stringify([pv, x.error || ''])), 'not in the export');
    void readZip;
    // edits cannot overwrite or reveal it: the unchanged placeholder is ignored, a real change is refused
    assert.equal(h.call('PUT', `/api/tickets/${id}`, O, { rev: t.rev, description: 'New text' }).status, 409);
    t = h.ok('PUT', `/api/tickets/${id}`, O, { rev: t.rev, title: 'Overlay bug (client)', description: t.description, steps: t.steps });
    assert.equal(t.title, 'Overlay bug (client)');
    assert.equal(h.call('PUT', `/api/tickets/${id}/comments/${t.comments[0].id}`, O, { text: 'x' }).status, 409);
    // ---- administrators read the flagged content in the review (names already replaced automatically)
    assert.equal((await h.call('GET', `/api/tickets/review/${id}/text`, O)).status, 403, 'officers cannot open the review');
    const rv = await h.ok('GET', `/api/tickets/review/${id}/text`, L);
    assert.equal(rv.fields.description, `${P.ANON} saw it first.`);
    assert.equal(rv.fields.diagnostics, `user ${P.ANON} (${P.ANON})`);
    assert.equal(rv.comments.length, 1);
    assert.match(rv.comments[0].text, /confirmed on my client/);
    assert.equal(rv.due, new Date(flaggedAt + 10 * DAY).toISOString());

    // ---- a later setting change never moves the deadline; Safe Mode pauses the removal
    h.settings.unreviewedAttachments = 30;
    h.clock.t = flaggedAt + 10 * DAY + 1;
    h.jobs.allowed = false;
    h.tc.runRetention();
    assert.match(h.read('tickets.json'), /saw it first/, 'paused in Safe Mode: nothing removed');
    h.jobs.allowed = true;
    const rep = h.tc.runRetention();
    assert.equal(rep.reviewTextsRemoved, 1);
    // ---- only the flagged personal content is gone; technical content is retained
    const stored = h.read('tickets.json');
    assert.ok(!/saw it first|confirmed on my client|user Not Available/.test(stored), 'flagged content removed from storage');
    t = get(h, id);
    assert.equal(t.privacy.textReview, null, 'nothing pending any more');
    assert.match(t.description, /removed/i);
    assert.equal(t.steps, '1. Start session\n2. Reconnect', 'steps retained');
    assert.equal(t.title, 'Overlay bug (client)', 'title retained');
    assert.equal(t.comments.length, 2, 'notes are kept as entries');
    assert.match(t.comments[0].text, /removed/i);
    assert.equal(t.comments[1].text, 'Server side looks fine.', 'unflagged note retained');
    assert.equal(t.type, 'Bug Report');
    assert.ok(t.history.some((e) => /free text/i.test(e.action) && /deadline/i.test(e.action)), 'a System history entry');
    const a = h.audits.find((e) => e.action === 'ticket.retention.text');
    assert.ok(a && !/saw it first|Kira|confirmed/.test(a.text), 'audited without content');
    assert.equal(h.tc.runRetention().reviewTextsRemoved, 0, 'idempotent');
  } finally { h.close(); }
});

test('r8 item 12: a text review resolved before the deadline (keep) is never removed; default deadline is 14 days', async () => {
  const { h, id, flaggedAt } = setup();
  try {
    let t = get(h, id);
    assert.equal(t.privacy.textReview.due, new Date(flaggedAt + 14 * DAY).toISOString(), 'default unreviewedAttachments = 14 days');
    await h.ok('POST', `/api/tickets/review/${id}/text`, L, { action: 'keep', rev: t.rev });
    t = get(h, id);
    assert.equal(t.description, `${P.ANON} saw it first.`, 'reviewed: visible to officers again');
    h.clock.t += 30 * DAY;
    assert.equal(h.tc.runRetention().reviewTextsRemoved, 0);
    assert.equal(get(h, id).description, `${P.ANON} saw it first.`);
  } finally { h.close(); }
});
