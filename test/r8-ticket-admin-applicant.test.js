'use strict';
// Remediation r8, item 9: the Ticket Center's ADMINISTRATOR routes (Decision 17 review, operator backup; registerAdmin)
// are decided by admin.needAdmin alone. An env-allowlisted administrator who is not a guild member is an 'applicant' for
// the officer/member model, and the generic "applicants reach nothing but the application" gate refused them before
// admin.needAdmin was asked. Now an applicant reaches a ticket admin route iff admin.needAdmin passes. No officer route
// is opened: the ticket list and every other officer route still refuse the non-officer administrator and applicants.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { startGuild } = require('./hf2-helpers');

const GUILD = '111111111111111111';
const ADMIN = '791000000000000001', OFF = '791000000000000002', APPL = '791000000000000003';

test('r8 item 9: a non-member allowlisted admin reaches ticket admin routes; applicants and officer routes stay refused', { timeout: 90000 }, async () => {
  const g = await startGuild({ seed: { nextId: 100, users: {}, members: [], events: [], points: [], settings: { applications: { enabled: true }, branding: {} } },
    secret: 'ta'.repeat(32), guild: GUILD, env: { DISCORD_ADMIN_USER_IDS: ADMIN, DISCORD_OFFICER_USER_IDS: OFF, MEMBERSHIP_FIRST_DELAY_MS: '600000' } });
  try {
    const C = { admin: await g.login(ADMIN, [], { inGuild: false }), off: await g.login(OFF), appl: await g.login(APPL, [], { inGuild: false }) };
    const st = (await g.api('GET', '/api/state', { cookie: C.admin })).json;
    assert.equal(st.isAdmin, true, 'precondition: allowlisted admin');
    for (const p of ['/api/tickets/review', '/api/tickets/backup']) {
      const r = await g.api('GET', p, { cookie: C.admin });
      assert.equal(r.status, 200, `non-member admin ${p}: ${r.text.slice(0, 120)}`);
      assert.equal((await g.api('GET', p, { cookie: C.appl })).status, 403, `applicant ${p}`);
      assert.equal((await g.api('GET', p, { cookie: C.off })).status, 403, `officer (not admin) ${p}`);
    }
    assert.equal((await g.api('POST', '/api/tickets/review/TKT-0001/text', { cookie: C.appl, body: { action: 'keep' } })).status, 403, 'applicant: admin POST refused');
    // no officer route is opened for the non-member administrator or the applicant
    for (const [m, p, body] of [['GET', '/api/tickets'], ['POST', '/api/tickets', { title: 'x', description: 'y' }], ['GET', '/api/tickets/retention'], ['GET', '/api/state']]) {
      const a = await g.api(m, p, { cookie: C.admin, body });
      if (p === '/api/state') { assert.equal(a.json.user.role, 'applicant', 'still an applicant for everything else'); continue; }
      assert.equal(a.status, 403, `non-member admin ${m} ${p}`);
      assert.equal((await g.api(m, p, { cookie: C.appl, body })).status, 403, `applicant ${m} ${p}`);
    }
    assert.equal((await g.api('GET', '/api/tickets', { cookie: C.off })).status, 200, 'officers keep the ticket list');
  } finally { await g.close(); }
});
