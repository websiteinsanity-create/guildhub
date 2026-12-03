'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');
const publicDir = path.join(__dirname, '../public');
const source = fs.readFileSync(path.join(publicDir, 'shotcaller.js'), 'utf8');

function ui(reply) {
  const calls = [], notices = [];
  const ctx = vm.createContext({ ACTIONS:{}, FORMS:{}, CHANGES:{}, VIEWS:{}, AFTER_RENDER:[], UI:{},
    S:{user:{role:'officer'},cfg:{shotcallerOn:true}},
    isOfficer:()=>ctx.S.user.role==='officer',
    document:{hidden:false,querySelector:()=>null,addEventListener(){}}, $:()=>({open:false,addEventListener(){}}),
    esc:value=>String(value).replace(/[&<>"']/g,'_'), route:()=>({page:'shotcaller'}),
    render(){}, toast:(...args)=>notices.push(args), openDialog:html=>ctx.dialog=html,
    closeDialog:()=>ctx.dialog=null, confirm:()=>ctx.confirmed,
    api:async (url,method,body)=>{calls.push({url,method,body}); return reply(url,method,body,ctx);},
  });
  vm.runInContext(source,ctx);
  return {ctx,calls,notices,run:code=>vm.runInContext(code,ctx)};
}
const conflict = message => Object.assign(Error(message), { status:409 });

test('pending slot zero uses the RC2 route and requires an initial refusal and operator confirmation', async () => {
  const h=ui((url,method,body)=>{
    if (!method) return {active:true,sessionId:'session-A',pendingCreate:0};
    if (!body.confirmAbsent) throw conflict('Discord audit evidence is unavailable. Confirm absence to abandon this operation.');
    return {party:{resolution:'abandoned'}};
  });
  h.run("SC.data={active:true,sessionId:'session-A',pendingCreate:0}");
  assert.match(h.run('scResolvePanel(SC.data)'), /Resolve channel creation/);
  assert.doesNotMatch(h.run('scResolvePanel(SC.data)'), /Confirm no channel exists/);
  await h.run("scResolve('channel',true)");
  assert.equal(h.calls.length,0);
  await h.run("scResolve('channel',false)");
  assert.match(h.run('scResolvePanel(SC.data)'), /Confirm no channel exists/);
  h.ctx.confirmed=true;
  await h.run("scResolve('channel',true)");
  assert.deepEqual(h.calls.filter(c=>c.method==='POST').map(c=>JSON.parse(JSON.stringify(c))),[
    {url:'/api/shotcaller/resolve-pending-create',method:'POST',body:{sessionId:'session-A'}},
    {url:'/api/shotcaller/resolve-pending-create',method:'POST',body:{sessionId:'session-A',confirmAbsent:true}},
  ]);
});

test('stale status refreshes without retry, and read-only users get no controls', async () => {
  const h=ui((url,method)=>{if(method)throw conflict('This session changed. Refresh before resolving it.');return {active:true,sessionId:'new'};});
  h.run("SC.data={active:true,sessionId:'old',pendingPartyAdd:{channelId:null,requestedAt:1}}");
  await h.run("scResolve('party',false)");
  assert.equal(h.calls.filter(c=>c.method==='POST').length,1);
  assert.equal(h.calls[0].url,'/api/shotcaller/resolve-party-add');
  assert.equal(h.calls[1].url,'/api/shotcaller/status');
  assert.equal(h.run('scResolvePanel(SC.data)'), '');
  h.run("S.user.readOnly=true;SC.data.pendingCreate=0");
  assert.equal(h.run('scResolvePanel(SC.data)'), '');
  await h.run("scResolve('channel',false)");
  assert.equal(h.calls.length,2);
});

test('saved cleanup binds logical session, selects the default destination, and polls after acceptance', async () => {
  const saved={active:false,lifecycleState:'stop-failed',sessionState:'stop-failed',logicalSessionId:'saved',partyDestinationDefaultId:'123456789012345'};
  const h=ui((url,method)=>url.endsWith('voice-channels')?{channels:[{id:saved.partyDestinationDefaultId,name:'Lobby'}]}:method?{ok:true,sessionState:'stopping'}:saved);
  h.ctx.saved=saved;
  h.run('SC.data=saved');
  await h.run("ACTIONS['sc-end-saved']()");
  assert.match(h.ctx.dialog,/123456789012345" selected/);
  await h.run("FORMS['sc-end-saved']({dataset:{session:'saved'},querySelector:()=>null},{mode:'move',destinationId:'123456789012345'})");
  const post=h.calls.find(c=>c.method==='POST');
  assert.equal(post.url,'/api/shotcaller/end-persisted');
  assert.deepEqual(JSON.parse(JSON.stringify(post.body)),{logicalSessionId:'saved',mode:'move',destinationId:'123456789012345'});
  assert.equal(h.calls.at(-1).url,'/api/shotcaller/status');
  assert.match(h.run('scSavedRecovery(SC.data)'),/Cleanup requested/);
  h.run('SC.data={...saved,quarantined:true}');
  assert.doesNotMatch(h.run('scSavedRecovery(SC.data)'),/data-act/);
});

test('original font blobs and applicable OFL files are shipped and CSS uses only same-origin fonts', () => {
  const expected={
    'Marcellus-Regular.ttf':'7310fa9163c45811c33647d7ce6a2ecf2134d396',
    'OFL-Marcellus.txt':'69d64891eb9009249ef055523940db7b78d740bc',
    'SourceSans3-Variable.ttf':'d259aa494fe7117141a2752a998a52c172bbd42b',
    'SourceSans3-Italic-Variable.ttf':'ee54b36fd07749f63466845ae14d533be06f3c22',
    'OFL-SourceSans3.txt':'50ee76cf00fbfe42fb7c74a9b95c9508dec5bb8f',
  };
  for(const [name,sha] of Object.entries(expected)) {
    const bytes=fs.readFileSync(path.join(publicDir,'fonts',name));
    assert.equal(crypto.createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex'),sha,name);
  }
  const css=fs.readFileSync(path.join(publicDir,'style.css'),'utf8');
  const urls=[...css.matchAll(/@font-face\s*\{[^}]*url\('([^']+)'/g)].map(m=>m[1]);
  assert.deepEqual(urls,Object.keys(expected).filter(n=>n.endsWith('.ttf')).map(n=>'/fonts/'+n));
  assert.match(css,/--display: 'Marcellus'/);
  assert.match(css,/--body: 'Source Sans 3'/);
});
