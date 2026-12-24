'use strict';
const crypto=require('node:crypto');
const validToken=t=>typeof t==='string'&&/^[a-f0-9]{64}$/.test(t);
const hash=t=>crypto.createHash('sha256').update(t).digest('hex');
const TTL=30*86400000;
function cleanName(value){
 if(typeof value!=='string')return null;
 const name=value.normalize('NFKC').trim();
 return name&&[...name].length<=24&&!/[\p{Cc}\p{Cf}]/u.test(name)?{name,key:name.toLowerCase()}:null;
}
const validPassword=p=>typeof p==='string'&&p.length>=8&&p.length<=128;
const passwordHash=(p,s)=>new Promise((resolve,reject)=>crypto.scrypt(p,s,64,{N:16384,r:8,p:1,maxmem:64*1024*1024},(e,k)=>e?reject(e):resolve(k.toString('hex'))));
async function verifyPassword(p,row){
 const actual=await passwordHash(p,row?.salt||'shrine-dummy-salt');
 return !!row&&typeof row.password_hash==='string'&&/^[0-9a-f]{128}$/.test(row.password_hash)&&crypto.timingSafeEqual(Buffer.from(actual,'hex'),Buffer.from(row.password_hash,'hex'));
}
function createStore(env=process.env,fetcher=globalThis.fetch){
 const url=env.TURSO_DATABASE_URL||'',secret=env.TURSO_AUTH_TOKEN||'',configured=!!(url||secret);
 let endpoint='',initPromise=null,inflight=0;const wait=[];
 if(url&&secret)try{const u=new URL(url.replace(/^libsql:/,'https:'));if(u.protocol==='https:'&&!u.username&&!u.password&&!u.search&&!u.hash&&u.pathname.replace(/\/+$/,'')==='')endpoint=u.origin+'/v2/pipeline';}catch{}
 const acquire=()=>inflight<8?(inflight++,Promise.resolve()):new Promise(r=>wait.push(r));
 const release=()=>{const next=wait.shift();if(next)next();else inflight--;};
 const arg=v=>v===null?{type:'null'}:Number.isInteger(v)?{type:'integer',value:String(v)}:{type:'text',value:String(v)};
 async function query(sql,args=[],wantRows=true){
  if(!endpoint||typeof fetcher!=='function')throw Error('Incomplete database configuration');
  await acquire();
  try{
   const res=await fetcher(endpoint,{method:'POST',headers:{Authorization:'Bearer '+secret,'Content-Type':'application/json'},body:JSON.stringify({baton:null,requests:[{type:'execute',stmt:{sql,args:args.map(arg),want_rows:wantRows}},{type:'close'}]}),signal:AbortSignal.timeout(12000)});
   if(!res.ok)throw Error('Database unavailable');
   const result=(await res.json()).results?.[0];
   if(result?.type!=='ok'||!result.response?.result)throw Error('Database statement failed');
   const r=result.response.result,cols=(r.cols||[]).map(c=>c.name);
   return {affected:Number(r.affected_row_count||0),rows:(r.rows||[]).map(row=>Object.fromEntries(row.map((v,i)=>[cols[i],v.type==='null'?null:v.value])))};
  }finally{release();}
 }
 async function init(){
  if(!initPromise)initPromise=query('CREATE TABLE IF NOT EXISTS shrine_accounts (id TEXT PRIMARY KEY, name TEXT NOT NULL, name_key TEXT NOT NULL UNIQUE, salt TEXT NOT NULL, password_hash TEXT NOT NULL, login_hash TEXT UNIQUE, login_expires INTEGER NOT NULL DEFAULT 0, profile_json TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, last_login INTEGER NOT NULL)',[],false).catch(e=>{initPromise=null;throw e;});
  return initPromise;
 }
 async function byName(key){await init();return (await query('SELECT * FROM shrine_accounts WHERE name_key=? LIMIT 1',[key])).rows[0]||null;}
 async function byToken(h,now){await init();return (await query('SELECT * FROM shrine_accounts WHERE login_hash=? AND login_expires>? LIMIT 1',[h,now])).rows[0]||null;}
 async function register(name,password,profile,now){
  await init();
  const id=crypto.randomUUID(),salt=crypto.randomBytes(16).toString('hex'),ph=await passwordHash(password,salt),token=crypto.randomBytes(32).toString('hex'),h=hash(token),expires=now+TTL,data=JSON.stringify(profile);
  const r=await query('INSERT OR IGNORE INTO shrine_accounts (id,name,name_key,salt,password_hash,login_hash,login_expires,profile_json,created_at,updated_at,last_login) VALUES (?,?,?,?,?,?,?,?,?,?,?)',[id,name.name,name.key,salt,ph,h,expires,data,now,now,now],false);
  return r.affected===1?{token,row:{id,name:name.name,login_hash:h,login_expires:expires,profile_json:data,updated_at:now}}:null;
 }
 async function rotate(row,now){
  const token=crypto.randomBytes(32).toString('hex'),h=hash(token),expires=now+TTL;
  const r=await query('UPDATE shrine_accounts SET login_hash=?,login_expires=?,last_login=? WHERE id=? AND login_hash IS ? AND password_hash=?',[h,expires,now,row.id,row.login_hash??null,row.password_hash],false);
  return r.affected===1?{token,row:{...row,login_hash:h,login_expires:expires}}:null;
 }
 async function changeCredentials(row,name,newPassword,now){
  const changed=!!newPassword,token=changed?crypto.randomBytes(32).toString('hex'):null;
  const login_hash=changed?hash(token):row.login_hash,login_expires=changed?now+TTL:Number(row.login_expires);
  const salt=changed?crypto.randomBytes(16).toString('hex'):row.salt,password_hash=changed?await passwordHash(newPassword,salt):row.password_hash;
  const result=await query('UPDATE OR IGNORE shrine_accounts SET name=?,name_key=?,salt=?,password_hash=?,login_hash=?,login_expires=?,updated_at=? WHERE id=? AND login_hash=? AND password_hash=?',[name.name,name.key,salt,password_hash,login_hash,login_expires,now,row.id,row.login_hash,row.password_hash],false);
  return result.affected===1?{token,row:{...row,name:name.name,name_key:name.key,salt,password_hash,login_hash,login_expires,updated_at:now}}:null;
 }
 async function save(id,h,data,now){return (await query('UPDATE shrine_accounts SET profile_json=?,updated_at=? WHERE id=? AND login_hash=?',[data,now,id,h],false)).affected===1;}
 async function revoke(id,h){return (await query('UPDATE shrine_accounts SET login_hash=NULL,login_expires=0 WHERE id=? AND login_hash=?',[id,h],false)).affected===1;}
 return {configured,query,init,byName,byToken,register,rotate,changeCredentials,save,revoke};
}
module.exports={passwordHash,createStore,cleanName,validPassword,validToken,hash,verifyPassword};
