const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm'),{createRequire}=require('node:module');
function helper(name){const file=path.join(__dirname,name),raw=fs.readFileSync(file,'utf8'),box={exports:{}};const discord=name==='discord.test.js';vm.runInNewContext(raw.slice(0,raw.indexOf(discord?'before(async':'// Runs a test body'))+(discord?'\nmodule.exports={startServer,stopServer,discordLogin,call,sessions,getBase:()=>base};':'\nmodule.exports=startServer;'),{module:box,require:createRequire(file),__dirname,process:discord?{...process,env:{...process.env,SUPPORT_DISCORD_USER_IDS:'100000000000000009'}}:process,Buffer,URL,URLSearchParams,console,setTimeout,clearTimeout,fetch});return box.exports;}
test('real HTTP one-time login, redaction across state/detail/audit, replay rejection and revocation',async()=>{
 const id='100000000000000001',other='100000000000000002',start=new Date(Date.now()-864e5).toISOString();
 const seed={members:[{id:1,owner:id,name:'Freki',active:true,role:'DPS',joinedAt:'2020-01-01',specialization:'Long specialization',questlogs:[{url:'https://questlog.gg/build/test',label:'Visible build'}]}],users:{[id]:{id,name:'Freki'}},profiles:{[id]:{notes:'Visible personal note'}},leaves:[{id:3,ownerKey:id,from:'2020-01-01',to:'2020-01-02',status:'approved',reason:'Visible leave reason'}],warnings:[{id:4,ownerKey:id,name:'Freki',status:'active',reason:'Visible warning'}],events:[{id:2,title:'Siege',start,mandatory:true,parties:[{name:'Party',members:[1],leader:1}],rsvps:{1:'yes'},attended:[1],attendanceTracked:true,voiceTracking:{active:false,checksDone:3,seen:{[id]:{memberId:1,memberName:'Freki',channelId:other,credited:true}}}}],auditLog:[{id:5,byKey:id,byName:'Freki',at:start,action:'test.read',targetName:'Siege',description:'Visible audit <@'+id+'>',targetId:other}],settings:{pointsEnabled:false,legacyPassword:'PASSWORD_CANARY',legacyBotToken:'TOKEN_CANARY'}};
 const s=await helper('api.test.js')(seed);try{
 assert.equal((await s.call('/api/admin/support-access/generate','POST',{},s.member)).status,403);
 assert.equal((await s.call('/api/admin/support-access','PUT',{password:'Retired password'},s.officer)).status,404);
 // r8 item 11 (P3 + K2): generating/revoking SupportAI access is administrator-only and passcode officers are never
 // administrators -> 403; the codes for this passcode-mode session test are issued operator-side (helpers/passcode-db.js).
 // The administrator's generate/renew/revoke and its audit entry are asserted in the Discord test below.
 assert.equal((await s.call('/api/admin/support-access/generate','POST',{},s.officer)).status,403,'P3: passcode officer cannot generate');
 const code=await s.supportCode();assert.equal(code.length,12);
 const status=await s.call('/api/admin/support-access','GET',null,s.officer);assert(!JSON.stringify(status).includes(code));assert.equal(status.body.codePending,true);
 const login=()=>fetch(s.base+'/api/support/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({username:'SupportAI',code})});
 const attempts=await Promise.all([login(),login()]);assert.equal(attempts.filter(r=>r.status===200).length,1);const success=attempts.find(r=>r.status===200),cookie=success.headers.get('set-cookie').split(';')[0];assert(success.headers.get('set-cookie').includes('HttpOnly'));assert.deepEqual(await success.json(),{ok:true});assert.equal((await login()).status,401);
 const get=async url=>{const r=await fetch(s.base+url,{headers:{Cookie:cookie}});return{status:r.status,body:await r.json()};};
 // r10 item 2 (owner clarification O9 + INS-026 Option A): SupportAI is an external AI service, so it receives anonymized
 // TECHNICAL views only (support-technical.js). Before r10 this test asserted that pseudonymized personal content (the
 // name 'Freki', profile notes, leave and warning reasons, questlog labels, aliased owner keys) was VISIBLE to SupportAI;
 // that is exactly what O9 forbids, so the assertions are inverted: none of it may be readable, the state carries counts
 // only, and the per-person detail/audit/statistics paths are no longer in the read policy (403).
 for(const url of ['/api/state','/api/admin/diagnostics','/api/config','/api/admin/audit/actions']){
  const r=await get(url);assert.equal(r.status,200,url+' '+JSON.stringify(r.body).slice(0,300));const text=JSON.stringify(r.body);
  for(const canary of [id,other,'PASSWORD_CANARY','TOKEN_CANARY',code,'Freki','Visible personal note','Visible leave reason','Visible warning','Visible build','Visible audit','Long specialization','questlog.gg','ref_'])assert(!text.includes(canary),url+' leaked '+canary);
  if(url==='/api/state'){assert.equal(r.body.supportView,'technical');assert.equal(r.body.user.readOnly,true);assert.deepEqual(r.body.members,[]);assert.equal(r.body.counts.members,1);assert.equal(r.body.counts.warnings,1);}
 }
 for(const url of ['/api/events/2/tracking-state','/api/admin/audit','/api/attendance-stats','/api/gearthreads/1'])assert.equal((await get(url)).status,403,url+' is not readable by SupportAI');
 const original=(await s.call('/api/state','GET',null,s.officer)).body;assert.equal(original.members[0].owner,id);assert.equal(original.settings.legacyPassword,'PASSWORD_CANARY','redaction never modifies source or admin results');
 const audit=(await s.call('/api/admin/audit','GET',null,s.officer)).body;assert(!JSON.stringify(audit).includes(code));assert(JSON.stringify(audit).includes('support.login'));
 const renewed={body:{code:await s.supportCode()}};assert.equal((await get('/api/state')).status,401);
 assert.equal((await s.call('/api/admin/support-access/revoke','POST',{},s.officer)).status,403,'P3: passcode officer cannot revoke');
 void renewed;
 }finally{await s.stop();}
});
test('one-time sign-in works with Discord OAuth enabled and old Discord support grants are gone',async()=>{
 const h=helper('discord.test.js');await h.startServer();try{
 const officer=await h.discordLogin('100000000000000001',['900000000000000001']);h.sessions.officer=officer.cookie;
 const issued=await h.call('/api/admin/support-access/generate','POST',{},'officer');assert.equal(issued.status,200);
 const response=await fetch(h.getBase()+'/api/support/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({username:'SupportAI',code:issued.body.code})});assert.equal(response.status,200);h.sessions.support=response.headers.get('set-cookie').split(';')[0];
 assert.equal((await h.call('/api/state','GET',null,'support')).body.user.readOnly,true);
 const bad=await fetch(h.getBase()+'/api/support/login',{method:'POST',headers:{'Content-Type':'application/json',Origin:'https://wrong.invalid'},body:'{}'});assert.equal(bad.status,403);
 // r8 item 11 (P3): the administrator's renewal ends the previous support session, the generation is audited, and a
 // revocation makes a pending code unusable (moved here from the passcode test above; same assertions).
 const renewed=await h.call('/api/admin/support-access/generate','POST',{},'officer');assert.equal(renewed.status,200);assert.equal((await h.call('/api/state','GET',null,'support')).status,401);
 const audit=(await h.call('/api/admin/audit','GET',null,'officer')).body;assert(JSON.stringify(audit).includes('support.code.generate'));assert(!JSON.stringify(audit).includes(renewed.body.code));
 assert.equal((await h.call('/api/admin/support-access/revoke','POST',{},'officer')).status,200);
 const revoked=await fetch(h.getBase()+'/api/support/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({username:'SupportAI',code:renewed.body.code})});assert.equal(revoked.status,401);
 const legacy=await h.discordLogin('100000000000000009');assert(!legacy.cookie || (await (async()=>{h.sessions.legacy=legacy.cookie;return h.call('/api/state','GET',null,'legacy');})()).body.user.role!=='officer');
 }finally{await h.stopServer();}
});
