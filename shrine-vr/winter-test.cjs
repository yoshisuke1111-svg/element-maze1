// Node 24. Runs entirely with a local SQLite database, never with production credentials.
const {DatabaseSync}=require('node:sqlite'),assert=require('node:assert/strict'),crypto=require('node:crypto');
const db=new DatabaseSync(':memory:'),http=fetch;
process.env.TURSO_DATABASE_URL='https://example.invalid';process.env.TURSO_AUTH_TOKEN='test';
const pw=crypto.randomBytes(20).toString('hex'),salt=crypto.randomBytes(16).toString('hex');
process.env.SHRINE_ADMIN_HASH=salt+':'+crypto.scryptSync(pw,salt,64).toString('hex');
global.fetch=async(url,opts)=>{
 assert.equal(url,'https://example.invalid/v2/pipeline');
 const {sql,args}=JSON.parse(opts.body).requests[0].stmt;
 const stmt=db.prepare(sql),v=args.map(a=>a.type==='integer'?+a.value:a.value??null);
 const data=stmt.columns().length?stmt.all(...v):[],n=stmt.columns().length?0:stmt.run(...v).changes;
 return Response.json({results:[{type:'ok',response:{result:{affected_row_count:n,cols:stmt.columns(),rows:data.map(row=>Object.values(row).map(value=>({type:value==null?'null':'text',value})))}}}]});
};
const {server}=require('./server.cjs'),{season}=require('./winter.cjs');
const real=Date.now;Date.now=()=>Date.parse('2027-01-01T00:00:00+09:00')+real()%720000;
const avatar={model:0,height:100,expression:'neutral',hair:'default',eyes:'default',outfit:'default',skin:'default'};
async function test(){
 for(const [date,expected] of [['2026-12-31T14:59:59Z',false],['2026-12-31T15:00:00Z',true],['2027-01-07T15:00:00Z',false]])assert.equal(season(Date.parse(date)).open,expected);
 const root='http://127.0.0.1:'+server.address().port;
 for(const path of ['/admin','/admin/','/shrine/','/subjugation/','/shrine/admin/','/subjugation/admin/','/world-v2.html','/'])assert.equal((await http(root+path)).status,200);
 async function send(route,payload,status=200){
  const r=await http(root+'/api/'+route,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload)}),d=await r.json();
  assert.equal(r.status,status,route+' '+(d.error||'')+' '+r.status);return d;
 }
 await send('winter',{op:'signin',password:'incorrect'},403);
 await send('winter',{op:'list'},401);
 const panel=await http(root+'/api/winter',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({op:'signin',password:pw})});
 assert.equal(panel.status,200);
 const cookie=panel.headers.get('set-cookie').split(';')[0];
 const adm=async(op,values={})=>{
  const res=await http(root+'/api/winter',{method:'POST',headers:{'Content-Type':'application/json',cookie},body:JSON.stringify({op,...values})});
  assert.equal(res.status,200);return res.json();
 };
 assert.equal((await adm('list')).users.length,0);
 const register=name=>send('account-v2',{action:'register',name,avatar,password:'local-test-secret'});
 const a=await register('alpha'),b=await register('beta');
 await send('winter',{token:b.token,op:'claim',key:'test'},401);
 const result=await adm('list');
 assert.equal(result.users.length,2);
 await send('winter',{token:b.token,op:'list'},401);
 await send('rebuild-v2',{token:b.token,menuAction:'fly'},403);
 const presence=async(token,entry='shrine',r,extra={})=>{
  await new Promise(done=>setTimeout(done,98));
  return send('presence-v2',{token,entry,avatar,pos:[6.3,1.65,-1.6],walking:true,fly:false,yaw:0,pitch:0,variant:r?.world.variant||0,travelRevision:r?.world.revision||0,...extra});
 };
 const aa=await presence(a.token),bb=await presence(b.token);
 const ar=await presence(a.token,'shrine',aa,{snowOp:{kind:'throw',n:1},ball:[0,0,-1],turns:{left:[0,0,0,1],right:[1,1,1,1]},wrists:{left:[0.2,-.3,-.4],right:[100,0,0]}});
 assert.equal(ar.winter.play.ack,1);assert.ok(ar.winter.play.thrown,ar.winter.play.error);assert(ar.winter.play.balls.some(b=>b[0]===ar.winter.play.thrown));
 const br=await presence(b.token,'shrine',bb);assert(br.winter.play.balls.some(b=>b[0]===ar.winter.play.thrown));assert.deepEqual(br.players[0].turns,{left:[0,0,0,1]});assert(br.winter.events.some(e=>e.side));assert.deepEqual(br.players[0].wrists,{left:[0.2,-.3,-.4]});
 const lottery=await Promise.all(Array.from({length:6},()=>send('winter',{op:'draw',token:a.token})));assert(lottery.every(l=>JSON.stringify(l)===JSON.stringify(lottery[0])));
 const uid=result.users.find(u=>u.name==='beta').id;
 assert((await adm('ability',{uid,ability:'fly'})).users.find(u=>u.id===uid).fly);
 const target=async(op,data={})=>(await adm(op,{uid,...data})).users.find(u=>u.id===uid);
 const grant=async(ability,enabled=true)=>target('ability',{ability,enabled});
 for(const key of ['map','teleport','speed2','speed3','timeStop','timeScale','timeIndividual','invincible','rocket','rocketAutoDisplay','superGuard','attackRapid','attackVolley','attackSurround','avatar']){
  const u=await grant(key);assert.equal(u[key],true,key);
  if(key==='speed3')assert.equal(u.speed2,false);
  if(key==='attackSurround')assert(!u.superGuard&&!u.attackRapid&&!u.attackVolley);
 }
 const settingsRocket=await target('fireworks',{orbit:53,volley:14,refill:'slow',surround:'both'});
 assert.equal(settingsRocket.rocketOrbitCount,53);assert.equal(settingsRocket.surroundMode,'both');
 const full=await target('heal');assert.equal(full.hp,full.maxHP);
 await send('rebuild-v2',{token:a.token,menuAction:'timeScaleControl',mode:'all',enabled:true,includeSelf:true,rate:2},403);
 await send('rebuild-v2',{token:b.token,menuAction:'timeScaleControl',mode:'all',enabled:true,includeSelf:true,rate:2});
 await send('rebuild-v2',{token:b.token,menuAction:'timeScaleControl',enabled:false});
 assert.equal((await target('move',{map:4})).variant,4);
 const quest=await presence(b.token,'quest',br);assert.equal(quest.world.variant,7);
 await presence(b.token,'quest',quest);
 assert.equal((await target('questEdit',{operation:'resource',key:'gold',value:123})).quest.gold,123);
 assert.equal((await presence(b.token,'shrine',quest)).world.variant,4);
 await adm('suspend',{uid});
 await send('account-v2',{action:'login',name:'beta',password:'local-test-secret'},403);
 await adm('allow',{uid});
 assert.equal((await grant('speed2')).speed3,false);
 assert.equal((await grant('rocket',false)).rocket,false);
 const second=await send('account-v2',{action:'login',name:'beta',password:'local-test-secret'});
 const restored=await target("list");assert(restored.speed2&&!restored.rocket&&restored.attackSurround);
 const settings=await adm('save',{weather:'clear',depth:5,power:20,season:'winter',hour:10,event:false,fight:true});
 assert.equal(settings.world.open,false);
 await send('winter',{op:'draw',token:a.token},409);
 const reset=await adm('reset',{uid});await send('account-v2',{action:'resume',token:second.token},401);await send('account-v2',{action:'resume',token:b.token},401);
 const third=await send('account-v2',{action:'login',name:'beta',password:reset.temp});
 const next=crypto.randomBytes(12).toString('hex');
 await send('winter',{op:'reset',uid,newPassword:next,token:third.token},401);
 const updated=await adm('reset',{uid,newPassword:next});
 assert.deepEqual(updated,{ok:true});
 await send('account-v2',{action:'resume',token:third.token},401);
 await send('account-v2',{action:'login',name:'beta',password:reset.temp},401);
 await send('account-v2',{action:'login',name:'beta',password:next});
 const listing=await adm('list');
 assert(!JSON.stringify(listing).includes(next));
 assert(listing.users.every(u=>!('password_hash' in u||'salt' in u||'password' in u)));
 await send('account-v2',{action:'logout',token:a.token});
 const relog=await send('account-v2',{action:'login',name:'alpha',password:'local-test-secret'});
 assert.deepEqual((await send('winter',{op:'history',token:relog.token})).history,[lottery[0].fortune]);
 const pc=async op=>(await http(root+'/api/winter',{method:'POST',headers:{'Content-Type':'application/json',cookie},body:JSON.stringify({op})})).status;
 assert.equal(await pc('list'),200);assert.equal(await pc('signout'),200);assert.equal(await pc('list'),401);
 console.log('PASS: routes, role checks, reset, separation, synchronized snow, JST boundaries, 6 concurrent draws and re-login');
}
server.listen(0,'127.0.0.1',()=>test().catch(e=>{console.error(e);process.exitCode=1}).finally(()=>server.close()));
