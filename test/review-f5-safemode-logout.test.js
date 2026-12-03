// Regression test from the independent review (REVIEW.md F5), 2026-11-25: safe mode keeps logout working.
'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { safeModeBlocks } = require('../server-privacy');
test('safe mode: logout stays available, personal-data routes stay blocked', () => {
  assert.equal(safeModeBlocks('POST', '/api/logout'), false);
  assert.equal(safeModeBlocks('GET', '/api/state'), true);
  assert.equal(safeModeBlocks('GET', '/api/export'), true);
  assert.equal(safeModeBlocks('POST', '/auth/discord/callback'), true);
});
