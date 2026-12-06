// Detached Administration presentation. Existing renderers, actions and API contracts remain authoritative.
(() => {
  'use strict';
  const C = [
    ['overview','Overview','◈','Current system status and integrations','guildinfo-banner.jpg'],
    ['guild','Guild','♛','Identity, appearance and core configuration of your guild','guildinfo-banner.jpg'],
    ['access','Access','♙','Manage administrative access, roles and sign-in','leadership-banner.jpg'],
    ['operations','Operations','☷','Configure guild operations, events and communication workflows','schedule-banner.jpg'],
    ['connectivity','Connectivity','⌁','External connections, communication and integration status','shotcaller-banner.jpg'],
    ['protection','Data Protection','◇','Data security, privacy requests and retention','leadership-banner.jpg'],
    ['maintenance','Maintenance','⚙','System care, backup, recovery and diagnostic tools','guildinfo-banner.jpg']
  ];
  // Renderer references are taken from the existing category registry, not reimplemented.
  // Each renderer is allocated exactly once; position fallback is reserved for anonymous registered renderers.
  const T = {
    guild: [
      ['identity','Identity & Branding','♛','Guild identity, colors and artwork','A',['appearance:0'],['Guild name','Tagline','Background'],'guildinfo-banner.jpg'],
      ['dashboard','Dashboard Content','▤','Announcements and rotating quotes','A',['iau-announcement','appearance:1'],['Dashboard','Quotes'],'announce-banner.jpg'],
      ['gear','Gear Configuration','⚒','Gear topics and skill-core catalog','B',['gear:0','gear:1'],['Topics','Catalog'],'gearthreads-banner.jpg'],
      ['roster','Roster & Catalogs','♙','Roster reference and player information','B',['people:2'],['Roster','Players'],'members-banner.jpg',['member']],
      ['notices','Notices','✉','Directed login notices and acknowledgement','B',['experience:0'],['Audience','Notices'],'announce-banner.jpg'],
      ['tags','Player Tags','◆','Create and maintain player labels','B',['experience:1'],['Tags','Colors'],'leadership-banner.jpg']
    ],
    access: [
      ['officer','Officers & Coaches','♛','Officer grants, coach grants and class assignments','B',['people:0','people:1'],['Officer grants','Coach grants','Classes'],'leadership-banner.jpg'],
      ['rules','Approval Rules','✓','Review and application rules','A',['people:3'],['Approvals'],'tasks-banner.jpg'],
      ['visibility','Section Restrictions','◇','Member-visible sections and access policy','A',['people:4'],['Visibility'],'leadership-banner.jpg'],
      ['signin','Sign-in & Security','⚿','Existing authentication configuration','C',['people:5'],['Discord','Sign-in'],'announce-banner.jpg'],
      ['support','SupportAI Access','⌁','Existing support grant controls require confirmed admin interface','B',[],['Admin only'],'leadership-banner.jpg']
    ],
    operations: [
      ['event','Event Configuration','▦','Event rules and planning defaults','A',['events:1'],['Defaults','Sign-up'],'schedule-banner.jpg',['events']],
      ['attendance','Attendance','◷','Points, tracking and recovery settings','A',['events:2'],['Points','Tracking'],'attendance-banner.jpg',['points']],
      ['compliance','Compliance','◇','Activity requirements, warnings and absence rules','A',['events:0'],['Activity','Warnings','LOA'],'tasks-banner.jpg'],
      ['loot','Loot Rules','◈','Eligibility, thresholds and operational loot rules','A',[],['Eligibility','Windows'],'loot-banner.jpg',['loot']],
      ['publish','Discord Publishing','✉','Schedule and mercenary publishing defaults','A',['discord:1','discord:2'],['Daily plan','Mercenaries'],'schedule-banner-discord.png'],
      ['caller','Shotcaller Defaults','♬','Caller configuration and session defaults','A',['shotcaller:0'],['Callers','Sessions'],'shotcaller-banner.jpg',['shotcaller']],
      ['audio','Audio Configuration','♫','Music and entrance sound settings','C',[],['Music','Ducking','Entrance'],'shotcaller-banner.jpg',['shotcaller']],
      ['alliance','Alliance Communication','⌁','Shared communication and delegation','C',[],['Bridge','Coordination'],'alliance-portal-hero.png',['alliance-management']]
    ],
    connectivity: [
      ['discord','Discord','⌁','Bot connection, authentication and guild integration','C',['discord:0'],['Bot & Auth','Guild sync'],'schedule-banner-discord.png'],
      ['connection','Shotcaller Connection','♬','Voice communication and connection status','C',[],['Connection','Relays'],'shotcaller-banner.jpg',['shotcaller']],
      ['bridge','Alliance Bridge','⌘','Cross-guild communication and operational status','C',[],['Bridge setup','Rules'],'alliance-portal-hero.png',['alliance-management']],
      ['health','Integration Health','◈','Existing diagnostic and service status views','C',[],['System check','Diagnostics'],'gearthreads-banner.jpg',['diagnostics']]
    ],
    protection: [
      ['lifecycle','Member Data Lifecycle','♙','Membership, erasure and readmission policy','B',[],['Lifecycle'],'members-banner.jpg'],
      ['requests','Erasure Requests & Data Access','▤','Verified privacy request workflows','B',[],['Requests','Data access'],'tasks-banner.jpg'],
      ['retention','Retention Policies','◷','Configured retention defaults and bounded settings','A',['privacy:retentionPanel'],['Retention'],'attendance-banner.jpg'],
      ['officers','Former Officer Anonymization','♛','Ticket attribution and privacy lifecycle','B',[],['Ticket attribution'],'leadership-banner.jpg',['tickets']],
      ['attachments','Attachment & Free-text Review','◇','Review restricted ticket content','B',['privacy:Attachment Privacy Review'],['Review'],'gearthreads-banner.jpg'],
      ['ledger','Security Ledger','⚿','Security and integrity history','C',[],['Audit','Integrity'],'leadership-banner.jpg',['auditlog']],
      ['tombstones','Tombstones','◈','Erasure markers and review status','B',[],['Necessity review'],'gearthreads-banner.jpg']
    ],
    maintenance: [
      ['backup','Backup Management','▤','Application backup and recovery operations','C',['tools:0'],['Backup','Export'],'gearthreads-banner.jpg'],
      ['restore','Restore','↻','Reconcile restored data before normal operation','C',['privacy:Backup Reconciliation'],['Restore','Reconciliation'],'leadership-banner.jpg'],
      ['safe','Safe Mode','◇','Privacy-safe recovery and temporary override','C',['privacy:safeModePanel'],['Integrity','Recovery'],'leadership-banner.jpg'],
      ['diagnostics','Diagnostics','⌁','Existing diagnostic reports and system health','C',[],['Health','Reports'],'shotcaller-banner.jpg',['diagnostics']],
      ['tests','Test Utilities','☷','Existing test tools; some have real Discord side effects','C',['tools:2'],['Test tools'],'tasks-banner.jpg'],
      ['system','System Configuration','⚙','Deployment configuration reference','A',['tools:1'],['Configuration'],'guildinfo-banner.jpg']
    ]
  };
  const admin = () => S.user?.isAdmin === true;
  const officer = () => isOfficer();
  // Preserve baseline independent-admin scope. New backend rights must be confirmed at merge.
  // C09 merge (R9 item 9, K2/P1/P4): an administrator who is not an officer also keeps the administrator-only panels
  // (ADMIN_ONLY_PANELS in features.js: Officers form = people:0, Backup = tools:0), so Access shows only "Officers & Coaches".
  // Visibility only: the server enforces admin.needAdmin / {admin:true} on every one of these routes.
  const categories = () => officer() ? C : admin() ? C.filter(c => ['overview','access','protection','maintenance'].includes(c[0])) : [];
  const allowedTile = (cat,t) => {
    if (!officer()) return admin() && ((cat === 'access' && t[0] === 'officer') || ((cat === 'protection' || cat === 'maintenance') && ['retention','attachments','restore','safe','lifecycle','requests','officers','ledger','tombstones','backup'].includes(t[0])));
    return true;
  };
  const adminOnlyRenderer = (key,i,fn) => typeof ADMIN_ONLY_PANELS !== 'undefined' ? ADMIN_ONLY_PANELS.has(fn) : (key === 'people' && i === 0) || (key === 'tools' && i === 0);
  const allowedRenderer = (key,i,fn) => key === 'privacy' ? admin() : officer() || (admin() && adminOnlyRenderer(key,i,fn));
  // Approved admin-only P1/P4: hide legacy actions for Officers without admin.
  const blocked = (key,i) => !admin() && ((key === 'people' && i === 0) || (key === 'tools' && i === 0));
  function registry() {
    const result = new Map();
    for(const [key,,renderers] of ADMIN_CATEGORIES) {
      renderers.forEach((fn,i) => {
        if (!allowedRenderer(key,i,fn) || blocked(key,i)) return;
        // Non-officer administrator: same degradation wrapper as the baseline view (adminOnlyPanel in features.js).
        let html = !officer() && key !== 'privacy' && typeof adminOnlyPanel === 'function' ? adminOnlyPanel(fn) : fn(); if(key==='tools'&&i===0){html=html.replace('data-act="export"','data-act="iau-export"').replace('<label class="btn" style="margin:0;color:var(--text)">Restore from file','</span><div class="iau-danger-zone"><h4>Restore from file</h4><p class="muted">Restoring replaces application data. Review the existing confirmation before proceeding.</p><label class="btn danger iau-danger-restore" style="margin:0">Choose backup file').replace('class="hidden"></label></span>','class="hidden"></label></div>');} if(key==='appearance'&&i===0){const announcement=announcementPanel(html);if(announcement){result.set('iau-announcement',{key:'appearance',html:announcement});html=brandingPanel(html);}}
        let id = key+':'+i;
        if(key==='privacy') {
          if (['retentionPanel','safeModePanel'].includes(fn.name)) id=key+':'+fn.name;
          else {
            const title = /<h3[^>]*>([^<]+)<\/h3>/i.exec(html)?.[1];
            if(title) id=key+':'+title;
          }
        }
        // Do not silently overwrite if future backend introduces another panel with same heading.
        if(result.has(id)) id=key+':'+i;
        result.set(id,{key,html});
      });
    }
    return result;
  }
  const h = value => esc(String(value ?? 'Unavailable'));
  const link = name => {
    if (typeof canSee !== 'function' || !canSee(name) || !VIEWS[name]) return '';
    const labels={member:'Members',events:'Events',points:'Attendance',loot:'Loot',shotcaller:'Shotcaller','alliance-management':'Alliance Management',diagnostics:'Diagnostics',auditlog:'Audit log',tickets:'Ticket Center'};
    return `<a class="btn sm" href="#/${name}">Open ${h(labels[name]||name)} ↗</a>`;
  };
  function overview() {
    const active=Array.isArray(S.members)?new Set(S.members.filter(m=>m.active&&!m.mercenary).map(m=>m.owner)).size:null;
    const services=[['GuildHub','◈',S.cfg?.version],['Shotcaller','♬',null],['Security Ledger','◇',null],['Discord','⌁',null]];
    return `<div class="iau-overview"><h2>System Overview</h2><p class="muted">Current system status and integrations. Only verified data is displayed.</p>
      <div class="iau-services">${services.map(([label,icon,version])=>`<article class="iau-service"><span class="iau-symbol">${icon}</span><h3>${label}</h3><span class="iau-status">Status unavailable</span><dl><div><dt>Version</dt><dd>${h(version)}</dd></div><div><dt>Response</dt><dd>Unavailable</dd></div><div><dt>Uptime</dt><dd>Unavailable</dd></div></dl></article>`).join('')}</div>
      <div class="iau-overview-pair"><article class="iau-block"><h3>⚠ Requires Attention</h3><p class="muted">Attention queue unavailable from this view.</p>${admin()?'<button class="btn sm" data-act="iau-category" data-key="protection">Data Protection →</button>':''}</article><article class="iau-block"><h3>▤ Recent Activity</h3><p class="muted">Use existing authorized reports for live activity.</p>${link('auditlog')} ${link('diagnostics')}</article></div>
      <div class="iau-statbar"><div><small>Active roster owners</small><strong>${officer()?h(active):'Unavailable'}</strong></div><div><small>Open tickets</small><strong>Unavailable</strong></div><div><small>Tracks in library</small><strong>Unavailable</strong></div><div><small>Latest backup</small><strong>Unavailable</strong></div></div></div>`;
  }
  function summary(key) {
    const labels = {
      access:['Officers','Administrators','Active Sessions','Pending Access Changes','Discord Auth','Emergency Override'],
      protection:['Personal Data Records','Active Retention Periods','Pending Reviews','Erasure Requests','Security Status'],
      maintenance:['Backup Overview','Restore Readiness','Safe Mode','System Health','Diagnostics','Maintenance Activity']
    }[key];
    if(!labels)return '';
    return `<div class="iau-category-summary" aria-label="${key} summary">${labels.map(label=>`<article><small>${label}</small><strong>Unavailable</strong></article>`).join('')}</div>`;
  }
  const connectionMetrics = {discord:['API response','Guild members','Last sync'],connection:['API response','Gateway ping','Ready relays','Voice latency'],bridge:['Bridge status','Peer guild','Voice latency'],health:['Discord','Shotcaller','Bridge','API proxy']};
  function metricRows(labels) {
    return `<div class="iau-metric-row">${labels.map(label=>`<span><small>${label}</small><b>Unavailable</b></span>`).join('')}</div>`;
  }
  function categoryGrid(key,tiles) {
    const grid=`<div class="iau-grid iau-grid-${key}">${tiles.map(t=>tileHtml(key,t)).join('')}</div>`;
    if(key==='access') return `<div class="iau-access-layout"><article class="iau-block iau-access-controls"><h3>Access Controls</h3>${grid}</article><article class="iau-block iau-activity"><h3>Recent Access Activity</h3><p class="muted">No verified access activity feed is available in this view.</p>${link('auditlog')}</article></div><div class="iau-access-footer">${metricRows(['Total officers','Active admin sessions','Permission rules','Last access audit'])}</div>`;
    if(key==='operations') return `<div class="iau-operations-layout"><div class="iau-operations-banner" aria-hidden="true"><span>&#9881;</span><small>INSANITY</small></div>${grid}</div>`;
    if(key==='maintenance')return `${grid}${summary(key)}<article class="iau-block iau-activity"><h3>Maintenance Activity</h3><p class="muted">No verified maintenance activity feed is available.</p>${link('diagnostics')} ${link('auditlog')}</article>`;
    if(key==='protection')return `${grid}<article class="iau-block iau-protection-footer"><h3>Data Protection Overview</h3>${metricRows(['Security','Data integrity','Retention','Next review'])}</article>`;
    return grid;
  }
  function brandingPanel(html) {
    const field=/<div class="field" style="grid-column:1\/-1"><label for="ap-ann">[\s\S]*?<\/textarea><\/div>/;
    if(!field.test(html))return html;
    return html.replace(field,'').replace('data-form="appearance"','data-form="iau-branding"')
      .replace('<button class="btn primary">Save appearance</button>','<div class="iau-savebar"><button type="button" class="btn" data-act="iau-discard" data-kind="branding">Discard</button><span data-iau-dirty="branding" class="iau-dirty">No unsaved changes</span><button class="btn primary">Save appearance</button></div>');
  }
  function announcementPanel(original) {
    if(!original.includes('id="ap-ann"'))return '';
    return `<div class="panel iau-announcement-panel"><h3>Dashboard announcement</h3><form data-form="iau-announcement"><label for="iau-ann">Announcement shown on the dashboard</label><textarea id="iau-ann" name="announcement" maxlength="500" rows="4">${h(S.settings?.branding?.announcement||'')}</textarea><div class="iau-savebar"><button type="button" class="btn" data-act="iau-discard" data-kind="announcement">Discard</button><span data-iau-dirty="announcement" class="iau-dirty">No unsaved changes</span><button class="btn primary">Save announcement</button></div></form></div>`;
  }
  function savedValues(kind){
    const b=S.settings?.branding||{};
    return kind==='announcement'?{announcement:b.announcement||''}:{name:b.name||'',tagline:b.tagline||'',accent:b.accent||'#ac2d4c',defaultAccent:!b.accent,bgDim:String(b.bgDim??82)};
  }
  function isDirty(form,kind){
    return Object.entries(savedValues(kind)).some(([name,value])=>{const el=form.elements.namedItem(name);return el&&(el.type==='checkbox'?el.checked!==value:String(el.value)!==String(value));});
  }
  function discard(kind){
    const form=document.querySelector('form[data-form="iau-'+kind+'"]');if(!form)return;
    for(const [name,value] of Object.entries(savedValues(kind))){const el=form.elements.namedItem(name);if(!el)continue;if(el.type==='checkbox')el.checked=value;else el.value=value;const key=typeof adminFieldKey==='function'?adminFieldKey(el):null;if(key&&typeof adminDrafts!=='undefined')adminDrafts.delete(key);}
    updateWorkspace();
  }
  const configurationForms=new Set(['quotes','access','approvals','compliance','eventrules','dpost','dapps','dschedpost','mercset','shotcaller-callers','officers','coaches','pa-retention','tag-save','gear-section-rename']);
  const configFields=form=>[...form.elements].filter(el=>el.name&&['INPUT','SELECT','TEXTAREA'].includes(el.tagName)&&!['file','password','hidden','submit','button','reset'].includes(el.type));
  const fieldValue=el=>['checkbox','radio'].includes(el.type)?el.checked:el.multiple?[...el.selectedOptions].map(o=>o.value):el.value;
  function defaultsFor(form){
    const copy=form.cloneNode(true);copy.reset();
    return configFields(copy).map(el=>el.hasAttribute('data-iau-saved')?el.dataset.iauSaved:fieldValue(el));
  }
  function configDirty(form){
    const saved=defaultsFor(form);
    return configFields(form).some((el,i)=>JSON.stringify(fieldValue(el))!==JSON.stringify(saved[i]));
  }
  function restoreConfig(form){
    if(!form)return;
    const fields=configFields(form),saved=defaultsFor(form);
    fields.forEach((el,i)=>{
      if(['checkbox','radio'].includes(el.type))el.checked=saved[i];
      else if(el.multiple)[...el.options].forEach(o=>o.selected=saved[i].includes(o.value));
      else el.value=saved[i];
      const key=typeof adminFieldKey==='function'?adminFieldKey(el):null;
      if(key&&typeof adminDrafts!=='undefined')adminDrafts.delete(key);
      if(el.dataset.act==='attendance-mode-change'&&typeof CHANGES!=='undefined')CHANGES['attendance-mode-change']?.(el);
    });
    if(form.dataset.form==='pa-retention')ACTIONS['pa-discard-draft']?.();
    updateWorkspace();
  }
  function prepareConfigurationForms(root){
    root.querySelectorAll('form[data-form]').forEach(form=>{
      if(!configurationForms.has(form.dataset.form)||form.querySelector('.iau-savebar'))return;
      const save=[...form.querySelectorAll('button')].find(b=>b.type==='submit'&&/^save\b/i.test(b.textContent.trim()));
      if(!save)return;
      const bar=document.createElement('div');bar.className='iau-savebar iau-config-savebar';
      const status=document.createElement('span');status.className='iau-dirty';status.setAttribute('data-iau-config-dirty','');status.setAttribute('aria-live','polite');
      const discard=document.createElement('button');discard.type='button';discard.className='btn';discard.dataset.act='iau-config-discard';discard.textContent='Discard';
      save.before(bar);bar.append(discard,status,save);
      save.dataset.iauInitiallyDisabled=String(save.disabled);
      form.classList.add('iau-config-form');
    });
  }
  function animateWorkspace(el){el.classList.remove('iau-enter');void el.offsetWidth;el.classList.add('iau-enter');}
  function tableScrollState(table){
    const local=table.querySelector('.iau-table-scroll'),ancestors=[];
    for(let el=table.parentElement;el;el=el.parentElement)ancestors.push([el.scrollLeft,el.scrollTop]);
    return {left:local.scrollLeft,top:local.scrollTop,windowX:window.scrollX,windowY:window.scrollY,ancestors};
  }
  function restoreTableScroll(table,state){
    if(!table||!state)return;
    const local=table.querySelector('.iau-table-scroll');local.scrollLeft=state.left;local.scrollTop=state.top;
    let i=0;for(let el=table.parentElement;el&&i<state.ancestors.length;el=el.parentElement,i++){el.scrollLeft=state.ancestors[i][0];el.scrollTop=state.ancestors[i][1];}
    window.scrollTo({left:state.windowX,top:state.windowY,behavior:'instant'});
  }
  function managementRows(){
    const settings=S.settings||{},officers=new Set(settings.officerUserIds||[]),coaches=new Set(settings.coachUserIds||[]);
    return (S.users||[]).map(u=>{
      const id=String(u.id||u.key||''),off=u.role==='officer',coach=u.coach===true;
      const source=[officers.has(id)?'Officer: direct grant':off?'Officer: source unavailable':'',coaches.has(id)?'Coach: direct grant':coach?'Coach: source unavailable':''].filter(Boolean).join(' / ')||'No explicit grant shown';
      return {id,name:u.name||'Unnamed player',off,coach,source,role:u.role||'Unavailable'};
    }).filter(u=>u.id);
  }
  function managementTable(){
    return `<section class="iau-roster-table iau-block" ${UI.iau?.roleDetail?'hidden':''}><div class="iau-table-head"><div><h3>Player assignments</h3><p class="muted small">Effective roles and explicit grants from existing state.</p></div><button type="button" class="btn sm" data-act="iau-role-details">Manage grants</button></div><div class="iau-table-filters"><input type="search" data-iau-roster-search placeholder="Search players" aria-label="Search management players" value="${h(UI.iau?.rosterQuery||'')}"><select data-iau-roster-filter aria-label="Filter roles"><option value="all">All players</option><option value="officer">Officers</option><option value="coach">Coaches</option><option value="member">Members</option></select></div><div class="iau-table-scroll"><table><thead><tr><th>Player</th><th>Effective role</th><th>Assignment source</th><th>Details</th></tr></thead><tbody>${managementRows().map(u=>`<tr data-iau-roster-row data-search="${h(u.name.toLowerCase())}" data-officer="${u.off}" data-coach="${u.coach}" data-role="${h(u.role)}"><td><strong>${h(u.name)}</strong></td><td><span class="iau-role">${h(u.off?'Officer':u.role==='member'?'Member':u.role)}</span>${u.coach?' <span class="iau-role coach">Coach</span>':''}</td><td>${h(u.source)}</td><td><button type="button" class="btn sm" data-act="iau-role-details" data-person="${h(u.id)}">Open</button></td></tr>`).join('')}</tbody></table><p data-iau-roster-empty hidden class="muted small">No matching players.</p></div><p class="muted small">Discord/environment grant provenance is not included in this baseline user response.</p></section>`;
  }
  function filterRoster(){
    const table=document.querySelector('.iau-roster-table');if(!table)return;
    const query=table.querySelector('[data-iau-roster-search]').value.trim().toLowerCase(),role=table.querySelector('[data-iau-roster-filter]').value;UI.iau.rosterQuery=table.querySelector('[data-iau-roster-search]').value;UI.iau.rosterFilter=role;
    let count=0;table.querySelectorAll('[data-iau-roster-row]').forEach(row=>{const match=row.dataset.search.includes(query)&&(role==='all'||role==='officer'&&row.dataset.officer==='true'||role==='coach'&&row.dataset.coach==='true'||role==='member'&&row.dataset.role==='member'&&row.dataset.coach==='false');row.hidden=!match;if(match)count++;});table.querySelector('[data-iau-roster-empty]').hidden=count!==0;
  }
  function showManagement(person){
    const root=document.querySelector('.iau-role-details'),table=document.querySelector('.iau-roster-table');if(!root||!table)return;if(!table.hidden){UI.iau.rosterScroll=tableScrollState(table);UI.iau.returnPerson=person||null;}UI.iau.roleDetail=true;UI.iau.selectedPerson=person||null;table.hidden=true;root.hidden=false;
    const u=managementRows().find(x=>x.id===person);root.querySelector('[data-iau-person]').textContent=u?'Editing workspace for '+u.name:'Manage role and player assignments';
    root.querySelectorAll('input.pp-filter').forEach(el=>{el.value=u?u.name:'';el.dispatchEvent(new Event('input',{bubbles:true}));});
    animateWorkspace(root);root.scrollIntoView({block:'nearest',behavior:'instant'});root.querySelector('[data-iau-person]').tabIndex=-1;root.querySelector('[data-iau-person]').focus({preventScroll:true});
  }
  function backupHistory(){
    const rows=UI.iau?.backupHistory||[];
    return `<section class="iau-block iau-backup-history"><h3>Backup history</h3><p class="muted small">Exports initiated in this browser session only. A server-side backup inventory is not provided by the existing API.</p><div class="iau-table-scroll"><table><thead><tr><th>Export time</th><th>Format</th><th>Size</th><th>Details</th></tr></thead><tbody>${rows.map((r,i)=>`<tr><td>${h(r.at)}</td><td>${h(r.format)}</td><td>${h(r.bytes)} bytes</td><td><button type="button" class="btn sm" data-act="iau-backup-detail" data-id="${i}">Details</button></td></tr>`).join('')}</tbody></table></div>${rows.length?'':'<p class="muted">No export recorded in this session.</p>'}<div data-iau-backup-detail class="iau-backup-detail" hidden></div></section>`;
  }
  async function exportBackup(){
    if(!admin())return;   // C09: /api/export is administrator-only on the server ({admin:true}); officer status is not required (R9 P4)
    try{
      const currentAccount=S.user?.key;const data=await api('/api/export');if(S.user?.key!==currentAccount||!admin())return;const blob=new Blob([JSON.stringify(data,null,2)],{type:'application/json'}),url=URL.createObjectURL(blob),a=document.createElement('a');
      const filename='guild-backup-'+new Date().toISOString().slice(0,10)+'.json';a.href=url;a.download=filename;a.click();URL.revokeObjectURL(url);
      (UI.iau.backupHistory||=[]).unshift({at:new Date().toISOString(),format:data._guildhubBackup?.formatVersion??'Unavailable',version:data._guildhubBackup?.applicationVersion??'Unavailable',bytes:blob.size,filename});
      render();
    }catch(e){toast(e.message,true);}
  }
  function workspaceContext(key,t) {
    if(key==='guild'&&t[0]==='identity') {
      const b=S.settings?.branding||{};
      return `<section class="iau-brand-preview"><h3>Live appearance preview</h3><p class="muted small">Preview reflects the current draft. Save or discard text and colour changes. Image uploads and removals use their existing immediate actions.</p><div class="iau-preview-art" data-iau-preview-art><img src="${b.bgFile?'/uploads/'+h(b.bgFile):'/img/guildinfo-banner.jpg'}" alt=""><div class="iau-preview-shade" data-iau-preview-shade></div><div class="iau-preview-content">${b.iconFile?`<img class="iau-preview-icon" src="/uploads/${h(b.iconFile)}" alt="">`:'<span class="iau-preview-emblem">&#9819;</span>'}<strong data-iau-preview-name>${h(b.name||S.cfg?.guildName||'Guild')}</strong><small data-iau-preview-tagline>${h(b.tagline||S.cfg?.tagline||'')}</small></div></div><div class="iau-preview-note"><span data-iau-preview-accent></span><span data-iau-preview-dim></span></div></section>`;
    }
    if(key==='access'&&t[0]==='officer')return '<section class="iau-management-summary"><h3>Assignment summary</h3><p class="muted small">Current selection in the forms, including unsaved changes.</p><dl><div><dt>Officer roles</dt><dd data-iau-count="orole">—</dd></div><div><dt>Officer players</dt><dd data-iau-count="ouser">—</dd></div><div><dt>Coach roles</dt><dd data-iau-count="crole">—</dd></div><div><dt>Coach players</dt><dd data-iau-count="cuser">—</dd></div></dl></section>';
    if(key==='maintenance'&&t[0]==='backup')return '<section class="iau-backup-scope"><h3>Backup &amp; Recovery status</h3><dl><div><dt>Last verified backup</dt><dd>Unavailable</dd></div><div><dt>Protected storage</dt><dd>Not verified</dd></div><div><dt>Restore readiness</dt><dd>Unavailable</dd></div></dl><p class="muted small">Existing export and restore actions do not certify storage protection. A restore must follow the approved reconciliation procedure.</p></section>';
    return '';
  }
  function updateWorkspace() {
    const root=document.querySelector('.iau-root');if(!root)return;
    prepareConfigurationForms(root);
    const preview=root.querySelector('.iau-brand-preview'), form=root.querySelector('form[data-form="iau-branding"],form[data-form="appearance"]');
    if(preview&&form){
      const val=n=>form.elements.namedItem(n)?.value||'';
      const put=(sel,value)=>{const el=preview.querySelector(sel);if(el)el.textContent=value;};
      put('[data-iau-preview-name]',val('name')||S.cfg?.guildName||'Guild');
      put('[data-iau-preview-tagline]',val('tagline')||S.cfg?.tagline||'');
      
      const dim=Math.min(95,Math.max(0,Number(val('bgDim'))||0)),accent=form.elements.namedItem('defaultAccent')?.checked?'#ac2d4c':val('accent');
      preview.querySelector('[data-iau-preview-shade]').style.opacity=String(dim/100);
      preview.style.setProperty('--iau-preview-accent',/^#[0-9a-f]{6}$/i.test(accent)?accent:'#ac2d4c');
      put('[data-iau-preview-accent]',accent);put('[data-iau-preview-dim]','Dim '+dim+'%');const dimLabel=root.querySelector('#ap-dim-v');if(dimLabel)dimLabel.textContent=String(dim);
    }
    for(const kind of ['branding','announcement']){const form=root.querySelector('form[data-form="iau-'+kind+'"]');if(!form)continue;const dirty=isDirty(form,kind);const status=form.querySelector('[data-iau-dirty]');if(status)status.textContent=dirty?'Unsaved changes':'No unsaved changes';form.querySelectorAll('.iau-savebar button').forEach(b=>b.disabled=!dirty);}
    root.querySelectorAll('form.iau-config-form').forEach(form=>{
      const dirty=configDirty(form),bar=form.querySelector('.iau-config-savebar'),save=bar.querySelector('button[type="submit"],button:not([type])'),discard=bar.querySelector('[data-act="iau-config-discard"]');
      bar.querySelector('[data-iau-config-dirty]').textContent=dirty?'Unsaved changes':'No unsaved changes';
      if(save)save.disabled=!dirty||save.dataset.iauInitiallyDisabled==='true';discard.disabled=!dirty;
    });
    root.querySelectorAll('[data-iau-count]').forEach(el=>{const matches=root.querySelectorAll('input[name="'+el.dataset.iauCount+'"]');el.textContent=matches.length?String([...matches].filter(x=>x.checked).length):'Unavailable';});
  }
  function subpageBody(key,t,panels,links) {
    const unavailable='<div class="iau-block muted">No verified settings interface is available in this baseline. Existing authorized functions remain accessible from their original pages.</div>';
    const extra=key==='maintenance'&&t[0]==='backup'?'<button type="button" class="btn sm" data-act="iau-tile" data-key="maintenance" data-tile="restore">Open Backup Reconciliation</button>':'';
    if(key==='access'&&t[0]==='officer')return `<div class="iau-management-v4">${managementTable()}<section class="iau-role-details" ${UI.iau?.roleDetail?'':'hidden'}><div class="iau-detail-toolbar"><h3 data-iau-person>Manage role and player assignments</h3><button type="button" class="btn sm" data-act="iau-role-close">Close details</button></div>${workspaceContext(key,t)}<div class="iau-role-forms">${panels||unavailable}</div></section></div>`;
    if(key==='maintenance'&&t[0]==='backup')return `<div class="iau-backup-v4"><div class="iau-backup-top"><article class="iau-block"><h3>Application backup</h3><p class="muted">Download an application data export. This does not verify protected volume storage.</p>${panels||unavailable}<p class="iau-restore-warning">Restore is destructive and retains the existing confirmation. Reconcile before normal use.</p>${extra}</article><article class="iau-block">${workspaceContext(key,t)}</article></div>${backupHistory()}</div>`;
    if(key==='operations'&&t[0]==='audio'&&admin()&&!S.user?.support&&!S.user?.readOnly)return '<section class="iau-block"><h3>Guild music library</h3><p>Upload and manage guild tracks here. Open Session Music from an active Shotcaller session to play them.</p><button type="button" class="btn" data-act="sc-music-library">Manage music library</button></section>';
    const context={A:'Configure existing settings. Save using the original form controls.',B:'Manage existing records using the authorized workspace.',C:'Inspect verified system information and existing technical controls.'}[t[4]];
    return `<div class="iau-sub-layout iau-sub-${t[4]} iau-workspace-${key}-${t[0]}"><aside class="iau-sub-context"><h3>${t[4]==='A'?'Configuration':t[4]==='B'?'Management':'Technical scope'}</h3><p>${context}</p><div class="iau-tags">${t[6].map(tag=>`<span>${tag}</span>`).join('')}</div>${extra}${workspaceContext(key,t)}</aside><div class="iau-sub-main">${panels||unavailable}${links?`<div class="iau-links">${links}</div>`:''}</div></div>`;
  }
  const st = () => { const account=S.user?.key; if(UI.iau?.account!==account) UI.iau={account,category:'overview',tile:null}; return UI.iau; };
  const tileHtml = (cat,t) => `<button type="button" class="iau-tile" data-act="iau-tile" data-key="${cat}" data-tile="${t[0]}" style="--iau-art:url('/img/${t[7]}')"><span class="iau-tile-body"><span class="iau-symbol" aria-hidden="true">${t[2]}</span><span class="iau-tile-text"><strong>${t[1]}</strong><span>${t[3]}</span><span class="iau-tags">${t[6].map(tag=>`<span>${tag}</span>`).join('')}</span></span></span><span class="iau-arrow" aria-hidden="true">›</span>${cat==='connectivity'?metricRows(connectionMetrics[t[0]]||[]):''}</button>`;
  function renderAdmin() {
    const cats=categories(); if(!cats.length) return '<div class="empty">Officers only.</div>';
    const state=st(); if(!cats.some(c=>c[0]===state.category)){state.category='overview';state.tile=null;}
    if(state.tile && !T[state.category]?.some(t=>t[0]===state.tile&&allowedTile(state.category,t))) state.tile=null;
    const entries=registry(), used=new Set();
    const body = cats.map(c=>{
      const [key,title,icon,desc,art]=c;
      if(key==='overview')return `<section data-iau-category="${key}" ${key===state.category?'':'hidden'}>${overview()}</section>`;
      const tiles=T[key].filter(t=>allowedTile(key,t));
      const details=tiles.map(t=>{
        const panels=t[5].map(id=>{const item=entries.get(id); if(!item)return '';used.add(id);return `<div class="leader-admin-pane iau-legacy-panel" data-admin-pane="${h(item.key)}">${item.html}</div>`;}).join('');
        const links=(t[8]||[]).map(link).filter(Boolean).join(' ');
        const pattern={A:'Configuration Studio',B:'Management Workspace',C:'Technical Control Panel'}[t[3] && t[4] ? t[3] : ''] || {A:'Configuration Studio',B:'Management Workspace',C:'Technical Control Panel'}[t[3]];
        return `<section class="iau-detail iau-pattern-${t[4]}" data-iau-detail="${t[0]}" ${state.category===key&&state.tile===t[0]?'':'hidden'}><div class="iau-detail-head"><button class="btn sm" data-act="iau-back" data-key="${key}">← Back to ${title}</button><span class="iau-kicker">${{A:'Configuration Studio',B:'Management Workspace',C:'Technical Control Panel'}[t[4]]||''}</span><h2>${t[1]}</h2><p class="muted">${t[3]}</p></div>${subpageBody(key,t,panels,links)}</section>`;
      }).join('');
      return `<section data-iau-category="${key}" ${key===state.category?'':'hidden'}><div data-iau-grid ${state.category===key&&state.tile?'hidden':''}><div class="iau-hero" style="--iau-art:url('/img/${art}')"><span class="iau-symbol">${icon}</span><div><h2>${title}</h2><p>${desc}</p></div></div>${key!=='maintenance'?summary(key):''}${categoryGrid(key,tiles)}</div>${details}</section>`;
    }).join('');
    // Registered future panels must not disappear. Keep a clearly labelled legacy fallback for permitted renderers.
    const remaining=[...entries].filter(([id])=>!used.has(id)).map(([id,item])=>`<div class="leader-admin-pane" data-admin-pane="${h(item.key)}">${item.html}</div>`).join('');
    return `<section class="leader-workspace leader-admin iau-root"><header class="iau-head"><span class="iau-symbol">♛</span><div><h1>Administration</h1><p>INSANITY Control Center</p></div><span class="iau-status">Live health unavailable</span></header><nav class="iau-nav" aria-label="Administration categories">${cats.map(([key,title,icon])=>`<button type="button" data-act="iau-category" data-key="${key}" aria-current="${key===state.category?'page':'false'}"><span aria-hidden="true">${icon}</span> ${title}</button>`).join('')}</nav><div class="iau-content">${body}</div>${remaining?`<details class="iau-block"><summary>Additional existing settings</summary>${remaining}</details>`:''}</section>`;
  }
  // Navigation is DOM-only: preserve unsaved form values and existing listeners.
  function select(cat,tile,focus) {
    if(!categories().some(c=>c[0]===cat))return;
    if(tile&&!T[cat]?.some(t=>t[0]===tile&&allowedTile(cat,t)))return;
    const previous=st().tile; Object.assign(st(),{category:cat,tile:tile||null});
    const root=document.querySelector('.iau-root');if(!root)return;
    root.querySelectorAll('[data-iau-category]').forEach(p=>{
      p.hidden=p.dataset.iauCategory!==cat;
      const g=p.querySelector('[data-iau-grid]');if(g)g.hidden=!p.hidden&&!!tile;
      p.querySelectorAll('[data-iau-detail]').forEach(d=>{d.hidden=p.hidden||d.dataset.iauDetail!==tile;});
    });
    root.querySelectorAll('.iau-nav button').forEach(b=>b.setAttribute('aria-current',b.dataset.key===cat?'page':'false'));
    const current=[...root.querySelectorAll('[data-iau-category]')].find(p=>!p.hidden);
    const visible=tile?current?.querySelector('[data-iau-detail]:not([hidden])'):current?.querySelector('[data-iau-grid]')||current;
    if(visible){updateWorkspace();visible.classList.remove('iau-enter');void visible.offsetWidth;visible.classList.add('iau-enter');if(typeof autosizeAll==='function')autosizeAll(visible);}
    if(focus&&visible){const returnTile=!tile&&previous?[...visible.querySelectorAll('[data-act=iau-tile]')].find(b=>b.dataset.tile===previous):null;const heading=returnTile||visible.querySelector('h2');if(heading){if(!returnTile)heading.tabIndex=-1;heading.focus({preventScroll:true});}const tab=root.querySelector('.iau-nav [aria-current=page]');if(tab&&typeof tab.scrollIntoView==='function')tab.scrollIntoView({block:'nearest',inline:'nearest',behavior:'instant'});}
  }
  if(typeof AFTER_RENDER!=='undefined')AFTER_RENDER.push(page=>{if(page==='admin'){updateWorkspace();const filter=document.querySelector('[data-iau-roster-filter]');if(filter&&UI.iau?.rosterFilter)filter.value=UI.iau.rosterFilter;if(filter)filterRoster();const roleDetail=document.querySelector('.iau-role-details');const u=managementRows().find(x=>x.id===UI.iau?.selectedPerson);if(roleDetail&&UI.iau?.roleDetail&&u){roleDetail.querySelector('[data-iau-person]').textContent='Editing workspace for '+u.name;roleDetail.querySelectorAll('input.pp-filter').forEach(el=>{el.value=u.name;el.dispatchEvent(new Event('input',{bubbles:true}));});}}});
  if(typeof document.addEventListener==='function'){
    const update=e=>{if(e.target.closest?.('.iau-root'))updateWorkspace();};
    document.addEventListener('input',update);document.addEventListener('change',update);const filter=e=>{if(e.target.matches?.('[data-iau-roster-search],[data-iau-roster-filter]'))filterRoster();};document.addEventListener('input',filter);document.addEventListener('change',filter);
  }
  if(typeof FORMS!=='undefined'){
    FORMS['iau-branding']=(f,fd)=>options({branding:{name:fd.name,tagline:fd.tagline,accent:f.elements.defaultAccent.checked?'':fd.accent,bgDim:fd.bgDim}});
    FORMS['iau-announcement']=(f,fd)=>options({branding:{announcement:fd.announcement}});
  }
  ACTIONS['iau-discard']=(_el,d)=>discard(d.kind);
  ACTIONS['iau-role-details']=(_el,d)=>showManagement(d.person);
  ACTIONS['iau-config-discard']=(el)=>restoreConfig(el.closest('form'));
  ACTIONS['iau-role-close']=()=>{
    UI.iau.roleDetail=false;const detail=document.querySelector('.iau-role-details'),table=document.querySelector('.iau-roster-table');if(!detail||!table)return;
    detail.hidden=true;table.hidden=false;filterRoster();animateWorkspace(table);
    const row=[...table.querySelectorAll('[data-person]')].find(b=>b.dataset.person===UI.iau.returnPerson&&!b.closest('tr')?.hidden);
    (row||table.querySelector('[data-act=iau-role-details]'))?.focus({preventScroll:true});
    restoreTableScroll(table,UI.iau.rosterScroll);
  };
  ACTIONS['iau-export']=()=>exportBackup();
  ACTIONS['iau-backup-detail']=(_el,d)=>{const row=UI.iau?.backupHistory?.[Number(d.id)],target=document.querySelector('[data-iau-backup-detail]');if(!row||!target)return;target.hidden=false;target.innerHTML=`<h4>Export details</h4><dl><dt>File</dt><dd>${h(row.filename)}</dd><dt>Application version</dt><dd>${h(row.version)}</dd><dt>Format version</dt><dd>${h(row.format)}</dd><dt>Bytes</dt><dd>${h(row.bytes)}</dd><dt>Storage verification</dt><dd>Not verified</dd></dl>`;};
  VIEWS.admin=renderAdmin;
  ACTIONS['iau-category']=(_el,d)=>select(d.key,null,true);
  ACTIONS['iau-tile']=(_el,d)=>select(d.key,d.tile,true);
  ACTIONS['iau-back']=(_el,d)=>select(d.key,null,true);
})();


