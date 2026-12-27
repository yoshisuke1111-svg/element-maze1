'use strict';
const http=require('node:http'), fs=require('node:fs'), path=require('node:path'), crypto=require('node:crypto'), {spawnSync}=require('node:child_process');
const REPO='yoshisuke1111-svg/element-maze1', LIVE='main', SANDBOX='shrine-dev-sandbox', ROOT='shrine-vr/', TEST=ROOT+'dev-test/';
const MAX=4*1024*1024, sessions=new Map(), failures=new Map();
const err=(status,message)=>Object.assign(new Error(message),{status});
function filePath(p,write=false){
 if(typeof p!=='string'||!p.startsWith(ROOT)||p.length>220||p.split('/').some(s=>!s||s==='.'||s==='..'||s.startsWith('.')||!/^[-\p{L}\p{N}_. ]+$/u.test(s)))throw err(400,'無効なファイル名');
 if(!/\.(?:js|mjs|cjs|html|css|json|md|txt|tsv)$/i.test(p))throw err(400,'対応していないファイル形式');
 if(write&&!p.startsWith(TEST))throw err(403,'現在はテスト用フォルダのみ更新できます');
 return p;
}
function syntax(p,s,live=false){
 filePath(p,!live);if(typeof s!=='string'||Buffer.byteLength(s)>1024*1024||s.includes('\0'))throw err(400,'コードはUTF-8テキスト1MBまでです');
 function js(code,module){const r=spawnSync(process.execPath,['--check','--input-type='+ (module?'module':'commonjs')],{input:code,encoding:'utf8',env:{},timeout:5000,maxBuffer:65536});if(r.status!==0)throw err(400,p+'：JavaScript構文エラー\n'+(r.stderr||'検証失敗').slice(0,1400));}
 if(/\.json$/i.test(p)){try{JSON.parse(s)}catch(e){throw err(400,p+'：JSON構文エラー '+e.message)}}
 if(/\.(?:mjs|js)$/i.test(p))js(s,true);
 if(/\.cjs$/i.test(p))js(s,false);
 if(/\.html$/i.test(p)){
 if((s.match(/<script\b/gi)||[]).length!==(s.match(/<\/script\s*>/gi)||[]).length)throw err(400,'scriptタグの対応が不正です');
 for(const m of s.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi)){const a=m[1],t=a.match(/\btype\s*=\s*["']?([^"'\s>]+)/i)?.[1]?.toLowerCase();if(!/\bsrc\s*=/i.test(a)&&(!t||['module','text/javascript','application/javascript'].includes(t)))js(m[2],t==='module');}}
}
const enc=p=>p.split('/').map(encodeURIComponent).join('/');
function github(token,fetcher=fetch){return async (url,method='GET',data)=>{const r=await fetcher('https://api.github.com/repos/'+REPO+url,{method,headers:{Authorization:'Bearer '+token,Accept:'application/vnd.github+json','X-GitHub-Api-Version':'2022-11-28','User-Agent':'shrine-developer-studio'},body:data===undefined?undefined:JSON.stringify(data),signal:AbortSignal.timeout(20000)});if(!r.ok)throw err(r.status===404?404:r.status===409||r.status===422?409:502,'GitHubの処理に失敗しました（'+r.status+'）');return r.json();};}
function service(gh){
 async function head(branch){return (await gh('/git/ref/heads/'+branch)).object.sha}
 async function tree(branch){const sha=await head(branch),c=await gh('/git/commits/'+sha),t=await gh('/git/trees/'+c.tree.sha+'?recursive=1');if(t.truncated)throw err(502,'ファイル一覧が大きすぎます');return {sha,tree:c.tree.sha,files:t.tree.filter(x=>x.type==='blob'&&x.path.startsWith(ROOT)&&/\.(js|mjs|cjs|html|css|json|md|txt|tsv)$/i.test(x.path)).map(x=>({path:x.path,sha:x.sha,size:x.size,mode:x.mode}))}}
 async function read(p,ref){filePath(p);const r=await gh('/contents/'+enc(p)+'?ref='+encodeURIComponent(ref));if(r.type!=='file'||r.encoding!=='base64'||r.size>1024*1024)throw err(400,'読み込み非対応');return {path:p,sha:r.sha,content:Buffer.from(r.content,'base64').toString('utf8')}}
 async function history(p,branch=SANDBOX){filePath(p,branch!==LIVE);const r=await gh('/commits?sha='+branch+'&path='+encodeURIComponent(p)+'&per_page=50');return r.map(c=>({sha:c.sha,message:c.commit.message,date:c.commit.author.date}))}
 async function update({base,changes,message}){
 if(!Array.isArray(changes)||!changes.length||changes.length>30)throw err(400,'変更は1〜30件まで');
 const current=await tree(SANDBOX);if(current.sha!==base)throw err(409,'他の更新があります。再読み込みしてください');
 const known=new Map(current.files.map(f=>[f.path,f])),seen=new Set(), entries=[];
 for(const c of changes){const p=filePath(c.path,true);if(seen.has(p))throw err(400,'同じファイルが重複しています');seen.add(p);
 if(c.action==='delete'){if(!known.has(p))throw err(400,'削除対象がありません');entries.push({path:p,mode:'100644',type:'blob',sha:null});}
 else if(c.action==='add'||c.action==='replace'){if((c.action==='add')===known.has(p))throw err(409,'追加・入れ替えの状態が一致しません');syntax(p,c.content);entries.push({path:p,mode:'100644',type:'blob',content:c.content});}
 else throw err(400,'不明な操作');
 }
 const t=await gh('/git/trees','POST',{base_tree:current.tree,tree:entries});
 const c=await gh('/git/commits','POST',{message:'開発テスト: '+String(message||'一括更新').slice(0,100),tree:t.sha,parents:[base]});
 // Never force. If another commit won the race, GitHub rejects the non-fast-forward update.
 await gh('/git/refs/heads/'+SANDBOX,'PATCH',{sha:c.sha,force:false});
 return {sha:c.sha};
 }
 async function restore({path:p,revision,base}){filePath(p,true);if(!/^[a-f0-9]{40}$/.test(revision)||!(await history(p)).some(r=>r.sha===revision))throw err(400,'履歴に存在しない版です');let old;try{old=await read(p,revision)}catch(e){if(e.status!==404)throw e;}
 const cur=await tree(SANDBOX);if(cur.sha!==base)throw err(409,'再読み込みしてください');const exists=cur.files.some(f=>f.path===p);
 if(!old&&!exists)throw err(400,'変更はありません');
 return update({base,message:'復元 '+p+' '+revision.slice(0,7),changes:[old?{path:p,action:exists?'replace':'add',content:old.content}:{path:p,action:'delete'}]});}
 const plan=require('./edits.cjs').planner({tree,read,filePath,syntax,history,gh});
 async function publish(branch,input,hash){
  const {current,entries,preview}=await plan(branch,input);
  if(!hash||hash!==preview.hash||input.confirm!==branch)throw err(409,'もう一度、変更内容を確認してください');
  const t=await gh('/git/trees','POST',{base_tree:current.tree,tree:entries});
  const c=await gh('/git/commits','POST',{message:(branch===LIVE?'神社VR更新 · ':'開発テスト · ')+preview.message,tree:t.sha,parents:[current.sha]});
  await gh('/git/refs/heads/'+branch,'PATCH',{sha:c.sha,force:false});
  return {sha:c.sha};
 }
 return {head,tree,read,history,update,restore,plan,publish};
}
function safeEqual(a,b){const h=x=>crypto.createHash('sha256').update(String(x)).digest();return crypto.timingSafeEqual(h(a),h(b))}
function app(options={}){
 const password=options.password??process.env.STUDIO_PASSWORD,token=options.token??process.env.GITHUB_TOKEN,ready=!!(password&&password.length>=12&&token),configured=options.svc??service(github(token||'')),direct=!password&&!token;
 const staticFiles={'/':'index.html','/app.js':'app.js','/style.css':'style.css'};
 function send(res,status,data,type='application/json; charset=utf-8'){res.writeHead(status,{'Content-Type':type,'Cache-Control':'no-store','X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer','X-Frame-Options':'DENY','Content-Security-Policy':"default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'"});res.end(typeof data==='string'?data:JSON.stringify(data))}
 async function body(req){let a=[],n=0;for await(const b of req){n+=b.length;if(n>MAX)throw err(413,'送信サイズが大きすぎます');a.push(b)}try{return JSON.parse(Buffer.concat(a).toString('utf8'))}catch{throw err(400,'無効な入力')}}
 return http.createServer(async(req,res)=>{try{
 const u=new URL(req.url,'http://localhost'),p=u.pathname,method=req.method;const sid=(req.headers.cookie||'').match(/(?:^|;\s*)studio=([a-f0-9]{64})(?:;|$)/)?.[1];const session=sessions.get(sid);const valid=session&&session.expires>Date.now();
 if(method==='GET'&&p==='/healthz')return send(res,200,{ok:true});
 if(method==='GET'&&Object.hasOwn(staticFiles,p))return send(res,200,fs.readFileSync(path.join(__dirname,staticFiles[p]),'utf8'),p==='/'?'text/html; charset=utf-8':p.endsWith('.css')?'text/css; charset=utf-8':'text/javascript; charset=utf-8');
 if(method==='GET'&&p==='/api/session')return send(res,200,{ready:ready||direct,direct,authenticated:!!valid,csrf:valid?session.csrf:null});
 if(method==='POST'&&p==='/api/login'){
 if(!ready&&!direct)throw err(503,'Renderで認証情報を設定してください');
 if(req.headers['sec-fetch-site']&& !['same-origin','none'].includes(req.headers['sec-fetch-site']))throw err(403,'不正なリクエスト');
 const ip=req.socket.remoteAddress,now=Date.now(),f=failures.get(ip)||{n:0,until:0};if(f.until>now&&f.n>=8)throw err(429,'時間をおいて再試行してください');
 const b=await body(req);
 let personal;
 if(direct&&typeof b.password==='string'&&/^github_pat_[A-Za-z0-9_]{30,250}$/.test(b.password)){
  const r=await fetch('https://api.github.com/user',{headers:{Authorization:'Bearer '+b.password,'User-Agent':'shrine-developer-studio'},redirect:'error',signal:AbortSignal.timeout(15000)});
  if(r.ok&&(await r.json()).id===349699510){
   personal=service(github(b.password));
   await personal.head(LIVE);
  }
 }
 if(direct?!personal:typeof b.password!=='string'||!safeEqual(b.password,password)){failures.set(ip,{n:f.until>now?f.n+1:1,until:now+600000});throw err(401,direct?'所有者の専用トークンを確認してください':'パスワードが違います')}
 failures.delete(ip);for(const [k,v] of sessions)if(v.expires<now)sessions.delete(k);if(sid)sessions.delete(sid);
 const id=crypto.randomBytes(32).toString('hex'),csrf=crypto.randomBytes(32).toString('hex');const lifetime=direct?3600000:8*3600000;
 sessions.set(id,{csrf,personal,expires:now+lifetime});
 setTimeout(()=>sessions.delete(id),lifetime).unref();
 res.setHeader('Set-Cookie','studio='+id+'; Path=/; HttpOnly; SameSite=Strict; Secure; Max-Age='+lifetime/1000);return send(res,200,{csrf});
 }
 const svc=session?.personal||configured;
 if(!valid||(!ready&&!session.personal))throw err(401,'ログインしてください');
 if(method==='POST'&&!safeEqual(req.headers['x-studio-csrf']||'',session.csrf))throw err(403,'セッションを再読み込みしてください');
 const branch=u.searchParams.get('branch')==='live'?LIVE:SANDBOX;
 if(method==='GET'&&p==='/api/files')return send(res,200,await svc.tree(branch));
 if(method==='GET'&&p==='/api/file')return send(res,200,await svc.read(u.searchParams.get('path'),branch));
 if(method==='GET'&&p==='/api/history')return send(res,200,await svc.history(u.searchParams.get('path'),branch));
 if(method==='POST'&&p==='/api/preview'){
  session.review=null;
  const data=await body(req),{preview}=await svc.plan(branch,data);
  session.review={hash:preview.hash,expires:Date.now()+900000};
  return send(res,200,preview);
 }
 if(method==='POST'&&p==='/api/publish'){
  const data=await body(req),review=session.review;
  if(!review||review.expires<Date.now()||review.hash!==data.hash)throw err(409,'変更内容を再確認してください');
  session.review=null;
  return send(res,200,await svc.publish(branch,data,review.hash));
 }
 if(method==='POST'&&p==='/api/update')return send(res,200,await svc.update(await body(req)));
 if(method==='POST'&&p==='/api/restore')return send(res,200,await svc.restore(await body(req)));
 if(method==='POST'&&p==='/api/logout'){sessions.delete(sid);res.setHeader('Set-Cookie','studio=; Path=/; HttpOnly; SameSite=Strict; Secure; Max-Age=0');return send(res,200,{ok:true})}
 throw err(404,'ページがありません');
 }catch(e){send(res,e.status||500,{error:e.status?e.message:'サーバーでエラーが発生しました'})}});
}
if(require.main===module)app().listen(Number(process.env.PORT)||10000,'0.0.0.0');
module.exports={app,service,syntax,filePath};
