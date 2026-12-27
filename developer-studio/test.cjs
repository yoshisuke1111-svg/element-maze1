'use strict';
const assert=require('node:assert/strict'),{service,syntax,app}=require('./server.cjs');
const p='shrine-vr/dev-test/check.js',q='shrine-vr/dev-test/item.json';
let version=0,head='a'.repeat(40),trees=new Map(),commits=new Map(),snapshot={[p]:'export const value=1;'},first=head;commits.set(head,{tree:'t0',files:{...snapshot}});trees.set('t0',snapshot);
let writes=0;
async function mock(url,method='GET',data){
 if(url==='/git/ref/heads/shrine-dev-sandbox')return {object:{sha:head}};
 if(url.startsWith('/git/commits/')&&method==='GET')return {tree:{sha:commits.get(url.split('/').pop()).tree}};
 if(url.startsWith('/git/trees/')&&method==='GET'){const t=trees.get(url.split('/').pop().split('?')[0]);return {tree:Object.keys(t).map(path=>({type:'blob',path,sha:'b',size:t[path].length}))}}
 if(url.startsWith('/contents/')){const [path,ref]=url.slice(10).split('?ref='),s=commits.get(ref==='shrine-dev-sandbox'?head:ref)?.files[decodeURIComponent(path)];if(s===undefined)throw Object.assign(Error('missing'),{status:404});return{type:'file',encoding:'base64',size:s.length,sha:'b',content:Buffer.from(s).toString('base64')}}
 if(url.startsWith('/commits?'))return [...commits.keys()].reverse().map(sha=>({sha,commit:{message:'test',author:{date:'2026-12-26'}}}));
 if(method==='POST'&&url==='/git/trees'){const t={...trees.get(data.base_tree)};for(const e of data.tree)e.sha===null?delete t[e.path]:t[e.path]=e.content;const id='t'+(++version);trees.set(id,t);return{sha:id}}
 if(method==='POST'&&url==='/git/commits'){const sha=version.toString(16).padStart(40,'0');commits.set(sha,{tree:data.tree,files:trees.get(data.tree)});return{sha}}
 if(method==='PATCH'&&url==='/git/refs/heads/shrine-dev-sandbox'){assert.equal(data.force,false);head=data.sha;writes++;return {}}
 throw Error('unexpected '+url);
}
(async()=>{const s=service(mock);
 assert.throws(()=>syntax(p,'export const =;'),/構文/);
 assert.throws(()=>syntax(q,'{'),/構文/);
 assert.throws(()=>syntax('shrine-vr/server.cjs',''),/テスト/);
 await assert.rejects(s.update({base:head,changes:[{path:p,action:'replace',content:'export const =;'}]}));assert.equal(writes,0);
 await s.update({base:head,changes:[{path:p,action:'replace',content:'export const value=2;'},{path:q,action:'add',content:'{"ok":true}'}]});
 assert.equal((await s.read(p,head)).content,'export const value=2;');assert.equal((await s.tree('shrine-dev-sandbox')).files.length,2);
 await assert.rejects(s.update({base:first,changes:[{path:p,action:'delete'}]}),/再読み込み/);
 await s.update({base:head,changes:[{path:q,action:'delete'}]});assert.equal((await s.tree('shrine-dev-sandbox')).files.length,1);
 await s.restore({path:p,revision:first,base:head});assert.equal((await s.read(p,head)).content,'export const value=1;');
 const input={base:head,source:'@@ 神社VR\n@@ 置換 check.js\n@@ 検索\nvalue=1\n@@ コード\nvalue=3\n@@ 確認\nvalue=3\n@@ 新規 item.json\n@@ コード\n{"ok":true}'};
 const sandbox='shrine-dev-sandbox',plan=await s.plan(sandbox,input);
 assert.equal(plan.entries.length,2);
 assert.equal(plan.entries[0].content,'export const value=3;');
 const before=writes;
 await assert.rejects(s.publish(sandbox,{...input,confirm:sandbox,source:input.source.replaceAll('value=3','value=5')},plan.preview.hash));
 for(const invalid of [input.source.replace('value=1','unknown'),input.source.replace('value=1','e'),input.source.replace('{"ok":true}','{'),input.source.replace('check.js','../a.js'),input.source.replace('check.js','shrine-vr/server.cjs'),input.source.replace('@@ 確認\nvalue=3','@@ 確認\nabsent')])await assert.rejects(s.plan(sandbox,{base:head,source:invalid}));
 assert.equal(writes,before);
 await s.publish(sandbox,{...input,confirm:sandbox},plan.preview.hash);
 assert.equal((await s.read(p,head)).content,'export const value=3;');
 await assert.rejects(s.publish(sandbox,{...input,confirm:sandbox},plan.preview.hash));
 const revert=service(async(url,...args)=>url==='/commits/'+head?{parents:[{sha:first}],commit:{message:'開発テスト · sample'},files:[{filename:p,status:'modified'},{filename:q,status:'added'}]}:mock(url,...args));
 const undo=await revert.plan(sandbox,{base:head,undo:true});
 assert.equal(undo.entries[0].content,'export const value=1;');assert.equal(undo.entries[1].sha,null);
 const back={base:head,restore:{path:p,revision:first},confirm:sandbox};
 const prev=await s.plan(sandbox,back);await s.publish(sandbox,back,prev.preview.hash);
 assert.equal((await s.read(p,head)).content,'export const value=1;');
 const {apply}=require('./edits.cjs');
 let v=apply('X<one>Y',{op:'replace',from:'<',to:'>',code:'$1'},'sha').updated;
 assert.equal(v,'X$1Y');
 v=apply(v,{op:'before',find:'X',code:'ab'},'sha').updated;
 assert.equal(apply(v,{op:'remove',find:'$1'},'sha').updated,'abXY');
 assert.throws(()=>apply('a',{op:'delete'},'sha'));
 assert.throws(()=>apply('aaa',{op:'replace',find:'aa',code:'b'},'sha'));
 console.log('PASS: partial edits, checks, verified publish, restore, atomic failures');
 const realFetch=global.fetch;
 const guest=app({password:'',token:''});
 await new Promise(r=>guest.listen(0,'127.0.0.1',r));
 try{
  const local='http://127.0.0.1:'+guest.address().port;
  let owner=1;
  global.fetch=async url=>({ok:true,json:async()=>url.endsWith('/user')?{id:owner}:{object:{sha:head}}});
  const auth=()=>realFetch(local+'/api/login',{method:'POST',body:JSON.stringify({password:'github_pat_'+('x'.repeat(48))})});
  assert.equal((await auth()).status,401);owner=349699510;
  const a=await auth();assert.equal(a.status,200);
  const cookie=a.headers.get('set-cookie').split(';')[0],info=await (await realFetch(local+'/api/session',{headers:{cookie}})).json();
  assert(info.authenticated&&info.direct);assert(!JSON.stringify(info).includes('github_pat_'));
  assert.equal((await realFetch(local+'/api/publish',{method:'POST',headers:{cookie}})).status,403);
  console.log('PASS: owner session, CSRF, credential isolation');
 }finally{global.fetch=realFetch;guest.close()}
 const server=app({password:'local-test-only-password',token:'dummy',svc:s});await new Promise(r=>server.listen(0,'127.0.0.1',r));const base='http://127.0.0.1:'+server.address().port;
 try {assert.equal((await fetch(base+'/healthz')).status,200);assert.equal((await fetch(base+'/api/files')).status,401);
 const login=await fetch(base+'/api/login',{method:'POST',body:JSON.stringify({password:'local-test-only-password'})});assert.equal(login.status,200);const cookie=login.headers.get('set-cookie').split(';')[0],{csrf}=await login.json();assert.match(login.headers.get('set-cookie'),/HttpOnly; SameSite=Strict; Secure/);
 assert.equal((await fetch(base+'/api/files',{headers:{cookie}})).status,200);
 assert.equal((await fetch(base+'/api/update',{method:'POST',headers:{cookie},body:'{}'})).status,403);
 assert.equal((await fetch(base+'/api/logout',{method:'POST',headers:{cookie,'x-studio-csrf':csrf},body:'{}'})).status,200);
 assert.equal((await fetch(base+'/api/files',{headers:{cookie}})).status,401);
 }finally{server.close()}
 console.log('PASS: syntax, scope, batch, delete, restore, stale head, auth, CSRF, logout');
})().catch(e=>{console.error(e);process.exitCode=1});
