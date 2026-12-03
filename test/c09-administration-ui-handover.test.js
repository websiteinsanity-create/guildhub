'use strict';
// C09: Administration V4.1 handover test (administration-ui.test.cjs, sha256 54ab32c8...) run against the integrated
// public/administration-ui.js. Unchanged except the path and the documented independent-admin assertion (see above it).
const test=require('node:test'), assert=require('node:assert/strict'), vm=require('node:vm'), fs=require('node:fs'), path=require('node:path');
const script=fs.readFileSync(path.join(__dirname,'../public/administration-ui.js'),'utf8');
const reg={appearance:2,discord:3,people:6,gear:2,shotcaller:1,events:3,experience:2,tools:3};
const marker=(id)=>()=>`<div class="panel"><h3>PANEL-${id}</h3><form data-form="${id}"><input name="draft"></form></div>`;
function fixture(isOfficer,isAdmin){
 const cats=Object.entries(reg).map(([k,n])=>[k,k,Array.from({length:n},(_,i)=>marker(k+':'+i))]);
 cats.push(['privacy','Privacy & Recovery',[function panel(){return '<div class="panel"><h3>Backup Reconciliation</h3></div>'},function safeModePanel(){return '<div class="panel"><h3>Privacy Safe Mode</h3></div>'},function retentionPanel(){return '<div class="panel"><h3>Data Retention Settings</h3></div>'},function panel(){return '<div class="panel"><h3>Attachment Privacy Review</h3></div>'}]]);
 const VIEWS={member:()=>'',events:()=>'',points:()=>'',loot:()=>'',shotcaller:()=>'',diagnostics:()=>'',auditlog:()=>'',tickets:()=>'', 'alliance-management':()=>''};
 const state={S:{user:{key:'synthetic',isAdmin},cfg:{version:'fixture'},members:[]},UI:{},VIEWS,ACTIONS:{},ADMIN_CATEGORIES:cats,isOfficer:()=>isOfficer,canSee:()=>isOfficer,esc:String,document:{querySelector:()=>null}};
 vm.runInNewContext(script,state);return state;
}
test('seven tabs and prescribed tiles',()=>{const x=fixture(true,true),h=x.VIEWS.admin();assert.equal((h.match(/data-act="iau-category" data-key="/g)||[]).length,8);for(const [key,n] of Object.entries({guild:6,access:5,operations:8,connectivity:4,protection:7,maintenance:6}))assert.equal((h.match(new RegExp('class="iau-tile" data-act="iau-tile" data-key="'+key+'"','g'))||[]).length,n);assert.equal((h.match(/class="iau-service"/g)||[]).length,4);});
test('all baseline renderers mapped once for combined officer/admin',()=>{let h=fixture(true,true).VIEWS.admin();for(let [k,n] of Object.entries(reg))for(let i=0;i<n;i++)assert.equal(h.split('PANEL-'+k+':'+i+'</h3>').length-1,1);for(let label of ['Backup Reconciliation','Privacy Safe Mode','Data Retention Settings','Attachment Privacy Review'])assert.equal(h.split('<h3>'+label+'</h3>').length-1,1);});
test('officer presentation does not expose admin-only grant or backup panels',()=>{let h=fixture(true,false).VIEWS.admin();assert(!h.includes('PANEL-people:0'));assert(!h.includes('PANEL-tools:0'));assert(!h.includes('<h3>Privacy Safe Mode</h3>'));assert(h.includes('PANEL-people:1'));});
// C09 adaptation (merge map C1/C5): R9 item 9 (K2/P1/P4) - a non-officer administrator keeps exactly the administrator-only
// panels people:0 (Officers form) and tools:0 (Backup) plus Privacy & Recovery; every officer panel stays hidden. The delivered
// assertion !PANEL-tools:0 contradicted that current rule; it is replaced by the stricter check of every officer renderer.
test('independent admin retains privacy panels and no legacy officer mutations',()=>{let h=fixture(false,true).VIEWS.admin();assert(h.includes('<h3>Privacy Safe Mode</h3>'));assert(!h.includes('PANEL-people:1'));
 assert(h.includes('PANEL-people:0'),'admin-only Officers form (R9 P1)');assert(h.includes('PANEL-tools:0'),'admin-only Backup panel (R9 P4)');
 for(const [k,n] of Object.entries(reg))for(let i=0;i<n;i++){if((k==='people'||k==='tools')&&i===0)continue;assert(!h.includes('PANEL-'+k+':'+i+'</h3>'),'officer panel '+k+':'+i+' hidden');}
 const tabs=[...(/<nav class="iau-nav"[\s\S]*?<\/nav>/.exec(h)||[''])[0].matchAll(/data-act="iau-category" data-key="([^"]+)"/g)].map(m=>m[1]);assert.deepEqual(tabs,['overview','access','protection','maintenance']);
 assert.equal((h.match(/class="iau-tile" data-act="iau-tile" data-key="access"/g)||[]).length,1,'Access: only Officers & Coaches');});
test('member has no admin UI',()=>assert.equal(fixture(false,false).VIEWS.admin(),'<div class="empty">Officers only.</div>'));
test('subpage selection retained through render and resets on category change',()=>{const x=fixture(true,true);x.VIEWS.admin();x.ACTIONS['iau-tile'](null,{key:'guild',tile:'identity'});assert.equal(x.UI.iau.tile,'identity');assert(x.VIEWS.admin().includes('data-iau-detail="identity" >'));x.ACTIONS['iau-category'](null,{key:'operations'});assert.equal(x.UI.iau.tile,null);});
test('account change clears presentation state',()=>{const x=fixture(true,true);x.VIEWS.admin();x.ACTIONS['iau-tile'](null,{key:'guild',tile:'identity'});x.S.user.key='other';x.VIEWS.admin();assert.equal(x.UI.iau.category,'overview');});
test('unknown metrics never fabricate status',()=>{const h=fixture(true,true).VIEWS.admin();assert(h.includes('Status unavailable'));assert(!h.includes('99.9%'));assert(!h.includes('System Operational'));});
