'use strict';
// One application/session. Partner operations remain guild-scoped; Insanity administrators
// use their unchanged Insanity identity and the Insanity authority for bridge administration.
module.exports=function install({route:baseRoute,need,shotcaller,allianceGuildId,audit,canAdmin=()=>false,access=()=>({enabled:true,officerRoleIds:[],officerUserIds:[]}),getDb,save=()=>{},verifyPartner=null,partnerMessage=null}){
 // Every route below is partner-reachable or admin-only. For Alliance partner sessions (role 'alliance') each
 // request first awaits a live verifyPartner() decision (membership + roles in the partner Discord server against
 // the CURRENT allowlist). Without an injected verifier, partner sessions are denied (fail-closed).
 // Insanity sessions are not affected here; admin paths keep using canAdmin.
 const denyText=reason=>(typeof partnerMessage==='function'?partnerMessage(reason):null) || 'Alliance officer access could not be verified.';
 async function partnerGate(user){
  if(!user || user.role!=='alliance')return;
  let v=null;
  if(typeof verifyPartner==='function'){try{v=await verifyPartner(user);}catch{v=null;}}
  need(!!v && v.ok===true,403,denyText(v && v.reason || 'unverifiable'));
 }
 const route=(method,pattern,handler,options)=>baseRoute(method,pattern,async(ctx={})=>{await partnerGate(ctx.user);return handler(ctx);},options);
 const configured=()=>!!(allianceGuildId && allianceGuildId!==shotcaller.guildId && shotcaller.url && shotcaller.apiKey);
 const ready=()=>need(configured(),409,'Alliance Bridge is not configured.');
 const admin=user=>{need(canAdmin(user),403,'Insanity administrator access is required.');};
 async function bot(path,method='GET',body,{insanity=false}={}){
  ready();guard.before();let res;
  try{res=await fetch(`${shotcaller.url}/api/guilds/${insanity?shotcaller.guildId:allianceGuildId}${path}`,{method,headers:{authorization:`Bearer ${shotcaller.apiKey}`,'content-type':'application/json',...(insanity?{'x-shotcaller-admin':'true'}:{})},...(body?{body:JSON.stringify(body)}:{}),signal:AbortSignal.timeout(method==='POST' && path==='/session/start'?1100000:10000)});}
  catch{throw Object.assign(Error('Shotcaller is unreachable.'),{status:502});}
  const data=await res.json().catch(()=>({}));
  // Joint integration: same 401/409/429/503 handling and auth hold as server-shotcaller.js (shotcaller-guard.js).
  if(!res.ok)throw guard.failure(res,data);
  guard.success();return data;
 }
 const guard=require('./shotcaller-guard');
 async function permissions(){
  let bridge=null,bridgeError=null;if(configured())try{bridge=(await bot('/session','GET',undefined,{insanity:true})).bridge;}catch(e){bridgeError=e.message;}
  return{access:access(),bridge:bridge?{allowAllianceManage:!!bridge.allowAllianceManage,bufferMs:bridge.audio?.bufferMs ?? null}:null,bridgeError};
 }
 async function updatePermissions({body,user}){
  admin(user);need(typeof getDb==='function',503,'Alliance access persistence is unavailable.');const before=access(),next={...before};
  if(body.enabled!==undefined){need(typeof body.enabled==='boolean',400,'Portal access must be boolean.');next.enabled=body.enabled;}
  for(const key of ['officerRoleIds','officerUserIds'])if(body[key]!==undefined){need(Array.isArray(body[key]) && body[key].length<=100 && body[key].every(id=>typeof id==='string' && /^\d{15,25}$/.test(id)),400,'Supply valid Discord role or user IDs.');next[key]=[...new Set(body[key])];}
  if(body.allowAllianceManage!==undefined)need(typeof body.allowAllianceManage==='boolean',400,'Main permission must be boolean.');
  if(body.bufferMs!==undefined)need([20,40,60,80,100].includes(body.bufferMs),400,'Choose a 20 to 100 ms buffer in 20 ms steps.');
  let bridge=null;if(body.allowAllianceManage!==undefined || body.bufferMs!==undefined)bridge=await bot('/session/bridge','POST',{action:'settings',allowAllianceManage:body.allowAllianceManage,bufferMs:body.bufferMs},{insanity:true});
  getDb().settings.allianceAccess=next;save();
  audit(user,'alliance.permissions.update',{type:'guild',id:allianceGuildId},`${user.name} updated Alliance access and bridge permissions.`,before,next);
  return{access:next,bridge:bridge?{allowAllianceManage:!!bridge.allowAllianceManage,bufferMs:bridge.audio?.bufferMs ?? null}:null};
 }
 // C06 (owner decision 2026-11-28 "Alliance data-use Option A"): personal data made available through INSANITY is limited
 // to the intended Shotcaller/Bridge functionality. Partner responses are projected to the fields the portal needs: no
 // per-participant voice presence (who is connected, mute/deaf states), no diagnostics/telemetry, callers as id + display
 // name only. Partner sessions reach nothing but these alliance:true routes (dispatcher), so there is no export, backup,
 // report, audit, diagnostics, support or external-AI path for them; nothing here is stored or forwarded elsewhere.
 const PRESENCE_KEYS=new Set(['connectedUserIds','connectedStates','members','memberIds','voiceStates','presence','audioTelemetry','diagnostics','operations']);
 const strip=v=>Array.isArray(v)?v.map(strip):v && typeof v==='object'?Object.fromEntries(Object.entries(v).filter(([k])=>!PRESENCE_KEYS.has(k)).map(([k,x])=>[k,strip(x)])):v;
 const PARTY_FIELDS=['index','channelId','name','voiceState','connectionIssue','connected'];
 const party=p=>p && typeof p==='object'?Object.fromEntries(PARTY_FIELDS.filter(k=>p[k]!==undefined).map(k=>[k,k==='connected'?(Number.isFinite(Number(p[k]))?Number(p[k]):0):p[k]])):null;
 const idName=x=>x && typeof x==='object'?{id:String(x.id ?? ''),name:String(x.name ?? '')}:null;
 const list=(r,key,fn)=>Array.isArray(r)?r.map(fn).filter(Boolean):r && typeof r==='object'?{[key]:(Array.isArray(r[key])?r[key]:[]).map(fn).filter(Boolean)}:{[key]:[]};
 const opts={alliance:true},adminOpts={allianceAdmin:true};
 route('GET','/api/alliance/context',({user})=>({mode:canAdmin(user)?'insanity-admin':'partner',guildId:allianceGuildId,actor:{name:user.name},capabilities:{manageAlliance:true,managePermissions:canAdmin(user),manageBridgeMains:canAdmin(user),manageSwipe:canAdmin(user),manageAudio:canAdmin(user)}}),opts);
 route('GET','/api/alliance/status',async({user}={})=>{const s=await bot('/session');return {active:s.active,sessionState:s.sessionState,sessionId:s.sessionId,muted:s.muted,paused:s.paused,dedicated:strip(s.dedicated || []),additionalCallers:strip(s.additionalCallers || []),parties:(Array.isArray(s.parties)?s.parties:[]).map(party).filter(Boolean),bridge:s.bridge&&canAdmin(user)?{...strip(s.bridge),canManageMains:true,canSwipe:true}:strip(s.bridge)};},opts);
 route('GET','/api/alliance/voice-channels',async()=>list(await bot('/voice-channels'),'channels',idName),opts);
 route('GET','/api/alliance/callers',async()=>list(await bot('/callers'),'callers',idName),opts);
 for(const action of ['start','stop','mute','pause','dedicated','additional-callers','bridge']){
  route('POST','/api/alliance/'+action,async({body,user})=>{
   let value;
   if(action==='bridge'){need((canAdmin(user)?['start','end','pause','resume','restart','mains','swipe']:['start','end','pause','resume','restart','mains']).includes(body.action),403,'This bridge control is restricted to Insanity.');value={action:body.action,mainEnabled:body.mainEnabled,enabled:body.enabled};}
   else if(action==='start'){need(Number.isInteger(body.count) && body.count>=1 && body.count<=12,400,'Choose 1 to 12 parties.');value={channelId:body.channelId,count:body.count,dedicatedCallerId:body.dedicatedCallerId || null};}
   else value={sessionId:body.sessionId,bridgeChoice:body.bridgeChoice,muted:body.muted,paused:body.paused,userIds:body.userIds};
   // SEC-4 / SEC-1: these mutations carry the session binding. Without one from the browser, bind to a fresh status.
   if(['mute','additional-callers','dedicated','stop'].includes(action) && (typeof value.sessionId!=='string' || !value.sessionId)){
    const st=await bot('/session');
    if(action!=='stop')need(st && st.active===true && typeof st.sessionId==='string' && st.sessionId,409,'No active Alliance Shotcaller session to change. Refresh the session.');
    value.sessionId=st && typeof st.sessionId==='string' && st.sessionId?st.sessionId:undefined;
   }
   if((action==='start' && value.dedicatedCallerId) || ['dedicated','additional-callers'].includes(action)){
    const {callers}=await bot('/callers');const ids=action==='start'?[value.dedicatedCallerId]:value.userIds;
    need(Array.isArray(ids) && ids.length<=(action==='additional-callers'?16:1) && ids.every(id=>callers.some(c=>c.id===id)),400,'Choose an authorised Alliance caller.');
   }
   const result=await bot('/session/'+action,'POST',value,{insanity:action==='bridge' && canAdmin(user)});
   audit(user,action==='bridge'?'alliance.bridge.'+body.action:'alliance.'+action,{type:action==='bridge'?'bridge':'guild',id:action==='bridge'?result.id:allianceGuildId},`${user.name} changed Alliance ${action}${action==='bridge'?' '+body.action:''} for guild ${allianceGuildId}.`);
   const out=strip(result);if(out && typeof out==='object' && Array.isArray(out.parties))out.parties=out.parties.map(party).filter(Boolean);return out;
  },opts);
 }
 route('GET','/api/alliance/permissions',({user})=>{admin(user);return permissions();},adminOpts);
 route('PUT','/api/alliance/permissions',updatePermissions,adminOpts);
 route('GET','/api/alliance-management/overview',async({user})=>{
  admin(user);if(!configured())return{guilds:[],bridge:null,configured:false};
  const [partner,own,guild]=await Promise.allSettled([bot('/session'),bot('/session','GET',undefined,{insanity:true}),bot('/voice-channels')]);
  return{configured:true,guilds:[{guildId:allianceGuildId,name:'Alliance',portalUrl:'/alliance.html',reachable:partner.status==='fulfilled',discordGuildAvailable:guild.status==='fulfilled',sessionState:partner.status==='fulfilled'?partner.value.sessionState || (partner.value.active?'active':'inactive'):'unreachable',active:partner.status==='fulfilled' && !!partner.value.active,parties:partner.status==='fulfilled'?partner.value.parties?.length || 0:0,partnerAccessEnabled:access().enabled}],bridge:own.status==='fulfilled'?own.value.bridge:null,bridgeError:own.status==='rejected'?'Bridge status unavailable.':null};
 },adminOpts);
 route('GET','/api/alliance-management/permissions',({user})=>{admin(user);return permissions();},adminOpts);
 route('PUT','/api/alliance-management/permissions',updatePermissions,adminOpts);
 route('POST','/api/alliance-management/bridge',async({body,user})=>{admin(user);need(['start','end','pause','resume','restart','mains','swipe'].includes(body.action),400,'Unknown bridge action.');const result=await bot('/session/bridge','POST',{action:body.action,enabled:body.enabled,mainEnabled:body.mainEnabled},{insanity:true});audit(user,'alliance.bridge.'+body.action,{type:'bridge',id:result.id},`${user.name} changed the Alliance Bridge (${body.action}) for guild ${allianceGuildId}.`);return result;},adminOpts);
};
