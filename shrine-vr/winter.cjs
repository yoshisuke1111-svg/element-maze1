'use strict';
const crypto=require('node:crypto'),draw=require('./fortunes.cjs');
function season(now){
 const d=new Date(now+32400000);
 return {year:d.getUTCFullYear(),open:d.getUTCMonth()===0&&d.getUTCDate()<=7};
}
function festival(db,online,reply,ability,save,inspect,control,ground=()=>0,rects=[],hurt,portals=[]){
 for(const x of [4.7,7.9])for(const z of [-3.9,-2.2])if(!rects.some(b=>Math.abs(b.x-x)+Math.abs(b.z-z)<.001))rects.push({x,z,hx:.08,hz:.08,top:2.98});
 const impact=require('./impact.cjs')(rects,online,ground,hurt,portals);
 const physics=require('./snowplay.cjs')(ground,rects,online,impact);
 let saving=false,lastStore=0;
 function persist(now){
  if(!db.configured||saving||!physics.changed()||now-lastStore<1800)return;
  lastStore=now;saving=true;
  sql("INSERT OR REPLACE INTO shrine_control(key,value) VALUES('snowballs',?)",[physics.snapshot()])
   .catch(()=>physics.retry()).finally(()=>{saving=false});
 }
 const sql=(...a)=>db.query(...a);
 let ready,cfg={weather:'snow',power:45,depth:5,hour:-1,season:'winter',event:true,fight:true,since:Date.now()},seq=0,events=[];
 async function init(){
  if(!db.configured)return;
  if(!ready)ready=(async()=>{
   await db.init();
   await sql('CREATE TABLE IF NOT EXISTS shrine_control (key TEXT PRIMARY KEY,value TEXT NOT NULL)');
   await sql('CREATE TABLE IF NOT EXISTS shrine_newyear (uid TEXT,year INTEGER,result TEXT NOT NULL,PRIMARY KEY(uid,year))');
   for(const row of (await sql('SELECT key,value FROM shrine_control')).rows){
    if(row.key.startsWith('block:'))blocked.add(row.key.slice(6));
    if(row.key.startsWith('limit:')&&row.value==='1')impact.grants.add(row.key.slice(6));
    if(row.key==='snowballs')physics.load(row.value);
    if(row.key==='world')cfg={...cfg,...JSON.parse(row.value)};
   }
  })().catch(e=>{ready=null;throw e});
  await ready;
 }
 function sessionKey(req){
  return req.headers.cookie?.match(/(?:^|; *)shrineAdmin=([a-f0-9]{64})(?:;|$)/)?.[1];
 }
 function admin(req){
  return panels.get(sessionKey(req))?.expires>Date.now()&&(!req.headers.origin||new URL(req.headers.origin).host===req.headers.host);
 }
 const active=uid=>[...online.values()].find(p=>p.accountId===uid);
 function state(now){
  const s=season(now),hours=Math.max(0,now-cfg.since)/3600000;
  return {...cfg,depth:Math.max(0,Math.min(40,cfg.depth+hours*(cfg.weather==='snow'?cfg.power/12:cfg.weather==='clear'?-2:0))),year:s.year,open:cfg.event&&s.open};
 }
 const basic=['fly','map','teleport','rocket','invincible','timeStop','timeScale','timeIndividual','superGuard'];
 const attacks={attackRapid:'rapid',attackVolley:'volley',attackSurround:'surround'};
 const allowed=new Set([...basic,...Object.keys(attacks),'speed2','speed3','rocketAutoDisplay','avatar']);
 function stored(profile){
  const p=profile.permissions||{},a={};
  for(const key of basic)a[key]=p[key]===true;
  for(const [k,v] of Object.entries(attacks))a[k]=p.superAttack===v;
  return {...a,speed2:p.speed===2,speed3:p.speed===3,rocketAutoDisplay:p.autoDisplay===true,avatar:p.miko===true,variant:profile.variant,playMs:profile.stats?.playMs,deaths:profile.stats?.deaths};
 }
 async function editOffline(s,now){
  if(s.ability==='avatar'&&s.enabled!==false)return '専用アバターの付与は接続中のみです';
  const row=(await sql('SELECT profile_json, login_hash FROM shrine_accounts WHERE id=?',[s.uid])).rows[0];
  if(!row||active(s.uid))return '接続状況が変わりました。更新してください';
  const profile=JSON.parse(row.profile_json),p=profile.permissions??={},k=s.ability;
  const enable=s.enabled??!stored(profile)[k];
  if(k==='speed2'||k==='speed3'){if(enable)p.speed=k==='speed2'?2:3;else if(stored(profile)[k])p.speed=1}
  else if(Object.hasOwn(attacks,k)){if(enable){p.superAttack=attacks[k];p.superGuard=false}else if(p.superAttack===attacks[k])p.superAttack=null}
  else if(k==='avatar')p.miko=false;
  else if(k==='rocketAutoDisplay')p.autoDisplay=enable;
  else{
   p[k]=enable;
   if(k==='superGuard'&&enable)p.superAttack=null;
   if(k==='rocket'&&enable&&profile.rocketConfig?.orbit===0)profile.rocketConfig.orbit=30;
  }
  const r=await sql('UPDATE shrine_accounts SET profile_json=?,updated_at=? WHERE id=? AND profile_json=? AND login_hash IS ?',[JSON.stringify(profile),now,s.uid,row.profile_json,row.login_hash]);
  if(!r.affected||active(s.uid))return '接続状況が変わりました。更新して確認してください';
 }
 const panels=new Map(),blocked=new Set();
 let attempts=[];
 async function api(s,res,req){
  const fail=(code,error)=>reply(res,code,{error}),ok=x=>reply(res,200,x);

  const now=Date.now(),lib=require('./accounts.cjs');
  const cookie=sessionKey(req);
  for(const [k,panel] of panels)if(panel.expires<=now)panels.delete(k);
  if(s.op==='signout'){panels.delete(cookie);res.setHeader('Set-Cookie','shrineAdmin=; Path=/api/; Max-Age=0; Secure; HttpOnly; SameSite=Strict');return ok({})}
  if(s.op==='signin'){
   attempts=attempts.filter(t=>t>now-60000);
   if(attempts.length>=8)return fail(429,'しばらく待って再試行してください');
   attempts.push(now);
   const [salt,password_hash]=(process.env.SHRINE_ADMIN_HASH||'').split(':');
   if(!salt||!password_hash)return fail(503,'管理用パスワードが未設定です');
   if(!lib.validPassword(s.password)||!await lib.verifyPassword(s.password,{salt,password_hash}))return fail(403,'パスワードを確認してください');
   panels.delete(cookie);
   const k=crypto.randomBytes(32).toString('hex');
   panels.set(k,{id:'admin',name:'社務所',expires:now+3600000});
   res.setHeader('Set-Cookie','shrineAdmin='+k+'; Path=/api/; Max-Age=3600; Secure; HttpOnly; SameSite=Strict');
   return ok({});
  }
  const game=s.op==='draw'||s.op==='history';
  if(!game&&!admin(req))return fail(401,'管理用パスワードを入力してください');
  if(!db.configured)return fail(503,'保存先が未設定です');
  await init();
  const user=game?(lib.validToken(s.token)?await db.byToken(lib.hash(s.token),now):null):panels.get(cookie);
  if(!user)return fail(401,'再ログインしてください');
  const id=user.id,p=active(id),{year,open}=state(now);
  if(s.op==='draw'){
   if(!open||p?.variant!==0||!p.ready||Math.hypot(p.pos[0]-6.3,p.pos[2]+1.6)>2.6)return fail(409,'開催中に授与所へ近づいてください');
   const f=draw(()=>crypto.randomInt(1000000)/1000000,now);
   await sql('INSERT OR IGNORE INTO shrine_newyear(uid,year,result) VALUES(?,?,?)',[id,year,JSON.stringify(f)]);
   const row=(await sql('SELECT result FROM shrine_newyear WHERE uid=? AND year=?',[id,year])).rows[0];
   return ok({fortune:JSON.parse(row.result),year});
  }
  if(s.op==='history')return ok({history:(await sql('SELECT year,result FROM shrine_newyear WHERE uid=? ORDER BY year DESC',[id])).rows.map(x=>JSON.parse(x.result))});
  if(s.op==='claim')return fail(403,'初回登録は廃止しました');
  if(s.op==='save'){
   const {weather,power,depth,hour,season,event,fight}=s;
   if(!['snow','rain','cloud','clear'].includes(weather)||!['spring','summer','fall','winter'].includes(season)||![power,depth,hour].every(Number.isInteger)||power<0||power>100||depth<0||depth>40||hour< -1||hour>23)return fail(400,'設定値を確認してください');
   const data={weather,power,depth,hour,season,event:event===true,fight:fight===true,since:now};
   await sql("INSERT OR REPLACE INTO shrine_control(key,value) VALUES('world',?)",[JSON.stringify(data)]);cfg=data;
  }
  if(s.op==='repair')impact.repair(Date.now());
  if(s.op==='limit'){
   if(typeof s.uid!=='string'||typeof s.enabled!=='boolean'||!(await sql('SELECT id FROM shrine_accounts WHERE id=?',[s.uid])).rows.length)return fail(400,'対象を確認してください');
   await sql('INSERT OR REPLACE INTO shrine_control(key,value) VALUES(?,?)',['limit:'+s.uid,s.enabled?'1':'0']);
   if(s.enabled)impact.grants.add(s.uid);else impact.grants.delete(s.uid);
  }
  const q=active(s.uid);
  if(s.op==='suspend'||s.op==='allow'){
   if(s.uid===id||typeof s.uid!=='string')return fail(400,'対象外です');
   if(s.op==='suspend'){
    if(q)await save(q,true);
    await sql("INSERT OR REPLACE INTO shrine_control(key,value) VALUES(?,?)",['block:'+s.uid,'1']);
    blocked.add(s.uid);
    await sql('UPDATE shrine_accounts SET login_hash=NULL,login_expires=0 WHERE id=?',[s.uid]);
    for(const [k,v] of online)if(v.accountId===s.uid)online.delete(k);
   }else{
    await sql('DELETE FROM shrine_control WHERE key=?',['block:'+s.uid]);blocked.delete(s.uid);
   }
  }
  if(s.op==='ability'){
   const k=s.ability;
   if(!allowed.has(k)||typeof s.uid!=='string'||(s.enabled!==undefined&&typeof s.enabled!=='boolean'))return fail(400,'権限が不正です');
   if(!q){
    const error=await editOffline(s,now);if(error)return fail(409,error);
   }else if(s.enabled!==inspect(q)[k]){
    if(q.authChanging)return fail(409,'アカウント変更中です');
    const r=ability(q,{scope:'self'},k,now);
    if(!r.body?.affected)return fail(409,k==='avatar'?'専用アバターは同時に1人までです':'時間停止中は変更できません');
    if(!await save(q,true))return fail(503,'保存に失敗しました。更新して確認してください');
   }
  }
  if(['move','heal','fireworks','questEdit'].includes(s.op)){
   if(!q)return fail(409,'接続中のみ操作できます');
   const error=control(q,s,now);if(error)return fail(409,error);
   if(!await save(q,true))return fail(503,'保存できませんでした');
  }
  if(['reset','kick'].includes(s.op)){
   if(s.uid===id||typeof s.uid!=='string')return fail(400,'対象外です');
   const manual=s.op==='reset'&&Object.hasOwn(s,'newPassword');
   if(manual&&(!lib.validPassword(s.newPassword)||!s.newPassword.trim()))return fail(400,'パスワードは8〜128文字で入力してください');
   if(q&&(q.authChanging||!await save(q,true)))return fail(409,'プレイヤーのデータ保存後に再試行してください');
   const row=(await sql('SELECT * FROM shrine_accounts WHERE id=?',[s.uid])).rows[0];
   if(!row)return fail(404,'該当なし');
   let temp='';
   if(s.op==='reset'){
    if(!manual)temp=crypto.randomBytes(12).toString('base64url');
    const salt=crypto.randomBytes(16).toString('hex'),ph=await lib.passwordHash(manual?s.newPassword:temp,salt);
    if(!(await sql('UPDATE shrine_accounts SET salt=?,password_hash=?,login_hash=NULL,login_expires=0 WHERE id=? AND password_hash=?',[salt,ph,s.uid,row.password_hash])).affected)return fail(409,'再試行してください');
   }else await db.revoke(s.uid,row.login_hash);
   for(const [k,v] of online)if(v.accountId===s.uid)online.delete(k);
   return ok(temp?{temp}:{ok:true});
  }
  const users=(await sql('SELECT a.id,a.name,a.profile_json,a.last_login,a.created_at,n.year FROM shrine_accounts a LEFT JOIN shrine_newyear n ON a.id=n.uid AND n.year=? ORDER BY a.last_login DESC',[year])).rows;
  return ok({id,name:user.name,world:state(now),users:users.map(({id,name,year,profile_json,last_login,created_at})=>{
   const q=active(id);let data={};
   if(q)data=inspect(q);else try{data=stored(JSON.parse(profile_json))}catch{}
   return {id,name,year,lastLogin:Number(last_login),created:Number(created_at),blocked:blocked.has(id),online:!!q,...data,limit:impact.grants.has(id)};
  })});
 }
 function sync(p,s,now){
  if(p.variant!==0)return;
  const world=state(now);
  p.curls={};p.wrists={};p.turns={};
  for(const side of ['left','right']){
   const q=s.turns?.[side];
   if(Array.isArray(q)&&q.length===4&&q.every(Number.isFinite)&&Math.abs(Math.hypot(...q)-1)<.01)p.turns[side]=q;
   const digits=s.curls?.[side];
   if(Array.isArray(digits)&&digits.length===5&&digits.every(v=>Number.isInteger(v)&&v>=0&&v<=10))p.curls[side]=digits;
   const w=s.wrists?.[side];
   if(Array.isArray(w)&&w.length===3&&w.every(Number.isFinite)&&Math.hypot(...w)<3){
    // Clip incoming wrist against solid geometry, leaving finger clearance.
    const v=w.slice(),n=Math.hypot(...v);if(n>1.25)for(let i=0;i<3;i++)v[i]*=1.25/n;
    for(let t=.15;t<=1;t+=.05){const a=p.pos.map((x,i)=>x+v[i]*t);
     if(a[1]<impact.floor(a[0],a[2])+.035||rects.some(b=>a[1]<b.top+.04&&Math.abs(a[0]-b.x)<b.hx+.045&&Math.abs(a[2]-b.z)<b.hz+.045)){for(let i=0;i<3;i++)v[i]*=Math.max(0,t-.07);break}
    }p.wrists[side]=v;
   }
  }
  p.snowHand=world.fight&&world.depth>.1&&['left','right'].includes(s.snowHand)&&p.wrists[s.snowHand]?s.snowHand:null;
  events=events.filter(e=>now-e.at<(e.ball?4500:65000));
  const add=e=>{events.push({...e,at:now,n:++seq});if(events.length>100)events.shift()};
  if(p.ready&&p.pos&&!p.deadUntil&&world.depth>.1){
   const [x,y,z]=p.pos;
   if(world.fight&&!p.fly&&Array.isArray(s.scoop)&&s.scoop.length===2&&s.scoop.every(Number.isFinite)&&Math.hypot(...s.scoop)<1.1&&now-(p.lastScoop||0)>650){
    p.lastScoop=now;add({scoop:true,x:x+s.scoop[0],z:z+s.scoop[1],y:y-1.65,angle:0,side:0});
   }
   if(!s.walking||p.fly)p.track=null;
   else{
    const step=s.running?.86:.59;
    const dx=p.track?x-p.track[0]:0,dz=p.track?z-p.track[1]:0,d=Math.hypot(dx,dz);
    if(!p.track||d>4){p.track=[x,z,y];p.side=-(p.side||1);add({x,z,y:y-1.65,angle:p.yaw,side:p.side})}
    else if(d>=step){
     const [ox,oz,oy]=p.track;
     for(let a=step;a<=d;a+=step){
      const f=a/d;p.track=[ox+dx*f,oz+dz*f,oy+(y-oy)*f];p.side=-(p.side||1);
      add({x:p.track[0],z:p.track[1],y:p.track[2]-1.65,angle:p.yaw,side:p.side});
     }
    }
   }
  }
  const dt=Math.min(1,Math.max(0,(now-(p.coatAt||now))/1000));p.coatAt=now;
  const sheltered=rects.some(b=>b.top>p.pos[1]+.2&&Math.abs(p.pos[0]-b.x)<b.hx&&Math.abs(p.pos[2]-b.z)<b.hz)||Math.abs(p.pos[0])<9&&p.pos[2]<-10&&p.pos[2]>-22;
  const rate=world.weather==='snow'&&!sheltered&&!p.walking?world.power*.000017:-.012;
  p.snowCoat=Math.max(0,Math.min(.065,(p.snowCoat||0)+rate*dt));
  const field=impact.sync(p,s,now);
  const play=physics.sync(p,s,now,world);p.ballRadius=play.radius;
  persist(now);
  return {field,play,coat:p.snowCoat,world,events:events.filter(e=>e.n>(s.after||0)||s.after>seq),seq};
 }
 return {api,sync,init,admin,blocked,floor:impact.floor,portalBroken:impact.portalBroken};
}
module.exports={festival,season};
