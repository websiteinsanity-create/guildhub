'use strict';
// RC2 (owner decision O20, 2026-12-01): static checks of the shipped container configuration. Reads files only; no Docker.
//   (a) base image pinned to the exact Node 22 version tag via a build ARG (digest supplied at build time, never invented)
//   (b) DISCORD_ADMIN_ROLE_ID / DISCORD_ADMIN_USER_IDS reach the container in both compose files, empty defaults,
//       documented in .env.example without values
//   (c) no Watchtower auto-update label on the GuildHub service; staging keeps its explicit opt-out
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path');
const root = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const live = (s) => s.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');   // ignore comment lines

test('O20a: Dockerfile pins node:22.23.4-alpine through ARG NODE_IMAGE; no floating tag, no invented digest', () => {
  const d = live(read('Dockerfile'));
  const froms = d.match(/^FROM .*$/gm);
  assert.deepEqual(froms, ['FROM ${NODE_IMAGE}'], 'exactly one FROM, taken from the build ARG');
  const arg = d.match(/^ARG NODE_IMAGE=(\S+)$/m);
  assert.ok(arg, 'ARG NODE_IMAGE declared with a default');
  assert.ok(d.indexOf(arg[0]) < d.indexOf('FROM ${NODE_IMAGE}'), 'ARG precedes FROM');
  assert.equal(arg[1], 'node:22.23.4-alpine');
  assert.doesNotMatch(d, /node:22-alpine\b/, 'floating tag removed');
  assert.doesNotMatch(d, /sha256:[0-9a-f]/, 'no digest hard-coded (resolved and recorded on the build host)');
  // behaviour otherwise unchanged
  assert.match(d, /RUN apk add --no-cache util-linux && test -x \/usr\/bin\/flock/);
  assert.match(d, /CMD \["node", "server\.js"\]/);
});

test('O20b: both compose files forward DISCORD_ADMIN_ROLE_ID and DISCORD_ADMIN_USER_IDS with empty defaults', () => {
  for (const f of ['docker-compose.yml', 'docker-compose.staging.yml']) {
    const c = live(read(f));
    for (const v of ['DISCORD_ADMIN_ROLE_ID', 'DISCORD_ADMIN_USER_IDS']) {
      const lines = c.split('\n').filter((l) => l.includes(v + '='));
      assert.equal(lines.length, 1, `${f}: ${v} forwarded exactly once`);
      assert.equal(lines[0].trim(), `- ${v}=\${${v}:-}`, `${f}: ${v} uses the same empty-default style as the other variables`);
    }
  }
});

test('O20b: .env.example documents both admin variables without values', () => {
  const e = read('.env.example');
  for (const v of ['DISCORD_ADMIN_ROLE_ID', 'DISCORD_ADMIN_USER_IDS']) assert.match(e, new RegExp(`^${v}=$`, 'm'), `${v} present and empty`);
  assert.doesNotMatch(e, /^DISCORD_ADMIN_(ROLE_ID|USER_IDS)=\S/m, 'no real ids');
  assert.match(e, /fail closed/i, 'fail-closed semantics explained');
});

test('O20c: GuildHub service has no Watchtower auto-update label; staging keeps enable=false', () => {
  const c = live(read('docker-compose.yml'));
  assert.doesNotMatch(c, /com\.centurylinklabs\.watchtower\.enable\s*=\s*true/);
  assert.doesNotMatch(c, /^\s*watchtower:/m, 'no watchtower service');
  const s = live(read('docker-compose.staging.yml'));
  assert.match(s, /- com\.centurylinklabs\.watchtower\.enable=false/, 'staging opt-out untouched');
});
