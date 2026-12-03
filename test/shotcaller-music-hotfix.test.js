'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {readFileSync}=require('node:fs');
const path=require('node:path');
const vm=require('node:vm');
const {createRequire}=require('node:module');
test('Music routes constrain admin actions, forward only the authorized guild and require a current session',async()=>{
  const routes=new Map(), calls=[], audits=[];
  let active={active:true,sessionId:'current',parties:[{channelId:'111111111111111111'}]};
  const need=(ok,status,message)=>{if(!ok)throw Object.assign(new Error(message),{status});};
  class HttpError extends Error{constructor(status,m){super(m);this.status=status;}}
  const code=readFileSync(path.join(__dirname,'../server-shotcaller.js'),'utf8');
  const box={module:{exports:{}},require:createRequire(path.join(__dirname,"../server-shotcaller.js")),AbortSignal,console,process:{env:{}},setTimeout,clearTimeout,setInterval:()=>({unref(){}}),fetch:async(url,request)=>{
    calls.push({url,headers:request.headers,body:request.body&&JSON.parse(request.body)});
    return {ok:true,json:async()=>url.endsWith('/music')?{enabled:true,tracks:[]}:active};
  }};
  vm.runInNewContext(code,box);
  box.module.exports({route:(method,url,handler,role)=>routes.set(method+' '+url,{handler,role}),need,HttpError,
    shotcaller:{url:'http://local-fixture.invalid',apiKey:'fixture-only',guildId:'222222222222222222'},
    audit:(_user,action)=>audits.push(action),tickHooks:[]});
  const lib=routes.get('POST /api/shotcaller/music/library'), play=routes.get('POST /api/shotcaller/music'), officer={role:'officer'};
  assert.equal(lib.role.admin,true);
  assert.equal(play.role.officerOrAdmin,true);
  await assert.rejects(lib.handler({user:{support:true},body:{action:'upload'}}),{status:403});
  await assert.rejects(play.handler({user:{role:'alliance'},body:{action:'stop'}}),{status:403});
  await assert.rejects(play.handler({user:officer,body:{action:'upload'}}),{status:400});
  await assert.rejects(play.handler({user:officer,body:{action:'stop',sessionId:'stale'}}),{status:409});
  await assert.rejects(play.handler({user:officer,body:{action:'play',sessionId:'current',channelId:'off-session'}}),{status:400});
  await lib.handler({user:{isAdmin:true},body:{action:'upload',name:'fixture',format:'wav',base64:'YQ==',mode:'alliance-shared'}});
  assert.equal(calls.at(-1).headers['x-shotcaller-admin'],'true');
  assert.equal(calls.at(-1).body.mode,undefined);
  await play.handler({user:officer,body:{action:'play',sessionId:'current',channelId:'111111111111111111',trackId:'fixture',mode:'alliance-shared',guildId:'333333333333333333'}});
  assert.equal(calls.at(-1).headers['x-shotcaller-admin'],undefined);
  assert.equal(calls.at(-1).url,'http://local-fixture.invalid/api/guilds/222222222222222222/session/music');
  assert.equal(calls.at(-1).body.mode,'guild-internal');
  assert.deepEqual(audits,['shotcaller.music.upload','shotcaller.music.play']);
});
test('Music controls render on their matching view without creating an Alliance or read-only operator path',async()=>{
  const ui=readFileSync(path.join(__dirname,'../public/shotcaller-music.js'),'utf8');
  const target={innerHTML:''}, calls=[];
  const dialog={open:false};
  const context={S:{user:{role:'officer'}},SC:{data:{active:true,sessionId:'id',parties:[{channelId:'123',name:'Party 1'}]}},
    ACTIONS:{},FORMS:{},isOfficer:()=>context.S.user.role==='officer',esc:s=>s.replace(/</g,'&lt;'),
    $:s=>s==='#dlg'?dialog:target,openDialog:()=>{dialog.open=true;},api:async route=>{
      calls.push(route);return {enabled:true,tracks:[{id:'one',name:'<title'}],playback:{current:'one',tracks:[]}};
    }};
  vm.runInNewContext(ui,context);
  await context.ACTIONS['sc-music-open']();
  assert.match(target.innerHTML,/Playing: &lt;title/);
  assert.match(target.innerHTML,/Party 1/);
  assert.match(target.innerHTML,/Stop music/);
  await context.ACTIONS['sc-music-library']();
  assert.equal(calls.length,1);
  context.S.user={isAdmin:true,role:'member'};
  await context.ACTIONS['sc-music-library']();
  assert.match(target.innerHTML,/Add track/);
  assert.equal(calls.at(-1),'/api/shotcaller/music/library');
  context.S.user={isAdmin:true,readOnly:true};
  await context.ACTIONS['sc-music-open']();
  assert.equal(calls.length,2);
});
