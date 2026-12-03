'use strict';
// privacy-store.js under real process death (SIGKILL) at each phase of the two-phase write, plus a randomized
// kill loop: every acknowledged change survives, nothing unacknowledged is half-applied, the store never needs
// manual recovery after a plain crash. Fictional data only.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { spawnSync } = require('node:child_process');
const { openLedger } = require('../security-ledger');
const { extract } = require('../security-state');
const { openPrivacyStore } = require('../privacy-store');

const OFF = '770000000000000001';
const init = () => ({ policy: extract({ users: {}, members: [], settings: {} }), sessions: { revoked: {}, notBefore: {} }, burned: {}, support: { pending: null, session: null } });
function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-psc-')), dir = path.join(root, 'ledger'), binding = path.join(root, 'binding.json');
  fs.mkdirSync(dir, { mode: 0o700 });
  return { root, dir, binding, clean: () => fs.rmSync(root, { recursive: true, force: true }) };
}
// Child: performs `count` bans; SIGKILLs itself at fault point `phase` on write number `killAt` (1-based).
function child(f, { count, phase, killAt, compactBytes = 4096 }) {
  const src = `
    const {openLedger}=require(${JSON.stringify(path.resolve(__dirname, '../security-ledger'))});
    const {openPrivacyStore}=require(${JSON.stringify(path.resolve(__dirname, '../privacy-store'))});
    const {extract}=require(${JSON.stringify(path.resolve(__dirname, '../security-state'))});
    const init={policy:extract({users:{},members:[],settings:{}}),sessions:{revoked:{},notBefore:{}},burned:{},support:{pending:null,session:null}};
    const l=openLedger({dir:${JSON.stringify(f.dir)},binding:${JSON.stringify(f.binding)},initial:init,allowBootstrap:true,compactBytes:${compactBytes}});
    let n=0;
    const s=openPrivacyStore({dir:${JSON.stringify(f.dir)},ledger:l,log:{error(){}},fault:p=>{if(p===${JSON.stringify(phase)} && n===${killAt})process.kill(process.pid,'SIGKILL');}});
    if(!s.status().ok){process.stdout.write('RECOVERY '+s.status().code+'\\n');process.exit(3);}
    const start=s.listBans().length;
    for(let i=0;i<${count};i++){n++;const key='7700000000'+String(start+i).padStart(8,'0');s.putBan({ref:s.ref(key),reason:'r'+(start+i),actor:'${OFF}'});require('fs').writeSync(1,'ACK '+key+'\\n');}
    l.close();`;
  const r = spawnSync(process.execPath, ['-e', src], { encoding: 'utf8', timeout: 20000 });
  return { signal: r.signal, status: r.status, acked: (r.stdout.match(/^ACK (\d+)$/gm) || []).map((x) => x.slice(4)), out: r.stdout + r.stderr };
}
function reopen(f) {
  const l = openLedger({ dir: f.dir, binding: f.binding, initial: init(), allowBootstrap: true, compactBytes: 4096 });
  const s = openPrivacyStore({ dir: f.dir, ledger: l, log: { error() {} } });
  return { l, s };
}

for (const phase of ['afterNext', 'afterAnchor', 'afterRename']) {
  test('SIGKILL ' + phase + ': restart is healthy; acknowledged bans kept; the killed write is ' + (phase === 'afterNext' ? 'discarded' : 'committed'), () => {
    const f = fixture();
    try {
      const r = child(f, { count: 3, phase, killAt: 3 });
      assert.equal(r.signal, 'SIGKILL', r.out);
      assert.equal(r.acked.length, 2);
      const { l, s } = reopen(f);
      try {
        assert.deepEqual(s.status(), { ok: true });
        for (const key of r.acked) assert.ok(s.ban(s.ref(key)), 'acknowledged ban ' + key);
        assert.equal(s.listBans().length, phase === 'afterNext' ? 2 : 3);
        assert.equal(l.privacyAnchor().generation, s.info().generation);
        assert.ok(!fs.existsSync(path.join(f.dir, 'privacy-state.next.json')));
      } finally { l.close(); }
    } finally { f.clean(); }
  });
}

test('randomized SIGKILL loop with compaction: zero acknowledged bans lost, never a recovery state after a plain crash', () => {
  const f = fixture();
  const phases = ['afterNext', 'afterAnchor', 'afterRename'];
  const acked = new Set();
  try {
    for (let round = 0; round < 12; round++) {
      const r = child(f, { count: 6, phase: phases[round % 3], killAt: 1 + (round * 7) % 6, compactBytes: 2048 });
      assert.equal(r.signal, 'SIGKILL', r.out);
      for (const k of r.acked) acked.add(k);
    }
    const { l, s } = reopen(f);
    try {
      assert.deepEqual(s.status(), { ok: true });
      for (const key of acked) assert.ok(s.ban(s.ref(key)), 'lost acknowledged ban ' + key);
      assert.ok(s.listBans().length >= acked.size && s.listBans().length <= acked.size + 12);
      assert.ok(fs.readdirSync(f.dir).some((n) => n.endsWith('.gz')), 'compaction exercised');
    } finally { l.close(); }
    const v = require('../scripts/ledger-recover').recover({ dir: f.dir, binding: f.binding, ack: true });
    assert.ok(v.authenticatedEvents > acked.size);
  } finally { f.clean(); }
});
