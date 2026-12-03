'use strict';
// Re-runs the A1 lifecycle and trigger suites on A2's real privacy-store.js over a real Security Ledger (tmp dirs)
// instead of the test-only stub. Same test bodies; see test/helpers/privacy-fixture.js realStore().
process.env.PRIVACY_TEST_STORE = 'real';
require('./privacy-lifecycle.test.js');
require('./privacy-triggers.test.js');
require('./privacy-lifecycle-v2.test.js');   // lifecycle v2 (S2) on the real store as well
