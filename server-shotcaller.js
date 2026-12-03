// Guild Hall <-> Shotcaller: a thin, officer-only proxy to the separate Shotcaller bot's live voice-session
// control API. This module holds no session state of its own - every route here just asks the bot what is
// going on right now, or tells it to do something, and relays the answer. See the Shotcaller repo's src/api.js
// for the other end of this.
//
// Switched off entirely (routes answer 400, GET /api/config reports shotcallerOn:false) unless SHOTCALLER_URL
// and SHOTCALLER_API_KEY are both set - DISCORD_GUILD_ID is reused from the existing Discord config, since
// Guild Hall already knows its own Discord server and there is no reason to ask for that twice.

const {randomUUID,createHash}=require("node:crypto");
const {identity:sessionIdentity,sessionState}=require("./voice-session-identity");
module.exports = function install(ctx) {
  const { route, need, HttpError, save, audit, shotcaller, findMember, findEvent, eventFor, setAttended, partyIsPlaceholder, tickHooks } = ctx;
  const db = () => ctx.db;
  const yes = (v) => v === true || v === 'true';
  const configured = () => !!(shotcaller.url && shotcaller.apiKey && shotcaller.guildId);
  const nameOf = (id) => { const u = db().users[id]; return (u && u.name) || id; };
  const candidates = () => db().settings.shotcaller.candidateUserIds || [];
  const MAX_ADDITIONAL_CALLERS = 16;          // Shotcaller SEC-1 (src/session.js MAX_ADDITIONAL_CALLERS)
  const MAX_PRESENCE_CHANNELS = 50;           // Shotcaller SEC-3 (src/api.js MAX_PRESENCE_CHANNELS)
  const checkCandidates = (ids) => need(ids.every((id) => candidates().includes(id)), 400, 'Pick from the configured caller candidates (Admin > Shotcaller).');

  // One call out to the bot's control API. Network trouble (bot down, wrong URL, Docker networking) is folded
  // into one clean message instead of a raw fetch/TypeError reaching the officer looking at the panel.
  // path is relative to the guild, e.g. '/session', '/session/mute', '/voice-channels'.
  //
  // timeoutMs defaults to 5s, which is plenty for every call here EXCEPT starting a session: the bot has to
  // create up to 11 new voice channels and log in a relay bot for each one, one at a time, which the bot's own
  // project docs call out as easily taking longer than 3 seconds with several relays - with a full 12-party
  // session that can add up to well past 5 seconds. START_TIMEOUT_MS below gives that one call much more room,
  // so a slow-but-working bot reads back as a real error ("something went wrong") far less often.
  // Joint integration: auth hold (SEC-5 lockout), 401/409/429/503 mapping - shared with server-alliance.js.
  const guard=require('./shotcaller-guard');
  const makeError=(status,message)=>new HttpError(status,message);
  async function callBot(path, method = 'GET', body, timeoutMs = 5000, botAdmin = true) {
    need(configured(), 400, "Shotcaller is not set up yet. Set SHOTCALLER_URL and SHOTCALLER_API_KEY in the server's environment (DISCORD_GUILD_ID is reused from the existing Discord setup).");
    guard.before(makeError);
    let res;
    try {
      res = await fetch(`${shotcaller.url}/api/guilds/${shotcaller.guildId}${path}`, {
        method,
        headers: { 'content-type': 'application/json', authorization: `Bearer ${shotcaller.apiKey}`, ...(botAdmin?{'x-shotcaller-admin':'true'}:{}), ...(body?.operationId?{'x-shotcaller-operation-id':body.operationId}:{}) },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (e) {
      // The officer-facing message here is deliberately generic (a raw fetch/TypeError is not something they
      // can act on), but that used to mean the REAL reason - wrong URL, Docker networking, the bot's process
      // actually down, a timeout - was thrown away entirely, nowhere even in Guild Hall's own log. Whatever it
      // was, it's cheap to keep and only ever shows up here, in this server's own console/docker logs - never
      // sent to the browser - so print it before replacing it with the clean message the officer actually gets.
      console.error(`[shotcaller] ${method} ${path} failed:`, e && e.cause ? e.cause : e);
      throw new HttpError(502, 'Shotcaller is unreachable right now, or took too long to respond.');
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) console.error(`[shotcaller] ${method} ${path} -> ${res.status}:`, JSON.stringify(data));
    if (!res.ok) throw guard.failure(res, data, makeError);
    guard.success();
    return data;
  }
  // SEC-4 / SEC-1 (Shotcaller audit remediation): every session mutation carries the session binding. A sessionId sent
  // by the browser (the session it is looking at) is forwarded as-is - Shotcaller answers 409 if it is stale. Without
  // one, GuildHub binds to a fresh GET /session (never the UI cache). No session => 409 before any mutation is sent.
  async function sessionBinding(body){
    const given=body?.sessionId;
    if(given!==undefined && given!==null && given!==''){
      need(typeof given==='string' && given.length<=200,400,'Refresh the session before changing it.');
      return given;
    }
    const status=await callSession('');
    need(status && status.active===true && typeof status.sessionId==='string' && status.sessionId,409,'No active Shotcaller session to change. Refresh the session.');
    return status.sessionId;
  }
  // SEC-3: Shotcaller answers 400 for more than 50 unique IDs per voice-presence request. GuildHub dedupes, keeps the
  // first 50 (session channels come first, then extras) and logs the rest. Callers treat any dropped ID as
  // unobserved: a truncated observation is incomplete, never a coverage claim.
  function presenceQuery(ids,purpose){
    const unique=[...new Set((ids || []).filter(Boolean).map(String))];
    const sent=unique.slice(0,MAX_PRESENCE_CHANNELS),dropped=unique.slice(MAX_PRESENCE_CHANNELS);
    if(dropped.length)console.warn(`[shotcaller] voice-presence request for ${purpose} truncated to ${MAX_PRESENCE_CHANNELS} of ${unique.length} channels; ${dropped.length} channel(s) are not observed and coverage counts as incomplete.`);
    return {sent,dropped,path:'/voice-presence?channels='+sent.map(encodeURIComponent).join(',')};
  }
  const callSession = (subpath, method = 'GET', body, timeoutMs, botAdmin = true) => callBot(`/session${subpath}`, method, body, timeoutMs, botAdmin);

  // Guild-local music only. Browser never sees the bot control credential.
  const musicRead = user => {
    need(!user.support && !user.readOnly && user.role !== 'alliance',403,'Music controls are restricted to guild operators.');
    return callSession('/music','GET',undefined,5000,false);
  };
  route('GET','/api/shotcaller/music',({user})=>musicRead(user),{officerOrAdmin:true});
  route('GET','/api/shotcaller/music/library',({user})=>musicRead(user),{admin:true});
  route('POST','/api/shotcaller/music/library',async({user,body})=>{
    need(!user.support && !user.readOnly && user.role !== 'alliance',403,'Guild administrator only.');
    need(body && ['upload','delete'].includes(body.action),400,'Choose an available library action.');
    const input=body.action==='upload'
      ? {action:'upload',name:body.name,format:body.format,base64:body.base64}
      : {action:'delete',trackId:body.trackId};
    const result=await callSession('/music','POST',input,40000,true);
    audit(user,'shotcaller.music.'+body.action,{type:'guild'},'Music library updated.');
    return result;
  },{admin:true});
  route('POST','/api/shotcaller/music',async({user,body})=>{
    need(!user.support && !user.readOnly && user.role !== 'alliance',403,'Guild operators only.');
    need(body && ['play','pause','stop','enqueue','skip'].includes(body.action),400,'Choose an available music action.');
    need(typeof body.sessionId==='string' && body.sessionId.length>0 && body.sessionId.length<=200,409,'Refresh the session before changing music.');
    const current=await callSession('');
    need(current?.active && current.sessionId===body.sessionId,409,'This session changed. Refresh before changing music.');
    if(body.action==='play')need(current.parties?.some(p=>p.channelId===body.channelId),400,'Choose a voice channel in this session.');
    const result=await callSession('/music','POST',{
      action:body.action,sessionId:body.sessionId,mode:'guild-internal',
      ...(['play','enqueue'].includes(body.action) && body.trackId!==undefined?{trackId:body.trackId}:{}),
      ...(body.action==='play'?{channelId:body.channelId}:{})
    },15000,false);
    audit(user,'shotcaller.music.'+body.action,{type:'guild'},'Session music control used.');
    return result;
  },{officerOrAdmin:true});

  // A plain "what's the session doing right now" read (GET /session) is hit from FOUR independent places at
  // once, each on its own clock, every single time an event is being voice-tracked: the background
  // pollVoiceAttendance loop below (every VOICE_POLL_MS), and - separately, per officer who happens to have a
  // tab open - the dashboard's "Attendance Tracking" panel (every 5s, see /voice-track/live below), the
  // Shotcaller page itself (every 5s, see /api/shotcaller/status below), and the admin voice test (every
  // VT_POLL_MS). With even two or three officers watching the same raid, that is several real network round
  // trips to the separate bot process every few seconds, all asking the exact same question - and it is
  // heaviest at exactly the moment the bot is busiest and slowest to answer anything: while a session is
  // still starting (creating channels and logging relays in one at a time, up to tens of seconds - see
  // START_TIMEOUT_MS above). Each of those redundant polls then sits waiting out its own timeout before giving
  // up, piling up pending requests against the same bot host right when things are already slow, which is what
  // actually read back as "the website lags while Shotcaller is starting/tracking" - Guild Hall's own server
  // was never blocked, it was just waiting on a bot that itself was swamped with duplicate questions.
  //
  // cachedSession() is a short-lived, request-coalescing cache for that one read: the first caller within the
  // window makes the real call, and anyone else - whether they ask a moment later (TTL) or at the very same
  // instant (the shared in-flight promise, which is what actually matters when several officers' 5s timers
  // happen to land close together) - gets that same answer instead of starting a second one. 3 seconds keeps
  // every reader well within "live" (shorter than any of the pollers above) while still collapsing the
  // overlapping ones into a single outbound call. A failed call is never cached - the next caller (or the next
  // tick) tries again fresh rather than being stuck repeating a stale error.
  const SESSION_CACHE_MS = Number(process.env.SHOTCALLER_SESSION_CACHE_MS || 3000);   // overridable for tests only, same pattern as VOICE_POLL_INTERVAL_MS
  let sessionCache=null,cacheGeneration=0;
  function invalidateSession(){cacheGeneration++;sessionCache=null;}
  function cachedSession(){
    const now=Date.now();
    if(sessionCache && (sessionCache.pending || now-sessionCache.at<SESSION_CACHE_MS))return sessionCache.promise;
    const entry={at:now,pending:true,generation:cacheGeneration};
    entry.promise=callSession('').then(data=>{
      entry.pending=false;entry.at=Date.now();
      if(entry.generation!==cacheGeneration)return cachedSession();
      return data;
    },error=>{if(sessionCache===entry)sessionCache=null;throw error;});
    sessionCache=entry;return entry.promise;
  }
  // Attendance never reads the UI cache above (VA-02): a cached answer can predate a move by up to
  // SESSION_CACHE_MS and used to be stamped as "seen now". Every attendance check pulls its own fresh read.
  // A successful fresh read may refresh the UI cache (newer data for the dashboards), never the reverse.
  async function freshSession(){
    const generation=cacheGeneration;
    const data=await callSession('');
    if(generation===cacheGeneration && !sessionCache?.pending)sessionCache={at:Date.now(),pending:false,generation,promise:Promise.resolve(data)};
    return data;
  }
  async function waitForIdle(){
    const deadline=Date.now()+60000;
    while(true){const status=await callSession('');if(sessionState(status)==='inactive')return status;
      need(sessionState(status)!=='stop-failed',502,'Shotcaller cleanup failed. Retry stopping the session.');
      need(Date.now()<deadline,504,'Shotcaller is still stopping. Check System status before retrying.');
      await new Promise(resolve=>setTimeout(resolve,200));
    }
  }
  function closeSessionTracks(binding,reason){
    for(const ev of db().events){const vt=ev.voiceTracking;if(vt?.active && (!binding || vt.sessionBinding===binding))finalizeTrack(ev,null,{reason,incomplete:vt.checksDone<VOICE_CHECKS_TOTAL});}
  }
  async function stopOwnedSession(binding,bridgeChoice,endOptions={}){
    const current=await callSession('');
    if(!current.active && sessionState(current)==='inactive')return false;
    if(binding && sessionIdentity(current)!==binding)return false;
    invalidateSession();
    await callSession('/stop','POST',current.sessionId?{sessionId:current.sessionId,bridgeChoice,...endOptions}:{...endOptions},60000);
    await waitForIdle();invalidateSession();
    closeSessionTracks(binding,'session-stopped');return true;
  }

  // Starting a session creates channels and logs in relay bots ONE AT A TIME, not in parallel (see the bot's
  // own session.js) - so the time this can take scales with the party count, not just with how "slow" the bot
  // happens to be in general. On the bot's own side, each relay gets up to 3 join attempts at 20s each before
  // it gives up on that one relay alone - i.e. up to 60s just for a single struggling relay, before even
  // counting every other relay still waiting its turn behind it. A flat 45s budget covers a small, trouble-free
  // session comfortably but can run out on a bigger one (or a session where even one relay has to retry) while
  // the bot is still genuinely working - which reads back here as "something went wrong" even though the bot
  // goes on to finish the start seconds later, unaware anyone gave up on it. 15s per party plus a flat 20s for
  // everything else (channel creation, member-list fetch, etc.) comfortably covers one retry per relay even at
  // the full 12-party cap. At count=1 this comes out to the same 45s the old flat budget already was, so a
  // small, healthy start is not made to wait any longer than before - it only grows from there as parties are
  // added.
  const START_TIMEOUT_MS = (count) => 60000 + 85000 * count;

  // Shared by the manual Start dialog's route below and by server-community.js's combined "Post to Discord +
  // start Shotcaller" flow (passed through as shotcallerApi - see server.js). Validates the same way either
  // caller used to validate on its own, then starts. autoReplace stops an already-active session first instead
  // of reporting the usual "already active" conflict - the leadership's explicit call for the automated
  // post-and-start flow, where there's nobody at a keyboard to react to that conflict. The manual Start button
  // leaves autoReplace off: that page already shows live active/inactive status, so hitting a 409 there would
  // only ever mean a genuine race with someone else, which is safer to report than to resolve by killing their
  // session.
  async function preflightSession({channelId,count,autoReplace=false,operationId=randomUUID()}){
    need(Number.isInteger(count) && count>=1,400,'Choose a positive whole party count.');
    need(/^\d{15,25}$/.test(String(channelId || '')),400,'Pick a voice channel.');
    const began=Date.now();console.info(JSON.stringify({component:'guildhub',operationId,event:'shotcaller.preflight',count,channelId}));
    try{
      const result=await callSession('/preflight','POST',{channelId:String(channelId),count,allowActive:autoReplace,operationId},10000+12000*Math.min(count,12));
      need(result.ok===true && result.count===Math.min(count,12),502,'Shotcaller did not confirm the preflight. No Discord post was sent.');
      console.info(JSON.stringify({component:'guildhub',operationId,event:'shotcaller.preflight.ready',durationMs:Date.now()-began,count:result.count}));
      return {...result,operationId};
    }catch(error){error.operationId=operationId;error.message+=' [Operation '+operationId+']';console.info(JSON.stringify({component:'guildhub',operationId,event:'shotcaller.preflight.failed',durationMs:Date.now()-began}));throw error;}

  }
  async function startSession({ channelId, count, partyNames, dedicatedCallerId, autoReplace = false, prepared = null }) {
    need(configured(), 400, "Shotcaller is not set up yet. Set SHOTCALLER_URL and SHOTCALLER_API_KEY in the server's environment (DISCORD_GUILD_ID is reused from the existing Discord setup).");
    need(Number.isInteger(count) && count >= 1, 400, 'Pick a positive whole party count.');
    const requestedCount=count;count=Math.min(12,count);
    const chId = String(channelId || '');
    need(/^\d{15,25}$/.test(chId), 400, 'Pick a voice channel.');
    const callerId = dedicatedCallerId ? String(dedicatedCallerId) : null;
    if (callerId) checkCandidates([callerId]);
    const names = Array.isArray(partyNames) ? partyNames.map((x) => (x == null ? null : String(x).slice(0, 80))) : [];
    const preflight=prepared || await preflightSession({channelId:chId,count:requestedCount,autoReplace});
    const operationId=preflight.operationId;
    console.info(JSON.stringify({component:"guildhub",operationId,event:"shotcaller.start.request",count,channelId:chId}));
    if(autoReplace){
      const current=await callSession('');
      need(!['starting','stopping','stop-failed'].includes(sessionState(current)),409,'Shotcaller is starting or stopping. Wait before replacing it.');
      need((current.sessionId || null)===(preflight.existingSessionId || null),409,'Shotcaller changed after preflight. Refresh before replacing it.');
      // Automatic party-layout replacement keeps the existing Bridge request alive.
      // Manual stops still require the user's explicit Keep/End selection.
      if(current.active)await stopOwnedSession(sessionIdentity(current),'keep');
    }
    invalidateSession();
    try{
      const result=await callSession('/start','POST',{count,channelId:chId,dedicatedCallerId:callerId,partyNames:names.slice(0,11),operationId},START_TIMEOUT_MS(count));
      for(const ev of db().events)if(ev.voiceTracking?.active && ev.voiceTracking.sessionBinding!==sessionIdentity(result))finalizeTrack(ev,null,{reason:'session-replaced',incomplete:true});
      return {...result,operationId,requestedCount,startedCount:count,skippedPartyCount:Math.max(0,requestedCount-count)};
    }catch(error){error.operationId=operationId;throw error;}finally{invalidateSession();}
  }

  // ---------------------------------------------------------------- voice-presence attendance
  // Each event run is independent of party assignments and owns a unique runId. Several
  // consecutive events can reuse one unchanged Shotcaller session: finishing a track never
  // stops audio or the bot. Session identity only prevents a different session leaking in.
  // Three successful checks, 10 seconds apart, collect a persisted union of sightings.
  // Transport failures retry without consuming checks; interrupted runs stay incomplete.
  // The persisted gate/run identity lets the watchdog resume safely after a GuildHub restart.
  const checkTimers = new Map();
  function clearCheckTimer(evId) {
    const t = checkTimers.get(evId);
    if (t) { clearTimeout(t); checkTimers.delete(evId); }
  }

  // ---- S4 (ARCHITECTURE-FREEZE-R §3.6): privacy, maintenance, capture order, temporary evidence ----
  // ctx.privacy is S2's lifecycle (accessState/eligibility, §3.4) and ctx.maintenance the §3.3 gate; both are read at
  // call time (server.js passes getters). Without a privacy module (stand-alone unit fixtures only) every identity is
  // treated as active/eligible, i.e. the previous behaviour; production always wires it (see CHANGES-s4.md §8).
  const privacyApi=()=>ctx.privacy || null;
  function accessOf(owner){const p=privacyApi();if(!p)return 'active';try{return p.accessState(String(owner)) || 'unknown';}catch{return 'unknown';}}
  function eligibilityOf(owner){const p=privacyApi();if(!p)return 'eligible';try{return p.eligibility(String(owner)) || 'unknown';}catch{return 'unknown';}}
  const allows=(kind)=>{const m=ctx.maintenance;if(!m || typeof m.allows!=='function')return true;try{return m.allows(kind)===true;}catch{return false;}};
  const PRIVACY_BLOCKED=new Set(['erased','banned','locked']);
  // GH-X08: observations are ordered by an in-process capture sequence (process.hrtime.bigint, forced strictly
  // increasing), never by GuildHub's wall clock. Captures from an earlier process (different epoch) are older by
  // construction: this process only exists after that one ended.
  const processEpoch=randomUUID().slice(0,8);
  let lastCapture=0n;
  function capture(){
    let v;try{v=typeof process.hrtime?.bigint==='function'?process.hrtime.bigint():lastCapture+1n;}catch{v=lastCapture+1n;}
    if(v<=lastCapture)v=lastCapture+1n;
    lastCapture=v;return {e:processEpoch,s:String(v)};
  }
  const captureNewer=(a,b)=>!b || !b.e || a.e!==b.e || BigInt(a.s)>BigInt(b.s);
  // Decision 20: raw sightings (every observed voice ID, including unknown people) live ONLY in this process-local,
  // bounded store, keyed by attempt. They are never written to db/backups/logs and are dropped on every terminal path
  // (commit, failure, lockout, cancel, restart of the attempt, orphan sweep); a GuildHub restart drops them by itself.
  const RAW_CAP=2500;                                  // > 25 channels x the 1,200-participant contract exercise
  const rawStore=new Map();                            // attemptId -> Map(ownerId -> {eligible, complete})
  function rawPut(runId,ownerId,{eligible,complete}){
    let m=rawStore.get(runId);if(!m)rawStore.set(runId,m=new Map());
    const prev=m.get(ownerId);if(!prev && m.size>=RAW_CAP)return;
    m.set(ownerId,{eligible:!!(eligible || prev?.eligible),complete:!!(complete || prev?.complete)});
  }
  const dropRaw=(runId)=>{rawStore.delete(runId);};
  function sweepRaw(){
    const live=new Set();
    for(const ev of db().events || []){const vt=ev?.voiceTracking;if(vt && (vt.active || vt.reconciliation?.state==='deferred' || vt.reconciliation?.state==='paused'))live.add(vt.runId);}
    for(const id of [...rawStore.keys()])if(!live.has(id))rawStore.delete(id);
  }
  // Character for an observed owner. Guild characters (active, not a mercenary) can earn credit; a mercenary
  // registered for THIS event is tracked and shown only (owner clarification Q3). Never creates anything.
  function characterFor(ownerId,ev){
    const ms=db().members || [];
    const guild=ms.find(x=>x.owner===ownerId && x.active && !x.mercenary);
    if(guild)return {member:guild,mercenary:false};
    const merc=ms.find(x=>x.owner===ownerId && x.mercenary && x.mercFor===ev.id);
    return merc?{member:merc,mercenary:true}:null;
  }
  const CONTINUITY_REASONS=new Set(['session-changed','identity-missing','presence-unavailable','coverage-unverifiable','legacy-run-needs-restart','epoch-changed','capability-lost','wait-expired']);
  // Logical track (Decision 04/05): carried across the one automatic restart; the attempt is ev.voiceTracking itself.
  function ensureTrack(vt){
    if(!vt.track)vt.track={trackId:vt.trackId || vt.runId || randomUUID(),restarts:0,restartPending:null,lockout:null,evidence:[],attempts:[],notice:null};
    if(!vt.trackId)vt.trackId=vt.track.trackId;
    return vt.track;
  }
  function cleanupEvidence(vt,{keepTrackEvidence=false}={}){
    if(!vt)return;
    dropRaw(vt.runId);vt.partialSeen=[];
    if(vt.track && !keepTrackEvidence)vt.track.evidence=[];
  }
  // Decision 20 final commit. Returns 'committed' | 'deferred' (eligibility unknown) | 'paused' (maintenance).
  // Credit only for eligible guild members (Q3); excludes ineligible/locked/banned/erased; rechecks accessState at
  // the moment of the write; never creates profiles. Mute/deaf rules were already applied when evidence was taken.
  function commitAttendance(ev,vt,{incomplete}){
    if(!allows('attendance-write')){vt.reconciliation={...(vt.reconciliation || {}),state:'paused',since:vt.reconciliation?.since || Date.now()};return 'paused';}
    const candidates=new Set([...(vt.sessionSeen || []),...(vt.partialSeen || []),...(vt.track?.evidence || [])]);
    for(const [ownerId,r] of rawStore.get(vt.runId) || []){if(!r.eligible)continue;const c=characterFor(ownerId,ev);if(c && !c.mercenary)candidates.add(c.member.id);}
    const excluded={privacy:0,mercenary:0};
    const include=[];
    for(const id of candidates){
      const m=findMember(id);
      if(!m){excluded.privacy++;continue;}                 // character removed/erased since it was seen
      if(m.mercenary){excluded.mercenary++;continue;}
      if(!m.active){excluded.privacy++;continue;}          // locked characters are deactivated by the lifecycle
      const e=eligibilityOf(m.owner);
      if(e==='unknown'){vt.reconciliation={state:'deferred',since:vt.reconciliation?.since || Date.now(),reason:'eligibility-unknown',tries:(vt.reconciliation?.tries || 0)+1};return 'deferred';}
      if(e!=='eligible'){excluded.privacy++;continue;}
      include.push(m);
    }
    for(const s of Object.values(vt.seen || {}))if(s && s.mercenary)excluded.mercenary++;
    // Commit-time recheck: nothing may be persisted for an identity whose boundary moved since eligibility was read.
    const final=include.filter(m=>findMember(m.id)===m && m.active && accessOf(m.owner)==='active');
    excluded.privacy+=include.length-final.length;
    const wasTracked=!!ev.attendanceTracked;
    if((vt.checksDone || 0)>0 || candidates.size>0){
      const combined=[...new Set([...(ev.attended || []),...final.map(m=>m.id)])];
      setAttended(ev,combined,{mode:'add',by:'Voice tracking (automatic)',skipReevaluate:incomplete});
      if(incomplete && !wasTracked)ev.attendanceTracked=false;
    }
    const credited=new Set(final.map(m=>m.id));
    for(const [ownerId,s] of Object.entries(vt.seen || {})){
      const m=s && s.memberId!=null?findMember(s.memberId):null;
      if(!m || m.owner!==ownerId || PRIVACY_BLOCKED.has(accessOf(ownerId)) || (!m.mercenary && !credited.has(m.id) && candidates.has(m.id))){delete vt.seen[ownerId];continue;}
      if(m.mercenary){s.credited=false;s.mercenary=true;}
    }
    vt.sessionSeen=(vt.sessionSeen || []).filter(id=>credited.has(id) || !candidates.has(id));
    vt.reconciliation={state:'committed',at:Date.now(),credited:final.length,excluded};
    return 'committed';
  }
  function cancelVoiceTracking(ev,reason='manual-correction'){
    clearCheckTimer(ev.id);
    const vt=ev.voiceTracking;
    if(!vt?.active)return;
    vt.active=false;vt.finishedAt=Date.now();vt.incomplete=false;vt.finishReason=reason;
    cleanupEvidence(vt);if(vt.track)vt.track.restartPending=null;
    // Pending checks see the inactive run and cannot write over the manual result.
  }
  function finishVoiceTracking(ev, user) {
    if (!ev.voiceTracking || ev.voiceTracking.finishedAt) return;
    ev.voiceTracking.finishedAt = Date.now();
    clearCheckTimer(ev.id);
    save();
    audit(user || { name: 'Guild Hall' }, 'event.voicetrack.finish', { type: 'event', id: ev.id, name: ev.title },
      `${user ? user.name : 'The system'} saved the voice-attendance track for "${ev.title}".`);
  }
  // The one path that actually credits whatever was collected (the union of every check's sightings) and
  // closes the track out - used whether the track is ending because all 3 checks ran out, because the
  // Shotcaller session itself ended early, because an officer hit "Finish tracking now" by hand, or because a
  // new track elsewhere just preempted this one. Safe to call more than once (finishVoiceTracking itself is a
  // no-op once finishedAt is set) and safe to call on an event with no voiceTracking at all.
  // Decision 04 on the legacy path: an attempt that ends because continuity cannot be proven (session/epoch change,
  // lost identity, unverifiable coverage, exhausted retries) restarts the logical track ONCE from the beginning;
  // the restart allowance is persisted in the same save as the attempt's end. A second such end is terminal:
  // lockout (automatic starts off), one admin notice, manual resolution. Operator actions (finish, stop, replace,
  // Track again, roster save) never restart anything. Evidence (Decision 05) is carried into the next attempt.
  function finalizeTrack(ev,user,{reason='completed',incomplete=false}={}){
    const vt=ev.voiceTracking;if(!vt || vt.finishedAt)return;
    const track=ensureTrack(vt);
    const restartable=incomplete && !user && CONTINUITY_REASONS.has(reason);
    const willRestart=restartable && (track.restarts || 0)<1 && !track.lockout;
    clearCheckTimer(ev.id);
    vt.active=false;vt.incomplete=incomplete;vt.finishReason=reason;
    if(willRestart){
      // Keep every credit candidate (member ids only, never voice IDs) for the final evaluation of the track.
      track.evidence=[...new Set([...(track.evidence || []),...(vt.sessionSeen || []),...(vt.partialSeen || [])])];
      track.restarts=(track.restarts || 0)+1;
      track.restartPending={reason,at:Date.now(),tries:0,fromAttempt:vt.runId};
      // RC2.1: never contact Shotcaller again before its last Retry-After has elapsed (the restart is a new attempt,
      // but the producer's back-off still applies).
      if(Number.isFinite(vt.wait?.retryAt) && vt.wait.retryAt>Date.now())track.restartPending.notBefore=vt.wait.retryAt;
    }
    const state=commitAttendance(ev,vt,{incomplete});
    track.attempts=[...(track.attempts || []),{attemptId:vt.runId,attempt:vt.attempt || 1,reason,incomplete,at:Date.now()}].slice(-4);
    if(restartable && !willRestart)lockoutTrack(ev,vt,reason);
    if(state==='committed' && !willRestart)cleanupEvidence(vt);
    else dropRaw(vt.runId);   // deferred/paused keep only member-id evidence; raw sightings never outlive the attempt
    finishVoiceTracking(ev,user);
  }
  function lockoutTrack(ev,vt,reason){
    const track=ensureTrack(vt);
    if(track.lockout)return;
    track.restartPending=null;
    track.lockout={at:Date.now(),reason};
    ev.voiceTrackAuto=false;                              // automatic starts for this track are locked
    track.notice={state:'pending',at:Date.now()};
    audit({name:'Guild Hall'},'event.voicetrack.lockout',{type:'event',id:ev.id,name:ev.title},
      `Voice-attendance tracking for "${ev.title}" failed twice (${reason}). Automatic tracking is locked for this event; collected attendance is provisional. An officer must resolve it manually (Start tracking now, Track again or a roster correction).`);
    sendAdminNotice(ev,vt);
  }
  // Existing notification mechanism (Discord DM via server.js's notifyAdmins), gated by maintenance
  // 'discord-notify'. Pending notices are retried by the scheduler; one notice per lockout. No IDs in the text.
  const noticesInFlight=new Set();
  function sendAdminNotice(ev,vt){
    const track=vt?.track;if(!track?.notice || track.notice.state!=='pending' || noticesInFlight.has(track.trackId))return;
    if(typeof ctx.notifyAdmins!=='function' || !allows('discord-notify'))return;
    noticesInFlight.add(track.trackId);
    const text=`Attendance tracking for "${String(ev.title || 'an event').slice(0,80)}" failed twice and is locked. Automatic tracking is off for this event; please resolve its attendance manually in GuildHub.`;
    Promise.resolve().then(()=>ctx.notifyAdmins(text)).then(r=>{
      if(findEvent(ev.id)?.voiceTracking?.track===track && track.notice.state==='pending'){const tries=(track.notice.tries || 0)+1;
        // Bounded: a notice nobody can receive (no admin configured, DMs closed) stops after 5 tries; the lockout
        // itself stays visible in the event's attendance view and the audit log.
        track.notice=r==='sent'?{state:'sent',at:Date.now(),tries}:{state:tries>=5?'failed':'pending',at:Date.now(),tries,lastResult:String(r || 'unavailable').slice(0,40)};save();}
    },()=>{}).finally(()=>noticesInFlight.delete(track.trackId));
  }
  // Some Shotcaller bot builds only report a per-party headcount (parties[].connected), not who specifically
  // is in each channel (no connectedStates or connectedUserIds at all) - enough for party management, but
  // voice-attendance crediting (pollVoiceAttendance below) has no ids to match members against, so it would
  // silently never credit anyone, forever, with nothing on screen to explain why. Detected once when tracking
  // begins and surfaced on the dashboard's Attendance Tracking card (features.js) instead.
  function presenceUnsupported(status) {
    const parties = (status && status.parties) || [];
    return parties.length > 0 && parties.every((p) => !Array.isArray(p.connectedStates) && !Array.isArray(p.connectedUserIds));
  }
  // Retain the legacy metadata field for stored events/API compatibility. Attendance and
  // live counters use every reported session channel, without party/leader/name matching.
  function computePartyChannels(ev, started, realRest) {
    return (started.parties || []).filter(p=>p?.channelId).map(p=>({channelId:p.channelId,members:[]}));
  }
  const liveChannelKey = (started) => started.parties.map(p=>p?.channelId).filter(Boolean).join(',');
  function capturePartyPlan(ev){
    return (ev.parties || []).map((p,index)=>({key:p.voiceKey || (p.voiceKey=randomUUID()),index,placeholder:index>0 && partyIsPlaceholder(p)}));
  }
  function snapshotVoiceSession(ev,started,realRest,plan=capturePartyPlan(ev)){
    if(!started || !Array.isArray(started.parties))return;
    let channelIndex=0;
    ev.shotcallerCoverage={sessionId:started.sessionId || null,operationId:started.operationId || null,at:Date.now(),parties:plan.map(p=>{
      if(p.placeholder)return {key:p.key,status:'placeholder',channelId:null};
      const channel=started.parties[channelIndex++];return {key:p.key,status:channel?'managed':'unserved',channelId:channel?.channelId || null};
    })};
    if(ctx.effectiveAttendanceMode(ev)!=='voice')return;
    ev.voiceSessionSnapshot={sessionBinding:sessionIdentity(started),channelKey:liveChannelKey(started),partyChannels:computePartyChannels(ev,started,realRest)};
  }
  function beginVoiceTracking(ev, started, realRest, { manual = false, restartOf = null } = {}) {
    if (ctx.effectiveAttendanceMode(ev) !== 'voice') return;
    if (!started || !Array.isArray(started.parties)) return;
    need(started.active,409,'Shotcaller must be active before tracking begins.');
    const snap=ev.voiceSessionSnapshot;
    const partyChannels=(snap && snap.sessionBinding===sessionIdentity(started))?snap.partyChannels:computePartyChannels(ev,started,realRest);
    // Validate the new run fully before touching another event's active tracking.
    need(sessionIdentity(started),409,'Shotcaller did not report a session identity or voice channels.');
    need(!ev.voiceTracking?.active,409,'Tracking is already running for this event.');
    {const m=monitoredChannels(ev,started,'start');snapshotCapRefusal(started,uniqueIds([...m.session,...m.extra]).length);}   // O17, before any change
    clearCheckTimer(ev.id);
    const offsetMs=(Number(ev.voiceTrackStartOffsetMinutes ?? db().settings.voiceTrackStartOffsetMinutes)||0)*60000;
    const startedAt=Date.now();
    // An officer's explicit start/restart means now, even for a future event.
    // Only automatic starts use the event's configured time and offset.
    // Persist the gate so later checks and recovery retain the same decision.
    // The automatic restart (Decision 04) checks from now: the scheduled gate has already passed once.
    const gateAt=manual || restartOf ? startedAt : Date.parse(ev.start)+offsetMs;
    // Logical track: the restart keeps the trackId, its persisted restart count and the carried evidence; any
    // officer start opens a new logical track (manual resolution). The previous attempt's temporary data is dropped.
    const previous=ev.voiceTracking;
    if(previous)dropRaw(previous.runId);
    const track=restartOf?{...restartOf,restartPending:null}:{trackId:randomUUID(),restarts:0,restartPending:null,lockout:null,evidence:[],attempts:[],notice:null};
    // monitored: the fixed set of channel IDs this run must verify on every check (VA-04). Frozen here, so a
    // later settings edit, a dropped channel or a recreated same-name channel can never silently change it.
    ev.voiceTracking={runId:randomUUID(),trackId:track.trackId,attempt:restartOf?(restartOf.attempts?.length || 1)+1:1,track,sessionBinding:sessionIdentity(started),legacyIdentity:!started.sessionId,gateAt,startSource:manual ? 'manual' : 'automatic',active:true,partyChannels,monitored:monitoredChannels(ev,started,'start'),
      observation:consumerModeFor(started),seen:{},sessionSeen:[],partialSeen:[],channels:[],checksDone:0,startedAt,finishedAt:null};

    if (presenceUnsupported(started)) {
      ev.voiceTracking.presenceUnsupported = true;
      audit({ name: 'Guild Hall' }, 'event.voicetrack.unsupported', { type: 'event', id: ev.id, name: ev.title },
        `Voice-attendance tracking started for "${ev.title}", but the Shotcaller bot in use only reports a headcount per channel, not who is in it - nobody will be credited until the bot reports per-user voice presence.`);
    }
    save();
    if(Date.now()>=gateAt)runCheckSafe(ev.id,started,ev.voiceTracking.runId);
    else scheduleCheck(ev,gateAt-Date.now());

  }

  // Scheduler-owned automatic starts. Session/event association is deliberately irrelevant.
  const trackingStarts = new Set();
  const trackingBootAt = Date.now();
  // Automatic starts only happen close to the scheduled time; later ones would credit the wrong people.
  const AUTO_TRACK_WINDOW_MS = Number(process.env.VOICE_AUTO_TRACK_WINDOW_MS || 15 * 60000);
  async function withTrackingStart(id, fn) {
    id=String(id);need(!trackingStarts.has(id),409,'An attendance start is already in progress.');
    trackingStarts.add(id);try{return await fn();}finally{trackingStarts.delete(id);}
  }
  const scheduledTrackingAt = ev => Date.parse(ev.start)+(Number(ev.voiceTrackStartOffsetMinutes ?? db().settings.voiceTrackStartOffsetMinutes)||0)*60000;
  async function validateTrackingChannels(ev,status) {
    need(status?.active,409,'No active Shotcaller session was detected at the scheduled tracking time. Automatic tracking has been disabled for this event. You can still start tracking manually.');
    need(!['starting','stopping'].includes(sessionState(status)),409,'Shotcaller is still starting or stopping; the required voice channels are not ready.');
    need(status.diagnostics?.mainBot?.gatewayReady!==false,409,'Discord gateway is unavailable; voice presence cannot be verified.');
    need(Array.isArray(status.parties) && status.parties.length>0 && status.parties.every(p=>p.channelId && (Array.isArray(p.connectedStates) || Array.isArray(p.connectedUserIds)) && (!p.voiceState || p.voiceState==='ready') && p.gatewayReady!==false && p.connectionIssue!==true && !status.diagnostics?.relays?.some(r=>r.channelId===p.channelId && (r.gatewayReady===false || r.voiceState && r.voiceState!=='ready'))),409,'Required Shotcaller voice channels are unavailable or do not report per-user presence.');
    const extras=[...new Set([...(db().settings.voiceTrackExtraChannelIds || []),...(ev.voiceTrackExtraChannelIds || [])])];
    // SEC-3: the whole monitored set (session + extras) must fit one voice-presence request, or no check could ever be complete.
    const total=new Set([...status.parties.map(p=>String(p.channelId)),...extras]).size;
    need(total<=MAX_PRESENCE_CHANNELS,409,`This event monitors ${total} voice channels; Shotcaller can observe at most ${MAX_PRESENCE_CHANNELS} at once. Remove extra channels for this event or in Admin > Events.`);
    // O17 (owner decision 2026-11-30): on the new Attendance path a monitored set above the snapshot bound can never
    // produce a counted check. Refuse the start here - before any request to the bot and before anything is created or
    // persisted - instead of letting the attempt burn its restart and lock out. The legacy path keeps its 50-ID bound.
    snapshotCapRefusal(status,total);
    if(extras.length){
      const r=await callBot(presenceQuery(extras,'start validation').path);
      need(extras.every(id=>r.channels?.filter(c=>c.channelId===id && c.found===true && Array.isArray(c.connectedStates)).length===1),409,'One or more configured extra voice channels are unavailable. Check the selected channels and Discord access.');
    }
  }
  function failAutomaticStart(ev,at,code,reason) {
    ev.voiceTrackAuto=false;
    ev.voiceAutoStart={...ev.voiceAutoStart,status:'failed',scheduledAt:at,failedAt:Date.now(),code,reason};
    audit({name:'Guild Hall'},'event.voicetrack.auto-failed',{type:'event',id:ev.id,name:ev.title},'Automatic attendance tracking unavailable for "'+ev.title+'": '+reason);
    save(); // No attendance or previous tracking data is changed on this path.
  }
  async function checkAutomaticAttendance() {
    for(const candidate of [...db().events]) {
      const at=scheduledTrackingAt(candidate),now=Date.now();
      if(ctx.effectiveAttendanceMode(candidate)!=='voice' || candidate.voiceTrackAuto===false || !Number.isFinite(at) || now<at || candidate.voiceTracking || candidate.attendanceTracked || trackingStarts.has(String(candidate.id)))continue;
      // An attempted/failed start is never retried by a late Shotcaller start or restart.
      // A failure turns voiceTrackAuto off; an officer switching it back on is an explicit request for a new attempt.
      if(candidate.voiceAutoStart?.status==='failed' && candidate.voiceTrackAuto!==false && candidate.voiceAutoStart.failedAt<(candidate.voiceTrackAutoChangedAt || 0))delete candidate.voiceAutoStart;
      if(candidate.voiceAutoStart?.status){
        if(candidate.voiceAutoStart.status==='checking')failAutomaticStart(candidate,at,'interrupted','The application restarted during the automatic start. Start tracking manually.');
        continue;
      }
      // Events entered after their tracking time (retroactive records) are never auto-tracked: the people in
      // voice now did not attend that past event. Old history is left untouched instead of being flagged.
      // (Ad-hoc events created at or shortly after their start time still track normally.)
      if(candidate.createdAt-at>AUTO_TRACK_WINDOW_MS || at<trackingBootAt-AUTO_TRACK_WINDOW_MS)continue;
      const missedOffline=at<trackingBootAt && !(candidate.createdAt>=trackingBootAt);
      if(missedOffline || now-at>AUTO_TRACK_WINDOW_MS){
        failAutomaticStart(candidate,at,'missed-time',missedOffline?'The scheduled tracking time passed while GuildHub was offline. Start tracking manually.':'The scheduled tracking time passed too long ago for an automatic start. Start tracking manually.');continue;
      }
      await withTrackingStart(candidate.id,async()=>{
        const ev=findEvent(candidate.id);if(!ev || ev.voiceTrackAuto===false || ev.voiceTracking)return;
        ev.voiceAutoStart={status:'checking',scheduledAt:at,attemptedAt:Date.now()};save();
        try {
          const status=await callSession(''); // fresh read, scoped to this guild, never a cached event session
          await validateTrackingChannels(ev,status);
          if(findEvent(ev.id)!==ev || ev.voiceTrackAuto===false || ctx.effectiveAttendanceMode(ev)!=='voice' || ev.attendanceTracked || scheduledTrackingAt(ev)!==at){if(findEvent(ev.id)===ev){delete ev.voiceAutoStart;save();}return;}
          beginVoiceTracking(ev,status,(ev.parties || []).slice(1).filter(p=>!partyIsPlaceholder(p)));
          ev.voiceAutoStart.status='started';ev.voiceAutoStart.startedAt=Date.now();
          audit({name:'Guild Hall'},'event.voicetrack.auto-start',{type:'event',id:ev.id,name:ev.title},'Automatically started scheduled voice attendance for "'+ev.title+'" using the active guild session.');save();
        }catch(error){if(findEvent(ev.id)===ev)failAutomaticStart(ev,at,'prerequisites-unavailable',error.message || 'Voice presence could not be verified.');}
      });
    }
  }
  tickHooks.push(checkAutomaticAttendance);

  // The manual counterpart to the automatic start above - for when an officer switched "automatic tracking"
  // off for this event (Voice channel tracking and Reminders on the event page) and wants to begin crediting
  // sightings right now instead, on their own call, rather than the moment Shotcaller happens to start. Reuses
  // beginVoiceTracking itself: a live GET /session status has the exact same parties[]/channelId shape the bot's
  // own /session/start response does, so there is nothing special to build here - just read what the bot says
  // is running right now and hand it to the same function. Requires a Shotcaller session to actually be active
  // already (started separately, e.g. by posting this event's parties with "Also start Shotcaller" ticked but
  // automatic tracking off, or from the Shotcaller page) - this never starts a session of its own.
  route('POST', '/api/events/:id/voice-track/start', async ({ user, params }) => withTrackingStart(params.id, async () => {
    const ev = findEvent(params.id);
    need(ev, 404, 'Event not found.');
    need(ctx.effectiveAttendanceMode(ev) === 'voice', 400, 'This event is not using voice tracking.');
    need(!ev.voiceTracking?.active,409,'Tracking is already running. Use Track again to restart it.');
    const status = await callSession('');
    need(status && status.active, 409, 'Shotcaller is not running right now - start it first, then come back and start tracking.');
    await validateTrackingChannels(ev, status);
    need(findEvent(ev.id)===ev && !ev.voiceTracking?.active,409,'Event or tracking changed during startup. Refresh and retry.');
    const realRest = (ev.parties || []).slice(1).filter((p) => !partyIsPlaceholder(p));
    beginVoiceTracking(ev, status, realRest, { manual: true });
    audit(user, 'event.voicetrack.start', { type: 'event', id: ev.id, name: ev.title }, `${user.name} manually started voice-attendance tracking for "${ev.title}".`);
    return eventFor(ev, user);
  }), { officer: true });

  // "Track again" on the event page's voice panel: wipes this event's attendance all the way back to before
  // it was EVER tracked (not just whatever voice tracking itself credited - any hand correction an officer made
  // on the roster too), then immediately starts a fresh track exactly as /voice-track/start above does. Restores
  // from the one-shot attendanceUndo snapshot setAttended() takes on its very first write to this event, from
  // whichever source wrote first (voice, PIN, or a roster save) - so there is always something to restore to,
  // even for an event only voice tracking ever touched. Clears that snapshot afterwards so the fresh pass gets
  // its own, and beginVoiceTracking's own full replace of ev.voiceTracking naturally discards the old sighting
  // data (the "seen" popup log included) for the new pass to start building from scratch.
  route('POST', '/api/events/:id/voice-track/restart', async ({ user, params }) => withTrackingStart(params.id, async () => {
    const ev = findEvent(params.id);
    need(ev, 404, 'Event not found.');
    need(ctx.effectiveAttendanceMode(ev) === 'voice', 400, 'This event is not using voice tracking.');
    const status = await callSession('');
    need(status && status.active, 409, 'Shotcaller is not running right now - start it first, then come back and start tracking.');
    await validateTrackingChannels(ev, status);
    need(findEvent(ev.id)===ev,409,'Event was removed during startup.');
    cancelVoiceTracking(ev,'manual-restart');
    const undo = ev.attendanceUndo;
    ev.attended = undo ? [...undo.attended] : [];
    ev.autoAttended = undo ? undo.autoAttended : false;
    ev.attendanceTracked = undo ? (undo.attendanceTracked === undefined ? false : undo.attendanceTracked) : false;
    ev.attendanceUndo = null;
    const realRest = (ev.parties || []).slice(1).filter((p) => !partyIsPlaceholder(p));
    beginVoiceTracking(ev, status, realRest, { manual: true });
    audit(user, 'event.voicetrack.restart', { type: 'event', id: ev.id, name: ev.title }, `${user.name} reset and restarted voice-attendance tracking for "${ev.title}".`);
    return eventFor(ev, user);
  }), { officer: true });

  // Lets an officer finish a track by hand before its 3 checks run out on their own - the main way to move on
  // to the next event in a back-to-back lineup right away, on a Shotcaller session that stays up the whole
  // time, without waiting out even the short default check cycle. Credits whatever was collected so far
  // (finalizeTrack), same as a track finishing on its own. This never touches the session/bot itself, only
  // this event's own track.
  route('POST', '/api/events/:id/voice-track/finish', ({ user, params }) => {
    const ev = findEvent(params.id);
    need(ev, 404, 'Event not found.');
    need(ev.voiceTracking, 400, 'Tracking was never started for this event.');
    finalizeTrack(ev, user);
    return eventFor(ev, user);
  }, { officer: true });

  // Live numbers for the dashboard's "Attendance Tracking" card while a track is running: how many of this
  // event's tracked players have been confirmed so far, how many of them answered Going but have not been
  // seen at all yet, and - a live read, not from the confirmed-sightings record - how many are sitting in
  // voice deafened right now, regardless of the ignoreDeafened setting (that setting only governs whether a
  // deafened player still gets CREDITED; showing the raw count here is what lets an officer actually see its
  // effect rather than hiding the very thing it ignores).
  route('GET', '/api/events/:id/voice-track/live', async ({ params }) => {
    const ev = findEvent(params.id);
    need(ev, 404, 'Event not found.');
    const vt = ev.voiceTracking;
    const confirmedIds=new Set([...(ev.attended || []),...(vt?.sessionSeen || [])]);
    const trackedCount=confirmedIds.size;
    const eligibleMembers=db().members.filter(m=>m.active || (m.mercenary && m.mercFor===ev.id));
    const expectedIds=new Set(eligibleMembers.map(m=>m.id));
    const noShowCount = [...expectedIds].filter((mid) => (ev.rsvps[mid] === 'yes') && !confirmedIds.has(mid)).length;
    let deafenedCount = 0;
    if (vt && vt.active) {
      try {
        const settings = db().settings;
        const status = await cachedSession();   // see cachedSession() above - this is polled every 5s per officer watching the dashboard
        if (status && status.active) {
          const byChannel = new Map();
          for (const p of status.parties || []) byChannel.set(p.channelId, p.connectedStates || (p.connectedUserIds || []).map((id) => ({ id })));
          const evExtraIds = new Set([...(settings.voiceTrackExtraChannelIds || []), ...(ev.voiceTrackExtraChannelIds || [])].filter(Boolean));
          let extraStates = [];
          if (evExtraIds.size) {
            try {
              const q = presenceQuery([...evExtraIds], 'live counter');
              if (q.dropped.length) throw new Error('voice-presence request truncated');   // unknown, never a partial count
              const r = await callBot(q.path);
              extraStates = (r.channels || []).filter((c) => c.found).flatMap((c) => c.connectedStates || []);
            } catch (error) { throw error; /* unavailable extra-channel presence makes the count unknown */ }
          }
          const memberIds = new Set(eligibleMembers.map(m=>m.id));
          const ownerIsDeaf = new Map();
          for (const states of byChannel.values()) for(const s of states)if(s.deaf)ownerIsDeaf.set(s.id,true);
          for (const s of extraStates) if (s.deaf) ownerIsDeaf.set(s.id, true);
          for (const mid of memberIds) { const m = findMember(mid); if (m && ownerIsDeaf.get(m.owner)) deafenedCount++; }
        }
      } catch { deafenedCount=null; /* unknown is not zero */ }
    }
    return { active: !!(vt && vt.active), startedAt: (vt && vt.startedAt) || null, finishedAt: (vt && vt.finishedAt) || null, trackedCount, deafenedCount, noShowCount, presenceUnsupported: !!(vt && vt.presenceUnsupported) };
  }, { officer: true });

  // Two independent checks - mic-muted and deafened don't have to come together to be excluded any more.
  // ignoreMuted drops anyone who can't be heard; ignoreDeafened drops anyone who can't hear. Either, both or
  // neither can be switched on in Admin > Events; off (the default for both) simply being connected is enough,
  // as it always was before these checks existed.
  function presentIds(states, ignoreMuted, ignoreDeafened) {
    return new Set((states || []).filter((s) => !(ignoreMuted && s.mute) && !(ignoreDeafened && s.deaf)).map((s) => s.id));
  }

  // ---- attendance observation helpers (VA-02 / VA-03 / VA-04) ----
  const uniqueIds=(ids)=>[...new Set((ids || []).filter(Boolean).map(String))];
  const extraIdsFor=(ev)=>uniqueIds([...(db().settings.voiceTrackExtraChannelIds || []),...(ev.voiceTrackExtraChannelIds || [])]);
  function monitoredChannels(ev,status,frozenBy){
    return {session:uniqueIds((status?.parties || []).map(p=>p?.channelId)),extra:extraIdsFor(ev),frozenAt:Date.now(),frozenBy};
  }
  // One channel's reported occupants, normalized. null = unusable (no array, entry without id, or the same
  // user listed twice with different flags). Exact repeats are collapsed (idempotent duplicate delivery).
  function normalizeStates(list){
    if(!Array.isArray(list))return null;
    const byId=new Map();
    for(const raw of list){
      const s=typeof raw==='string'?{id:raw}:raw;
      if(!s || s.id===undefined || s.id===null || s.id==='')return null;
      const state={id:String(s.id),mute:!!s.mute,deaf:!!s.deaf},prev=byId.get(state.id);
      if(prev && (prev.mute!==state.mute || prev.deaf!==state.deaf))return null;
      byId.set(state.id,state);
    }
    return [...byId.values()];
  }
  const statesKey=(states)=>JSON.stringify([...states].sort((a,b)=>a.id<b.id?-1:a.id>b.id?1:0));
  // Repeated entries for one channel are accepted only when identical; anything else is a conflict.
  function singleResult(lists){
    if(!lists.length || lists.some(l=>!l))return null;
    const key=statesKey(lists[0]);
    return lists.every(l=>statesKey(l)===key)?lists[0]:null;
  }
  // A user in two different channels of ONE source snapshot is malformed: never resolve it by array order.
  function conflictingUser(byChannel){
    const where=new Map();
    for(const [channelId,states] of byChannel)for(const s of states){if(where.has(s.id) && where.get(s.id)!==channelId)return s.id;where.set(s.id,channelId);}
    return null;
  }
  // Producer time, when the bot supplies one (4.6.0: diagnostics.sampledAt, rebuilt on every /session
  // response). Used only to reject older/repeated samples within a run - compared against earlier values from
  // the same producer clock, never mixed with GuildHub's own clock.
  function producerTime(status){
    const raw=status?.sampledAt ?? status?.diagnostics?.sampledAt;
    const t=typeof raw==='number'?raw:Date.parse(raw);
    return Number.isFinite(t)?t:null;
  }
  const channelName=(n)=>typeof n==='string' && n.trim()?n.trim().slice(0,100):null;
  const shortChannelId=(id)=>'…'+String(id).slice(-6);
  // VA-03: the label is the real Discord name when Shotcaller reports one, otherwise a neutral ID-based label.
  // The session position is kept separately (sessionIndex) and is never the label. Same names are disambiguated.
  function channelLabels(rows){
    const base=rows.map(r=>r.name || 'Voice channel '+shortChannelId(r.channelId)),count=new Map();
    for(const b of base)count.set(b,(count.get(b) || 0)+1);
    return new Map(rows.map((r,i)=>[r.channelId,count.get(base[i])>1?base[i]+' (ID '+r.channelId+')':base[i]]));
  }
  function incompleteCheck(message){const error=Error('Voice presence incomplete: '+message);error.publicMessage=message;return error;}
  function unverified(session,extra){
    const parts=[];
    if(session.length)parts.push('session channel(s): '+session.join(', '));
    if(extra.length)parts.push('extra channel(s): '+extra.join(', '));
    return incompleteCheck('Could not verify '+parts.join('; ')+'. Check channel access and selection; retrying.');
  }

  // GH-X03: legacy generation = session id + start operation + channel set. The first and the re-read of one check
  // must agree on it (and on the bound identity); otherwise nothing from that check is trusted.
  const legacyGeneration=(status)=>JSON.stringify([status?.sessionId || null,status?.operationId || null,uniqueIds((status?.parties || []).map(p=>p?.channelId)).sort()]);
  // GH-X09: an attempt persisted by an older GuildHub has no frozen monitored set. Recover the coverage it was
  // started with (partyChannels = the start status' channels; channels = its last listed channels), never the
  // current parties. No trustworthy record => the caller treats coverage as unverifiable (Decision 04 path).
  function recoverMonitored(ev,run){
    const session=uniqueIds((Array.isArray(run.partyChannels)?run.partyChannels:[]).map(p=>p?.channelId));
    const listed=uniqueIds((Array.isArray(run.channels)?run.channels:[]).map(c=>c?.channelId));
    if(!session.length && !listed.length)return null;
    const configuredExtras=extraIdsFor(ev);
    const sessionIds=session.length?session:listed.filter(id=>!configuredExtras.includes(id));
    const extra=uniqueIds([...listed.filter(id=>!sessionIds.includes(id)),...configuredExtras]);
    if(!sessionIds.length)return null;
    return {session:sessionIds,extra,frozenAt:Date.now(),frozenBy:'recovered'};
  }
  // Observation consumer (contract proposal v1, GuildHub side). DISABLED by default: only with
  // GUILDHUB_ATTENDANCE_SNAPSHOT=1 AND a /session advertising capabilities.attendanceSnapshot>=1 at attempt start.
  // The legacy two-route path is otherwise unchanged. Chosen once per attempt; never mixed within a logical track.
  const SNAPSHOT_CONSUMER=process.env.GUILDHUB_ATTENDANCE_SNAPSHOT==='1';
  const SNAPSHOT_MAX_CHANNELS=25;
  // O16 (owner decision 2026-11-30, ATT-3): on the snapshot path a Shotcaller 503 (degraded session, recovery, pending
  // party add/create, gateway not ready - always 503 + Retry-After) is a WAIT, not a failure. It never consumes the
  // 5-try retry budget; it runs against this separate wait limit per attempt (time from a 503 answer until the next
  // non-503 answer, accumulated over the attempt; paused while Safe Mode pauses the checks). When the limit has expired
  // the attempt ends 'wait-expired': the one automatic restart (D04), then the terminal lockout. Configurable for
  // operators/tests via GUILDHUB_ATTENDANCE_WAIT_LIMIT_MS, bounded to 1 s .. 30 min; default 10 minutes.
  const ATTENDANCE_WAIT_DEFAULT_MS=10*60000,ATTENDANCE_WAIT_MIN_MS=1000,ATTENDANCE_WAIT_MAX_MS=30*60000;
  const ATTENDANCE_WAIT_LIMIT_MS=(()=>{
    const raw=process.env.GUILDHUB_ATTENDANCE_WAIT_LIMIT_MS;
    if(raw===undefined || raw===null || String(raw).trim()==='')return ATTENDANCE_WAIT_DEFAULT_MS;
    const v=Number(raw);
    return Number.isFinite(v)?Math.min(ATTENDANCE_WAIT_MAX_MS,Math.max(ATTENDANCE_WAIT_MIN_MS,Math.floor(v))):ATTENDANCE_WAIT_DEFAULT_MS;
  })();
  const waitedMs=(vt)=>(Number(vt?.wait?.ms) || 0)+(Number.isFinite(vt?.wait?.since)?Math.max(0,Date.now()-vt.wait.since):0);
  function closeWait(vt,at){if(vt?.wait && Number.isFinite(vt.wait.since)){vt.wait.ms=Number.isFinite(at)?(Number(vt.wait.ms) || 0)+Math.max(0,at-vt.wait.since):waitedMs(vt);vt.wait.since=null;}}
  // R11 (O16): a wait opened by an EARLIER GuildHub process (restart, restore) must not count GuildHub's own downtime.
  // It is closed at its last observed 503 (lastErrorAt) - the accumulated wait is kept, the limit is not reset - and the
  // next check is a fresh one; only a 503 seen by this process reopens the wait and can lead to wait-expired.
  const waitsOwned=new WeakSet();
  function closeStaleWait(vt){
    if(!vt?.wait || !Number.isFinite(vt.wait.since) || waitsOwned.has(vt))return;
    const last=Number(vt.lastErrorAt);
    closeWait(vt,Number.isFinite(last) && last>=vt.wait.since?Math.min(last,Date.now()):vt.wait.since);
  }
  const waitExpired=(vt)=>vt?.observation?.mode==='snapshot' && Number.isFinite(vt?.wait?.since) && waitedMs(vt)>=ATTENDANCE_WAIT_LIMIT_MS;
  function expireWait(ev,vt){
    closeWait(vt);
    vt.lastError=`Shotcaller stayed not ready (degraded session, recovery or a pending party change) for longer than the ${Math.round(ATTENDANCE_WAIT_LIMIT_MS/60000*10)/10}-minute wait limit.`;
    vt.lastErrorAt=Date.now();
    finalizeTrack(ev,null,{reason:'wait-expired',incomplete:true});
  }
  function snapshotCapRefusal(status,total){
    need(consumerModeFor(status).mode!=='snapshot' || total<=SNAPSHOT_MAX_CHANNELS,409,`Attendance tracking was not started: this event would monitor ${total} voice channels, but the new attendance path can observe at most ${SNAPSHOT_MAX_CHANNELS} at once (session parties plus extra channels). Remove extra channels for this event (or in Admin > Events), then start tracking again.`);
  }
  function consumerModeFor(status){
    if(!SNAPSHOT_CONSUMER)return {mode:'legacy'};
    const v=Number(status?.capabilities?.attendanceSnapshot);
    return v>=1?{mode:'snapshot',version:1,binding:null,lastRevision:null,lastPayload:null}:{mode:'legacy',snapshotUnavailable:true};
  }
  const statesFrom=(row)=>normalizeStates(Array.isArray(row?.connectedStates)?row.connectedStates:row?.connectedUserIds);

  // Legacy 4.6.0 path: /session -> /voice-presence (all monitored IDs) -> /session re-read.
  async function observeLegacy(ev,run,knownStatus,alive){
    let status=knownStatus;
    if(!status)status=await freshSession();   // VA-02: fresh read, never the UI cache
    if(!alive())return null;
    if(!status || typeof status.active!=='boolean')throw Error('Invalid Shotcaller status response.');
    if(['starting','stopping'].includes(sessionState(status)))throw Error('Shotcaller is transitioning; retrying attendance check.');
    if(!status.active)return {end:{reason:'session-ended',incomplete:run.checksDone<VOICE_CHECKS_TOTAL}};
    if(!run.sessionBinding)return {end:{reason:'identity-missing',incomplete:true}};
    if(sessionIdentity(status)!==run.sessionBinding)return {end:{reason:'session-changed',incomplete:true}};
    if(status.diagnostics?.mainBot?.gatewayReady===false)throw Error('Discord gateway is unavailable; voice presence is unknown.');
    if(presenceUnsupported(status))throw Error('Shotcaller does not provide per-user presence.');
    // VA-02: an older or repeated producer sample (late/duplicate delivery) is never a new successful check.
    const producedAt=producerTime(status);
    if(producedAt!==null && Number.isFinite(run.lastProducedAt) && producedAt<=run.lastProducedAt)
      throw incompleteCheck('Shotcaller returned an older or repeated presence snapshot; retrying.');
    const monitored=run.monitored;
    const extraOnly=monitored.extra.filter(id=>!monitored.session.includes(id));
    const allIds=uniqueIds([...monitored.session,...monitored.extra]);
    if(!allIds.length)throw incompleteCheck('No voice channels are being monitored for this run; retrying.');
    const firstCapture=capture();
    // VA-04: every monitored session channel must be reported exactly once (identical repeats tolerated) with a real
    // occupant array. Missing => unknown, never an empty fallback.
    const sessionObs=new Map(),meta=new Map(),missingSession=[];
    for(const id of monitored.session){
      const entries=(status.parties || []).filter(p=>p && String(p.channelId)===id);
      const states=singleResult(entries.map(p=>normalizeStates(Array.isArray(p.connectedStates)?p.connectedStates:p.connectedUserIds)));
      if(!states){missingSession.push(id);continue;}
      sessionObs.set(id,states);
      const p=entries[0];
      meta.set(id,{name:channelName(p.name),index:Number.isInteger(p.index)?p.index:null,relayIssue:p.connectionIssue===true || p.gatewayReady===false || (!!p.voiceState && p.voiceState!=='ready')});
    }
    if(conflictingUser(sessionObs))throw incompleteCheck('Shotcaller reported the same user in two channels at once; retrying.');
    // One /voice-presence read for EVERY monitored ID: the only 4.6.0 route that says found:false for a deleted or
    // inaccessible channel; cached channels are serialized in one pass (one coherent observation).
    const q=presenceQuery(allIds,'attendance check');
    const r=await callBot(q.path);
    const presenceCapture=capture();
    if(!alive())return null;
    const reported=Array.isArray(r?.channels)?r.channels:[];
    const presenceObs=new Map(),missingPresence=[];
    for(const id of allIds){
      if(q.dropped.includes(id)){missingPresence.push(id);continue;}   // never requested: unknown (SEC-3 cap)
      const matches=reported.filter(c=>c && String(c.channelId)===id);
      const states=singleResult(matches.map(c=>c.found===true?normalizeStates(c.connectedStates):null));
      if(!states){missingPresence.push(id);continue;}
      presenceObs.set(id,states);
      const name=channelName(matches[0].name);   // not sent by 4.6.0; used if a later bot adds it
      if(name && !meta.get(id)?.name)meta.set(id,{...meta.get(id),name});
    }
    if(conflictingUser(presenceObs))throw incompleteCheck('Shotcaller reported the same user in two channels at once; retrying.');
    // GH-X03: re-read the session. Same bound identity and same generation as the first read, else the presence
    // data may belong to a replacement session: the check is incomplete and contributes nothing.
    const again=await freshSession();
    if(!alive())return null;
    if(!again || again.active!==true || ['starting','stopping'].includes(sessionState(again)) || sessionIdentity(again)!==run.sessionBinding || legacyGeneration(again)!==legacyGeneration(status))
      throw incompleteCheck('The Shotcaller session changed during the check; retrying.');
    if(!run.generation)run.generation=legacyGeneration(status);
    const observations=[];
    for(const [channelId,states] of sessionObs)observations.push({cap:firstCapture,channelId,states});
    for(const [channelId,states] of presenceObs)observations.push({cap:presenceCapture,channelId,states});
    const complete=!missingSession.length && !missingPresence.length;
    const missing=uniqueIds([...missingSession,...missingPresence]);
    return {complete,observations,meta,producedAt,extraOnly,presenceAt:Date.now(),
      error:complete?null:q.dropped.length?incompleteCheck(`${q.dropped.length} monitored channel(s) exceed Shotcaller's limit of ${MAX_PRESENCE_CHANNELS} per request and could not be verified. Reduce the extra channels for this event.`):unverified(missing.filter(id=>!extraOnly.includes(id)),missing.filter(id=>extraOnly.includes(id)))};
  }

  // Contract proposal v1 consumer: GET /attendance-snapshot?channels=<requested IDs>. Requested-only occupancy,
  // per-attempt binding to guild / logical session / transport session / epoch, distinct increasing revisions.
  async function observeSnapshot(ev,run,knownStatus,alive){
    const obs=run.observation,monitored=run.monitored;
    const allIds=uniqueIds([...monitored.session,...monitored.extra]);
    if(!allIds.length || allIds.length>SNAPSHOT_MAX_CHANNELS)return {end:{reason:'coverage-unverifiable',incomplete:true}};
    let res;
    try{res=await callBot('/attendance-snapshot?channels='+allIds.map(encodeURIComponent).join(','));}
    catch(error){
      if(!alive())return null;
      // After binding to v1, capability loss never silently substitutes legacy evidence (contract proposal).
      if(error.status===404)return {end:{reason:'capability-lost',incomplete:true}};
      // O16: Shotcaller's own 503 is a wait (no retry budget, separate wait limit). GuildHub's local auth hold (also a
      // 503, not marked upstream503) stays a failure that consumes the budget, as before.
      if(error.status===503 && error.upstream503===true)throw Object.assign(incompleteCheck('Shotcaller is not ready (degraded session, recovery or a pending party change, 503); waiting without using the retry budget.'),{retryable:true,retryAfter:error.retryAfter,snapshotWait:true});
      if(error.status===503)throw Object.assign(incompleteCheck('Shotcaller is restarting or not ready (503); retrying within the retry budget.'),{retryable:true,retryAfter:error.retryAfter});
      throw error;
    }
    if(!alive())return null;
    const invalid=(m)=>incompleteCheck('Invalid attendance snapshot ('+m+'); retrying.');
    if(!res || res.observationVersion!==1)throw invalid('version');
    if(String(res.guildId)!==String(shotcaller.guildId))throw invalid('guild');
    const track=ensureTrack(run);
    const epoch=typeof res.sourceEpoch==='string' && res.sourceEpoch?res.sourceEpoch:null;
    if(!epoch || !Number.isInteger(res.revision) || res.revision<0)throw invalid('epoch/revision');
    if((track.retiredEpochs || []).includes(epoch))throw invalid('retired epoch');
    const ident={guildId:String(res.guildId),sessionId:res.sessionId ?? null,logicalSessionId:res.logicalSessionId ?? null,transportSessionId:res.transportSessionId ?? null,sourceEpoch:epoch};
    if(('id:'+ident.sessionId)!==run.sessionBinding)return {end:{reason:'session-changed',incomplete:true}};
    if(!obs.binding)obs.binding=ident;
    else{
      const b=obs.binding;
      if(b.sourceEpoch!==epoch){track.retiredEpochs=[...new Set([...(track.retiredEpochs || []),b.sourceEpoch])].slice(-8);return {end:{reason:'epoch-changed',incomplete:true}};}
      if(b.logicalSessionId!==ident.logicalSessionId || b.transportSessionId!==ident.transportSessionId)return {end:{reason:'session-changed',incomplete:true}};
    }
    // Rows: exactly one per requested ID. Unrequested rows are ignored (requested-only occupancy).
    const rows=new Map();
    for(const row of Array.isArray(res.channels)?res.channels:[]){
      const id=String(row?.channelId || '');if(!allIds.includes(id))continue;
      if(rows.has(id))throw invalid('duplicate row');
      rows.set(id,row);
    }
    if(rows.size!==allIds.length)throw invalid('missing row');
    // Only a digest of the payload is kept (duplicate vs conflicting revision); the payload carries voice IDs (D20).
    const payload=createHash('sha256').update(JSON.stringify(allIds.map(id=>{const r=rows.get(id);return [id,!!r.complete,statesKey(statesFrom(r) || [])];}).concat([[JSON.stringify((res.sessionChannelIds || []).map(String).sort())]]))).digest('hex').slice(0,32);
    if(obs.lastRevision!==null && res.revision<=obs.lastRevision){
      if(res.revision===obs.lastRevision && payload!==obs.lastPayload)throw invalid('conflicting payload for an already seen revision');
      throw incompleteCheck('Shotcaller returned a stale or repeated snapshot revision; retrying.');
    }
    const at=capture(),meta=new Map(),observations=[],missing=[];
    for(const id of allIds){
      const row=rows.get(id),states=statesFrom(row);
      if(channelName(row.name))meta.set(id,{name:channelName(row.name),index:null,relayIssue:false});
      if(row.complete===true && states)observations.push({cap:at,channelId:id,states});
      else{missing.push(id);if(states)observations.push({cap:at,channelId:id,states,partial:true});}   // verified partial sightings
    }
    const byChannel=new Map(observations.map(o=>[o.channelId,o.states]));
    if(conflictingUser(byChannel))throw invalid('user in two channels');
    // Coverage: the producer's current session topology must equal the attempt's approved set.
    const topo=uniqueIds((res.sessionChannelIds || []).map(String)).sort();
    const topologyOk=JSON.stringify(topo)===JSON.stringify([...monitored.session].sort());
    obs.lastRevision=res.revision;obs.lastPayload=payload;
    const extraOnly=monitored.extra.filter(id=>!monitored.session.includes(id));
    const complete=!missing.length && topologyOk;
    return {complete,observations,meta,producedAt:null,extraOnly,presenceAt:Date.now(),
      error:complete?null:missing.length?unverified(missing.filter(id=>!extraOnly.includes(id)),missing.filter(id=>extraOnly.includes(id))):incompleteCheck('The Shotcaller session topology changed; this check cannot count. Retrying.')};
  }

  // Shared evidence application (complete and reliable partial observations). Raw voice IDs go to the in-memory
  // store only; persisted records are limited to existing characters whose access state is active.
  function applyObservations(ev,run,result){
    const settings=db().settings;
    const ignoreMuted=!!settings.voiceAttendanceIgnoreMuted,ignoreDeafened=!!settings.voiceAttendanceIgnoreDeafened;
    const eligibleState=(s)=>!(ignoreMuted && s.mute) && !(ignoreDeafened && s.deaf);
    const complete=result.complete;
    const observations=result.observations
      .sort((a,b)=>{const x=BigInt(a.cap.s),y=BigInt(b.cap.s);return x<y?-1:x>y?1:0;});
    const monitored=run.monitored,meta=result.meta,extraOnly=result.extraOnly;
    const rows=[...monitored.session.map(id=>({channelId:id,source:'session'})),...extraOnly.map(id=>({channelId:id,source:'extra'}))]
      .map(row=>({...row,name:meta.get(row.channelId)?.name || null,sessionIndex:meta.get(row.channelId)?.index ?? null}));
    const labels=channelLabels(rows);
    if(complete){
      const latestStates=new Map();for(const o of observations)latestStates.set(o.channelId,o.states);
      run.channels=rows.map(row=>({channelId:row.channelId,label:labels.get(row.channelId),name:row.name,source:row.source,sessionIndex:row.sessionIndex,empty:!(latestStates.get(row.channelId) || []).length}));
      run.relayIssueChannelIds=monitored.session.filter(id=>meta.get(id)?.relayIssue);   // diagnostic only
    }
    run.seen=run.seen || {};run.sessionSeen=run.sessionSeen || [];run.partialSeen=run.partialSeen || [];
    const latest=new Map(),latestEligible=new Map();
    for(const o of observations)for(const s of o.states){latest.set(s.id,{o,s});if(eligibleState(s))latestEligible.set(s.id,{o,s});}
    let unknownHere=0;
    for(const [ownerId,{o,s}] of latest){
      const acc=accessOf(ownerId);
      if(PRIVACY_BLOCKED.has(acc))continue;                // GH-X05: erased/banned/locked identities are not kept at all
      const eligibleSeen=latestEligible.has(ownerId);
      const c=acc==='active'?characterFor(ownerId,ev):null;
      if(!c){rawPut(run.runId,ownerId,{eligible:eligibleSeen,complete});if(acc==='active')unknownHere++;continue;}
      rawPut(run.runId,ownerId,{eligible:eligibleSeen,complete});
      const m=c.member;
      if(eligibleSeen && !c.mercenary){
        if(complete){if(!run.sessionSeen.includes(m.id))run.sessionSeen.push(m.id);}
        else if(!run.sessionSeen.includes(m.id) && !run.partialSeen.includes(m.id))run.partialSeen.push(m.id);
      }
      const entry=(run.seen[ownerId]=run.seen[ownerId] || {credited:false});
      entry.memberId=m.id;entry.memberName=m.name;
      if(c.mercenary)entry.mercenary=true;else delete entry.mercenary;
      if(captureNewer(o.cap,entry.capture)){
        entry.capture=o.cap;entry.lastSeenAt=result.presenceAt;
        entry.muted=s.mute;entry.deafened=s.deaf;
        entry.channelId=o.channelId;entry.channelLabel=labels.get(o.channelId) || null;entry.channelName=meta.get(o.channelId)?.name || null;
      }
      const eligible=latestEligible.get(ownerId);
      if(complete && !entry.credited && !c.mercenary && eligible){entry.credited=true;entry.mutedAtCredit=eligible.s.mute;entry.deafenedAtCredit=eligible.s.deaf;}
      if(!complete && !entry.credited)entry.partial=true;
    }
    run.unrecognizedCount=Math.max(run.unrecognizedCount || 0,unknownHere);
  }

  // One of a track's (at most) VOICE_CHECKS_TOTAL checks. knownStatus lets the very first check reuse a session
  // status the caller has just fetched; every later check fetches its own fresh, uncached read (VA-02). The event is
  // re-fetched after each await, in case "Track again" or another start replaced this attempt meanwhile.
  async function runCheck(evId,knownStatus,run) {
    let ev=findEvent(evId);
    const alive=()=>{ev=findEvent(evId);return !!(ev && ev.voiceTracking===run && run.active && !run.finishedAt);};
    if(!alive())return;
    const gateAt=run.gateAt ?? (Date.parse(ev.start)+(Number(ev.voiceTrackStartOffsetMinutes ?? db().settings.voiceTrackStartOffsetMinutes)||0)*60000);
    if(Date.now()<gateAt){scheduleCheck(ev,gateAt-Date.now());return;}
    if (ctx.effectiveAttendanceMode(ev) !== 'voice') { finalizeTrack(ev, null); return; }
    ensureTrack(run);
    // GH-X09: never fill missing coverage from the current parties.
    if(!run.monitored){const rec=recoverMonitored(ev,run);if(!rec){finalizeTrack(ev,null,{reason:'coverage-unverifiable',incomplete:true});return;}run.monitored=rec;}
    const result=run.observation?.mode==='snapshot'?await observeSnapshot(ev,run,knownStatus,alive):await observeLegacy(ev,run,knownStatus,alive);
    if(!result || !alive())return;
    if(result.end){finalizeTrack(ev,null,result.end);return;}
    if(!allows('attendance-write')){const e=incompleteCheck('Attendance persistence is paused (Safe Mode).');e.paused=true;throw e;}
    applyObservations(ev,run,result);
    if(!result.complete)throw result.error;              // partial evidence kept above; the check does not count
    if(result.producedAt!==null)run.lastProducedAt=result.producedAt;
    run.lastObservedAt=result.presenceAt;
    run.checksDone=(run.checksDone || 0)+1;
    if(run.checksDone>=VOICE_CHECKS_TOTAL)finalizeTrack(ev,null);
    else{scheduleCheck(ev,VOICE_CHECK_MS);save();}
  }
  // Why this wrapper exists: each check schedules the NEXT one only after it finishes, from an in-memory timer.
  // A failed check is retried a few times and then closed out (Decision 04 path); the watchdog below picks up an
  // attempt that has no timer at all (after a restart).
  const checksInFlight=new Set();
  function scheduleCheck(ev,delay){
    clearCheckTimer(ev.id);const runId=ev.voiceTracking?.runId;
    const timer=setTimeout(()=>{if(checkTimers.get(ev.id)!==timer)return;checkTimers.delete(ev.id);runCheckSafe(ev.id,null,runId);},Math.max(0,Math.min(delay,2147483647)));
    checkTimers.set(ev.id,timer);
  }
  async function runCheckSafe(evId,knownStatus,expectedRunId){
    const ev=findEvent(evId),vt=ev?.voiceTracking;
    if(!vt || !vt.active || vt.finishedAt || (expectedRunId && vt.runId!==expectedRunId) || checksInFlight.has(vt))return;
    // Decision 19 / §3.3 / GH-X04 (S1 gate, adopted by S4): in Safe Mode attendance persistence pauses. Nothing is
    // written or counted, no retry budget is used; the attempt simply waits for the next check.
    closeStaleWait(vt);   // R11: before any wait decision (Safe Mode close or wait-expired) after a GuildHub restart
    if(!allows('attendance-write')){closeWait(vt);scheduleCheck(ev,VOICE_CHECK_MS);return;}
    // O16: the wait limit has expired (the re-check timer fires at the deadline): end the attempt without another
    // request, so Shotcaller's Retry-After is never shortened.
    if(waitExpired(vt)){expireWait(ev,vt);return;}
    // RC2.1: the deadline run. When the wait limit ends inside the last Retry-After window, no request is sent: timers
    // and the wall clock can disagree by a millisecond, so the remaining limit is waited out and the attempt then ends.
    if(Number.isFinite(vt.wait?.since) && Number.isFinite(vt.wait.retryAt) && Date.now()<vt.wait.retryAt
      && waitedMs(vt)+(vt.wait.retryAt-Date.now())>=ATTENDANCE_WAIT_LIMIT_MS){
      scheduleCheck(ev,Math.max(1,ATTENDANCE_WAIT_LIMIT_MS-waitedMs(vt)));
      return;
    }
    checksInFlight.add(vt);
    vt.lastAttemptAt=Date.now();vt.checkPhase="reading-presence";save();
    try{await runCheck(evId,knownStatus,vt);closeWait(vt);if(findEvent(evId)?.voiceTracking===vt){vt.lastError=null;vt.lastSuccessfulCheckAt=Date.now();vt.checkPhase="waiting";}}
    catch(error){
      console.error('[voice-attendance] check failed:',error && error.publicMessage ? error.publicMessage : (error && error.message));
      const current=findEvent(evId);
      if(current?.voiceTracking===vt && vt.active && !vt.finishedAt){
        if(error && error.snapshotWait===true && vt.observation?.mode==='snapshot'){
          // O16: waiting, not failing. No retry-budget unit; bounded by ATTENDANCE_WAIT_LIMIT_MS for this attempt.
          const now=Date.now();
          vt.wait=vt.wait && typeof vt.wait==='object'?vt.wait:{since:null,ms:0,count:0};
          if(!Number.isFinite(vt.wait.since))vt.wait.since=now;
          waitsOwned.add(vt);
          vt.wait.count=(Number(vt.wait.count) || 0)+1;
          // RC2.1: the earliest moment Shotcaller allows the next request (Retry-After); carried into the one restart.
          if(Number.isFinite(error.retryAfter))vt.wait.retryAt=now+error.retryAfter*1000;
          vt.checkPhase="waiting-for-shotcaller";vt.lastErrorAt=now;vt.lastError=error.publicMessage || 'Shotcaller is not ready; waiting.';
          const left=ATTENDANCE_WAIT_LIMIT_MS-waitedMs(vt);
          if(left<=0)expireWait(current,vt);
          // Retry-After is honoured; the next run fires at the wait deadline at the latest (and then sends nothing).
          else scheduleCheck(current,Math.min(left,Math.max(VOICE_CHECK_MS,Number.isFinite(error.retryAfter)?error.retryAfter*1000:0)));
          save();return;
        }
        closeWait(vt);
        if(error && error.paused){scheduleCheck(current,VOICE_CHECK_MS);return;}
        vt.checkPhase="retrying";vt.lastErrorAt=Date.now();
        vt.checkErrors=(vt.checkErrors || 0)+1;vt.lastError=error.publicMessage || 'Voice presence unavailable; retrying.';
        if(vt.checkErrors>=5)finalizeTrack(current,null,{reason:'presence-unavailable',incomplete:true});
        // A retryable answer (Shotcaller 503 Retry-After, GuildHub's auth hold) is honoured: never retry sooner.
        else scheduleCheck(current,Math.max(VOICE_CHECK_MS,error && error.retryable && Number.isFinite(error.retryAfter)?error.retryAfter*1000:0));
        save();
      }
    }finally{checksInFlight.delete(vt);}
  }
  // Decision 04: the persisted automatic restart. Same validation as an automatic start; up to 5 tries (the
  // existing retry bound), then terminal lockout. A track bound to the v1 snapshot consumer never restarts on legacy.
  async function performRestart(ev,vt){
    const track=vt.track,pend=track?.restartPending;
    if(!pend || trackingStarts.has(String(ev.id)))return;
    if(Number.isFinite(pend.notBefore) && Date.now()<pend.notBefore)return;   // RC2.1: Retry-After honoured across the restart
    if(ctx.effectiveAttendanceMode(ev)!=='voice'){track.restartPending=null;cleanupEvidence(vt);save();return;}
    await withTrackingStart(ev.id,async()=>{
      try{
        const status=await callSession('');
        await validateTrackingChannels(ev,status);
        if(findEvent(ev.id)!==ev || ev.voiceTracking!==vt || track.restartPending!==pend)return;
        const previousMode=(track.attempts || []).length && vt.observation?.mode==='snapshot';
        need(!previousMode || consumerModeFor(status).mode==='snapshot',409,'Complete snapshots are unavailable; this track cannot continue on legacy evidence.');
        beginVoiceTracking(ev,status,(ev.parties || []).slice(1).filter(p=>!partyIsPlaceholder(p)),{restartOf:track});
        audit({name:'Guild Hall'},'event.voicetrack.auto-restart',{type:'event',id:ev.id,name:ev.title},'Voice-attendance tracking for "'+ev.title+'" lost continuity ('+pend.reason+') and was restarted once from the beginning; earlier confirmed sightings are kept.');
        save();
      }catch(error){
        if(findEvent(ev.id)!==ev || ev.voiceTracking!==vt || track.restartPending!==pend)return;
        pend.tries=(pend.tries || 0)+1;pend.lastError=String(error.publicMessage || error.message || 'unavailable').slice(0,200);
        if(pend.tries>=5){lockoutTrack(ev,vt,'restart-unavailable');cleanupEvidence(vt);}
        save();
      }
    });
  }
  // Deferred (eligibility unknown) or paused (Safe Mode) final commits are retried by the scheduler. Bounded:
  // evidence older than the approved member-data retention (default 14 days) is discarded; the track then needs
  // manual resolution. Nothing is credited without a verified eligibility answer.
  const retentionDays=()=>{try{const d=Number(ctx.retention?.get?.('memberData'));return d>=1 && d<=30?d:14;}catch{return 14;}};
  function retryCommit(ev,vt){
    const since=vt.reconciliation?.since || Date.now();
    if(Date.now()-since>retentionDays()*864e5){
      vt.reconciliation={state:'expired',at:Date.now()};cleanupEvidence(vt);
      audit({name:'Guild Hall'},'event.voicetrack.reconcile-expired',{type:'event',id:ev.id,name:ev.title},'Attendance reconciliation for "'+ev.title+'" could not be verified in time; temporary tracking evidence was discarded. Resolve attendance manually.');
      save();return;
    }
    const st=commitAttendance(ev,vt,{incomplete:!!vt.incomplete});
    if(st==='committed'){if(!vt.track?.restartPending)cleanupEvidence(vt);save();}
  }
  // GH-X05 / D20: an erasure purges this module's temporary evidence and sighting records for that identity at once.
  function identityErased(payload){
    const key=String(payload?.key || '');if(!key)return;
    for(const m of rawStore.values())m.delete(key);
    let changed=false;
    const gone=(id)=>{const m=findMember(id);return !m || m.owner===key;};
    for(const ev of db().events || []){
      const vt=ev?.voiceTracking;if(!vt)continue;
      if(vt.seen && Object.prototype.hasOwnProperty.call(vt.seen,key)){delete vt.seen[key];changed=true;}
      for(const holder of [vt,vt.track]){if(!holder)continue;for(const f of ['sessionSeen','partialSeen','evidence'])if(Array.isArray(holder[f])){const n=holder[f].filter(id=>!gone(id));if(n.length!==holder[f].length){holder[f]=n;changed=true;}}}
    }
    if(changed)save();
  }
  if(ctx.hooks && Array.isArray(ctx.hooks.identityErased))ctx.hooks.identityErased.push(identityErased);
  tickHooks.push(async()=>{
    sweepRaw();
    for(const ev of [...db().events]){const vt=ev.voiceTracking;if(vt && !vt.active && vt.track?.restartPending && !vt.track.lockout)await performRestart(ev,vt);}
    for(const ev of db().events){const vt=ev.voiceTracking;if(vt && !vt.active && ['deferred','paused'].includes(vt.reconciliation?.state))retryCommit(ev,vt);}
    for(const ev of db().events){const vt=ev.voiceTracking;if(vt?.track?.notice?.state==='pending')sendAdminNotice(ev,vt);}
    for(const ev of db().events){const vt=ev.voiceTracking;if(!vt?.active || vt.finishedAt || checkTimers.has(ev.id) || checksInFlight.has(vt))continue;
      if(!vt.runId){finalizeTrack(ev,null,{reason:'legacy-run-needs-restart',incomplete:true});continue;}
      runCheckSafe(ev.id,null,vt.runId);
    }
  });
  const attendanceInternals={rawStoreSize:()=>[...rawStore.values()].reduce((n,m)=>n+m.size,0),rawStoreAttempts:()=>rawStore.size,identityErased};
  // VOICE_POLL_INTERVAL_MS (env var name kept from before this track-model change, for test compatibility) is
  // now the gap between each of a track's checks, not a continuous poll's cadence. VOICE_CHECKS_TOTAL is
  // fixed, not guild-configurable - 3 checks, "once at the start and twice more 10 seconds apart", exactly as
  // asked for.
  const VOICE_CHECK_MS = Number(process.env.VOICE_POLL_INTERVAL_MS || 10000);
  const VOICE_CHECKS_TOTAL = 3;

  // ---------------------------------------------------------------- Testing: a live voice-attendance dry-run
  // Admin > Testing: lets an officer actually watch the whole voice-attendance pipeline work, end to end,
  // without needing a real event. Starts a throwaway 3-channel Shotcaller session (the anchor channel the
  // officer picks, plus 2 new ones the bot creates), waits the same kind of lead time a real event's
  // voiceTrackStartOffsetMinutes gives people to get settled, then runs the same fixed quick-check cycle real
  // tracking runs - once, then VOICE_CHECKS_TOTAL - 1 more checks VOICE_CHECK_MS apart, anyone seen in ANY one
  // of those checks reported as confirmed - and whether they were muted/deafened at the time, so an officer
  // can actually see the mute-ignoring setting's effect before trusting it on a real event. Confirmation here
  // is never gated by the mute-ignoring setting itself - the whole point is to show every confirmed tester's
  // mute state, not hide the ones it would exclude.
  //
  // Single in-memory slot, not db.* and never saved: a server restart just loses it, which is fine - it was
  // only ever a live dry-run, nothing it does is a real event, nobody's attendance, points or warnings are
  // touched by any of this.
  let voiceTest = null;
  // Overridable by env for tests only, same pattern as VOICE_POLL_INTERVAL_MS above - production always gets
  // the real 3-minute lead time and 5s poll cadence; nothing here is meant to be guild-configurable.
  const VT_TRACK_DELAY_MS = Number(process.env.VOICE_TEST_DELAY_MS || 3 * 60000);    // "after 3 minutes will start to track"
  const VT_POLL_MS = Number(process.env.VOICE_TEST_POLL_MS || 5000);
  const VT_MAX_MS = 20 * 60000;           // safety net: auto-stop an abandoned test rather than leave a Discord voice session running forever
  const vtNameFor = (ownerId) => { const m = db().members.find((x) => x.owner === ownerId && x.active); return m ? m.name : nameOf(ownerId); };

  route('GET', '/api/admin/voice-test', () => voiceTest || { phase: null }, { officer: true });

  route('POST','/api/admin/voice-test/start',async({body,user})=>{
    need(!voiceTest || ['ended','error'].includes(voiceTest.phase),409,'A test is already running - stop it first.');
    const op={runId:randomUUID(),phase:'starting',startedAt:Date.now(),trackAt:null,channels:[],sessionBinding:null,error:null,confirmed:[],checksDone:0,checksTotal:VOICE_CHECKS_TOTAL,nextCheckAt:null,cancelRequested:false};
    voiceTest=op;
    const work=(async()=>{
      try{
        const result=await startSession({channelId:body.channelId,count:3,partyNames:['Test channel 2','Test channel 3']});
        op.sessionBinding=sessionIdentity(result);
        if(op.cancelRequested || voiceTest!==op){await stopOwnedSession(op.sessionBinding);op.phase='ended';return{phase:null,cancelled:true};}
        op.channels=(result.parties || []).map(p=>({channelId:p.channelId,name:p.name}));
        op.trackAt=Date.now()+VT_TRACK_DELAY_MS;op.phase='waiting';
        audit(user,'voicetest.start',{type:'guild'},`${user.name} started a voice-attendance test.`);
      }catch(error){op.phase='error';op.error=error.message || 'Could not start Shotcaller.';}
      return voiceTest===op?op:{phase:null};
    })();
    Object.defineProperty(op,'done',{value:work,enumerable:false});
    return work;
  },{officer:true});
  route('POST','/api/admin/voice-test/stop',async({user})=>{
    const op=voiceTest;if(!op)return{ok:true};
    op.cancelRequested=true;
    if(op.phase==='starting'){op.phase='stopping';await op.done;}
    if(op.sessionBinding)await stopOwnedSession(op.sessionBinding);
    if(voiceTest===op)voiceTest=null;
    audit(user,'voicetest.stop',{type:'guild'},`${user.name} stopped the voice-attendance test.`);
    return{ok:true};
  },{officer:true});
  const testsInFlight=new Set();
  async function pollVoiceTest(){
    const op=voiceTest;if(!op || testsInFlight.has(op))return;
    testsInFlight.add(op);
    try{
      if(Date.now()-op.startedAt>VT_MAX_MS){
        op.cancelRequested=true;if(op.sessionBinding)await stopOwnedSession(op.sessionBinding);
        if(voiceTest===op)voiceTest=null;return;
      }
      if(op.phase==='waiting'){if(Date.now()>=op.trackAt){op.phase='tracking';op.nextCheckAt=Date.now();}return;}
      if(op.phase!=='tracking' || Date.now()<op.nextCheckAt)return;
      let status;try{status=await cachedSession();}catch{return;}
      if(voiceTest!==op || op.cancelRequested || op.phase!=='tracking')return;
      if(sessionIdentity(status)!==op.sessionBinding || !status.active){op.phase='ended';op.error='The test session ended or was replaced.';return;}
      const ids=new Set(op.channels.map(c=>c.channelId)),now=Date.now();
      for(const p of status.parties || [])if(ids.has(p.channelId))for(const state of p.connectedStates || []){
        const found=op.confirmed.find(c=>c.ownerId===state.id);
        if(found){found.mute=!!state.mute;found.deaf=!!state.deaf;}
        else op.confirmed.push({ownerId:state.id,name:vtNameFor(state.id),mute:!!state.mute,deaf:!!state.deaf,confirmedAt:new Date(now).toISOString()});
      }
      op.checksDone++;if(op.checksDone>=op.checksTotal)op.phase='ended';else op.nextCheckAt=now+VOICE_CHECK_MS;
    }finally{testsInFlight.delete(op);}
  }
  setInterval(()=>pollVoiceTest().catch(e=>console.error('[voice-test] poll failed:',e)),VT_POLL_MS);

  // ---------------------------------------------------------------- live panel
  route('GET', '/api/shotcaller/status', () => cachedSession(), { officer: true });

  route('GET', '/api/shotcaller/voice-channels', () => callBot('/voice-channels'), { officer: true });

  route('POST','/api/shotcaller/preflight',({body})=>preflightSession({...body,count:Number(body.count)}),{officer:true});

  route('POST', '/api/shotcaller/start', async ({ body, user }) => {
    const eventPlan=body.eventId && findEvent(body.eventId)?capturePartyPlan(findEvent(body.eventId)):null;
    const count = Number(body.count);
    // A failure here throws an HttpError whose message is already the REAL reason (the bot's own rejection
    // text, or what went wrong reaching it at all) - the officer only ever sees a short generic toast in the
    // app itself, by design, since a raw network/bot error isn't something they could act on in the moment.
    // That real reason has nowhere else to land for someone who isn't the one hosting Guild Hall and can't get
    // at its server logs, so it goes in the audit log too (Admin > Audit) - visible right here in the app,
    // same place every other officer action already shows up.
    let r;
    try {
      r = await startSession({ channelId: body.channelId, count, partyNames: body.partyNames, dedicatedCallerId: body.dedicatedCallerId });
    } catch (e) {
      audit(user, 'shotcaller.start-failed', { type: 'guild' }, `${user.name} tried to start a Shotcaller session (${count} ${count === 1 ? 'party' : 'parties'}) - it failed: ${e.message || 'unknown error'}${e.operationId ? " [Operation " + e.operationId + "]" : ""}`);
      throw e;
    }
    audit(user, 'shotcaller.start', { type: 'guild' }, `${user.name} started a Shotcaller session (${count} ${count === 1 ? 'party' : 'parties'}).`);
    // This dialog can be "set up from an event" (public/shotcaller.js) - when it was, freeze that event's
    // current party layout against the channels the bot just created for it, right now, while they're still
    // guaranteed to match - see snapshotVoiceSession's own comment for why. Tracking itself still only
    // actually begins later, by hand ("Start tracking now") or via "Track again" - this only makes sure
    // whichever one of those runs later still finds the right channel for every party.
    if (body.eventId) {
      const ev = findEvent(body.eventId);
      if (ev) {
        const realRest = (ev.parties || []).slice(1).filter((p) => !partyIsPlaceholder(p));
        snapshotVoiceSession(ev, r, realRest,eventPlan || capturePartyPlan(ev));
        save();
      }
    }
    return r;
  }, { officer: true });

  const shotcallerControl=action=>async({body,user})=>{
    need(typeof body.sessionId==='string' && body.sessionId,400,'Refresh the session before changing it.');
    const result=await callSession('/'+action,'POST',body);invalidateSession();
    audit(user,'shotcaller.'+action,{type:'guild'},action==='pause'?`${user.name} ${body.paused?'paused':'resumed'} Shotcaller audio and following. Attendance tracking continues.`:`${user.name} chose to wait for the main caller.`);
    return result;
  };
  route('POST','/api/shotcaller/pause',shotcallerControl('pause'),{officer:true});
  route('POST','/api/shotcaller/main-wait',shotcallerControl('main-wait'),{officer:true});

  route('POST', '/api/shotcaller/mute', async ({ body, user }) => {
    const muted = yes(body.muted);
    const sessionId = await sessionBinding(body);
    invalidateSession();
    const r = await callSession('/mute', 'POST', { muted, sessionId });
    invalidateSession();
    audit(user, 'shotcaller.mute', { type: 'guild' }, `${user.name} ${muted ? 'muted' : 'unmuted'} the Shotcaller session.`);
    return r;
  }, { officer: true });

  // ---- Joint integration item 3: End options and the new Shotcaller operator actions (backend only; the
  // Administration UI team renders them - see CHANGES-integration-joint.md "Routes for the UI team").
  // End options (Decision 01/02): omitted = Shotcaller's default / the options stored for a failed End (SES-6).
  function endOptionsFrom(body){
    if(body.mode===undefined || body.mode===null || body.mode==='')return {};
    need(['move','disconnect'].includes(body.mode),400,'Choose Move players or Disconnect players.');
    if(body.mode==='disconnect')return {mode:'disconnect'};
    need(/^\d{15,25}$/.test(String(body.destinationId || '')),400,'Choose a destination voice channel for Move players.');
    return {mode:'move',destinationId:String(body.destinationId)};
  }
  // A saved session without a live session object (bot restarted during End -> cleanup pending, or with an
  // unconfirmed channel creation): GET /session reports no sessionId and lifecycleState stop-failed/degraded.
  // Shotcaller ends it through /stop without a live session (Runtime.endPersisted, SES-6b/SES-1b), bound by logicalSessionId.
  const persistedPending=(st)=>!!st && st.active!==true && !st.sessionId && !st.quarantined && ['stop-failed','degraded'].includes(st.lifecycleState);
  async function endPersisted(body,user,status){
    const options=endOptionsFrom(body);
    const st=status || await callSession('');
    need(!st?.quarantined,409,'The saved Shotcaller session is quarantined. It has to be repaired on the bot host (runtime state, bot stopped) before it can be ended.');
    need(persistedPending(st),409,'No saved Shotcaller session is waiting to be ended. Refresh the session.');
    if(body.logicalSessionId!==undefined && body.logicalSessionId!==null && body.logicalSessionId!=='')need(body.logicalSessionId===st.logicalSessionId,409,'This session changed. Refresh before ending it.');
    invalidateSession();
    let r;
    try{r=await callSession('/stop','POST',{...options,...(st.logicalSessionId?{logicalSessionId:st.logicalSessionId}:{})},60000);}
    catch(error){audit(user,'shotcaller.end-persisted-failed',{type:'guild'},`${user.name} tried to end a saved Shotcaller session after a restart - it failed: ${error.message || 'unknown error'}`);throw error;}
    finally{invalidateSession();}
    audit(user,'shotcaller.end-persisted',{type:'guild'},`${user.name} ended a saved Shotcaller session after a restart (${options.mode==='move'?'move players':options.mode==='disconnect'?'disconnect players':'saved end options'}).`);
    // No wait for idle here: while Shotcaller cleans up it keeps reporting stop-failed, which waitForIdle would read
    // as a failure. The caller polls GET /api/shotcaller/status until sessionState is 'inactive'.
    return {...r,ok:true,sessionState:'stopping',endOptions:options.mode?options:null};
  }
  route('POST','/api/shotcaller/end-persisted',({body,user})=>endPersisted(body || {},user),{officerOrAdmin:true});

  route('POST','/api/shotcaller/stop',async({user,body={}})=>{
    const options=endOptionsFrom(body);
    const current=await callSession('');
    if(persistedPending(current))return endPersisted(body,user,current);
    need(!body.sessionId || body.sessionId===current.sessionId,409,'This session changed. Refresh before stopping it.');
    const binding=sessionIdentity(current);
    await stopOwnedSession(binding,body.bridgeChoice,options);invalidateSession();
    audit(user,'shotcaller.stop',{type:'guild'},`${user.name} stopped the Shotcaller session${options.mode==='move'?' (move players)':options.mode==='disconnect'?' (disconnect players)':''}.`);
    return{ok:true,active:false,sessionState:'inactive'};
  },{officer:true});

  // SES-2 / SES-1 (O12): resolve an unconfirmed party add or channel creation. Shotcaller adopts a channel proven by
  // Discord's audit log; without proof only confirmAbsent:true, and only 60 s after the request, abandons it (the
  // bot enforces the wait; a channel Discord did create is kept, logged and never deleted automatically).
  const resolveRoute=(sub,field,label)=>async({body={},user})=>{
    need(body.confirmAbsent===undefined || typeof body.confirmAbsent==='boolean',400,'confirmAbsent must be true or false.');
    const st=await callSession('');
    need(st && st.active===true && typeof st.sessionId==='string' && st.sessionId,409,'No active Shotcaller session. Refresh the session.');
    if(body.sessionId!==undefined && body.sessionId!==null && body.sessionId!=='')need(body.sessionId===st.sessionId,409,'This session changed. Refresh before resolving it.');
    need(st[field]!==undefined && st[field]!==null,409,`There is no unconfirmed ${label} to resolve. Refresh the session.`);
    invalidateSession();
    let r;
    try{r=await callSession(sub,'POST',{sessionId:st.sessionId,...(body.confirmAbsent===true?{confirmAbsent:true}:{})},60000);}
    catch(error){audit(user,'shotcaller'+sub.replace('/','.')+'-failed',{type:'guild'},`${user.name} tried to resolve an unconfirmed ${label}${body.confirmAbsent?' (confirming that no channel exists)':''} - it failed: ${error.message || 'unknown error'}`);throw error;}
    finally{invalidateSession();}
    audit(user,'shotcaller'+sub.replace('/','.'),{type:'guild'},`${user.name} resolved an unconfirmed ${label}${body.confirmAbsent?' (confirmed that no channel exists)':''}: ${String(r?.party?.resolution || 'adopted').slice(0,40)}.`);
    return r;
  };
  route('POST','/api/shotcaller/resolve-party-add',resolveRoute('/resolve-party-add','pendingPartyAdd','party creation'),{officerOrAdmin:true});
  route('POST','/api/shotcaller/resolve-pending-create',resolveRoute('/resolve-pending-create','pendingCreate','channel creation'),{officerOrAdmin:true});

  // ---- Session controls 2026-12-03 (normal active Session tab) --------------------------------------------------
  // All three are explicit officer actions bound to the session the officer is looking at (sessionId), forwarded to
  // Shotcaller's existing guarded operations; Shotcaller re-checks the binding, the guild and its own invariants.
  const activeBinding=async(body,what)=>{
    const st=await callSession('');
    need(st && st.active===true && typeof st.sessionId==='string' && st.sessionId,409,'No active Shotcaller session. Refresh the session.');
    need(typeof body.sessionId==='string' && body.sessionId===st.sessionId,409,`This session changed. Refresh before ${what}.`);
    return st;
  };

  // 1. Add a party channel to the running session (Shotcaller POST /add-party: relay capacity, pending/unconfirmed
  // creation, concurrent party operations and the session binding are enforced by the bot).
  route('POST','/api/shotcaller/add-party',async({body={},user})=>{
    const st=await activeBinding(body,'adding a party channel');
    invalidateSession();
    let r;
    try{r=await callSession('/add-party','POST',{sessionId:st.sessionId},60000);}
    catch(error){audit(user,'shotcaller.add-party-failed',{type:'guild'},`${user.name} tried to add a party channel to the Shotcaller session - it failed: ${error.message || 'unknown error'}`);throw error;}
    finally{invalidateSession();}
    const added=(r?.parties || []).find(p=>p.channelId && p.channelId===r?.party?.channelId) || (r?.parties || []).at(-1);
    audit(user,'shotcaller.add-party',{type:'guild'},`${user.name} added a party channel to the Shotcaller session${added?.name?` (${String(added.name).slice(0,80)})`:''}.`);
    return r;
  },{officer:true});

  // 3. Distribute assigned players. The assignment is the party plan (Party Manager) of the event this session was
  // started from: ev.shotcallerCoverage maps each event party (voiceKey) to its channel of THIS session; a member's
  // Discord user is the character's owner. Nothing else is inferred: no plan, no assignment, no move.
  function assignmentPlan(st){
    const live=new Map((st.parties || []).filter(p=>p && p.channelId).map(p=>[String(p.channelId),p]));
    const ev=(db().events || []).filter(e=>e && e.shotcallerCoverage && e.shotcallerCoverage.sessionId && e.shotcallerCoverage.sessionId===st.sessionId)
      .sort((a,b)=>(b.shotcallerCoverage.at || 0)-(a.shotcallerCoverage.at || 0))[0];
    if(!ev)return null;
    const channelOf=new Map((ev.shotcallerCoverage.parties || []).map(p=>[p.key,p.channelId ? String(p.channelId) : null]));
    const pairs=new Map(),names=new Map(),counts=new Map(),noDiscord=[],noChannel=[],notEligible=[];
    for(const p of ev.parties || []){
      const channelId=p.voiceKey ? channelOf.get(p.voiceKey) : null;
      for(const id of p.members || []){
        const m=findMember(id);if(!m)continue;
        const owner=String(m.owner || '');
        if(m.privacyLocked===true || m.securityQuarantined){notEligible.push(m.name);continue;}
        if(!/^\d{15,25}$/.test(owner)){noDiscord.push(m.name);continue;}
        if(!channelId || !live.has(channelId)){noChannel.push(m.name);continue;}
        pairs.set(owner+'|'+channelId,{userId:owner,channelId});
        if(!names.has(owner))names.set(owner,m.name);
        counts.set(channelId,(counts.get(channelId) || 0)+1);
      }
    }
    return {event:{id:ev.id,title:ev.title},pairs:[...pairs.values()],names,
      parties:[...counts].map(([channelId,players])=>({channelId,name:live.get(channelId)?.name || null,players})),
      noDiscord,noChannel,notEligible};
  }
  route('GET','/api/shotcaller/assignments',async()=>{
    const st=await callSession('');
    if(!st || st.active!==true || !st.sessionId)return {available:false,reason:'No active Shotcaller session.'};
    const plan=assignmentPlan(st);
    if(!plan)return {available:false,sessionId:st.sessionId,reason:'This session was not started from an event, so no player has an assigned party channel.'};
    return {available:plan.pairs.length>0,sessionId:st.sessionId,event:plan.event,players:new Set(plan.pairs.map(p=>p.userId)).size,parties:plan.parties,
      noDiscord:plan.noDiscord.length,noChannel:plan.noChannel.length,notEligible:plan.notEligible.length,
      ...(plan.pairs.length?{}:{reason:'No player in this event’s party plan has a party channel in this session.'})};
  },{officer:true});
  route('POST','/api/shotcaller/distribute',async({body={},user})=>{
    need(/^\d{15,25}$/.test(String(body.sourceChannelId || '')),400,'Choose the staging voice channel to move players from.');
    const st=await activeBinding(body,'moving players');
    const plan=assignmentPlan(st);
    need(plan,409,'This session was not started from an event, so no player has an assigned party channel. Start the session from the event to use its party plan.');
    need(plan.pairs.length>0,409,'No player in this event’s party plan has a party channel in this session.');
    need(plan.pairs.length<=300,400,'The party plan has more than 300 assignments.');
    invalidateSession();
    let r;
    try{r=await callSession('/distribute','POST',{sessionId:st.sessionId,sourceChannelId:String(body.sourceChannelId),assignments:plan.pairs},60000);}
    catch(error){audit(user,'shotcaller.distribute-failed',{type:'guild'},`${user.name} tried to move assigned players into their party channels - it failed: ${error.message || 'unknown error'}`);throw error;}
    finally{invalidateSession();}
    const d=r?.distribution || {moved:[],skipped:[],unassigned:0};
    const nameOfUser=id=>plan.names.get(id) || 'Unknown player';
    const skipped=(d.skipped || []).filter(s=>s.reason!=='not-in-staging');
    const reasons={};for(const s of skipped)reasons[s.reason]=(reasons[s.reason] || 0)+1;
    const result={event:plan.event,moved:(d.moved || []).length,skipped:skipped.length,reasons,
      notInStaging:(d.skipped || []).filter(s=>s.reason==='not-in-staging').length,unassignedInStaging:Number(d.unassigned) || 0,
      movedPlayers:(d.moved || []).map(m=>nameOfUser(m.userId)),skippedPlayers:skipped.map(s=>({name:nameOfUser(s.userId),reason:s.reason})),
      notEligible:plan.notEligible.length,noDiscord:plan.noDiscord.length,noChannel:plan.noChannel.length};
    audit(user,'shotcaller.distribute',{type:'event',id:plan.event.id,name:plan.event.title},`${user.name} moved assigned players into their party channels: ${result.moved} moved, ${result.skipped} skipped, ${result.unassignedInStaging} unassigned left in the staging channel.`);
    const {distribution,...status}=r || {};
    return {...status,distribution:result};
  },{officer:true});

  route('POST', '/api/shotcaller/dedicated', async ({ body, user }) => {
    const ids = Array.isArray(body.userIds) ? [...new Set(body.userIds.map(String))] : [];
    need(ids.length<=1,400,"Choose zero or one main caller.");
    checkCandidates(ids);
    const sessionId = await sessionBinding(body);
    const r = await callSession('/dedicated', 'POST', { userIds: ids,sessionId,absenceId:body.absenceId });invalidateSession();
    audit(user, 'shotcaller.dedicated', { type: 'guild' }, `${user.name} set the dedicated caller(s): ${ids.length ? ids.map(nameOf).join(', ') : 'none'}.`);
    return r;
  }, { officer: true });

  route('POST', '/api/shotcaller/additional-callers', async ({ body, user }) => {
    // SEC-1: the bot persists these IDs; it accepts only an array of snowflake strings, at most 16 distinct. Validate
    // here first so the officer gets a clear message and a malformed list is never forwarded.
    need(Array.isArray(body.userIds),400,'Choose the extra callers as a list.');
    const ids = [...new Set(body.userIds.map(String))];
    need(ids.every((id)=>/^\d{15,25}$/.test(id)),400,'Extra callers must be Discord user ids.');
    need(ids.length<=MAX_ADDITIONAL_CALLERS,400,`Choose at most ${MAX_ADDITIONAL_CALLERS} extra callers.`);
    checkCandidates(ids);
    const sessionId = await sessionBinding(body);
    const r = await callSession('/additional-callers', 'POST', { userIds: ids, sessionId });invalidateSession();
    audit(user, 'shotcaller.callers', { type: 'guild' }, `${user.name} set the extra callers: ${ids.length ? ids.map(nameOf).join(', ') : 'none'}.`);
    return r;
  }, { officer: true });

  route('POST','/api/shotcaller/bridge',async({body,user})=>{
    need(['start','end','pause','resume','restart','mains','swipe'].includes(body.action),400,'Unknown bridge action.');
    const result=await callSession('/bridge','POST',{action:body.action,mainEnabled:body.mainEnabled,enabled:body.enabled});invalidateSession();
    audit(user,'shotcaller.bridge.'+body.action,{type:'bridge',id:result.id},JSON.stringify({by:user.key || user.name,action:body.action,paused:result.paused,mainEnabled:result.mainEnabled,swipe:result.swipe}));return result;
  },{officer:true});
  route('GET','/api/admin/alliance-bridge',async()=>{const status=await callSession('');return status.bridge || null;},{officer:true});
  route('PUT','/api/admin/alliance-bridge',async({body,user})=>{
    const before=(await callSession('')).bridge;
    const result=await callSession('/bridge','POST',{action:'settings',allowAllianceManage:body.allowAllianceManage,bufferMs:body.bufferMs});invalidateSession();
    audit(user,'shotcaller.bridge.settings',{type:'settings'},JSON.stringify({by:user.name,before,after:{allowAllianceManage:result.allowAllianceManage,bufferMs:result.audio?.bufferMs}}));return result;
  },{officer:true});
  // ---------------------------------------------------------------- Admin: who can be picked as a caller
  route('PUT', '/api/admin/shotcaller', ({ body, user }) => {
    const st = db().settings.shotcaller, touched = [];
    if (Array.isArray(body.candidateUserIds)) { st.candidateUserIds = [...new Set(body.candidateUserIds.map(String))]; touched.push('candidates'); }
    if (body.defaultCallerId !== undefined) {
      const id = String(body.defaultCallerId || '');
      need(id === '' || st.candidateUserIds.includes(id), 400, 'The default caller has to be one of the ticked candidates.');
      st.defaultCallerId = id; touched.push('default caller');
    }
    if (touched.length) audit(user, 'shotcaller.admin.update', { type: 'settings' }, `${user.name} changed the Shotcaller caller list: ${touched.join(', ')}.`);
    save();
    return st;
  }, { officer: true });

  // Exposed to server.js, which passes it on to server-features.js/server-community.js (as ctx.shotcallerApi) -
  // see server-community.js's post-parties route, the only other caller of startSession and of beginVoiceTracking.
  return { configured, checkCandidates, startSession, beginVoiceTracking, snapshotVoiceSession, cancelVoiceTracking, preflightSession, capturePartyPlan, checkAutomaticAttendance };
};
