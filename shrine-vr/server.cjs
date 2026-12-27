'use strict';
const http=require('node:http'),fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const accountLib=require('./accounts.cjs'),accountStore=accountLib.createStore();
const accountWrites=new Map(),failedAccountWrites=new Map(),accountLoads=new Map(),authAttempts=new Map();let authBusy=0;
const sessions=new Map(),sessionsV2=new Map(),TTL=12000,MAX=32,MAX_V2=12,PORT=Number(process.env.PORT)||3000;
// Each session owns its map and transition. Portals are fixed world-space
// entrances; the existing map codes authorize explicit admin moves.
const MAP_PORTALS=[
 {id:'quest-entry',from:7,to:8,x:4.1,z:12.8,arrival:[0,1.65,25],label:'討伐地への裂け目',style:'rift',selection:true},
 {id:'quest-victory',from:8,to:7,x:0,z:0,arrival:[0,1.65,48],label:'帰還の裂け目',style:'rift',victory:true},
 {id:'garden-twilight',from:0,to:4,x:24,z:42,arrival:[0,1.65,82.5],label:'通路',style:'torii'},
 {id:'twilight-garden',from:4,to:0,x:0,z:-180,arrival:[24,1.65,38],label:'神社へ',style:'torii'},
 {id:'backrooms-garden',from:2,to:0,x:45.5,z:-52.5,arrival:[0,1.65,64],label:'神社へ',style:'torii'},
 {id:'backrooms-fun',from:2,to:3,x:45.5,z:42,arrival:[-3.5,1.65,-2],label:'Fun!',style:'party'},
 {id:'fun-backrooms',from:3,to:2,x:-42,z:56,arrival:[45.5,1.65,39.4],label:'Level 0',style:'party'}
];
// One concealed floor panel per JST calendar day, shared by all players.
// Candidate panels are actual floor tiles in the three sanctuary rooms.
const SHRINE_INTERIOR={sx:1.85,sz:1.55,originZ:-8.69,x0:-4.4,z0:-14.75,dx:.88,dz:.66,cols:10,rows:5,y:1.105};
const NOCLIP_SPOTS=[[0,1],[9,1],[0,2],[9,2],[0,4],[9,4]].map(([col,row],id)=>{
 const a=SHRINE_INTERIOR;
 return {id,col,row,x:(a.x0+(col+.5)*a.dx)*a.sx,z:a.originZ+(a.z0+(row+.5)*a.dz-a.originZ)*a.sz,hx:(a.dx-.016)*a.sx/2,hz:(a.dz-.016)*a.sz/2,y:a.y};
});
const FLOOR_FALL_MS=1100;
function floorDay(now){return Math.floor((now+9*3600000)/86400000);}
function dailyFloor(now){
 const d=floorDay(now),cycle=[4,0,5,2,1,3];return NOCLIP_SPOTS[cycle[((d%cycle.length)+cycle.length)%cycle.length]];
}
function floorEntryContains(p,q){
 return !!q&&Array.isArray(p)&&p.length===3&&p.every(Number.isFinite)&&Math.abs(p[0]-q.x)<q.hx-.09&&Math.abs(p[2]-q.z)<q.hz-.09&&Math.abs(p[1]-q.y-1.65)<.16;
}
function floorFallPosition(f,now){
 const t=Math.max(0,Math.min(FLOOR_FALL_MS,(now-f.at)))/1000;
 return [f.x,f.eye-4.905*t*t,f.z];
}
let travelSeq=0,timeStopSeq=0;const timeStops=new Map(),timeStepLoss=new Map(),timeCooldowns=new Map(),TIME_RAMP_MS=1500,TIME_STOP_MS=10000,TIME_STOP_COOLDOWN=10000;
const TEST_HALF=150,TEST_CEILING=18;
const EXTRA_ROOM_SPECS={6:{half:24,ceiling:8,spawn:[0,1.65,16]},7:{half:60,ceiling:18,spawn:[0,1.65,48]},8:{half:40,ceiling:12,spawn:[0,1.65,25]}};
function quietRoom(v){return v===6||v===7;}
function extraRoom(v){return quietRoom(v)||v===8;}
function extraRoomSpec(v){return EXTRA_ROOM_SPECS[v]||null;}
function mapSpawn(v){return extraRoom(v)?extraRoomSpec(v).spawn.slice():v===5?[0,1.65,45]:v===4?[0,1.65,83]:v===2||v===3?[-3.5,1.65,-3.5]:[0,1.65,64];}
function travelReady(p,now){return !!p?.ready&&!!p.travel&&now>=p.travel.startsAt+p.travel.duration;}

const PLAYER_MAX_HP=200,ROCKET_HIT_HP=40,ROCKET_DAMAGE_RADIUS=2.15,ROCKET_PUSH_RADIUS=3.2,HP_REGEN_DELAY=10000,HP_REGEN_RATE=20;
let blastEpochSeq=0;
const QUEST_STAT_KEYS=['attack','defense','speed','health','agility','recovery','stability'];
function questStatLevel(p,k){const n=p.inventory?.questRpg?.stats?.[k];return Number.isFinite(n)?Math.max(0,Math.min(20,Math.floor(n))):0;}
function questMaxHP(p){return PLAYER_MAX_HP+10*questStatLevel(p,'health');}
function maxHP(p){return p.bot===true?5000:[7,8].includes(p.variant)?questMaxHP(p):PLAYER_MAX_HP;}
function playerHP(p){const cap=maxHP(p);return Number.isFinite(p.hp)?Math.max(0,Math.min(cap,p.hp)):cap;}
function resetBlast(p){p.blastEpoch=++blastEpochSeq;p.blastTotal=[0,0,0];p.blastUntil=0;if(p.bot)p.botVel=[0,0,0];}
function resetHealth(p){p.hp=maxHP(p);p.healAfter=0;resetBlast(p);}
function combatSnapshot(p){return {hp:Math.ceil(playerHP(p)),maxHP:maxHP(p),gold:Math.max(0,p.inventory?.questRpg?.gold||0),blastEpoch:p.blastEpoch||0,blastTotal:p.blastTotal||[0,0,0]};}
function rocketBlast(p,q,now,direct,center,dist){
 if(p.deadUntil||p.immuneUntil>now)return null;
 const damage=direct?ROCKET_HIT_HP:Math.max(0,Math.round(ROCKET_HIT_HP*(1-dist/ROCKET_DAMAGE_RADIUS)));
 if(damage>0&&!p.invincible){
  p.hp=Math.max(0,playerHP(p)-damage);p.healAfter=now+HP_REGEN_DELAY;
  if(p.hp<=0)return killInRoom(p,now);
 }
 return rocketImpulse(p,q,now,direct,center,dist);
}
function rocketImpulse(p,q,now,direct,center,dist){
 if(!p||p.deadUntil||p.immuneUntil>now)return null;
 // Each game blast contributes an independent velocity impulse. Cumulative
 // delivery prevents missed or duplicate impulses between presence snapshots.
 const strength=direct?1:Math.max(0,1-dist/ROCKET_PUSH_RADIUS);
 if(strength<=0)return null;
 const d=center.map((v,i)=>v-q.pos[i]),len=Math.hypot(...d),dir=len>.015?d.map(v=>v/len):[0,1,0];
 const resist=[7,8].includes(p.variant)?1-.02*questStatLevel(p,'stability'):1;
 const impulse=[dir[0]*7.6*strength,(dir[1]*6.2+3.1)*strength,dir[2]*7.6*strength].map(v=>v*resist);
 if(!p.blastEpoch)resetBlast(p);
 p.blastTotal=p.blastTotal.map((v,i)=>v+impulse[i]);p.blastUntil=now+2400;p.seat=null;
 if(p.bot){const v=p.botVel||(p.botVel=[0,0,0]);for(let i=0;i<3;i++)v[i]+=impulse[i];const len=Math.hypot(v[0],v[2]);if(len>13){v[0]*=13/len;v[2]*=13/len;}v[1]=Math.max(-22,Math.min(9,v[1]));}
 return null;
}
function tickHealth(p,now,dt){
 if(p.variant===7||p.variant===8||p.bot||p.deadUntil||!Number.isFinite(p.hp)||p.hp>=maxHP(p)||now<(p.healAfter||0))return;
 const healingDt=Math.min(Math.max(0,dt),Math.max(0,(now-(p.healAfter||0))/1000));
 p.hp=Math.min(maxHP(p),p.hp+HP_REGEN_RATE*healingDt);
}



const TEST_BOT_IDS=['test-mob-a','test-mob-b'],TEST_BOT_MODES=['normal','guard','rapid','volley','surround'];
let testBots=[],testBattleWinner=null,testBattlePhase='setup';
function testPartitionClosed(){return testBattlePhase==='setup';}
function testBotCombatAllowed(p){return !p.bot||testBattlePhase==='running';}
function testPartitionZ(previous,next){const side=previous<0?-1:1;return side*Math.max(.55,side*next);}
function testClamp(n){return Math.max(-TEST_HALF+.30,Math.min(TEST_HALF-.30,n));}
function testBotPosition(p,index=0){
 const a=p?.pos||[0,1.65,45],yaw=p?.yaw||0,side=index===0?-12:12;
 return [testClamp(a[0]-Math.sin(yaw)*18+Math.cos(yaw)*side),1.65,testClamp(a[2]-Math.cos(yaw)*18-Math.sin(yaw)*side)];
}
function setTestBotMode(b,mode,now){
 b.botMode=mode;b.superGuard=mode==='guard';b.superAttack=['rapid','volley','surround'].includes(mode)?mode:null;
 b.rocketNormalEnabled=mode==='normal';b.rocketOrbitCount=30;b.rocketVolleyCount=8;b.rocketRefill='normal';
 b.rocketAuto=false;b.rocketAutoVisible=mode==='normal'||mode==='guard';b.rapidEnabled=false;b.botAuto=false;b.attackNext=0;b.rocketLast=0;b.guardNext=0;b.rocketAutoNext=0;b.botNext=0;
 const count=activeRocketOrbitCount(b);
 b.rocketSlots=Array(count).fill(now);b.rocketStarts=Array(count).fill(now-rocketEmergeDuration(b.rocketRefill));
}
function makeTestBot(now,p,index,mode){
 const b={id:TEST_BOT_IDS[index],name:'NPC '+(index===0?'A':'B'),variant:5,ready:true,seen:now,last:now,life:0,deadUntil:0,immuneUntil:0,pos:[0,1.65,index===0?-12:12],yaw:index===0?Math.PI:0,pitch:0,walking:false,running:false,fly:false,bot:true,botMove:true,botAuto:false,botNext:0,botTarget:TEST_BOT_IDS[1-index],botVel:[0,0,0],avatar:{model:index===0?1:0,height:100,expression:'neutral',hair:index===0?'#8fbce4':'#d6a399',eyes:'default',outfit:index===0?'#536b85':'#92595b',skin:'default',handPose:'relaxed'},pendingThrows:[],cooldown:0,releaseAt:0,throwAt:0,seat:null,travel:{startsAt:0,duration:0}};
 resetHealth(b);setTestBotMode(b,mode,now);return b;
}
function resetTestBattle(now,p){
 const previous=testBots.map(b=>({mode:b.botMode,auto:b.botAuto,move:b.botMove,invincible:b.invincible===true}));
 testBattlePhase='setup';testBattleWinner=null;
 testBots=TEST_BOT_IDS.map((_,index)=>{
  const cfg=previous[index],bot=makeTestBot(now,p,index,cfg?.mode||'normal');
  bot.botAuto=cfg?.auto??true;bot.botMove=cfg?.move??true;bot.invincible=cfg?.invincible??false;
  return bot;
 });
 testBotAim(testBots[0],testBots[1]);testBotAim(testBots[1],testBots[0]);
 return testBots;
}
function startTestBattle(now){
 if(testBattlePhase!=='setup'||testBots.length!==2||testBots.some(b=>b.deadUntil))return false;
 testBattlePhase='running';testBattleWinner=null;
 for(const b of testBots){b.botNext=now;b.attackNext=now;b.rocketAutoNext=now;b.guardNext=now;b.rocketLast=0;}
 return true;
}
function getTestBots(now,p){if(testBots.length!==2)resetTestBattle(now,p);for(const b of testBots)b.seen=now;return testBots;}
function testBotControlSnapshot(){
 return {phase:testBattlePhase,partition:testPartitionClosed(),winner:testBattleWinner,bots:testBots.map(b=>({id:b.id,name:b.name,mode:b.botMode,auto:b.botAuto===true,move:b.botMove===true,invincible:b.invincible===true,hp:Math.ceil(playerHP(b)),maxHP:maxHP(b),pos:b.pos.slice(),dead:!!b.deadUntil}))};
}
function testBotAim(b,p){
 const d=[p.pos[0]-b.pos[0],p.pos[1]-.60-b.pos[1],p.pos[2]-b.pos[2]];
 const horizontal=Math.hypot(d[0],d[2]),aim={yaw:Math.atan2(-d[0],-d[2]),pitch:Math.atan2(d[1],horizontal),distance:Math.max(.8,Math.hypot(...d))};
 b.yaw=aim.yaw;b.pitch=aim.pitch;return aim;
}
function testBotFire(b,p,rects,now){
 if(!testBotCombatAllowed(b)||b.deadUntil||!p||p.deadUntil||b.botMode==='none')return 0;
 const aim=testBotAim(b,p);
 if(attackMode(b.superAttack))return fireSuperAttack(b,aim,rects,now);
 if(now<(b.rocketLast||0)+350)return 0;
 const slots=rocketSlots(b),ready=slots.map((t,i)=>t<=now?i:-1).filter(i=>i>=0);
 const count=Math.min(8,ready.length,fireworkCapacity());if(count<1)return 0;
 const selected=ready.slice(0,count),distance=rocketAimDistance(b,aim,rects);
 for(const i of selected)launchRocket(b,now,aim,i,distance,rects);
 scheduleRocketRefill(b,slots,selected,now);b.rocketLast=now;return count;
}

function testBotStep(b,target,rects,now,dt){
 b.seen=now;
 if(!testBotCombatAllowed(b)||b.deadUntil){b.walking=false;b.rocketAuto=false;b.rapidEnabled=false;return;}
 const v=b.botVel||(b.botVel=[0,0,0]);
 if(dt>0){
  if(b.pos[1]>1.6501||v[1]>0)v[1]=Math.max(-22,v[1]-9.81*dt);
  b.pos[0]=testClamp(b.pos[0]+v[0]*dt);b.pos[2]=testClamp(b.pos[2]+v[2]*dt);
  b.pos[1]=Math.max(1.65,Math.min(TEST_CEILING-.23,b.pos[1]+v[1]*dt));
  if(b.pos[1]<=1.6501&&v[1]<0||b.pos[1]>=TEST_CEILING-.23&&v[1]>0)v[1]=0;
  const drag=Math.exp(-(b.pos[1]<=1.6501?5.5:1.9)*dt);v[0]*=drag;v[2]*=drag;
 }
 b.walking=false;
 if(!target||target.deadUntil||testBattleWinner){b.rocketAuto=false;b.rapidEnabled=false;return;}
 const aim=testBotAim(b,target);
 if(b.botAuto&&b.botMove&&dt>0&&aim.distance>8.5){
  const dx=target.pos[0]-b.pos[0],dz=target.pos[2]-b.pos[2],len=Math.hypot(dx,dz);
  if(len>8){const step=Math.min(len-8,2.45*dt);b.pos[0]=testClamp(b.pos[0]+dx/len*step);b.pos[2]=testClamp(b.pos[2]+dz/len*step);b.walking=true;}
 }
 b.rocketAuto=b.botAuto&&(b.botMode==='normal'||b.botMode==='guard');
 b.rapidEnabled=b.botAuto&&b.botMode==='rapid'&&aim.distance<=35;b.rapidPaused=false;b.rocketAutoPaused=false;
 if(!b.botAuto||dt<=0||aim.distance>50||now<(b.botNext||0))return;
 // Full auto uses the existing player weapons. Normal and guard bots also
 // launch aimed bursts when outside their 12m automatic acquisition range.
 if(['volley','surround'].includes(b.botMode)||['normal','guard'].includes(b.botMode)&&aim.distance>10){
  if(b.botMode==='guard'&&fireworks.some(q=>interceptionThreat(b.id,q,now)&&brDistance(q.pos,b.pos)<GUARD_INTERCEPT_RANGE))return;
  if(testBotFire(b,target,rects,now)>0)b.botNext=now+(b.botMode==='surround'?3800:b.botMode==='volley'?2400:850);
 }
}
function finishTestBattle(){
 if(testBattlePhase!=='running'||testBots.length!==2||testBattleWinner)return;
 const [a,b]=testBots;if(!a.deadUntil&&!b.deadUntil)return;
 testBattleWinner=a.deadUntil&&b.deadUntil?'draw':a.deadUntil?b.id:a.id;
 testBattlePhase='finished';
 for(const q of testBots){q.rocketAuto=false;q.rapidEnabled=false;q.walking=false;}
 // End the round at a definite result. Do not allow leftover shots to kill
 // the winner after the result has been decided.
 fireworks=fireworks.filter(q=>!TEST_BOT_IDS.includes(q.owner));
}
function testBotCommand(p,s,now){
 if(p.variant!==5||!travelReady(p,now)||p.deadUntil||stopFor(5))return {status:409,error:'test room only'};
 const bots=getTestBots(now,p),a=s.botAction,who=s.botTarget||'both';
 if(now-(p.lastBotCommand||0)<130)return {status:429,error:'test command rate limit'};
 if(!['mode','start','auto','move','invincible','shoot','firework','reset','near'].includes(a)||!['both',...TEST_BOT_IDS].includes(who)||(['auto','move','invincible'].includes(a)&&typeof s.enabled!=='boolean')||(a==='mode'&&(!TEST_BOT_MODES.includes(s.mode)||who==='both')))return {status:400,error:'invalid test action'};
 if(a==='mode'&&testBattlePhase!=='setup')return {status:409,error:'prepare before changing ability'};
 if(['shoot','firework','near'].includes(a)&&testBattlePhase!=='running')return {status:409,error:'start the battle first'};
 p.lastBotCommand=now;
 const reply=launched=>({status:200,body:{testBot:testBotControlSnapshot(),launched,serverTime:now}});
 if(a==='reset'){
  fireworks=fireworks.filter(q=>!TEST_BOT_IDS.includes(q.owner));
  // Reconstruct ready NPCs, retain all configured abilities and switches.
  resetTestBattle(now,p);return reply(0);
 }
 if(a==='start'){
  if(!startTestBattle(now))return {status:409,error:'battle already started'};
  return reply(0);
 }
 let launched=0;
 for(const b of bots.filter(b=>who==='both'||b.id===who)){
  const target=bots.find(q=>q!==b);
  if(a==='mode'){const auto=b.botAuto;setTestBotMode(b,s.mode,now);b.botAuto=auto;testBotAim(b,target);}
  if(a==='auto'){b.botAuto=s.enabled;b.botNext=0;if(!s.enabled){b.rocketAuto=false;b.rapidEnabled=false;}}
  if(a==='move')b.botMove=s.enabled;
  if(a==='invincible')b.invincible=s.enabled;
  if(a==='near'&&!b.deadUntil){b.pos=testBotPosition(p,TEST_BOT_IDS.indexOf(b.id));b.botVel=[0,0,0];b.walking=false;testBotAim(b,target);}
  if(a==='shoot')launched+=testBotFire(b,target,brRects(),now);
  if(a==='firework'&&!b.deadUntil&&!target.deadUntil&&now>=(b.cooldown||0)&&fireworkCapacity()>0){b.normalAim=testBotAim(b,target);b.throwAt=now;b.releaseAt=now+650;b.cooldown=now+2100;launched++;}
 }
 return reply(launched);
}


/* Server-authoritative EASY quest arena. One shared quest per arena, independent from the reception room. */
const EASY_QUESTS=[[10,0,0],[0,10,0],[0,0,10],[3,5,5],[6,6,6]];
const QUEST_TYPES=['slime','eye','crystal'];
const QUEST_STATS={slime:{hp:50,def:3},eye:{hp:60,def:1},crystal:{hp:100,def:5}};
const HARD_QUEST=Object.freeze({number:6,name:'百眼の蛾（仮）',hp:780,def:12,reward:50000,exp:6000});
const HARD_ROCKS=[[-19,-12,3.2,2.8,5.6],[18,-3,3.1,3.5,4.8],[-11,15,3.7,2.7,4.5],[-5,-23,1.8,1.6,2.6],[13,18,2,1.7,2.8],[25,24,1.7,2,2.4],[-27,8,1.2,1.4,1.35],[4,6,1.1,1.3,1],[9,-17,1.4,1.1,1.45]];
const HARD_ROCK_RECTS=HARD_ROCKS.map(([x,z,hx,hz,top])=>({x,z,hx,hz,top,bottom:0}));
const MOTH=Object.freeze({capacity:30,volley:6,damage:18,speed:12,interval:3000,refill:400,interceptInterval:2000,homing:3});
function questRocks(){return questRun?.difficulty==='HARD'?HARD_ROCK_RECTS:[];}
function questEnemyCenter(e){return [e.pos[0],(e.pos[1]||0)+(e.type==='boss'?1.8:e.type==='slime'?.55:1.18),e.pos[2]];}
function questMeleeReach(e,p,range){return Math.hypot(e.pos[0]-p.pos[0],e.pos[2]-p.pos[2])<=range&&(e.type!=='boss'||Math.abs(questEnemyCenter(e)[1]-(p.pos[1]-.55))<=1.65&&brClear([p.pos[0],p.pos[1]-.55,p.pos[2]],questEnemyCenter(e),questRocks(),.02));}
function mothSlotPosition(e,i,now){
 const row=Math.floor(i/10),a=(i%10+row/3)*Math.PI/5+(now*.001*.48)%(Math.PI*2),r=2.45+row*.34;
 return [e.pos[0]+Math.cos(a)*r,e.pos[1]+.9+row*.45,e.pos[2]+Math.sin(a)*r];
}
function mothTakeSlot(e,now,target=null){
 let i=e.rocketReady.findIndex(t=>t<=now);
 if(target&&i>=0){let best=Infinity;for(let j=0;j<e.rocketReady.length;j++)if(e.rocketReady[j]<=now){const pos=mothSlotPosition(e,j,now),d=Math.hypot(...target.map((v,k)=>v-pos[k]));if(d<best&&brClear(pos,target,questRocks(),.035)){best=d;i=j;}}}
 if(i<0)return -1;
 e.refillAt=Math.max(now,e.refillAt||now)+MOTH.refill;e.rocketReady[i]=e.refillAt;return i;
}
function mothLaunch(e,i,point,now,extra={}){
 const center=questEnemyCenter(e),slot=mothSlotPosition(e,i,now),origin=brClear(center,slot,questRocks(),.04)?slot:center;
 const v=point.map((x,k)=>x-origin[k]),n=Math.hypot(...v)||1;
 if(extra.interceptId){
  questRun.shots.push({id:'qshot-'+(++questShotSeq),kind:'rocket',bossShot:true,owner:e.id,pos:origin,vel:v.map(x=>x/n*18),raw:MOTH.damage,until:now+1800,reflected:false,...extra});
 }else if(extra.fireworkTarget!==undefined){
  const key='s:'+extra.fireworkTarget;
  fireworks.push({id:++gameSeq,owner:e.id,at:now,explodeAt:now+2200,pos:origin,vel:v.map(x=>x/n*20),rocket:true,guardIntercept:true,mothGuard:true,bounces:0,autoKey:key,homingKey:key});
 }else{
  fireworks.push({id:++gameSeq,owner:e.id,at:now,explodeAt:now+4500,pos:origin,vel:v.map(x=>x/n*MOTH.speed),rocket:true,mothAttack:true,mothTarget:extra.target,bounces:0});
 }
}
const QUEST_EXP={slime:1,eye:2,crystal:3,boss:HARD_QUEST.exp};
const QUEST_WEAPONS={sword:{price:5,damage:25,delay:650,range:2.55},bow:{price:8,damage:30,delay:900,range:32},magic:{price:10,damage:38,delay:1200,range:25}};
const QUEST_FACILITIES=[["accept",0,15,13,10,4.6,"討伐ギルド","#79532f"],["shop",-22,34,9,7,3.8,"商店・薬屋","#45604a"],["forge",22,28,11,8,4.1,"鍛冶工房","#754936"],["train",-20,3,14,10,4.4,"訓練道場","#46616a"]];
const QUEST_STATIONS=Object.fromEntries(QUEST_FACILITIES.map(([key,x,z])=>[key,[x,z]]));
function questFacilityRects(){
 const result=[],add=(x,z,hx,hz,top)=>result.push({x,z,hx,hz,top,bottom:0});
 for(const [key,x,z,w,d,wall] of QUEST_FACILITIES){
  const front=z+1.6,back=front-d,mid=(front+back)/2;
  for(const side of [-1,1]){
   add(x+side*(w/2-.17),mid,.17,d/2,wall);
   const width=(w-3.6)/2;add(x+side*(1.8+width/2),front,width/2,.17,wall);
  }
  add(x,back,w/2,.17,wall);
  add(x,z-.65,Math.min(2.6,w*.29),.47,key==='accept'?1.00:1.12);
 }
 return result;
}
const QUEST_CAMP_RECTS=questFacilityRects();
let questRun=null,questSequence=0,questShotSeq=0,questFxSeq=0;
const questCamp={shots:[],fx:[]};const QUEST_ROCKET={price:100,damage:40,range:32,refill:3000};
function questShotSpace(v){return v===7?questCamp:v===8?questRun:null;}
function questCanFire(p){return p.variant===7||p.variant===8&&questRun&&!questRun.completed;}
function questRocketOwned(p){return Object.hasOwn(questProfile(p).owned,'rocket');}
function questRocketInFlight(p){return (world.variant===p.variant?fireworks:roomStates.get(p.variant)?.fireworks||[]).some(q=>q.questSingle&&q.owner===p.id&&!q.exploded);}
function questRocketReady(p,now){return questRocketOwned(p)&&now>=(p.questRocketReadyAt||0);}
function questWorldFX(space,pos,kind,now){if(!space)return;space.fx.push({id:++questFxSeq,kind,at:now,pos:pos.slice()});if(space.fx.length>48)space.fx.shift();}
function questImpact(e,kind,now){if(!questRun)return;const fx=questRun.fx||(questRun.fx=[]);fx.push({id:++questFxSeq,kind,at:now,pos:questEnemyCenter(e)});while(fx.length>48)fx.shift();}
function questProfile(p){
 p.inventory=p.inventory||{};
 if(!p.inventory.questRpg||p.inventory.questRpg.version!==1)p.inventory.questRpg={version:1,gold:0,exp:0,potions:1,weapon:'sword',owned:{sword:0},stats:{attack:0,defense:0,speed:0}};
 const q=p.inventory.questRpg;
 if(!q.stats||typeof q.stats!=='object')q.stats={};for(const k of QUEST_STAT_KEYS)q.stats[k]=questStatLevel(p,k);
 if(!q.hands||typeof q.hands!=='object')q.hands={right:q.weapon==='bow'?'bow':Object.hasOwn(q.owned,q.weapon)?q.weapon:'sword',left:q.weapon==='bow'?'bow':null};
 const valid=k=>k==='potion'?q.potions>0:typeof k==='string'&&Object.hasOwn(QUEST_WEAPONS,k)&&Object.hasOwn(q.owned,k);
 for(const h of ['right','left'])if(!valid(q.hands[h]))q.hands[h]=null;
 if(q.hands.right==='bow'||q.hands.left==='bow'){q.hands.right='bow';q.hands.left='bow';}
 else if(q.hands.right&&q.hands.right===q.hands.left)q.hands.left=null;
 q.weapon=[q.hands.right,q.hands.left].find(k=>k&&Object.hasOwn(QUEST_WEAPONS,k))||null;
 return q;
}
const QUEST_LIVES=3;
function questStartAttempt(p,now){
 p.questAttempt={remaining:QUEST_LIVES,entryHP:Math.max(1,playerHP(p)),startedAt:now,number:questRun?.number||0};
 p.questGameOverAt=0;
}
function questLoseLife(p,now){
 if(!p.questAttempt)questStartAttempt(p,now);
 p.questAttempt.remaining=Math.max(0,p.questAttempt.remaining-1);
}
function questRespawn(p,now){
 if(p.variant!==8||!p.deadUntil||p.deadUntil>now)return false;
 const attempt=p.questAttempt;
 if(!attempt||attempt.remaining<=0){
  if(stopFor(8)||stopFor(7))return false;
  const hp=p.hp;p.hp=1;
  if(!beginTravel(p,7,now,mapSpawn(7),'quest-gameover')){p.hp=hp;return false;}
  p.questGameOverAt=now;p.life=(p.life||0)+1;questSave(p);return true;
 }
 p.deadUntil=0;p.hp=Math.max(1,Math.min(maxHP(p),attempt.entryHP));p.healAfter=0;resetBlast(p);questResetActions(p);
 p.life=(p.life||0)+1;p.pos=mapSpawn(8).slice();p.lastStable={variant:8,pos:p.pos.slice()};p.immuneUntil=now+3200;
 p.fly=false;p.walking=false;p.running=false;p.seat=null;questSave(p);return true;
}
function questShiftPlayer(p,delta){
 for(const k of ['questEquipAt','questSwingAt','questSwingHitAt','questShotAt','questDrawAt','questHealAt','questHealedAt','questRocketReadyAt','questRocketAt'])shiftTimer(p,k,delta);
 for(const k of ['questPendingHit','questPendingShot','questPendingHeal'])if(p[k])shiftTimer(p[k],'at',delta);
 for(const k of Object.keys(p.questReady||{}))shiftTimer(p.questReady,k,delta);
}
function questShiftWorld(v,delta){
 if(v!==7&&v!==8||!delta)return;
 const space=questShotSpace(v);if(!space)return;
 for(const s of space.shots||[])shiftTimer(s,'until',delta);
 for(const fx of space.fx||[])shiftTimer(fx,'at',delta);
 for(const e of space.enemies||[]){
  for(const k of ['next','beamUntil','beamTick','flashUntil','attackAt','hitAt','refillAt','flightAt','interceptAt','windupAt'])shiftTimer(e,k,delta);
  if(e.rocketReady)e.rocketReady=e.rocketReady.map(t=>t>0?t+delta:t);
 }
}
function questPose(p){
 if(p.variant!==7&&p.variant!==8)return null;
 const q=questProfile(p);return {hands:{...q.hands},equipAt:p.questEquipAt||0,equipHand:p.questEquipHand||'right',swingAt:p.questSwingAt||0,swingHand:p.questSwingHand||'right',swingYaw:p.questSwingYaw||0,swingHitAt:p.questSwingHitAt||0,shotAt:p.questShotAt||0,shotHand:p.questShotHand||'right',shotKind:p.questShotKind||null,healAt:p.questHealAt||0,healHand:p.questHealHand||'left',healedAt:p.questHealedAt||0,drawAt:p.questDrawAt||0,rocketOwned:Object.hasOwn(q.owned,'rocket'),rocketReadyAt:p.questRocketReadyAt||0,rocketInFlight:questRocketInFlight(p),rocketAt:p.questRocketAt||0};
}
function questState(p){
 const pose=questPose(p);if(!pose)return null;
 const q=questProfile(p);return {...q,...pose,owned:{...q.owned},stats:{...q.stats},maxHP:maxHP(p),ready:{...(p.questReady||{})},lives:p.variant===8?(p.questAttempt?.remaining??QUEST_LIVES):null,entryHP:p.variant===8?(p.questAttempt?.entryHP??playerHP(p)):null,gameOverAt:p.questGameOverAt||0,selectedQuest:p.variant===7?(p.questSelection||0):0};
}
function questSave(p){if(p.accountId)queueProfile(p,true);}
function questStationDistance(point,station){
 const f=QUEST_FACILITIES.find(f=>f[0]===station);if(!f)return Infinity;
 const [,x,z,w]=f,hx=Math.min(2.6,w*.29);
 return Math.hypot(Math.max(0,Math.abs(point[0]-x)-hx),Math.max(0,Math.abs(point[2]-(z-.65))-.47));
}
function questNear(p,station){return p.variant===7&&questStationDistance(p.pos,station)<=3.05;}
function questPower(p,kind){const q=questProfile(p);return QUEST_WEAPONS[kind].damage+4*(q.owned[kind]||0)+2*q.stats.attack;}
function questCooldown(p,kind){return Math.max(kind==='sword'?380:550,Math.round(QUEST_WEAPONS[kind].delay/(1+questProfile(p).stats.speed*.08)));}
function questHandFor(p,kind){const h=questProfile(p).hands;return h.right===kind?'right':h.left===kind?'left':null;}
function questBusy(p,hand){return (p.questPendingHeal&&p.questPendingHeal.hand===hand)||(p.questPendingShot&&p.questPendingShot.hand===hand)||(p.questPendingHit&&p.questPendingHit.hand===hand);}
function questSetHand(p,hand,kind,now){
 const q=questProfile(p),other=hand==='right'?'left':'right';if(!['right','left'].includes(hand))return false;
 if(kind!==null&&kind!=='potion'&&(!Object.hasOwn(QUEST_WEAPONS,kind)||!Object.hasOwn(q.owned,kind)))return false;
 if(kind==='potion'&&q.potions<=0)return false;
 if(questBusy(p,hand)||questBusy(p,other))return false;
 if(q.hands.right==='bow'||q.hands.left==='bow'){q.hands.right=null;q.hands.left=null;}
 if(kind==='bow'){q.hands.right='bow';q.hands.left='bow';}
 else{if(kind&&q.hands[other]===kind)q.hands[other]=null;q.hands[hand]=kind;}
 p.questDrawAt=0;p.questEquipAt=now;p.questEquipHand=hand;questProfile(p);return true;
}
function questAutoSword(p,now){
 const hand=questHandFor(p,'sword'),ready=p.questReady||(p.questReady={});
 if(!hand||p.deadUntil||p.rocketAutoPaused||p.rapidPaused&&stopFor(p.variant)?.owner!==p.id||questBusy(p,hand)||now<(ready.sword||0)||now-(p.questEquipAt||0)<280||Math.abs(p.pos[1]-1.65)>1.5)return;
 const hit=questEnemies().filter(e=>questMeleeReach(e,p,2.55)).sort((a,b)=>Math.hypot(a.pos[0]-p.pos[0],a.pos[2]-p.pos[2])-Math.hypot(b.pos[0]-p.pos[0],b.pos[2]-p.pos[2]))[0];
 if(!hit)return;
 ready.sword=now+questCooldown(p,'sword');p.questSwingAt=now;p.questSwingHand=hand;p.questSwingYaw=Math.atan2(p.pos[0]-hit.pos[0],p.pos[2]-hit.pos[2]);
 p.questPendingHit={hand,id:hit.id,at:now+155,raw:questPower(p,'sword')};
}
function questFire(p,aim,now,hand){
 const q=questProfile(p);if(!['right','left'].includes(hand))hand=['bow','magic'].includes(q.hands.right)?'right':'left';
 const kind=q.hands[hand],ready=p.questReady||(p.questReady={});
 if(!['bow','magic'].includes(kind)||!validAim(aim)||questBusy(p,hand)||now<(ready[kind]||0)||now-(p.questEquipAt||0)<200)return false;
 if(kind==='bow'&&(!p.questDrawAt||now-p.questDrawAt<200||now-p.questDrawAt>15000))return false;
 ready[kind]=now+questCooldown(p,kind);p.questShotAt=now;p.questShotHand=hand;p.questShotKind=kind;p.questDrawAt=0;
 p.questPendingShot={hand,kind,aim:{yaw:aim.yaw,pitch:aim.pitch},at:now+(kind==='bow'?65:310),raw:questPower(p,kind)};
 return true;
}
function questLaunch(p,a,now){
 const {kind,aim}=a,w=QUEST_WEAPONS[kind],d=[-Math.sin(aim.yaw)*Math.cos(aim.pitch),Math.sin(aim.pitch),-Math.cos(aim.yaw)*Math.cos(aim.pitch)],speed=kind==='bow'?23:15;
 const side=kind==='bow'?0:a.hand==='right'?.27:-.27,rx=Math.cos(aim.yaw),rz=-Math.sin(aim.yaw);
 const space=questShotSpace(p.variant);if(!space)return;
 space.shots.push({id:'qshot-'+(++questShotSeq),kind,owner:p.id,pos:[p.pos[0]+d[0]*.65+rx*side,p.pos[1]-.20+d[1]*.65,p.pos[2]+d[2]*.65+rz*side],vel:d.map(x=>x*speed),raw:a.raw,until:now+1000*w.range/speed,reflected:false});
}
function questAdvance(p,now){
 if(p.deadUntil){p.questPendingHeal=null;p.questPendingHit=null;p.questPendingShot=null;p.questDrawAt=0;return;}
 const q=questProfile(p),h=p.questPendingHit,s=p.questPendingShot,a=p.questPendingHeal;
 if(p.questDrawAt&&now-p.questDrawAt>15000)p.questDrawAt=0;
 if(h&&now>=h.at){p.questPendingHit=null;if(p.variant===8&&questRun&&!questRun.completed&&q.hands[h.hand]==='sword'){
  const e=questEnemies().find(e=>e.id===h.id);if(e&&questMeleeReach(e,p,2.85)&&Math.abs(p.pos[1]-1.65)<1.5){p.questSwingHitAt=now;questDamage(e,h.raw,'melee',p,now);}
 }}
 if(s&&now>=s.at){p.questPendingShot=null;if(questCanFire(p)&&q.hands[s.hand]===s.kind)questLaunch(p,s,now);}
 if(a&&now>=a.at){p.questPendingHeal=null;if(q.hands[a.hand]==='potion'&&q.potions>0&&playerHP(p)<maxHP(p)){
  q.potions--;q.hands[a.hand]=null;p.hp=Math.min(maxHP(p),playerHP(p)+60+5*questStatLevel(p,'recovery'));p.questHealedAt=now;questProfile(p);questSave(p);
 }}
}
function questResetActions(p){p.questPendingHeal=null;p.questPendingHit=null;p.questPendingShot=null;p.questDrawAt=0;p.questSwingAt=0;p.questShotAt=0;p.questHealAt=0;p.questHealedAt=0;p.questEquipAt=0;p.questSwingHitAt=0;p.questReady={};}

function questSinglePosition(p,now){const a=p.yaw||0,[x,y,z]=rocketLayoutAt(0),zz=z+.05*Math.sin(now*.0017);return [p.pos[0]+Math.cos(a)*x-Math.sin(a)*zz,p.pos[1]+y+.037*Math.sin(now*.003),p.pos[2]-Math.sin(a)*x-Math.cos(a)*zz];}
function questRocketFire(p,aim,now){
 if(!questCanFire(p)||!questRocketReady(p,now)||!validAim(aim))return false;
 return withRoom(p.variant,()=>{
  const rects=brRects();if(fireworkCapacity()<=0)return false;
  let start=questSinglePosition(p,now);if(!brClear(p.pos,start,rects,.075))start=p.pos.slice();
  const target=rocketSpreadTarget(p.pos,aim,rocketAimDistance(p,aim,rects)),v=target.map((x,i)=>x-start[i]),n=Math.hypot(...v)||1;
  p.questRocketAt=now;p.questRocketReadyAt=now+QUEST_ROCKET.refill;
  fireworks.push({id:++gameSeq,owner:p.id,at:now,explodeAt:now+ROCKET_FLIGHT_MS,pos:start,vel:v.map(x=>x/n*manualRocketSpeed()),rocket:true,questSingle:true,bounces:0});
  return true;
 });
}
function questRockHit(a,b,rocks){
 let best=Infinity;for(const r of rocks){const t=brRayRect(a,b,r,.035);if(t!==null&&t<best)best=t;}return best;
}
function questMothBurst(space,shot,point,people,now,direct=null){
 questWorldFX(space,point,'rocket',now);
 for(const p of people){
  if(p.deadUntil||p.immuneUntil>now)continue;
  const center=[p.pos[0],p.pos[1]-.55,p.pos[2]],dist=Math.hypot(...center.map((v,i)=>v-point[i]));
  const hit=p===direct;
  if(!hit&&(dist>=ROCKET_PUSH_RADIUS||!brClear(point,center,questRocks(),.015)))continue;
  if(hit)questDamagePlayer(p,shot.raw,now);
  else if(dist<1.8)questDamagePlayer(p,Math.max(1,Math.round(shot.raw*(1-dist/1.8))),now);
  rocketImpulse(p,{pos:point},now,hit,center,dist);
 }
}
function questMothShotTick(space,s,dt,people,now){
 const rocks=questRocks();
 if(s.interceptId){
  const target=space.shots.find(q=>q.id===s.interceptId&&!q.destroyed&&!q.bossShot&&now<q.until);
  if(!target){return false;}
  const a=s.pos,delta=target.pos.map((v,i)=>v-a[i]),lead=rocketInterceptLead(delta,target.vel,18,.8),aim=delta.map((v,i)=>v+target.vel[i]*lead),n=Math.hypot(...aim)||1;s.vel=aim.map(v=>v/n*18);
  const d=s.vel.map(v=>v*dt),b=a.map((v,i)=>v+d[i]),wall=questRockHit(a,b,rocks);
  const contact=interceptionContact(a,d,target,dt,.60);
  if(contact&&contact.t<=wall){
   if(target.kind==='rocket'){
    const n=contact.n,closing=s.vel.reduce((sum,v,i)=>sum+(v-target.vel[i])*n[i],0);
    target.vel=target.vel.map((v,i)=>v+.65*closing*n[i]);target.pos=contact.at.slice();target.guardDeflectUntil=now+1500;target.stepRemaining=dt*(1-contact.t);
   }else target.destroyed=true;
   questWorldFX(space,contact.at,'intercept',now);return false;
  }
  if(wall<=1){questWorldFX(space,a.map((v,i)=>v+d[i]*wall),'rocket',now);return false;}
  s.pos=b;return Math.abs(b[0])<39.8&&Math.abs(b[2])<39.8&&b[1]>.05&&b[1]<11.9;
 }
 const target=people.find(p=>p.id===s.target&&!p.deadUntil&&p.immuneUntil<=now);
 if(target){const center=[target.pos[0],target.pos[1]-.55,target.pos[2]],d=center.map((v,i)=>v-s.pos[i]),n=Math.hypot(...d);if(n>1e-5&&n<=MOTH.homing&&brClear(s.pos,center,rocks,.015))s.vel=d.map(v=>v/n*MOTH.speed);}
 const a=s.pos,d=s.vel.map(v=>v*dt),b=a.map((v,i)=>v+d[i]);let t=questRockHit(a,b,rocks),victim=null;
 for(const p of people){if(p.deadUntil||p.immuneUntil>now)continue;const r={x:p.pos[0],z:p.pos[2],hx:.33,hz:.33,bottom:p.pos[1]-1.65,top:p.pos[1]+.15};const hit=brRayRect(a,b,r,.04);if(hit!==null&&hit<t){t=hit;victim=p;}}
 if(t<=1){const point=a.map((v,i)=>v+d[i]*Math.max(0,t-.0005));questMothBurst(space,s,point,people,now,victim);return false;}
 if(Math.abs(b[0])>=39.8||Math.abs(b[2])>=39.8||b[1]<=.05||b[1]>=11.9){questWorldFX(space,a,'rocket',now);return false;}
 s.pos=b;return true;
}
function questShotTick(now,dt,people,space=questRun){
 if(!space||!space.shots||dt<=0)return;
 const practice=space===questCamp,keep=[],bound=practice?59.8:39.8;
 if(practice&&!people.length){space.shots=[];space.fx=[];return;}
 for(const s of space.shots.slice().sort((a,b)=>Number(!!b.interceptId)-Number(!!a.interceptId))){
  if(s.destroyed)continue;
  if(now>=s.until){if(s.kind!=='bow'&&!s.interceptId)questWorldFX(space,s.pos,s.kind==='rocket'?'rocket':'hit',now);continue;}
  if(s.bossShot){if(questMothShotTick(space,s,dt,people,now))keep.push(s);continue;}
  if(!practice&&s.kind==='rocket'&&!s.reflected&&!(s.guardDeflectUntil>now)){
   const target=questEnemies().map(e=>({e,d:Math.hypot(...questEnemyCenter(e).map((v,i)=>v-s.pos[i]))})).filter(x=>x.d<3).sort((a,b)=>a.d-b.d)[0];
   if(target){const v=questEnemyCenter(target.e).map((x,i)=>x-s.pos[i]),n=Math.hypot(...v)||1;s.vel=v.map(x=>x/n*19);}
  }
  const moveDt=s.stepRemaining??dt;delete s.stepRemaining;const a=s.pos,b=a.map((x,i)=>x+s.vel[i]*moveDt),d=b.map((x,i)=>x-a[i]),len2=d.reduce((n,x)=>n+x*x,0)||1;
  let best=null,bt=2;
  const test=(obj,center,r)=>{const t=Math.max(0,Math.min(1,center.reduce((n,x,i)=>n+(x-a[i])*d[i],0)/len2));if(t<bt&&Math.hypot(...center.map((x,i)=>x-a[i]-d[i]*t))<=r){best=obj;bt=t;}};
  if(!practice&&s.reflected){const p=people.find(x=>x.id===s.owner&&!x.deadUntil);if(p)test(p,[p.pos[0],p.pos[1]-.55,p.pos[2]],.72);}
  else if(!practice)for(const e of questEnemies())test(e,questEnemyCenter(e),e.type==='boss'?1.25:e.type==='slime'?.7:.8);
  const rockT=practice?Infinity:questRockHit(a,b,questRocks());
  if(rockT<=1&&rockT<=bt){if(s.kind!=='bow')questWorldFX(space,a.map((v,i)=>v+d[i]*rockT),s.kind==='rocket'?'rocket':'hit',now);continue;}
  if(best){
   s.pos=a.map((x,i)=>x+d[i]*bt);const owner=people.find(x=>x.id===s.owner);
   if(s.reflected){questDamagePlayer(best,s.raw,now);continue;}
   if(best.type==='crystal'&&Math.random()<.8){
    best.flashUntil=now+350;questImpact(best,'block',now);if(!owner)continue;
    const v=[owner.pos[0]-s.pos[0],owner.pos[1]-.55-s.pos[1],owner.pos[2]-s.pos[2]],n=Math.hypot(...v)||1,sp=Math.hypot(...s.vel);s.vel=v.map(x=>x/n*sp);s.reflected=true;s.until=now+3500;keep.push(s);continue;
   }
   if(s.kind==='rocket')questWorldFX(space,s.pos,'rocket',now);questDamage(best,s.raw,'remote',owner,now,true);continue;
  }
  s.pos=b;if(Math.abs(b[0])<bound&&Math.abs(b[2])<bound&&b[1]>.05&&b[1]<(practice?24:11.9))keep.push(s);else if(s.kind!=='bow')questWorldFX(space,[Math.max(-bound,Math.min(bound,b[0])),Math.max(.05,Math.min(practice?24:11.9,b[1])),Math.max(-bound,Math.min(bound,b[2]))],s.kind==='rocket'?'rocket':'hit',now);
 }
 space.shots=space.completed?[]:keep.filter(s=>!s.destroyed);
}
function questPeople(){return [...sessionsV2.values()].filter(p=>p.variant===8);}
function questEnemies(){return questRun?questRun.enemies.filter(e=>e.hp>0):[];}
function newQuest(index,now){
 if(index===HARD_QUEST.number){const e={id:'quest-'+(++questSequence),type:'boss',hp:HARD_QUEST.hp,maxHP:HARD_QUEST.hp,def:HARD_QUEST.def,pos:[0,0,-9],yaw:0,next:now+3500,flightAt:now,refillAt:now,interceptAt:now,rocketReady:Array(30).fill(now),windupAt:0,flashUntil:0};return {number:index,difficulty:'HARD',reward:HARD_QUEST.reward,name:HARD_QUEST.name,total:1,enemies:[e],shots:[],fx:[],completed:false,startedAt:now};}
 const enemies=[],total=EASY_QUESTS[index-1].reduce((a,b)=>a+b,0);
 for(let kind=0;kind<3;kind++)for(let j=0;j<EASY_QUESTS[index-1][kind];j++){
  const type=QUEST_TYPES[kind],stats=QUEST_STATS[type],i=enemies.length,a=i*Math.PI*2/total+.21,r=12+(i%3)*3.4;
  enemies.push({id:'quest-'+(++questSequence),type,hp:stats.hp,maxHP:stats.hp,def:stats.def,pos:[Math.cos(a)*r,0,Math.sin(a)*r-5],yaw:0,next:now+1000+(i%5)*260,phase:0,beam:null,beamUntil:0,beamTick:0,beamAngle:0,beamPitch:0,flashUntil:0});
 }
 return {number:index,total,enemies,shots:[],fx:[],completed:false,startedAt:now};
}
function questSnapshot(v,now){
 const run=questRun,hard=run?.difficulty==='HARD',boss=hard?run.enemies[0]:null;
 const base=run?{number:run.number,difficulty:hard?'HARD':'EASY',name:hard?run.name:null,reward:hard?run.reward:run.number+10,total:run.total,left:QUEST_TYPES.map(type=>run.enemies.filter(e=>e.type===type&&e.hp>0).length),bossLeft:boss&&boss.hp>0?1:0,bossHP:boss?Math.ceil(boss.hp):null,bossMaxHP:boss?.maxHP??null,completed:run.completed,players:questPeople().length}:{number:0,difficulty:'EASY',total:0,left:[0,0,0],completed:false,players:0};
 if(v===7)return {...base,shots:questCamp.shots.map(s=>({id:s.id,kind:s.kind,pos:s.pos,vel:s.vel,reflected:false})),fx:questCamp.fx.filter(e=>now-e.at<1100),enemies:[]};
 if(!run)return null;
 return {...base,fx:(run.fx||[]).filter(e=>now-e.at<1100),shots:(run.shots||[]).map(s=>({id:s.id,kind:s.kind,pos:s.pos,vel:s.vel,reflected:s.reflected,interceptor:!!s.interceptId})),enemies:questEnemies().map(e=>({id:e.id,type:e.type,hp:Math.ceil(e.hp),maxHP:e.maxHP,pos:e.pos,yaw:e.yaw,beam:e.beam,attackAt:e.attackAt||0,flash:e.flashUntil>now,...(e.type==='boss'?{rocketSlots:e.rocketReady.map(t=>t<=now),airborne:e.pos[1]>.35,charging:e.windupAt>0&&now<e.windupAt}: {})}))};
}
function questDamagePlayer(p,amount,now){
 if(!p||p.invincible===true||p.deadUntil||p.immuneUntil>now)return;
 p.hp=Math.max(0,playerHP(p)-Math.max(1,amount-questProfile(p).stats.defense));p.healAfter=now+HP_REGEN_DELAY;
 if(p.hp<=0)killInRoom(p,now);
}
function questDamage(e,raw,kind,p,now,force=false){
 if(!e||e.hp<=0)return false;
 if(!force&&e.type==='crystal'&&Math.random()<.8){e.flashUntil=now+350;questImpact(e,'block',now);if(kind==='remote')questDamagePlayer(p,raw,now);return false;}
 e.hp=Math.max(0,e.hp-Math.max(1,raw-e.def));e.hitAt=now;questImpact(e,e.hp<=0?'defeat':kind==='melee'?'slash':'hit',now);if(e.hp<=0){e.beam=null;if(p){questProfile(p).exp+=QUEST_EXP[e.type]||0;questSave(p);}}
 if(questRun&&!questRun.completed&&!questEnemies().length){questRun.completed=true;if(questRun.difficulty==='HARD'){for(const q of fireworks)if(q.mothAttack||q.mothGuard)q.exploded=true;}for(const member of questPeople()){if(!member.deadUntil){questProfile(member).gold+=questRun.reward??questRun.number+10;questSave(member);}}}
 return true;
}
function questExplosion(q,hit,now,rects){
 if(q.mothAttack){
  if(questRun&&!questRun.completed)for(const p of questPeople()){
   if(p.deadUntil||p.immuneUntil>now)continue;
   const center=[p.pos[0],p.pos[1]-.55,p.pos[2]],dist=brDistance(q.pos,center);
   const direct=p===hit,clear=direct||dist<ROCKET_PUSH_RADIUS&&brClear(q.pos,center,rects,.015);
   if(!clear)continue;
   if(direct)questDamagePlayer(p,MOTH.damage,now);
   else if(dist<1.8)questDamagePlayer(p,Math.max(1,Math.round(MOTH.damage*(1-dist/1.8))),now);
   rocketImpulse(p,q,now,direct,center,dist);
  }
  return;
 }
 const owner=questPeople().find(p=>p.id===q.owner);
 if(q.questReflect){
  const p=questPeople().find(p=>p.id===q.questReflect);
  if(p){const center=[p.pos[0],p.pos[1]-.65,p.pos[2]],dist=brDistance(q.pos,center),direct=hit===p;if(direct||dist<ROCKET_PUSH_RADIUS&&brClear(q.pos,center,rects,.015)){if(direct||dist<2.15)questDamagePlayer(p,40,now);rocketImpulse(p,q,now,direct,center,dist);}}
  return;
 }
 if(!owner)return;
 for(const e of questEnemies()){
  const center=questEnemyCenter(e),dist=brDistance(q.pos,center);
  if(e===hit||dist<2.15&&brClear(q.pos,center,rects)){
   const raw=e===hit?40:Math.max(1,Math.round((q.rocket?40:30)*(1-dist/2.15)));
   questDamage(e,raw,'remote',owner,now,e===hit&&q.questCrystalChecked===true);
  }
 }
}
function questReflect(q,e,now){
 if(e.type!=='crystal')return false;
 q.questCrystalChecked=true;
 if(Math.random()>=.8)return false;
 const p=questPeople().find(p=>p.id===q.owner);
 if(!p)return false;
 e.flashUntil=now+350;q.questReflect=p.id;q.owner='quest-reflect:'+e.id;q.autoKey=null;q.homingKey='p:'+p.id;q.surround=false;q.surroundTarget=null;q.guardIntercept=false;q.questCrystalChecked=false;q.at=now;q.explodeAt=now+4000;
 const d=[p.pos[0]-q.pos[0],p.pos[1]-.65-q.pos[1],p.pos[2]-q.pos[2]],n=Math.hypot(...d)||1,speed=Math.max(8,Math.hypot(...q.vel));
 q.vel=d.map(x=>x/n*speed);return true;
}
function mothFlightHeight(phase){
 const smooth=x=>x*x*(3-2*x);
 const envelope=phase<5000?0:phase<6500?smooth((phase-5000)/1500):phase<10500?1:smooth((12000-phase)/1500);
 // About 1.5 m peak-to-peak: shared by collision, rockets and rendered model.
 const bob=.72*Math.sin((phase-6500)*2*Math.PI/1900);
 return Math.max(0,envelope*(4.6+bob));
}
function questBossTick(e,targets,now,dt){
 const phase=((now-e.flightAt)%12000+12000)%12000;
 const desired=mothFlightHeight(phase);
 e.pos[1]+=Math.max(-5.5*dt,Math.min(5.5*dt,desired-e.pos[1]));if(Math.abs(e.pos[1])<.01)e.pos[1]=0;
 if(!targets.length)return;
 const p=targets.reduce((best,q)=>!best||Math.hypot(q.pos[0]-e.pos[0],q.pos[2]-e.pos[2])<Math.hypot(best.pos[0]-e.pos[0],best.pos[2]-e.pos[2])?q:best,null);
 const dx=p.pos[0]-e.pos[0],dz=p.pos[2]-e.pos[2],dist=Math.hypot(dx,dz),air=e.pos[1]>1.5;e.yaw=Math.atan2(dx,dz);
 // Ground phase lets melee close the gap; airborne phase keeps a wider firing distance.
 const move=(dist>(air?18:14)?1:dist<(air?14:10)?-1:0);
 if(move){
  const step=(air?2.8:move<0?1.45:2.3)*dt*move,base=dist>1e-5?Math.atan2(dz,dx):e.yaw+Math.PI/2;
  for(const angle of [0,.6,-.6,1.2,-1.2,1.65,-1.65]){
   const x=Math.max(-35,Math.min(35,e.pos[0]+Math.cos(base+angle)*step)),z=Math.max(-35,Math.min(35,e.pos[2]+Math.sin(base+angle)*step));
   if(!questRocks().some(r=>Math.abs(x-r.x)<r.hx+1.35&&Math.abs(z-r.z)<r.hz+1.35)){e.pos[0]=x;e.pos[2]=z;break;}
  }
 }
 if(now>=e.interceptAt){
  const center=questEnemyCenter(e);
  const regular=fireworks.filter(q=>interceptionThreat(e.id,q,now)&&!fireworks.some(r=>!r.exploded&&r.owner===e.id&&r.autoKey==='s:'+q.id)).map(q=>({q,regular:true}));
  const quest=questRun.shots.filter(q=>!q.bossShot&&!q.destroyed&&!q.reflected&&!(q.guardDeflectUntil>now)&&!questRun.shots.some(r=>r.interceptId===q.id)).map(q=>({q,regular:false}));
  const incoming=regular.concat(quest).map(t=>({...t,d:t.q.pos.map((v,i)=>v-center[i])})).filter(t=>{
   const vv=t.q.vel.reduce((a,v)=>a+v*v,0),dot=t.d.reduce((a,v,i)=>a+v*t.q.vel[i],0),eta=Math.max(0,Math.min(1.3,-dot/(vv||1))),closest=Math.hypot(...t.d.map((v,i)=>v+t.q.vel[i]*eta));
   return Math.hypot(...t.d)<14&&dot<0&&closest<4.0&&brClear(center,t.q.pos,questRocks(),.03);
  }).sort((a,b)=>Math.hypot(...a.d)-Math.hypot(...b.d))[0];
  if(incoming){const i=mothTakeSlot(e,now,incoming.q.pos);if(i>=0){const origin=mothSlotPosition(e,i,now),delta=incoming.q.pos.map((v,k)=>v-origin[k]),lead=rocketInterceptLead(delta,incoming.q.vel,incoming.regular?20:18,.8);mothLaunch(e,i,incoming.q.pos.map((v,k)=>v+incoming.q.vel[k]*lead),now,incoming.regular?{fireworkTarget:incoming.q.id}:{interceptId:incoming.q.id});e.interceptAt=now+MOTH.interceptInterval;}}
 }
 const eligible=targets.filter(q=>Math.hypot(q.pos[0]-e.pos[0],q.pos[2]-e.pos[2])<=32);
 if(e.windupAt&&now>=e.windupAt){
  e.windupAt=0;e.attackAt=now;e.next=now+MOTH.interval;
  // Round robin makes one to five players each receive six if all 30 are ready.
  const order=eligible.slice().sort((a,b)=>String(a.id).localeCompare(String(b.id)));
  if(order.length){const shift=(e.targetCursor||0)%order.length;order.push(...order.splice(0,shift));e.targetCursor=(shift+Math.min(order.length,5))%order.length;}
  for(let k=0;k<MOTH.volley;k++)for(const q of order){
   const i=mothTakeSlot(e,now);if(i<0)return;
   const a=k*2.3999632297,r=k===0?0:.6+(k%3)*.38,point=[q.pos[0]+Math.cos(a)*r,q.pos[1]-.55+Math.sin(a)*r*.40,q.pos[2]+Math.sin(a)*r];
   mothLaunch(e,i,point,now,{target:q.id});
  }
 }else if(!e.windupAt&&now>=e.next&&eligible.length&&e.rocketReady.some(t=>t<=now)){
  e.windupAt=now+550;
 }
}
function questTick(now,dt,people){
 if(!questRun)return;
 if(!questPeople().length){questRun=null;return;}
 if(questRun.completed)return;
 const ts=stopFor(8);
 for(const p of people){if(questRun.completed)break;if(!ts||p.id===ts.owner)questAutoSword(p,now);}
 if(dt<=0)return;
 questShotTick(now,dt,people);if(questRun.completed)return;
 const targets=people.filter(p=>!p.deadUntil&&p.immuneUntil<=now);
 for(const e of questEnemies()){
  if(e.type==='boss'){questBossTick(e,targets,now,dt);continue;}
  if(e.type==='crystal')continue;
  const p=targets.slice().sort((a,b)=>Math.hypot(a.pos[0]-e.pos[0],a.pos[2]-e.pos[2])-Math.hypot(b.pos[0]-e.pos[0],b.pos[2]-e.pos[2]))[0];
  if(!p){e.beam=null;continue;}
  const dx=p.pos[0]-e.pos[0],dz=p.pos[2]-e.pos[2],dist=Math.hypot(dx,dz),yaw=Math.atan2(dx,dz);e.yaw=yaw;
  const move=(speed,sign=1)=>{const n=Math.min(Math.abs(dist-1),speed*dt)*sign/(dist||1);e.pos[0]=Math.max(-38,Math.min(38,e.pos[0]+dx*n));e.pos[2]=Math.max(-38,Math.min(38,e.pos[2]+dz*n));};
  if(e.type==='slime'){
   if(e.attackTarget){if(now>=e.attackAt+260){const victim=targets.find(q=>q.id===e.attackTarget);if(victim&&Math.hypot(victim.pos[0]-e.pos[0],victim.pos[2]-e.pos[2])<=1.6&&Math.abs(victim.pos[1]-1.65)<1.1)questDamagePlayer(victim,20,now);e.attackTarget=null;}continue;}
   if(dist>1.25)move(2.2);else if(now>=e.next&&Math.abs(p.pos[1]-1.65)<1.1){e.attackAt=now;e.attackTarget=p.id;e.next=now+1450;}continue;
  }
  if(!e.beamUntil||now>=e.beamUntil){
   e.beam=null;if(e.phase===1){e.phase=0;e.next=now+2000;e.beamUntil=0;}
   if(dist>15)move(1.65);else if(dist<5)move(1.1,-1);
   if(now>=e.next&&dist<22){e.phase=1;e.beamUntil=now+4000;e.beamTick=now;e.beamAngle=yaw;e.beamPitch=Math.atan2(p.pos[1]-.6-1.25,dist||1);}
  }
  if(e.phase!==1)continue;
  const wrap=a=>Math.atan2(Math.sin(a),Math.cos(a)),clamp=(x,m)=>Math.max(-m,Math.min(m,x));
  e.beamAngle+=clamp(wrap(yaw-e.beamAngle),dt*.50);
  const pitch=Math.atan2(p.pos[1]-.65-1.25,dist||1);e.beamPitch+=clamp(pitch-e.beamPitch,dt*.45);
  const from=[e.pos[0],1.25,e.pos[2]],dir=[Math.sin(e.beamAngle)*Math.cos(e.beamPitch),Math.sin(e.beamPitch),Math.cos(e.beamAngle)*Math.cos(e.beamPitch)];
  const range=24, end=from.map((x,i)=>x+dir[i]*range);e.beam=[from,end];
  const ticks=Math.min(4,Math.max(0,Math.floor((now-e.beamTick)/100)+1));
  if(ticks){e.beamTick+=ticks*100;for(const q of targets){
   const v=[q.pos[0]-from[0],q.pos[1]-.65-from[1],q.pos[2]-from[2]],proj=v.reduce((n,x,i)=>n+x*dir[i],0);
   if(proj>=0&&proj<=range&&Math.hypot(...v.map((x,i)=>x-dir[i]*proj))<=.65)questDamagePlayer(q,2*ticks,now);
  }}
 }
}

function questAdminCommand(p,s,now,panel=false){
 if(!panel&&(!p.secretMenu||!p.questAdminEnabled))return {status:403,error:'quest admin locked'};
 if(![7,8].includes(p.variant)||!travelReady(p,now)||p.deadUntil||stopFor(p.variant))return {status:409,error:'quest admin unavailable'};
 const players=[...sessionsV2.values()].filter(q=>[7,8].includes(q.variant)&&!q.bot),scope=s.scope;
 const selected=scope==='self'?[p]:scope==='all'?players:scope==='one'?players.filter(q=>q.id===s.target):[];
 if(!selected.length)return {status:400,error:'invalid quest target'};
 const op=s.operation,key=s.key,n=s.value,valid=(lo,hi)=>Number.isSafeInteger(n)&&n>=lo&&n<=hi;
 if(!['inspect','resource','stat','weapon','allWeapons','heal','lives'].includes(op))return {status:400,error:'invalid quest admin operation'};
 if(op==='resource'&&(!['gold','exp','potions'].includes(key)||!valid(0,key==='potions'?100000:1000000000)))return {status:400,error:'invalid resource'};
 if(op==='stat'&&(!QUEST_STAT_KEYS.includes(key)||!valid(0,20)))return {status:400,error:'invalid stat'};
 if(op==='weapon'&&(!(key==='rocket'||Object.hasOwn(QUEST_WEAPONS,key))||!valid(0,key==='rocket'?0:20)))return {status:400,error:'invalid weapon'};
 if(op==='lives'&&!valid(1,3))return {status:400,error:'invalid lives'};
 if(op!=='inspect'&&now-(p.lastQuestAdmin||0)<250)return {status:429,error:'try again later'};if(op!=='inspect')p.lastQuestAdmin=now;
 let affected=0,skipped=0;
 if(op!=='inspect')for(const q of selected){
  if(!travelReady(q,now)||q.deadUntil||stopFor(q.variant)||op==='lives'&&(q.variant!==8||!q.questAttempt||questRun?.completed)){skipped++;continue;}
  const r=questProfile(q),oldHP=playerHP(q),oldMax=maxHP(q);
  if(op==='resource')r[key]=n;
  else if(op==='stat'){r.stats[key]=n;if(key==='health')q.hp=Math.min(maxHP(q),oldHP+(oldHP>=oldMax?Math.max(0,maxHP(q)-oldMax):0));}
  else if(op==='weapon')r.owned[key]=n;
  else if(op==='allWeapons'){for(const k of [...Object.keys(QUEST_WEAPONS),'rocket'])if(!Object.hasOwn(r.owned,k))r.owned[k]=0;}
  else if(op==='heal'){q.hp=maxHP(q);q.healAfter=0;}
  else if(op==='lives')q.questAttempt.remaining=n;
  questProfile(q);questSave(q);affected++;
 }
 const summary=selected.length===1?(()=>{const q=selected[0],r=questProfile(q);return {name:q.name||'自分',variant:q.variant,hp:Math.ceil(playerHP(q)),maxHP:maxHP(q),gold:r.gold,exp:r.exp,potions:r.potions,stats:{...r.stats},owned:{...r.owned},lives:q.variant===8?q.questAttempt?.remaining??3:null};})():null;
 return {status:200,body:{action:'questAdminControl',affected,skipped,count:selected.length,summary,players:players.filter(q=>q!==p&&(q.variant>=7)===(p.variant>=7)).map(q=>({id:q.id,name:q.name||'参加者',variant:q.variant})),self:abilitySnapshot(p),serverTime:now}};
}

function handleQuest(p,s,res,now){
 if(!p||!travelReady(p,now)||![7,8].includes(p.variant)||p.deadUntil){reply(res,409,{error:'not available'});return;}
 const ts=stopFor(p.variant);if(ts&&(ts.owner!==p.id||!['draw','cancelDraw','fire','rocket','equip','heal'].includes(s.action))){reply(res,423,{error:'time stopped'});return;}
 const q=questProfile(p),a=s.action,key=typeof s.number==='string'?s.number:'',hand=s.hand==='left'?'left':'right';
 const done=(data={})=>{questSave(p);reply(res,200,{...data,rpg:questState(p),hp:Math.ceil(playerHP(p)),serverTime:now});};
 const fail=(error='not available',code=400)=>reply(res,code,{error});
 if(a==='return')return fail('walk through the return rift',409);
 if(a==='cancelQuest'&&p.variant===7){p.questSelection=0;return done();}
 if(a==='accept'){
  if(!questNear(p,'accept')||!Number.isInteger(s.number)||s.number<1||s.number>HARD_QUEST.number)return fail('approach the reception');
  if(playerHP(p)<=1)return fail('heal first',422);
  if(!questPeople().length)questRun=null;
  if(questRun&&(questRun.number!==s.number||questRun.completed))return fail('another quest is running',409);
  p.questSelection=s.number;
  return done({selectedQuest:s.number});
 }
 if(a==='draw'){if(!questCanFire(p)||q.hands[hand]!=='bow'||now<(p.questReady?.bow||0)||p.questPendingShot)return fail('not ready',429);p.questDrawAt=now;return done();}
 if(a==='cancelDraw'){p.questDrawAt=0;return done();}
 if(a==='fire'){if(!questCanFire(p)||!questFire(p,s.aim,now,s.hand))return fail('attack cooldown',429);return done();}
 if(a==='rocket'){if(!questRocketFire(p,s.aim,now))return fail('rocket not ready',429);return done();}
 if(a==='melee')return fail('sword attacks automatically',409);
 if(a==='equip'){if(!questSetHand(p,hand,key==='empty'?null:key,now))return fail('cannot equip',422);return done();}
 if(a==='buy'){
  if(!questNear(p,'shop'))return fail('approach shop');
  if(key==='potion'){if(q.gold<3)return fail('not enough gold',422);q.gold-=3;q.potions++;return done();}
  const w=key==='rocket'?QUEST_ROCKET:QUEST_WEAPONS[key];if(!w||Object.hasOwn(q.owned,key))return fail('already owned');if(q.gold<w.price)return fail('not enough gold',422);q.gold-=w.price;q.owned[key]=0;return done();
 }
 if(a==='sell'){
  if(!questNear(p,'shop')||!Object.hasOwn(q.owned,key)||key!=='rocket'&&Object.keys(q.owned).filter(k=>Object.hasOwn(QUEST_WEAPONS,k)).length<=1)return fail('cannot sell last weapon');
  q.gold+=Math.floor((key==='rocket'?QUEST_ROCKET:QUEST_WEAPONS[key]).price/2)+q.owned[key]*2;delete q.owned[key];questProfile(p);return done();
 }
 if(a==='upgrade'){
  if(!questNear(p,'forge')||!Object.hasOwn(QUEST_WEAPONS,key)||!Object.hasOwn(q.owned,key)||q.owned[key]>=20)return fail('approach forge');
  const cost=4+q.owned[key]*3;if(q.gold<cost)return fail('not enough gold',422);q.gold-=cost;q.owned[key]++;return done();
 }
 if(a==='train'){
  if(!questNear(p,'train')||!Object.hasOwn(q.stats,key)||q.stats[key]>=20)return fail('approach training station');
  const cost=3+q.stats[key]*2;if(q.exp<cost)return fail('not enough exp',422);const hp=playerHP(p);q.exp-=cost;q.stats[key]++;if(key==='health')p.hp=Math.min(maxHP(p),hp+10);return done();
 }
 if(a==='heal'){
  if(q.hands[hand]!=='potion'||q.potions<1||playerHP(p)>=maxHP(p)||p.questPendingHeal||questBusy(p,hand))return fail('no potion or full health',422);
  p.questHealAt=now;p.questHealHand=hand;p.questPendingHeal={hand,at:now+720};return done();
 }
 if(a==='rescue'){
  if(!questNear(p,'shop')||playerHP(p)>1||q.potions>0||q.gold>=3)return fail('emergency only',422);
  p.hp=31;return done();
 }
 return fail('invalid quest action');
}

function initializeTravel(p){resetHealth(p);p.variant=0;p.pos=mapSpawn(0);p.yaw=0;p.pitch=0;p.ready=false;p.travel={variant:0,fromVariant:0,revision:++travelSeq,startsAt:0,duration:0,arrival:p.pos.slice(),reason:'join'};}
function beginTravel(p,target,now,arrival=mapSpawn(target),reason='admin'){
 if((p.variant>=7)!==(target>=7)||stopFor(p.variant)||stopFor(target)||![0,2,3,4,5,6,7,8].includes(target)||p.variant===target||p.travel?.startsAt>0&&now<p.travel.startsAt+p.travel.duration)return false;
 // Walk-through entrances switch directly. Only code-directed travel fractures the world.
 const from=p.variant,oldCap=maxHP(p),oldHP=playerHP(p),fall=reason==='quest-gameover',instant=reason!=='admin'&&!fall,startsAt=instant||fall?now:now+450,duration=instant?0:fall?1850:8400,departure=p.pos.slice();
 const keepFly=[7,8].includes(from)||[7,8].includes(target),flyGranted=keepFly&&p.flyEnabled===true;
 if(from===8&&target!==8){p.questAttempt=null;p.questGameOverAt=0;}
 p.travel={variant:target,fromVariant:from,revision:++travelSeq,startsAt,duration,arrival:arrival.slice(),departure,reason,questNumber:target===8?questRun?.number||0:0};
 if(from===7||target===7)p.questSelection=0;
 p.rapidEnabled=false;resetBlast(p);if(timeScales.get(p.variant)?.owner===p.id)timeScales.delete(p.variant);p.variant=target;if(target===7||target===8||from===7||from===8)questResetActions(p);if(target===7||target===8)questProfile(p);p.hp=Math.min(maxHP(p),oldHP+(oldHP>=oldCap?Math.max(0,maxHP(p)-oldCap):0));if(target===8)questStartAttempt(p,now);p.pos=arrival.slice();p.lastStable={variant:target,pos:p.pos.slice()};p.ready=false;p.portalLock=startsAt+duration+1600;
 Object.assign(p,{seat:null,flyEnabled:flyGranted,floorFall:null,deadUntil:0,throwAt:0,releaseAt:0,pendingThrows:[],normalAim:null,cooldown:0,immuneUntil:startsAt+duration+3200,running:false,walking:false,fly:false,lastSpawn:null,voiceUntil:0,voiceMic:false,voiceInbox:[],voiceSeen:new Map()});
 if(p.accountId){p.visited=[...new Set([...(p.visited||[]),target])];queueProfile(p,true);}
 return true;
}
function processFloorFall(p,s,now,acceptPos){
 if(p.floorFall){
  const f=p.floorFall;
  if(p.variant!==0){p.floorFall=null;return false;}
  p.pos=floorFallPosition(f,now);p.seat=null;p.fly=false;p.walking=false;p.running=false;
  if(now>=f.at+FLOOR_FALL_MS)beginTravel(p,2,now,mapSpawn(2),'noclip');
  return true;
 }
 if(!acceptPos||p.variant!==0||!travelReady(p,now)||p.deadUntil||p.fly||Number.isInteger(p.seat)||now<(p.portalLock||0))return false;
 const q=dailyFloor(now);
 if(s.floorNoclip!==q.id||!floorEntryContains(p.pos,q))return false;
 p.floorFall={id:q.id,at:now,x:p.pos[0],z:p.pos[2],eye:q.y+1.65};
 p.pos=floorFallPosition(p.floorFall,now);p.walking=p.running=false;p.seat=null;
 p.voiceUntil=0;p.voiceMic=false;p.voiceInbox=[];p.voiceSeen=new Map();
 return true;
}

function portalFor(p,s,now){
 if(!travelReady(p,now)||p.deadUntil||p.fly||p.seat!==null&&p.seat!==undefined||now<(p.portalLock||0)||typeof s.portal!=='string')return null;
 const q=MAP_PORTALS.find(q=>q.id===s.portal&&q.from===p.variant);
 if(p.variant===0&&q&&winter.portalBroken(q.id))return null;
 if(q?.victory&&!questRun?.completed)return null;
 if(q?.selection&&(!Number.isInteger(p.questSelection)||p.questSelection<1||p.questSelection>HARD_QUEST.number||playerHP(p)<=1||questPeople().length&&(!questRun||questRun.completed||questRun.number!==p.questSelection)))return null;
 if(!q||p.pos[1]<1.15||p.pos[1]>2.25||(q.style==='party'?!funEntryContains(p.pos,q,.15):Math.hypot(p.pos[0]-q.x,p.pos[2]-q.z)>1.35))return null;
 return q;
}
function acceptTravelState(p,s,now){
 const w=p.travel;
 if(now<w.startsAt+w.duration||s.variant!==w.variant||s.travelRevision!==w.revision)return false;
 p.ready=true;return true;
}
function operationTargets(p,s){
 const scope=s.scope===undefined?'self':s.scope;
 if(!['self','one','all'].includes(scope))return null;
 const people=scope==='self'?[p]:scope==='all'?[...sessionsV2.values()]:[...sessionsV2.values()].filter(q=>q.id===s.target);
 return people.length?{scope,people}:null;
}
function adminMove(p,s,target,now){
 const selection=operationTargets(p,s);if(!selection)return null;
 const {scope,people}=selection;
 let moved=0,unchanged=0,busy=0;
 for(const q of people){if(q.variant===target){unchanged++;continue;}if(beginTravel(q,target,now))moved++;else busy++;}
 return {moved,unchanged,busy,scope,world:p.travel};
}

// `world` is a synchronous physics context, never a global player destination.
let world={variant:2,fromVariant:2,revision:0,startsAt:0,duration:0};
let shrineBell={seq:0,at:0};let pondFeed={seq:0,at:0,x:25,z:19};
const SHRINE_BENCHES=[[-21,12,-1],[21,12,-1],[-9,25,-1],[9,25,-1],[-18,34,-1],[18,34,-1],[-28,26,-1],[25,28,-1],[-44,-17.8,-1],[-44,-21.2,-1]];
function shrineSeat(id,variant){
 if(!Number.isInteger(id)||id<0||id>=SHRINE_BENCHES.length*2||variant!==0)return null;
 const [x,z,v]=SHRINE_BENCHES[Math.floor(id/2)];if(v!==-1&&v!==variant)return null;
 return {id,x:x+(id%2?.56:-.56),z,eye:1.18,yaw:0};
}
function pondTarget(p,yaw=0){
 const dx=p[0]-25,dz=p[2]-19,n=Math.hypot(dx/9.4,dz/6.5);
 const bridge=Math.abs(dx)<=10.35&&Math.abs(dz)<=1.45;
 if(!Number.isFinite(n+p[1])||n>1.65||p[1]<1.25||p[1]>3.15||(!bridge&&n<.93))return null;
 const ax=-Math.sin(yaw),az=-Math.cos(yaw),side=Math.abs(az)>.12?Math.sign(az):(Math.sign(dz)||1);
 let x,z;
 if(bridge){x=dx+ax*1.6;z=side*(2.85+.40*Math.abs(az));}
 else{const r=Math.min(.78,n*.78);x=dx*r/n;z=dz*r/n;if(Math.abs(z)<2.85)z=(Math.abs(dz)>.20?Math.sign(dz):side)*2.85;}
 // Keep both the bait and its scatter outside the bridge deck, even near its ends.
 z=Math.max(-4.75,Math.min(4.75,z));
 const bound=9.4*Math.sqrt(Math.max(0,.80*.80-(z/6.5)**2));
 x=Math.max(-bound,Math.min(bound,x));x+=25;z+=19;
 const d=Math.hypot(x-p[0],z-p[2])||1;
 return {x,z,from:[p[0]+.16*(x-p[0])/d,p[1]-.19,p[2]+.16*(z-p[2])/d]};
}
function acceptShrineSeat(p,s,variant,actualVariant){
 const q=shrineSeat(s.seat,variant);
 if(!q||actualVariant!==variant||p.deadUntil||p.blastUntil>Date.now()||s.fly||s.walking||Math.hypot(s.pos[0]-q.x,s.pos[2]-q.z)>1.75||Array.from(sessionsV2.values()).some(o=>o!==p&&o.variant===variant&&o.seat===q.id))return null;
 return q.id;
}
function acceptPondFeed(p,s,variant,actualVariant,now){
 if(variant!==0||actualVariant!==0||s.fly||p.deadUntil||!Number.isSafeInteger(s.feed)||s.feed<=0||p.lastFeedNonce===s.feed||now-(p.lastFeedAt||0)<1800)return;
 const aim=Number.isFinite(s.feedYaw)&&Math.abs(s.feedYaw)<=Math.PI+.001?s.feedYaw:p.yaw;
 const target=pondTarget(p.pos,aim);if(!target)return;
 p.lastFeedNonce=s.feed;p.lastFeedAt=now;pondFeed={seq:pondFeed.seq+1,at:now,nonce:s.feed,...target};
}
function bellReach(p){return p&&p.variant===0&&Array.isArray(p.pos)&&Math.hypot(p.pos[0],p.pos[2]+7.65)<=2.25&&p.pos[1]>=1.35&&p.pos[1]<=3.0&&!p.fly;}
const PAGE=path.join(__dirname,'index.html'),PAGES_ORIGIN='https://yoshisuke1111-svg.github.io';
function prune(now=Date.now()){for(const room of [sessions,sessionsV2])for(const [k,v] of room)if(now-v.seen>TTL&&!v.authChanging){if(room===sessionsV2)queueProfile(v,true);room.delete(k);}}
const clean=setInterval(prune,2000);clean.unref();
function reply(res,status,body){res.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'});res.end(JSON.stringify(body));}
function validState(s){return s&&Array.isArray(s.pos)&&s.pos.length===3&&s.pos.every(x=>typeof x==='number'&&Number.isFinite(x)&&Math.abs(x)<=100000)&&typeof s.yaw==='number'&&Number.isFinite(s.yaw)&&Math.abs(s.yaw)<=Math.PI+.001&&typeof s.pitch==='number'&&Number.isFinite(s.pitch)&&Math.abs(s.pitch)<=Math.PI/2+.001&&typeof s.walking==='boolean'&&typeof s.fly==='boolean'&&(s.skin===undefined||s.skin==='miko'||s.skin==='standard');}
function cors(req,res){const origin=req.headers.origin;if(!origin)return true;let same=false;try{const u=new URL(origin);same=u.host===req.headers.host&&(u.protocol==='https:'||u.protocol==='http:');}catch{}if(origin!==PAGES_ORIGIN&&!same)return false;res.setHeader('Access-Control-Allow-Origin',origin);res.setHeader('Vary','Origin');res.setHeader('Access-Control-Allow-Methods','POST, OPTIONS');res.setHeader('Access-Control-Allow-Headers','Content-Type');return true;}
function validAvatar(a){return a&&Number.isInteger(a.model)&&a.model>=0&&a.model<8&&Number.isInteger(a.height)&&a.height>=85&&a.height<=115&&['neutral','happy','sad','angry','surprised'].includes(a.expression)&&['hair','eyes','outfit','skin'].every(k=>typeof a[k]==='string'&&/^(?:#[0-9a-f]{6}|default)$/i.test(a[k]));}
const HANDS=['relaxed','open','fist','peace'];
function cleanAvatar(a){return {model:a.model,height:a.height,expression:a.expression,hair:a.hair,eyes:a.eyes,outfit:a.outfit,skin:a.skin,handPose:HANDS.includes(a.handPose)?a.handPose:'relaxed'};}
function codeMatches(value,key){if(!key||typeof value!=='string'||value.length>80)return false;const a=crypto.createHash('sha256').update(value).digest(),b=crypto.createHash('sha256').update(key).digest();return crypto.timingSafeEqual(a,b);}
const BR_SIZE=16,BR_CELL=7,BR_HALF=56,BR_CEILING=3.05;
function backroomLayout(backboneOnly=false){
 const n=BR_SIZE,g=Array.from({length:n*n},()=>({east:true,south:true}));let seed=0x5ca1ab1e;
 const rng=()=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return seed/4294967296;};
 const visited=new Set([0]),stack=[0];
 function neighbors(i){const x=i%n,z=Math.floor(i/n),a=[];if(x>0)a.push(i-1);if(x<n-1)a.push(i+1);if(z>0)a.push(i-n);if(z<n-1)a.push(i+n);return a;}
 function open(a,b){if(Math.abs(a-b)===1)g[Math.min(a,b)].east=false;else g[Math.min(a,b)].south=false;}
 while(stack.length){let i=stack.at(-1),a=neighbors(i).filter(j=>!visited.has(j));if(!a.length){stack.pop();continue;}let j=a[Math.floor(rng()*a.length)];open(i,j);visited.add(j);stack.push(j);}
 if(backboneOnly)return g;
 for(let z=0;z<n;z++)for(let x=0;x<n;x++){let i=z*n+x;if(x<n-1&&rng()<.23)open(i,i+1);if(z<n-1&&rng()<.23)open(i,i+n);}
 for(const [x,z,w,d] of [[1,1,3,2],[11,2,3,3],[3,10,2,3],[11,11,3,2],[7,7,2,2]])for(let j=z;j<z+d;j++)for(let i=x;i<x+w;i++){let k=j*n+i;if(i<x+w-1)open(k,k+1);if(j<z+d-1)open(k,k+n);}
 return g;
}

// A real painted door, not a radius-only portal. The frame and weighted
// decoration stands are also part of the shared static collision geometry.
// Recessed door on an existing wall; its threshold is on the front side.
// Retain the original wall as a portal boundary for physics.
const FUN_ENTRY={x:45.5,z:42,halfWidth:.88,height:2.24,triggerX:.61,triggerZ:.64};
function isFunEntryWall(x,z,w,d){return Math.abs(x-FUN_ENTRY.x)<1e-6&&Math.abs(z-FUN_ENTRY.z)<1e-6&&w>6&&d<.3;}
function funEntryContains(p,q,pad=0){const z=p[2]-q.z;return Math.abs(p[0]-q.x)<=FUN_ENTRY.triggerX+pad&&z>=-FUN_ENTRY.triggerZ-pad&&z<=-.12+pad;}
function brStaticRects(){
 const grid=backroomLayout(),n=BR_SIZE,c=BR_CELL,h=BR_HALF,rects=[];
 function wall(x,z,w,d){rects.push({x,z,hx:w/2,hz:d/2,top:BR_CEILING});}
 for(let z=0;z<n;z++)for(let x=0;x<n;x++){const i=z*n+x,xx=x*c-h,zz=z*c-h;if(x===0)wall(xx,zz+c/2,.19,c+.19);if(z===0)wall(xx+c/2,zz,c+.19,.19);if(grid[i].east)wall(xx+c,zz+c/2,.19,c+.19);if(grid[i].south)wall(xx+c/2,zz+c,c+.19,.19);}
 for(const [x,z] of [[-39.5,-39.5],[-32.5,-39.5],[32,-31],[38,-24],[-27,24],[29,33],[36,33]])wall(x,z,.43,.43);
 return rects;
}
function brFeatureDefs(){
 const out=[],base=brStaticRects(),n=BR_SIZE;
 for(let i=0;i<n*n;i++){
  if((i*37+13)%11>=2)continue;
  const cx=(i%n)*BR_CELL-BR_HALF+BR_CELL/2,cz=Math.floor(i/n)*BR_CELL-BR_HALF+BR_CELL/2;
  if(Math.hypot(cx+3.5,cz+3.5)<10)continue;
  const pillar=i%3!==0,sign=i%2?1:-1,hx=pillar?.27:i%4<2?1.22:.105,hz=pillar?.27:i%4<2?.105:1.22;
  const a={x:cx-1.65,z:cz+sign*1.65,hx,hz,top:BR_CEILING},b={x:cx+1.65,z:cz-sign*1.65,hx,hz,top:BR_CEILING};
  const intersects=(r,s)=>Math.abs(r.x-s.x)<r.hx+s.hx+.45&&Math.abs(r.z-s.z)<r.hz+s.hz+.45;
  if(base.some(r=>intersects(r,a)||intersects(r,b)))continue;
  out.push({pillar,positions:[a,b]});
 }
 // Close only redundant passages, leaving the entire connected DFS tree open.
 const grid=backroomLayout(),tree=backroomLayout(true),passages=[[],[]],taken=out.flatMap(f=>f.positions);
 const overlap=(a,b)=>Math.abs(a.x-b.x)<a.hx+b.hx+.18&&Math.abs(a.z-b.z)<a.hz+b.hz+.18;
 for(let z=0;z<n;z++)for(let x=0;x<n;x++){
  const i=z*n+x,cx=(x+.5)*BR_CELL-BR_HALF,cz=(z+.5)*BR_CELL-BR_HALF;
  for(const axis of [0,1]){
   if(axis===0&&(x===n-1||grid[i].east||!tree[i].east))continue;
   if(axis===1&&(z===n-1||grid[i].south||!tree[i].south))continue;
   const p={x:cx+(axis===0?BR_CELL/2:0),z:cz+(axis===1?BR_CELL/2:0),hx:axis===0?.095:BR_CELL/2-.09,hz:axis===0?BR_CELL/2-.09:.095,top:BR_CEILING,cell:i,axis};
   if(Math.hypot(p.x+3.5,p.z+3.5)<4||taken.some(a=>overlap(a,p)))continue;
   passages[axis].push(p);
  }
 }
 for(const arr of passages){
  while(arr.length>1&&out.filter(f=>f.passage).length<24){
   const a=arr.shift();if(taken.some(p=>overlap(p,a)))continue;
   let best=-1,dist=Infinity;
   for(let i=0;i<arr.length;i++){const b=arr[i],d=Math.hypot(a.x-b.x,a.z-b.z);if(d<6||taken.some(p=>overlap(p,b))||overlap(a,b))continue;if(d<dist){dist=d;best=i;}}
   if(best<0)continue;
   const b=arr.splice(best,1)[0];out.push({pillar:false,passage:true,positions:[a,b]});taken.push(a,b);
  }
 }
 return out;
}
function indoor(v){return v===2||v===3;}
function combatRoom(v){return indoor(v)||v===5||v===8;}
const TEST_RECTS=[{x:-150.25,z:0,hx:.25,hz:150.5,top:TEST_CEILING},{x:150.25,z:0,hx:.25,hz:150.5,top:TEST_CEILING},{x:0,z:-150.25,hx:150.5,hz:.25,top:TEST_CEILING},{x:0,z:150.25,hx:150.5,hz:.25,top:TEST_CEILING}];
function combatCeiling(v){return extraRoom(v)?extraRoomSpec(v).ceiling:v===5?TEST_CEILING:BR_CEILING;}
function funLayout(){
 const walls=[],tables=[],chairs=[],H=BR_CEILING;
 const wall=(x,z,hx,hz)=>walls.push({x,z,hx,hz,top:H});
 const half=BR_HALF,step=28;
 wall(-half,0,.13,half+.13);wall(half,0,.13,half+.13);wall(0,-half,half+.13,.13);wall(0,half,half+.13,.13);
 for(let z=0;z<4;z++)for(let x=0;x<4;x++){
  const cx=-half+(x+.5)*step,cz=-half+(z+.5)*step,i=z*4+x;
  const gap=5.4,shift=((i*7)%3-1)*3.2;
  if(x<3&&(i%5!==2)){
   const lo=cz-step/2,hi=cz+step/2,door=cz+shift;
   wall(cx+step/2,(lo+door-gap/2)/2,.13,(door-gap/2-lo)/2);
   wall(cx+step/2,(door+gap/2+hi)/2,.13,(hi-door-gap/2)/2);
  }
  if(z<3&&(i%4!==1)){
   const lo=cx-step/2,hi=cx+step/2,door=cx-shift;
   wall((lo+door-gap/2)/2,cz+step/2,(door-gap/2-lo)/2,.13);
   wall((door+gap/2+hi)/2,cz+step/2,(hi-door-gap/2)/2,.13);
  }
  const offsets=i%3===0?[[-7,-6],[7,6]]:[[-7,-6],[7,6],[(i%2?7:-7),(i%2?-6:6)]];
  for(let j=0;j<offsets.length;j++){
   const [dx,dz]=offsets[j],tx=cx+dx,tz=cz+dz,k=tables.length,turned=(i+j)%2===1;
   const hx=turned?.72:1.28,hz=turned?1.28:.72;
   tables.push({x:tx,z:tz,hx,hz,top:.84,turned,color:k%4,id:k});
   for(const a of [-1,1])for(const b of [-1,1]){
    const px=tx+(turned?b*1.28:a*.63),pz=tz+(turned?a*.63:b*1.28);
    chairs.push({x:px,z:pz,hx:.27,hz:.27,top:.92,turned,side:b,color:(k+j+b+4)%4});
   }
  }
 }
 return {walls,tables,chairs};
}
function brRayRect(a,b,r,pad=0){
 let lo=0,hi=1;
 for(const [k,p,c,e] of [[0,a[0],r.x,r.hx+pad],[1,a[1],(r.top+(r.bottom||0))/2,(r.top-(r.bottom||0))/2+pad],[2,a[2],r.z,r.hz+pad]]){
  const d=b[k]-p;if(Math.abs(d)<1e-9){if(Math.abs(p-c)>e)return null;continue;}
  let t=(c-e-p)/d,u=(c+e-p)/d;if(t>u)[t,u]=[u,t];lo=Math.max(lo,t);hi=Math.min(hi,u);if(lo>hi)return null;
 }
 return lo;
}
function brClear(a,b,rects,pad=0){return !rects.some(r=>{const t=brRayRect(a,b,r,pad);return t!==null&&t<.985;});}


const BR_STATIC=brStaticRects(),BR_FEATURES=brFeatureDefs(),FUN_LAYOUT=funLayout(),FUN_STATIC=[...FUN_LAYOUT.walls,...FUN_LAYOUT.tables,...FUN_LAYOUT.chairs];
let shiftAt=BR_FEATURES.map(()=>0);let roomShiftCount=0,passageShiftCount=0;
let roomBits=BR_FEATURES.map(()=>0),roomRevision=0,roomEvents=[],fireworks=[],nextShift=0,shiftCursor=0,gameSeq=0,lastGameTick=0;
const MAX_FIREWORKS=144,MAX_MASS_FIREWORKS=1000,RAPID_FLIGHT_LIMIT=180,RAPID_INTERVAL_MS=100,RAPID_LEASE_MS=1800;
// Surround: uniform upper-hemisphere scatter, then range-limited arcade homing.
const SURROUND_HOMING_RANGE=30,SURROUND_LIFE_MS=12000,SURROUND_SCATTER_MS=4000,SURROUND_HOMING_SPEED=8;
function surroundTargetMode(v){return v==='players'||v==='both'?v:'enemies';}
function surroundScattering(q,now){return q.surround===true&&now-q.at<SURROUND_SCATTER_MS;}
function steerSurround(q,dt,people,enemies,now){
 if(dt<=0||surroundScattering(q,now)||q.deflectedUntil>now)return;
 const range2=SURROUND_HOMING_RANGE**2,mode=surroundTargetMode(q.surroundMode);
 let best=Infinity,target=null,key=null,locked=null;
 const consider=(id,point)=>{
  const dx=point[0]-q.pos[0],dy=point[1]-q.pos[1],dz=point[2]-q.pos[2],d=dx*dx+dy*dy+dz*dz;
  if(d>range2)return;
  if(id===q.surroundTarget)locked={id,point};
  if(d<best){best=d;target=point;key=id;}
 };
 for(const p of people)if(testBotCombatAllowed(p)&&p.id!==q.owner&&(!TEST_BOT_IDS.includes(q.owner)||p.bot)&&!p.deadUntil&&!(p.immuneUntil>now)&&Array.isArray(p.pos)&&(p.bot?mode!=='players':mode!=='enemies'))consider('p:'+p.id,[p.pos[0],p.pos[1]-.60,p.pos[2]]);
 if(mode!=='players')for(const e of enemies)if(Array.isArray(e.pos)&&e.id!==q.owner&&!e.deadUntil&&!(Number.isFinite(e.hp)&&e.hp<=0))consider('e:'+e.id,questEnemyCenter(e));
 if(locked){target=locked.point;key=locked.id;}
 q.surroundTarget=key;q.homingKey=key;
 if(!target){
  const speed=Math.hypot(...q.vel);
  if(speed>1e-6)q.vel=q.vel.map(v=>v/speed*SURROUND_HOMING_SPEED);
  return;
 }
 const delta=target.map((v,i)=>v-q.pos[i]),len=Math.hypot(...delta);
 if(len>1e-6)q.vel=delta.map(v=>v/len*SURROUND_HOMING_SPEED);
}

const ROCKET_COUNT=30,ROCKET_MIN_VOLLEY=7,ROCKET_MAX_VOLLEY=9,ROCKET_AUTO_RESERVE=9,ROCKET_AUTO_ATTACK_RESERVE=20,ROCKET_AUTO_RANGE=12,ROCKET_AUTO_INTERVAL=160;
const ROCKET_LAYOUT=[[-1.05,0.75,0.05],[1.05,0.75,0.05],[-0.82,0.68,0.75],[0.82,0.68,0.75],[-0.44,0.74,1.32],[0.44,0.74,1.32],[-0.45,0.83,-0.82],[0.45,0.83,-0.82],[-0.91,0.65,-0.75],[0.91,0.65,-0.75],[-1.34,0.17,0.02],[1.34,0.17,0.02],[-1.15,0.22,0.85],[1.15,0.22,0.85],[-0.68,0.14,1.44],[0.68,0.14,1.44],[-1.18,0.12,-0.78],[1.18,0.12,-0.78],[-0.55,0.23,-1.24],[0.55,0.23,-1.24],[-0.75,-0.66,0.1],[0.75,-0.66,0.1],[-0.92,-0.39,0.63],[0.92,-0.39,0.63],[-0.76,-0.71,0.91],[0.76,-0.71,0.91],[-0.86,-0.38,-0.65],[0.86,-0.38,-0.65],[-0.69,-0.74,-0.57],[0.69,-0.74,-0.57]];
const ROCKET_LIMIT=100;
// Three independently rotating tilted orbital rings. Positions and tangents are identical on server/client.
const SUPER_GUARD_COUNT=300;
const SUPER_ATTACK_COUNT=500;
const ATTACK_MODES=Object.freeze({attackRapid:'rapid',attackVolley:'volley',attackSurround:'surround'});
function attackMode(v){return v==='rapid'||v==='volley'||v==='surround'?v:null;}
function attackPose(pos,variant,yaw,mode,i,now){
 const indoorMode=indoor(variant),scale=indoorMode?.76:1,t=now*.001;
 let x,y,z,dx=0,dy=0,dz=1;
 if(mode==='rapid'){
  const side=i<250?-1:1,k=i%250,col=k%10,row=Math.floor(k/10)%5,depth=Math.floor(k/50);
  x=side*(.80+.29*col+.095*depth);y=-.39+(row-2)*.29+.07*Math.sin(col*.42+t*1.5);
  z=-.48-.105*col-.62*depth;
 }else if(mode==='volley'){
  const col=i%20,row=Math.floor(i/20)%5,layer=Math.floor(i/100);
  x=(col-9.5)*.30;y=-.32+(row-2)*.29;
  z=-.70-Math.abs(x)*.37-layer*.64;
 }else{
  const row=Math.floor(i/50),a=(i%50+row*.5)*Math.PI/25+(t*.30)%(Math.PI*2),lat=(row-4.5)*.19,r=2.44+.48*Math.cos(lat)+(row%2)*.17;
  x=r*Math.cos(lat)*Math.sin(a);z=r*Math.cos(lat)*Math.cos(a);y=-.43+1.02*Math.sin(lat);
  dx=Math.sin(a);dz=Math.cos(a);dy=.25*Math.sin(lat);
 }
 const c=Math.cos(yaw),s=Math.sin(yaw),cy=Math.max(.17,pos[1]+y*scale);
 return [pos[0]+scale*(c*x-s*z),indoorMode?Math.min(BR_CEILING-.18,cy):cy,pos[2]+scale*(-s*x-c*z),c*dx-s*dz,dy,-s*dx-c*dz];
}

// Each group has its own in-plane spin, continuous 3D tumble and slow axis precession.
const GUARD_RINGS=[[120,1.55,.20,.38,0,3,.34,.045],[96,2.06,-.25,-.31,Math.PI/3,2,-.27,-.034],[84,2.55,.30,.26,-Math.PI/3,2,.22,.025]];
function guardRing(i){return i<120?0:i<216?1:2;}
function guardPose(pos,variant,i,now){
 const k=guardRing(i),[count,radius,tilt,speed,axis,rows,tumble,precession]=GUARD_RINGS[k],j=i-[0,120,216][k];
 const row=j%rows,perRow=count/rows,index=Math.floor(j/rows),inside=indoor(variant);
 const spacing=rows===3?.23:.28,scale=inside?.72:1,t=now*.001,tau=2*Math.PI;
 const r=(radius+(row-(rows-1)/2)*spacing)*scale;
 const a=tau*(index+row/rows)/perRow+(t*speed)%tau+k*.7;
 const beta=tilt+(t*tumble)%tau+k*.71,azimuth=axis+(t*precession)%tau;
 const ca=Math.cos(a),sa=Math.sin(a),cb=Math.cos(beta),sb=Math.sin(beta),c=Math.cos(azimuth),s=Math.sin(azimuth);
 const cy=inside?Math.min(BR_CEILING-.30,Math.max(.30,pos[1]-.38)):pos[1]-.38;
 // A shared vertical compression keeps the entire formation clear of floor/ceiling
 // while allowing continuous horizontal-to-vertical rotation, rather than clipping individual rows.
 const maxRadius=2.69*scale;
 const yScale=inside?Math.max(.06,Math.min(1,(cy-.18)/maxRadius,(BR_CEILING-.18-cy)/maxRadius)):Math.min(1,1.12/maxRadius);
 const u=r*ca,v=r*cb*sa,y=r*sb*sa*yScale;
 const du=-r*sa,dv=r*cb*ca,dy=r*sb*ca*yScale,sign=Math.sign(speed);
 return [pos[0]+c*u-s*v,cy+y,pos[2]+s*u+c*v,sign*(c*du-s*dv),sign*dy,sign*(s*du+c*dv)];
}

function rocketLayoutAt(i){
 if(i<ROCKET_LAYOUT.length)return ROCKET_LAYOUT[i];
 const n=i-ROCKET_LAYOUT.length,ring=Math.floor(n/24),j=n%24,angle=(Math.floor(j/2)+.5)*Math.PI/12*(j%2?-1:1),r=1.65+ring*.32;
 return [Math.sin(angle)*r,[.43,-.15,-.69][ring],Math.cos(angle)*r];
}
function boundedRocketCount(v,fallback){return Number.isInteger(v)?Math.max(0,Math.min(ROCKET_LIMIT,v)):fallback;}
function rocketOrbitCount(p){return boundedRocketCount(p.rocketOrbitCount,ROCKET_COUNT);}
function activeRocketOrbitCount(p){return attackMode(p.superAttack)?SUPER_ATTACK_COUNT:p.superGuard===true?SUPER_GUARD_COUNT:rocketOrbitCount(p);}
function normalRocketEnabled(p){return p.superGuard===true||attackMode(p.superAttack)?p.rocketNormalEnabled===true:!!rocketSlots(p).length;}
function rocketVolleyCount(p){return boundedRocketCount(p.rocketVolleyCount,8);}
function rocketConfigured(p){return Number.isInteger(p.rocketVolleyCount);}
const ROCKET_REFILL_MS=Object.freeze({fast:2000,normal:5000,slow:10000});
function rocketRefillMode(v){return typeof v==='string'&&Object.hasOwn(ROCKET_REFILL_MS,v)?v:'normal';}
function rocketRefillDuration(v){return ROCKET_REFILL_MS[rocketRefillMode(v)];}
function rocketEmergeDuration(v){return Math.round(rocketRefillDuration(v)*.25);}
// A volley is fully restored at its deadline, regardless of the number of slots used.
function rocketReadyAt(p,now,i,count){
 const total=rocketRefillDuration(p.rocketRefill),emerge=rocketEmergeDuration(p.rocketRefill);
 return now+(count<=1?total:Math.round(emerge+(total-emerge)*i/(count-1)));
}
// Start the first emergence at the instant of use, including a one-rocket auto volley.
function rocketStartAt(p,now,ready,count){return count<=1?now:ready-rocketEmergeDuration(p.rocketRefill);}
function scheduleRocketRefill(p,slots,indices,now){
 const starts=rocketStarts(p);
 indices.forEach((slot,i)=>{const ready=rocketReadyAt(p,now,i,indices.length);slots[slot]=ready;starts[slot]=rocketStartAt(p,now,ready,indices.length);});
}
const ROCKET_AUTO_SPEED=9.6,ROCKET_FLIGHT_MS=6000,ROCKET_AIM_RANGE=72;
// Super Guard uses a separate bounded defensive projectile pool. Normal attack settings are unchanged.
const GUARD_INTERCEPT_SPEED=20,GUARD_INTERCEPT_RANGE=20,GUARD_INTERCEPT_INTERVAL=70,GUARD_INTERCEPT_LIMIT=48,GUARD_INTERCEPT_PER_PLAYER=24,GUARD_INTERCEPT_LIFE=2200;
function guardInterceptCapacity(p){
 let all=0,own=0;
 for(const q of fireworks)if(q.guardIntercept&&!q.exploded){all++;if(q.owner===p.id)own++;}
 return Math.max(0,Math.min(GUARD_INTERCEPT_LIMIT-all,GUARD_INTERCEPT_PER_PLAYER-own));
}
function manualRocketSpeed(random=Math.random){return 6.4+6.4*random();}
function rocketConfigState(p){return {rocketOrbitCount:rocketOrbitCount(p),rocketVolleyCount:rocketVolleyCount(p),rocketVolleyConfigured:rocketConfigured(p),rocketRefill:rocketRefillMode(p.rocketRefill)};}
function newRocketSlots(p,now){
 const count=activeRocketOrbitCount(p),slots=Array.from({length:count},(_,i)=>rocketReadyAt(p,now,i,count));
 p.rocketStarts=slots.map(ready=>rocketStartAt(p,now,ready,count));return slots;
}
function rocketStarts(p){
 const slots=rocketSlots(p),old=Array.isArray(p.rocketStarts)?p.rocketStarts:[];
 if(old.length!==slots.length||old.some(t=>!Number.isFinite(t)))p.rocketStarts=slots.map((t,i)=>Number.isFinite(old[i])?old[i]:t-rocketEmergeDuration(p.rocketRefill));
 else p.rocketStarts=old;
 return p.rocketStarts;
}
function rocketSlots(p){
 if(!Array.isArray(p.rocketSlots)||!p.rocketSlots.length){p.rocketStarts=[];return [];}
 const count=activeRocketOrbitCount(p);
 if(p.rocketSlots.length!==count){
  const now=Date.now(),previous=p.rocketSlots;
  const starts=Array.isArray(p.rocketStarts)?p.rocketStarts:[],added=count-previous.length;
  p.rocketSlots=Array.from({length:count},(_,i)=>Number.isFinite(previous[i])?previous[i]:rocketReadyAt(p,now,i-previous.length,added));
  p.rocketStarts=p.rocketSlots.map((ready,i)=>i<previous.length?(Number.isFinite(starts[i])?starts[i]:ready-rocketEmergeDuration(p.rocketRefill)):rocketStartAt(p,now,ready,added));
 }
 return p.rocketSlots;
}
function rocketPosition(p,i,now){
 now-=p.scaleOffset||0;
 if(attackMode(p.superAttack))return attackPose(p.pos,p.variant,p.yaw||0,p.superAttack,i,now).slice(0,3);
 if(p.superGuard===true)return guardPose(p.pos,p.variant,i,now).slice(0,3);
 const [x,y,baseZ]=rocketLayoutAt(i),z=baseZ+.05*Math.sin(now*.0017+i*1.27),a=p.yaw||0,c=Math.cos(a),s=Math.sin(a),bob=.037*Math.sin(now*.003+i*1.7);
 return [p.pos[0]+c*x-s*z,(indoor(p.variant)?Math.min(BR_CEILING-.28,p.pos[1]+y+bob):p.pos[1]+y+bob),p.pos[2]-s*x-c*z];
}
function guardReadyOrder(p,ready,target,now){
 if(p.superGuard!==true)return ready;
 const distance=i=>{const a=rocketPosition(p,i,now);return (a[0]-target[0])**2+(a[1]-target[1])**2+(a[2]-target[2])**2;};
 const distances=new Map(ready.map(i=>[i,distance(i)]));
 return ready.sort((a,b)=>guardRing(a)-guardRing(b)||distances.get(a)-distances.get(b));
}
function fireworkCapacity(){let pending=0;for(const p of [...sessionsV2.values(),...(world.variant===5?testBots:[])])if(p.variant===world.variant&&p.ready)pending+=(p.pendingThrows||[]).length+(p.releaseAt?1:0);return Math.max(0,MAX_FIREWORKS-fireworks.filter(q=>!q.guardIntercept&&!q.massRocket&&!q.exploded).length-pending);}
function massFireworkCapacity(){return Math.max(0,MAX_MASS_FIREWORKS-fireworks.filter(q=>q.massRocket&&!q.exploded).length);}
// Derived from the current client map generators; same solid bounding boxes.
const outdoorRects=new Map([[0,[[-2.35,8.5,0.33,0.33,4.65],[2.35,8.5,0.33,0.33,4.65],[-5.7119,-12.813,2.7519,0.186,4.14],[5.7119,-12.813,2.7519,0.186,4.14],[-5.4575,-9.403,0.407,0.341,4.4],[5.4575,-9.403,0.407,0.341,4.4],[-2.886,-13.526,0.1018,0.6355,4.01],[2.886,-13.526,0.1018,0.6355,4.01],[-5.4575,-15.2465,1.0915,0.5425,1.525],[5.4575,-15.2465,1.0915,0.5425,1.525],[0,-18.3155,8.5563,0.1705,4.29],[-8.4175,-15.0605,0.185,3.41,4.29],[8.4175,-15.0605,0.185,3.41,4.29],[-3.4225,-17.184,0.111,0.992,3.91],[-3.4225,-13.5415,0.111,0.558,3.91],[3.4225,-17.184,0.111,0.992,3.91],[3.4225,-13.5415,0.111,0.558,3.91],[-6.0125,-17.6645,1.2765,0.372,1.64],[6.0125,-17.6645,1.2765,0.372,1.64],[0,-17.587,2.2385,0.4263,1.805],[0,-9.403,1.7575,0.8525,1.99],[-6.882,-9.1085,2.3125,0.155,1.83],[-9.1575,-10.8755,0.185,1.798,1.83],[6.882,-9.1085,2.3125,0.155,1.83],[9.1575,-10.8755,0.185,1.798,1.83],[-12.55,-13.3,0.14,0.14,3.1],[-12.55,-8.5,0.14,0.14,3.1],[12.55,-13.3,0.14,0.14,3.1],[12.55,-8.5,0.14,0.14,3.1],[-3.1,-5.8,0.43,0.43,2.39],[3.1,-5.8,0.43,0.43,2.39],[-3.1,2.6,0.43,0.43,2.39],[3.1,2.6,0.43,0.43,2.39],[-3.1,11.8,0.43,0.43,2.39],[3.1,11.8,0.43,0.43,2.39],[-10,-1.8,0.18,0.18,3.2],[-10,1.5,0.18,0.18,3.2],[-6.7,-1.8,0.18,0.18,3.2],[-6.7,1.5,0.18,0.18,3.2],[-8.35,-0.15,1.4,0.87,1.04],[7.8,-5.4,0.16,0.16,2.3],[10.8,-5.4,0.16,0.16,2.3],[-14,-20,0.17,0.17,0.92],[-14,-18.45,0.17,0.17,0.92],[-14,-16.9,0.17,0.17,0.92],[-14,-15.35,0.17,0.17,0.92],[-14,-7.6,0.17,0.17,0.92],[-14,-6.05,0.17,0.17,0.92],[-14,-4.5,0.17,0.17,0.92],[-14,-2.95,0.17,0.17,0.92],[-14,-1.4,0.17,0.17,0.92],[-14,0.15,0.17,0.17,0.92],[-14,1.7,0.17,0.17,0.92],[-14,9.45,0.17,0.17,0.92],[-14,11,0.17,0.17,0.92],[-14,12.55,0.17,0.17,0.92],[-14,14.1,0.17,0.17,0.92],[14,-20,0.17,0.17,0.92],[14,-18.45,0.17,0.17,0.92],[14,-16.9,0.17,0.17,0.92],[14,-15.35,0.17,0.17,0.92],[14,-7.6,0.17,0.17,0.92],[14,-6.05,0.17,0.17,0.92],[14,-4.5,0.17,0.17,0.92],[14,-2.95,0.17,0.17,0.92],[14,-1.4,0.17,0.17,0.92],[14,0.15,0.17,0.17,0.92],[14,1.7,0.17,0.17,0.92],[14,9.45,0.17,0.17,0.92],[14,11,0.17,0.17,0.92],[14,12.55,0.17,0.17,0.92],[14,14.1,0.17,0.17,0.92],[-7,10,0.3066,0.3066,3.886],[8,10,0.334,0.334,4.234],[19,-11,0.3432,0.3432,4.35],[-17,-25,0.334,0.334,4.234],[17,-25,0.3524,0.3524,4.466],[-7.5,22,0.3112,0.3112,3.944],[7.5,22,0.3112,0.3112,3.944],[-7.5,34,0.3112,0.3112,3.944],[7.5,34,0.3112,0.3112,3.944],[28.4255,-22.6864,0.431,0.431,6.1625],[-29.921,-23.5972,0.3914,0.3914,5.5964],[-20.7398,-2.4904,0.4384,0.4384,6.2692],[31.8847,-5.5348,0.4613,0.4613,6.5968],[22.87,-0.4412,0.344,0.344,4.9189],[-22.0863,21.9956,0.3974,0.3974,5.6834],[-19.2667,16.9558,0.3407,0.3407,4.8722],[-32.1051,23.508,0.4031,0.4031,5.7636],[20.5569,-26.7546,0.4256,0.4256,6.0864],[28.7257,-2.6558,0.3637,0.3637,5.2009],[-25.6851,-5.8077,0.3275,0.3275,4.6828],[13.0105,-32.2988,0.3125,0.3125,4.4683],[20.8402,-33.5898,0.4699,0.4699,6.7198],[20.6888,-38.7075,0.4673,0.4673,6.6825],[-0.9199,-33.6155,0.3538,0.3538,5.0587],[-26.2344,-42.8969,0.3347,0.3347,4.7866],[-19.789,-30.6502,0.4751,0.4751,6.7933],[1.0662,-38.7185,0.4329,0.4329,6.1901],[4.9607,-30.1827,0.3195,0.3195,4.5686],[1.7744,-33.863,0.3556,0.3556,5.0844],[-13.9744,-44.8991,0.3124,0.3124,4.4678],[7.528,-29.4681,0.419,0.419,5.9915],[-63.4345,-60.9136,0.4004,0.4004,5.7262],[-45.3855,-60.6157,0.4124,0.4124,5.8973],[-59.352,-52.5309,0.5421,0.5421,7.7518],[-43.139,-53.0954,0.3045,0.3045,4.3544],[-59.6019,-43.7593,0.3724,0.3724,5.3251],[-40.6858,-44.1172,0.419,0.419,5.991],[-64.6054,-33.5653,0.521,0.521,7.4509],[-42.179,-33.7165,0.3603,0.3603,5.152],[-60.0966,-25.5312,0.5126,0.5126,7.3298],[-61.3088,-15.2693,0.4348,0.4348,6.2169],[-60.4136,-7.4772,0.4679,0.4679,6.6911],[-62.22,3.083,0.4864,0.4864,6.955],[-59.3328,9.9448,0.5312,0.5312,7.5967],[-64.7915,20.5777,0.4374,0.4374,6.2553],[-64.6993,27.9953,0.3871,0.3871,5.5348],[-59.7112,37.8373,0.3965,0.3965,5.6706],[-61.0646,46.941,0.3861,0.3861,5.5208],[-42.8232,47.2161,0.4283,0.4283,6.1243],[-62.1684,55.8881,0.4499,0.4499,6.4341],[-43.367,55.6639,0.3465,0.3465,4.9545],[-63.6661,66.0796,0.5371,0.5371,7.6805],[-40.9755,65.9901,0.3691,0.3691,5.2774],[60.1613,-62.0999,0.3722,0.3722,5.323],[39.3909,-61.8534,0.2926,0.2926,4.1837],[60.6194,-53.0787,0.4538,0.4538,6.4886],[43.2458,-50.837,0.4021,0.4021,5.7493],[61.8905,-43.0216,0.5241,0.5241,7.4941],[60.7308,-32.943,0.4526,0.4526,6.4723],[61.7081,-25.0982,0.4494,0.4494,6.4266],[60.5305,-16.3388,0.5157,0.5157,7.3751],[64.2591,-7.7536,0.5294,0.5294,7.5701],[59.2312,1.2973,0.4178,0.4178,5.9742],[63.5975,9.9122,0.5445,0.5445,7.7861],[60.795,21.1708,0.3855,0.3855,5.5132],[62.1423,28.1025,0.5409,0.5409,7.7347],[59.9738,38.2723,0.5227,0.5227,7.4745],[61.2479,45.8368,0.5129,0.5129,7.3346],[43.1426,48.0173,0.3374,0.3374,4.8245],[64.6148,55.5649,0.4004,0.4004,5.7262],[39.8347,56.7204,0.3964,0.3964,5.6678],[60.9133,65.6202,0.387,0.387,5.5336],[40.4714,65.5365,0.4247,0.4247,6.0737],[-62.1173,-63.5033,0.4854,0.4854,6.9415],[-52.7464,-57.8914,0.5015,0.5015,7.1719],[-53,65.4182,0.4646,0.4646,6.6443],[-43.9837,-64.6206,0.3578,0.3578,5.1162],[-44,66.3994,0.3637,0.3637,5.2015],[-34.7762,-57.3647,0.3432,0.3432,4.9082],[-35,66.8848,0.4649,0.4649,6.6475],[-26.4645,-57.3836,0.3927,0.3927,5.6149],[-26,66.4877,0.3762,0.3762,5.3793],[-17.9227,-57.0129,0.3564,0.3564,5.0971],[-17,69.7629,0.3921,0.3921,5.6067],[-8.1438,-58.1953,0.4785,0.4785,6.842],[-8,67.5723,0.427,0.427,6.1061],[1.7281,-59.4808,0.4106,0.4106,5.8715],[9.6849,-57.5951,0.3967,0.3967,5.6731],[10,69.7068,0.4276,0.4276,6.115],[18.9829,-63.3922,0.5054,0.5054,7.2265],[19,68.0918,0.4523,0.4523,6.4671],[27.9894,-59.8228,0.5078,0.5078,7.2621],[28,68.7276,0.4311,0.4311,6.165],[36.2209,-59.7467,0.5271,0.5271,7.5377],[37,69.8318,0.4486,0.4486,6.4155],[45.2581,-63.458,0.4498,0.4498,6.4326],[46,67.4593,0.4823,0.4823,6.8962],[55.6282,-61.7603,0.4101,0.4101,5.865],[55,66.3023,0.3996,0.3996,5.7143],[-24.692,46.0753,0.4122,0.4122,5.895],[13.7811,56.0357,0.379,0.379,5.4195],[-30.593,44.0064,0.4271,0.4271,6.1068],[20.0207,48.0079,0.4511,0.4511,6.4505],[-25.0475,55.242,0.3661,0.3661,5.2358],[9.8163,47.4108,0.4152,0.4152,5.9375],[-32.3537,50.8978,0.3804,0.3804,5.4402],[28.5597,52.5492,0.4191,0.4191,5.9929],[-23.0508,53.1864,0.4198,0.4198,6.0031],[30.6571,49.3039,0.4462,0.4462,6.3808],[-9.0856,46.4471,0.2951,0.2951,4.2198],[39.4575,45.4877,0.476,0.476,6.8065],[21.0045,52.8716,0.3457,0.3457,4.9437],[-35.9485,53.687,0.4596,0.4596,6.572],[22.1831,50.2725,0.4014,0.4014,5.7395],[-11.1765,51.4741,0.3803,0.3803,5.4387],[13.091,51.6314,0.4271,0.4271,6.108],[23.7262,47.4831,0.3759,0.3759,5.3758],[-2.35,30,0.33,0.33,4.65],[2.35,30,0.33,0.33,4.65],[-2.35,57,0.33,0.33,4.65],[2.35,57,0.33,0.33,4.65],[-3.7,22,0.43,0.43,2.39],[3.7,22,0.43,0.43,2.39],[-3.7,27,0.43,0.43,2.39],[3.7,27,0.43,0.43,2.39],[-3.7,35,0.43,0.43,2.39],[3.7,35,0.43,0.43,2.39],[-3.7,44,0.43,0.43,2.39],[3.7,44,0.43,0.43,2.39],[-3.7,51,0.43,0.43,2.39],[3.7,51,0.43,0.43,2.39],[-3.7,62,0.43,0.43,2.39],[3.7,62,0.43,0.43,2.39],[-3.7,68,0.43,0.43,2.39],[3.7,68,0.43,0.43,2.39],[-54.2,-40,0.43,0.43,2.39],[-54.2,-24,0.43,0.43,2.39],[-54.2,-8,0.43,0.43,2.39],[-54.2,16,0.43,0.43,2.39],[-54.2,30,0.43,0.43,2.39],[-54.2,45,0.43,0.43,2.39],[-54.2,57,0.43,0.43,2.39],[54.2,-40,0.43,0.43,2.39],[54.2,-24,0.43,0.43,2.39],[54.2,-8,0.43,0.43,2.39],[54.2,16,0.43,0.43,2.39],[54.2,30,0.43,0.43,2.39],[54.2,45,0.43,0.43,2.39],[54.2,57,0.43,0.43,2.39],[-37.35,-7,0.33,0.33,4.65],[-32.65,-7,0.33,0.33,4.65],[-37.35,-17,0.33,0.33,4.65],[-32.65,-17,0.33,0.33,4.65],[-37.35,-26,0.33,0.33,4.65],[-32.65,-26,0.33,0.33,4.65],[-37.2,-35.75,0.14,0.14,3.1],[-37.2,-32.35,0.14,0.14,3.1],[-32.8,-35.75,0.14,0.14,3.1],[-32.8,-32.35,0.14,0.14,3.1],[-35,-34,2.55,1.8,3.12],[-38.7,-30.7,0.43,0.43,2.39],[-31.3,-30.7,0.43,0.43,2.39],[35,-38,0.5394,0.5394,7.714],[37.25,-38,0.18,0.18,0.48],[37.1143,-37.2305,0.18,0.18,0.48],[36.7236,-36.5537,0.18,0.18,0.48],[33.2764,-36.5537,0.18,0.18,0.48],[32.8857,-37.2305,0.18,0.18,0.48],[32.75,-38,0.18,0.18,0.48],[32.8857,-38.7695,0.18,0.18,0.48],[33.2764,-39.4463,0.18,0.18,0.48],[33.875,-39.9486,0.18,0.18,0.48],[36.125,-39.9486,0.18,0.18,0.48],[36.7236,-39.4463,0.18,0.18,0.48],[37.1143,-38.7695,0.18,0.18,0.48],[-21,12,1.22,0.34,1.06],[21,12,1.22,0.34,1.06],[-9,25,1.22,0.34,1.06],[9,25,1.22,0.34,1.06],[-18,34,1.22,0.34,1.06],[18,34,1.22,0.34,1.06],[-28,26,1.22,0.34,1.06],[25,28,1.22,0.34,1.06],[-44,-17.8,1.22,0.34,1.06],[-44,-21.2,1.22,0.34,1.06],[-30.4,24.5,0.14,0.14,3.1],[-30.4,28.6,0.14,0.14,3.1],[-25.6,24.5,0.14,0.14,3.1],[-25.6,28.6,0.14,0.14,3.1],[6.3,-2.75,0.92,0.5,1.07],[-29,-15,0.675,0.54,0.9],[-27,-11,0.975,0.78,1.3],[-22,-15,0.75,0.6,1],[-20,-10,0.525,0.42,0.7],[23,-18,0.2974,0.2974,3.77],[28,-12,0.2974,0.2974,3.77],[22,-5,0.2974,0.2974,3.77],[-23,29,0.2974,0.2974,3.77],[14.8117,17.48,0.1697,0.075,1.1223],[14.8117,20.52,0.1697,0.075,1.1223],[15.1352,17.48,0.1697,0.075,1.1669],[15.1352,20.52,0.1697,0.075,1.1669],[15.4586,17.48,0.1697,0.075,1.2114],[15.4586,20.52,0.1697,0.075,1.2114],[15.782,17.48,0.1697,0.075,1.2556],[15.782,20.52,0.1697,0.075,1.2556],[16.1055,17.48,0.1697,0.075,1.2994],[16.1055,20.52,0.1697,0.075,1.2994],[16.4289,17.48,0.1697,0.075,1.3427],[16.4289,20.52,0.1697,0.075,1.3427],[16.7523,17.48,0.1697,0.075,1.3855],[16.7523,20.52,0.1697,0.075,1.3855],[17.0758,17.48,0.1697,0.075,1.4275],[17.0758,20.52,0.1697,0.075,1.4275],[17.3992,17.48,0.1697,0.075,1.4688],[17.3992,20.52,0.1697,0.075,1.4688],[17.7227,17.48,0.1697,0.075,1.5091],[17.7227,20.52,0.1697,0.075,1.5091],[18.0461,17.48,0.1697,0.075,1.5485],[18.0461,20.52,0.1697,0.075,1.5485],[18.3695,17.48,0.1697,0.075,1.5868],[18.3695,20.52,0.1697,0.075,1.5868],[18.693,17.48,0.1697,0.075,1.624],[18.693,20.52,0.1697,0.075,1.624],[19.0164,17.48,0.1697,0.075,1.6599],[19.0164,20.52,0.1697,0.075,1.6599],[19.3398,17.48,0.1697,0.075,1.6944],[19.3398,20.52,0.1697,0.075,1.6944],[19.6633,17.48,0.1697,0.075,1.7275],[19.6633,20.52,0.1697,0.075,1.7275],[19.9867,17.48,0.1697,0.075,1.7591],[19.9867,20.52,0.1697,0.075,1.7591],[20.3102,17.48,0.1697,0.075,1.7891],[20.3102,20.52,0.1697,0.075,1.7891],[20.6336,17.48,0.1697,0.075,1.8174],[20.6336,20.52,0.1697,0.075,1.8174],[20.957,17.48,0.1697,0.075,1.844],[20.957,20.52,0.1697,0.075,1.844],[21.2805,17.48,0.1697,0.075,1.8688],[21.2805,20.52,0.1697,0.075,1.8688],[21.6039,17.48,0.1697,0.075,1.8918],[21.6039,20.52,0.1697,0.075,1.8918],[21.9273,17.48,0.1697,0.075,1.9128],[21.9273,20.52,0.1697,0.075,1.9128],[22.2508,17.48,0.1697,0.075,1.9319],[22.2508,20.52,0.1697,0.075,1.9319],[22.5742,17.48,0.1697,0.075,1.949],[22.5742,20.52,0.1697,0.075,1.949],[22.8977,17.48,0.1697,0.075,1.9641],[22.8977,20.52,0.1697,0.075,1.9641],[23.2211,17.48,0.1697,0.075,1.977],[23.2211,20.52,0.1697,0.075,1.977],[23.5445,17.48,0.1697,0.075,1.9879],[23.5445,20.52,0.1697,0.075,1.9879],[23.868,17.48,0.1697,0.075,1.9966],[23.868,20.52,0.1697,0.075,1.9966],[24.1914,17.48,0.1697,0.075,2.0032],[24.1914,20.52,0.1697,0.075,2.0032],[24.5148,17.48,0.1697,0.075,2.0075],[24.5148,20.52,0.1697,0.075,2.0075],[24.8383,17.48,0.1697,0.075,2.0097],[24.8383,20.52,0.1697,0.075,2.0097],[25.1617,17.48,0.1697,0.075,2.0097],[25.1617,20.52,0.1697,0.075,2.0097],[25.4852,17.48,0.1697,0.075,2.0075],[25.4852,20.52,0.1697,0.075,2.0075],[25.8086,17.48,0.1697,0.075,2.0032],[25.8086,20.52,0.1697,0.075,2.0032],[26.132,17.48,0.1697,0.075,1.9966],[26.132,20.52,0.1697,0.075,1.9966],[26.4555,17.48,0.1697,0.075,1.9879],[26.4555,20.52,0.1697,0.075,1.9879],[26.7789,17.48,0.1697,0.075,1.977],[26.7789,20.52,0.1697,0.075,1.977],[27.1023,17.48,0.1697,0.075,1.9641],[27.1023,20.52,0.1697,0.075,1.9641],[27.4258,17.48,0.1697,0.075,1.949],[27.4258,20.52,0.1697,0.075,1.949],[27.7492,17.48,0.1697,0.075,1.9319],[27.7492,20.52,0.1697,0.075,1.9319],[28.0727,17.48,0.1697,0.075,1.9128],[28.0727,20.52,0.1697,0.075,1.9128],[28.3961,17.48,0.1697,0.075,1.8918],[28.3961,20.52,0.1697,0.075,1.8918],[28.7195,17.48,0.1697,0.075,1.8688],[28.7195,20.52,0.1697,0.075,1.8688],[29.043,17.48,0.1697,0.075,1.844],[29.043,20.52,0.1697,0.075,1.844],[29.3664,17.48,0.1697,0.075,1.8174],[29.3664,20.52,0.1697,0.075,1.8174],[29.6898,17.48,0.1697,0.075,1.7891],[29.6898,20.52,0.1697,0.075,1.7891],[30.0133,17.48,0.1697,0.075,1.7591],[30.0133,20.52,0.1697,0.075,1.7591],[30.3367,17.48,0.1697,0.075,1.7275],[30.3367,20.52,0.1697,0.075,1.7275],[30.6602,17.48,0.1697,0.075,1.6944],[30.6602,20.52,0.1697,0.075,1.6944],[30.9836,17.48,0.1697,0.075,1.6599],[30.9836,20.52,0.1697,0.075,1.6599],[31.307,17.48,0.1697,0.075,1.624],[31.307,20.52,0.1697,0.075,1.624],[31.6305,17.48,0.1697,0.075,1.5868],[31.6305,20.52,0.1697,0.075,1.5868],[31.9539,17.48,0.1697,0.075,1.5485],[31.9539,20.52,0.1697,0.075,1.5485],[32.2773,17.48,0.1697,0.075,1.5091],[32.2773,20.52,0.1697,0.075,1.5091],[32.6008,17.48,0.1697,0.075,1.4688],[32.6008,20.52,0.1697,0.075,1.4688],[32.9242,17.48,0.1697,0.075,1.4275],[32.9242,20.52,0.1697,0.075,1.4275],[33.2477,17.48,0.1697,0.075,1.3855],[33.2477,20.52,0.1697,0.075,1.3855],[33.5711,17.48,0.1697,0.075,1.3427],[33.5711,20.52,0.1697,0.075,1.3427],[33.8945,17.48,0.1697,0.075,1.2994],[33.8945,20.52,0.1697,0.075,1.2994],[34.218,17.48,0.1697,0.075,1.2556],[34.218,20.52,0.1697,0.075,1.2556],[34.5414,17.48,0.1697,0.075,1.2114],[34.5414,20.52,0.1697,0.075,1.2114],[34.8648,17.48,0.1697,0.075,1.1669],[34.8648,20.52,0.1697,0.075,1.1669],[35.1883,17.48,0.1697,0.075,1.1223],[35.1883,20.52,0.1697,0.075,1.1223],[-48.9631,-24.9025,0.1228,0.1228,7.4343],[-47.6755,-25.372,0.1421,0.1421,5.6269],[-45.8127,-25.3195,0.1192,0.1192,8.0893],[-40.8839,-25.2829,0.1156,0.1156,8.8039],[-39.499,-25.2357,0.1598,0.1598,7.2731],[-49.2603,-26.3915,0.1185,0.1185,5.3289],[-47.293,-26.6412,0.1092,0.1092,7.814],[-45.7581,-26.4265,0.1505,0.1505,5.8993],[-41.2673,-26.6411,0.1603,0.1603,8.7113],[-39.7793,-26.7983,0.1283,0.1283,5.9395],[-48.9874,-28.1041,0.1542,0.1542,6.7526],[-47.4626,-28.1216,0.1223,0.1223,5.8062],[-46.002,-27.7409,0.161,0.161,7.0522],[-44.2675,-28.2115,0.136,0.136,6.2994],[-42.5304,-27.848,0.1549,0.1549,6.4271],[-41.0755,-28.1846,0.1341,0.1341,8.66],[-39.6802,-27.8572,0.1543,0.1543,7.3853],[-49.2279,-29.7007,0.1368,0.1368,7.754],[-47.4181,-29.3607,0.139,0.139,7.4835],[-46.0644,-29.4724,0.1641,0.1641,5.0638],[-44.3155,-29.4629,0.1351,0.1351,8.8534],[-42.7015,-29.1721,0.1576,0.1576,5.3245],[-40.8288,-29.2415,0.1493,0.1493,5.8599],[-39.597,-29.4596,0.1083,0.1083,6.8578],[-49.3156,-30.796,0.1545,0.1545,5.6804],[-47.7204,-30.763,0.1543,0.1543,7.6027],[-45.6443,-30.9336,0.1398,0.1398,8.3219],[-44.0524,-30.7952,0.1466,0.1466,6.2365],[-42.5923,-30.8274,0.1606,0.1606,6.5819],[-40.8799,-31.0174,0.1466,0.1466,6.166],[-39.2288,-30.9017,0.1508,0.1508,5.344],[-49.0788,-13.8649,0.1464,0.1464,5.6979],[-47.2342,-13.6986,0.1608,0.1608,8.1616],[-46.0442,-13.6461,0.1634,0.1634,7.3267],[-40.9564,-13.8751,0.1163,0.1163,7.4998],[-39.5156,-13.8714,0.1524,0.1524,8.6825],[-49.0783,-12.377,0.1629,0.1629,6.4323],[-47.2634,-12.2454,0.1378,0.1378,8.14],[-46.172,-12.2691,0.1327,0.1327,7.0974],[-41.1837,-12.2705,0.1414,0.1414,6.5345],[-39.2665,-12.5402,0.1365,0.1365,7.8843],[-49.2958,-10.937,0.1628,0.1628,5.6877],[-47.5367,-11.0487,0.1202,0.1202,8.6299],[-45.8918,-10.7852,0.1637,0.1637,8.0384],[-42.957,-10.9136,0.1228,0.1228,5.6278],[-41.1521,-11.1445,0.1641,0.1641,5.5492],[-39.2877,-10.8034,0.1363,0.1363,6.2403],[-48.9417,-9.7223,0.1357,0.1357,7.0369],[-47.3676,-9.7989,0.1207,0.1207,8.5816],[-45.7583,-9.3868,0.1326,0.1326,5.9149],[-44.2622,-9.3064,0.1132,0.1132,5.8852],[-42.7178,-9.7994,0.1204,0.1204,6.3517],[-41.1865,-9.4117,0.1113,0.1113,8.1174],[-39.2767,-9.3879,0.1119,0.1119,6.2878],[-48.8709,-8.2524,0.1287,0.1287,8.0244],[-47.5231,-7.9544,0.1088,0.1088,8.4199],[-46.0382,-8.1964,0.1154,0.1154,8.1591],[-44.4732,-7.8786,0.1325,0.1325,7.2991],[-42.702,-8.2837,0.1617,0.1617,5.9569],[-41.1938,-8.319,0.1368,0.1368,6.8475],[-39.7183,-7.946,0.1091,0.1091,5.796],[-47,-21.5,0.21,0.21,3.3],[-47,-17.5,0.21,0.21,3.3],[-41,-21.5,0.21,0.21,3.3],[-41,-17.5,0.21,0.21,3.3],[-48.7,-16.35,0.43,0.43,2.39],[-39.3,-16.35,0.43,0.43,2.39]]],[4,[[-7.041,36.6361,0.2777,0.2777,7.8703],[-15.2502,35.2377,0.2906,0.2906,8.4742],[8.2441,35.3358,0.2504,0.2504,6.5814],[12.4994,36.2945,0.2676,0.2676,7.3927],[-8.2533,39.0555,0.2726,0.2726,7.6292],[-14.369,41.2228,0.2506,0.2506,6.5907],[5.491,40.4044,0.2439,0.2439,6.28],[10.6962,41.3313,0.2673,0.2673,7.3797],[-5.8305,45.3087,0.2288,0.2288,5.5676],[-11.5381,43.8408,0.2811,0.2811,8.026],[5.576,43.1305,0.2575,0.2575,6.9196],[10.3884,45.3505,0.2727,0.2727,7.6352],[-8.2478,47.0595,0.2369,0.2369,5.9482],[-10.2016,49.4204,0.2726,0.2726,7.6271],[5.4509,47.2689,0.2381,0.2381,6.0038],[15.4281,49.0289,0.2379,0.2379,5.9947],[-6.0142,50.7372,0.2415,0.2415,6.163],[-11.5861,52.3286,0.2881,0.2881,8.357],[6.0281,52.6394,0.2783,0.2783,7.8976],[10.9989,51.5656,0.2423,0.2423,6.2031],[-5.5829,57.3165,0.2725,0.2725,7.6212],[-12.2809,57.4478,0.2583,0.2583,6.954],[8.0327,56.4844,0.2668,0.2668,7.3544],[12.4577,56.9865,0.2307,0.2307,5.657],[-7.073,58.8175,0.2322,0.2322,5.7276],[-14.9349,58.7375,0.2539,0.2539,6.7466],[5.9685,58.8486,0.2413,0.2413,6.1571],[14.8301,61.0159,0.2845,0.2845,8.1872],[-7.9702,63.51,0.2737,0.2737,7.6806],[-13.2836,64.0605,0.2607,0.2607,7.0703],[6.431,65.3341,0.2628,0.2628,7.165],[14.2329,63.3633,0.2419,0.2419,6.1859],[-5.6153,68.4218,0.2388,0.2388,6.0385],[-12.5111,68.9152,0.2582,0.2582,6.9492],[7.4426,68.5795,0.2595,0.2595,7.01],[13.4526,68.8364,0.2295,0.2295,5.6011],[-6.2798,71.279,0.2877,0.2877,8.3367],[-16.2239,73.271,0.2879,0.2879,8.347],[8.0733,71.7316,0.2415,0.2415,6.1658],[14.6054,73.346,0.2879,0.2879,8.3503],[-7.5952,74.5181,0.2709,0.2709,7.5498],[-10.3842,74.7954,0.2654,0.2654,7.289],[5.4824,77.427,0.2537,0.2537,6.7391],[12.3863,75.9962,0.2799,0.2799,7.9707],[-6.2567,78.9214,0.2652,0.2652,7.2812],[-15.4056,80.9418,0.2754,0.2754,7.7583],[8.1113,79.308,0.233,0.233,5.7667],[14.4334,79.8554,0.2363,0.2363,5.921],[-6.7436,85.1632,0.283,0.283,8.1155],[-16.0842,82.8037,0.2617,0.2617,7.117],[5.6565,84.1004,0.2505,0.2505,6.5882],[11.5668,84.9077,0.2474,0.2474,6.4428],[-5.9956,88.8858,0.2884,0.2884,8.3716],[-15.6529,87.7173,0.2636,0.2636,7.2058],[6.0247,89.0923,0.2351,0.2351,5.8635],[11.617,86.8204,0.2423,0.2423,6.2039],[-4.78,31,2.59,0.12,3.4],[4.78,31,2.59,0.12,3.4],[-2.3,19.5,0.11,11.5,3.05],[2.3,19.5,0.11,11.5,3.05],[-1.69,30.1,0.25,0.26,0.77],[11.65,-4,0.46,1.51,2.45],[11.253,-0.9848,0.7318,1.4742,2.45],[10.0892,1.825,0.985,1.3693,2.45],[8.2378,4.2378,1.2025,1.2025,2.45],[5.825,6.0892,1.3693,0.985,2.45],[3.0152,7.253,1.4742,0.7318,2.45],[-3.0152,7.253,1.4742,0.7318,2.45],[-5.825,6.0892,1.3693,0.985,2.45],[-8.2378,4.2378,1.2025,1.2025,2.45],[-10.0892,1.825,0.985,1.3693,2.45],[-11.253,-0.9848,0.7318,1.4742,2.45],[-11.65,-4,0.46,1.51,2.45],[-11.253,-7.0152,0.7318,1.4742,2.45],[-10.0892,-9.825,0.985,1.3693,2.45],[-8.2378,-12.2378,1.2025,1.2025,2.45],[-5.825,-14.0892,1.3693,0.985,2.45],[-3.0152,-15.253,1.4742,0.7318,2.45],[3.0152,-15.253,1.4742,0.7318,2.45],[5.825,-14.0892,1.3693,0.985,2.45],[8.2378,-12.2378,1.2025,1.2025,2.45],[10.0892,-9.825,0.985,1.3693,2.45],[11.253,-7.0152,0.7318,1.4742,2.45],[0,-4,1.62,1.62,2.55],[-5.6,-9.3,0.89,0.4,0.82],[-5.6,1.3,0.89,0.4,0.82],[5.6,-9.3,0.89,0.4,0.82],[5.6,1.3,0.89,0.4,0.82],[-2.3,-18.3,0.1,2.45,3.05],[2.3,-18.3,0.1,2.45,3.05],[-5.85,-28.2,0.11,8.25,3.05],[-3.9,-22.7,1.775,0.1,3.05],[-3.9,-33.7,1.775,0.1,3.05],[-2.55,-25.2,0.07,1.33,2.84],[-2.55,-30.9,0.07,1.33,2.84],[-4.2,-26.7,1.13,0.46,1.12],[-4.2,-25.63,0.67,0.67,0.6],[-4.2,-31.6,1.13,0.46,1.12],[-4.2,-30.53,0.67,0.67,0.6],[5.85,-28.2,0.11,8.25,3.05],[3.9,-22.7,1.775,0.1,3.05],[3.9,-33.7,1.775,0.1,3.05],[2.55,-25.2,0.07,1.33,2.84],[2.55,-30.9,0.07,1.33,2.84],[4.2,-26.7,1.13,0.46,1.12],[4.2,-25.63,0.67,0.67,0.6],[4.2,-31.6,1.13,0.46,1.12],[4.2,-30.53,0.67,0.67,0.6],[-2.3,-46.35,0.11,10.05,3.05],[2.3,-46.35,0.11,10.05,3.05],[-1.69,-37.2,0.25,0.26,0.77],[-1.5,-38.5,0.33,0.075,2.72],[-1.5,-48.4,0.33,0.075,2.72],[-1.5,-56.3,0.33,0.075,2.72],[-9.3021,-58,0.2333,0.2333,5.7772],[8.6757,-58,0.2519,0.2519,6.6524],[-14.2293,-62.25,0.2585,0.2585,6.9665],[15.1869,-61.6574,0.2629,0.2629,7.17],[-9.0817,-66,0.254,0.254,6.7522],[9.913,-66,0.2322,0.2322,5.7264],[-8.6722,-74,0.2444,0.2444,6.3004],[-12.9876,-73.1912,0.2312,0.2312,5.6794],[10.9414,-74,0.237,0.237,5.9518],[14.7379,-74.8135,0.246,0.246,6.3768],[-7.5276,-82,0.2517,0.2517,6.6466],[9.9497,-82,0.2433,0.2433,6.2483],[-13.9923,-86.4504,0.2237,0.2237,5.3294],[16.7588,-85.3994,0.2462,0.2462,6.3844],[-7.7324,-90,0.2177,0.2177,5.0455],[10.9455,-90,0.2137,0.2137,4.8544],[-8.391,-98,0.2283,0.2283,5.5429],[-13.7199,-97.3127,0.2237,0.2237,5.326],[11.4624,-98,0.235,0.235,5.8567],[15.674,-98.6276,0.2462,0.2462,6.3855],[-7.7808,-106,0.2566,0.2566,6.8744],[10.9046,-106,0.2138,0.2138,4.863],[-14.2289,-110.3975,0.2169,0.2169,5.0085],[16.652,-110.0993,0.2374,0.2374,5.9709],[-7.193,-114,0.2243,0.2243,5.3559],[10.1158,-114,0.2354,0.2354,5.8772],[-7.8572,-122,0.2333,0.2333,5.7804],[-12.5229,-122.0407,0.2493,0.2493,6.53],[10.7076,-122,0.2506,0.2506,6.5912],[16.2566,-122.4504,0.2187,0.2187,5.0932],[-7.4767,-130,0.2118,0.2118,4.7657],[10.7388,-130,0.2476,0.2476,6.4519],[-13.4564,-134.3706,0.2524,0.2524,6.6796],[15.2276,-134.3663,0.2203,0.2203,5.1675],[-7.5422,-138,0.2347,0.2347,5.8438],[9.412,-138,0.2311,0.2311,5.6769],[-9.2824,-146,0.2499,0.2499,6.5602],[-15.3482,-145.4278,0.2656,0.2656,7.2972],[9.6429,-146,0.2327,0.2327,5.7524],[16.2371,-145.3891,0.2398,0.2398,6.0852],[-9.3988,-154,0.2269,0.2269,5.4782],[10.1325,-154,0.2127,0.2127,4.8114],[-13.7634,-157.0152,0.2249,0.2249,5.3829],[14.5352,-158.6819,0.2521,0.2521,6.6625],[-9.7584,-162,0.2327,0.2327,5.7486],[9.3784,-162,0.2223,0.2223,5.2612],[-9.7933,-170,0.2598,0.2598,7.0239],[-14.8592,-170.9997,0.2264,0.2264,5.4553],[9.1704,-170,0.2498,0.2498,6.5531],[14.2694,-170.8216,0.2326,0.2326,5.7447],[-10.6636,-178,0.2423,0.2423,6.2003],[7.6905,-178,0.2527,0.2527,6.6932],[-15.1087,-182.9912,0.2177,0.2177,5.0466],[13.3507,-182.7133,0.2417,0.2417,6.173],[-10.1292,-186,0.2165,0.2165,4.9869],[8.5917,-186,0.2369,0.2369,5.9469],[-6.9026,-63,0.08,0.08,5.6],[-6.3101,-76,0.08,0.08,5.6],[-5.8616,-89,0.08,0.08,5.6],[-5.6257,-102,0.08,0.08,5.6],[-5.6387,-115,0.08,0.08,5.6],[-5.8985,-128,0.08,0.08,5.6],[-6.3654,-141,0.08,0.08,5.6],[-6.9678,-154,0.08,0.08,5.6],[-7.6134,-167,0.08,0.08,5.6],[-8.2033,-180,0.08,0.08,5.6],[-5.0429,-94,0.12,0.12,2.45],[13.642,-142,2.7,4.75,5.8],[12.8336,-159,2.7,4.75,5.8],[12.0165,-176,2.7,4.75,5.8]]]].map(([v,a])=>[v,a.map(([x,z,hx,hz,top])=>({x,z,hx,hz,top}))]));
const FUSUMA={x:0,z:-12.813,hx:2.95,hz:.075,bottom:1.105,top:3.86};
let fusumaClosed=false;

function rocketGround(x,z,v){return v===0?winter.floor(x,z):0}
function shrineBed(x,z,v){
 if(v!==0)return 0;

 if(Math.abs(x-25)<=10.35&&Math.abs(z-19)<=1.30)return .12+.91*Math.sin(Math.PI*Math.max(0,Math.min(1,(x-14.65)/20.7)));
 if(Math.hypot((x-25)/9.4,(z-19)/6.5)<1)return -.13;
 const a=x/1.85,b=-8.69+(z+8.69)/1.55;let h=0;
 if(Math.abs(a)<2.225)for(let j=0;j<5;j++)if(Math.abs(b-(-7.20-j*.32))<=(1.38-j*.02)/2)h=Math.max(h,.20+j*.19);
 if(Math.abs(a)<5.2&&b>=-15.725&&b<=-9.075)h=Math.max(h,1.07);
 if(Math.abs(a)<5&&b>=-10.96&&b<=-8.44)h=Math.max(h,1.1025);
 if(Math.abs(a)<=4.4&&b>=-14.75&&b<=-11.45)h=Math.max(h,1.105);
 return h;
}
function effectPositionOK(p,v){
 if(extraRoom(v)){const r=extraRoomSpec(v);return Array.isArray(p)&&p.length===3&&p.every(Number.isFinite)&&Math.abs(p[0])<r.half&&Math.abs(p[2])<r.half&&p[1]>=.1&&p[1]<=r.ceiling;}
 if(v===5)return Array.isArray(p)&&p.length===3&&p.every(Number.isFinite)&&Math.abs(p[0])<TEST_HALF&&Math.abs(p[2])<TEST_HALF&&p[1]>=.1&&p[1]<=TEST_CEILING;
 if(indoor(v))return brPositionOK(p);
 return Array.isArray(p)&&p.length===3&&p.every(Number.isFinite)&&Math.abs(p[0])<1000&&Math.abs(p[2])<1000&&Math.abs(p[1])<10000;
}
const TEST_PARTITION={x:0,z:0,hx:150,hz:.28,top:TEST_CEILING};
function extraRoomRects(v){
 const {half:h,ceiling:top}=extraRoomSpec(v),p=h+.25;
 return [{x:-p,z:0,hx:.25,hz:h+.5,top},{x:p,z:0,hx:.25,hz:h+.5,top},{x:0,z:-p,hx:h+.5,hz:.25,top},{x:0,z:p,hx:h+.5,hz:.25,top}];
}
const EXTRA_ROOM_RECTS=new Map([6,7,8].map(v=>[v,extraRoomRects(v)]));
function brRects(variant=world.variant){if(extraRoom(variant))return variant===8?EXTRA_ROOM_RECTS.get(variant).concat(questRocks()):variant===7?EXTRA_ROOM_RECTS.get(variant).concat(QUEST_CAMP_RECTS):EXTRA_ROOM_RECTS.get(variant);if(variant===5)return testPartitionClosed()?TEST_RECTS.concat(TEST_PARTITION):TEST_RECTS;if(variant===0&&fusumaClosed)return outdoorRects.get(0).concat(FUSUMA);return outdoorRects.get(variant)||(variant===3?FUN_STATIC:BR_STATIC.concat(BR_FEATURES.map((f,i)=>f.positions[roomBits[i]])));}
function roomActive(now){return [0,2,3,4,5,6,7,8].includes(world.variant)&&now>=world.startsAt+world.duration;}
function brSpawn(p,people=[],now=Date.now(),random=Math.random){
 const rects=brRects(),death=p?.pos||[-3.5,1.65,-3.5],previous=p?.lastSpawn||death;
 const alive=people.filter(other=>other!==p&&!other.deadUntil&&brPositionOK(other.pos));
 const nearbyEvents=roomEvents.filter(e=>now-e.at<5500&&brPositionOK(e.pos));
 const clear=(x,z)=>Math.abs(x)<BR_HALF-1&&Math.abs(z)<BR_HALF-1&&!rects.some(r=>Math.abs(x-r.x)<r.hx+.65&&Math.abs(z-r.z)<r.hz+.65);
 const candidates=[];
 for(let z=0;z<BR_SIZE;z++)for(let x=0;x<BR_SIZE;x++){
  const px=(x+.5)*BR_CELL-BR_HALF,pz=(z+.5)*BR_CELL-BR_HALF;
  if(!clear(px,pz))continue;
  const d=Math.hypot(px-death[0],pz-death[2]),last=Math.hypot(px-previous[0],pz-previous[2]);
  if(d<14||last<10)continue;
  const playerDist=alive.reduce((v,o)=>Math.min(v,Math.hypot(px-o.pos[0],pz-o.pos[2])),Infinity);
  const shotDist=fireworks.reduce((v,q)=>Math.min(v,Math.hypot(px-q.pos[0],pz-q.pos[2])),Infinity);
  const blastDist=nearbyEvents.reduce((v,e)=>Math.min(v,Math.hypot(px-e.pos[0],pz-e.pos[2])),Infinity);
  const enemyDist=world.variant===3?partygoers.reduce((v,e)=>Math.min(v,Math.hypot(px-e.pos[0],pz-e.pos[2])),Infinity):Infinity;
  const tier=(shotDist>=7&&blastDist>=7&&enemyDist>=10)?(playerDist>=8?2:1):0;
  candidates.push({pos:[px,1.65,pz],tier,score:Math.min(24,playerDist)+Math.min(24,shotDist)+Math.min(24,blastDist)});
 }
 if(!candidates.length)return [-3.5,1.65,-3.5];
 const best=Math.max(...candidates.map(c=>c.tier)),pool=candidates.filter(c=>c.tier===best);
 // Randomness among the safer locations, not a fixed preferred cell.
 const acceptable=best===0?pool.filter(c=>c.score>=Math.max(...pool.map(v=>v.score))-8):pool;
 const chosen=acceptable[Math.min(acceptable.length-1,Math.floor(random()*acceptable.length))].pos;
 if(p)p.lastSpawn=chosen.slice();
 return chosen;
}
function brDistance(a,b){return Math.hypot(a[0]-b[0],a[1]-b[1],a[2]-b[2]);}
function brPositionOK(p){return p&&p.length===3&&p.every(Number.isFinite)&&Math.abs(p[0])<56&&Math.abs(p[2])<56&&p[1]>=.1&&p[1]<=3.1;}
function observes(p,r){
 const fx=-Math.sin(p.yaw),fz=-Math.cos(p.yaw);
 const dx=Math.max(0,Math.abs(r.x-p.pos[0])-r.hx),dz=Math.max(0,Math.abs(r.z-p.pos[2])-r.hz);
 if(Math.hypot(dx,dz)<3.8)return true;
 if(Math.hypot(dx,dz)>68)return false;
 if(p.fly)return true;
 const corners=[[r.x,1.5,r.z],[r.x-r.hx,1.5,r.z-r.hz],[r.x+r.hx,1.5,r.z+r.hz],[r.x+r.hx,1.5,r.z-r.hz],[r.x-r.hx,1.5,r.z+r.hz]];
 const views=[p.pos];if(p.viewMode==='third')views.push([p.pos[0]-fx*3.5,p.pos[1]+.75,p.pos[2]-fz*3.5]);
 return views.some(v=>corners.some(c=>{const x=c[0]-v[0],z=c[2]-v[2],d=Math.hypot(x,z);return d<.5||((x*fx+z*fz)/d>=-.14&&brClear(v,c,BR_STATIC));}));
}
function shiftRooms(now,people){
 if(world.variant!==2||now<nextShift||!people.length)return;
 nextShift=now+1700;
 const candidates=[];
 for(let n=0;n<BR_FEATURES.length;n++){
  const i=(shiftCursor+n)%BR_FEATURES.length,f=BR_FEATURES[i],old=f.positions[roomBits[i]],next=f.positions[1-roomBits[i]];
  if(now-shiftAt[i]<9500||people.some(p=>observes(p,old)||observes(p,next)))continue;
  if(fireworks.some(q=>Math.min(Math.hypot(q.pos[0]-old.x,q.pos[2]-old.z),Math.hypot(q.pos[0]-next.x,q.pos[2]-next.z))<3))continue;
  const d=Math.min(...people.map(p=>Math.min(Math.hypot(p.pos[0]-old.x,p.pos[2]-old.z),Math.hypot(p.pos[0]-next.x,p.pos[2]-next.z))));
  candidates.push({i,score:d-(f.passage?7:0)+(n%7)*.12});
 }
 candidates.sort((a,b)=>a.score-b.score);
 for(const {i} of candidates.slice(0,3)){roomBits[i]=1-roomBits[i];shiftAt[i]=now;roomShiftCount++;if(BR_FEATURES[i].passage)passageShiftCount++;}
 shiftCursor=(shiftCursor+7)%BR_FEATURES.length;if(candidates.length)roomRevision++;
}
let partygoers=[],funNav=null;
function funFree(x,z){return Math.abs(x)<55.5&&Math.abs(z)<55.5&&!FUN_STATIC.some(r=>Math.abs(x-r.x)<r.hx+.36&&Math.abs(z-r.z)<r.hz+.36);}
function funGrid(){
 if(funNav)return funNav;
 const n=112,ok=new Uint8Array(n*n),edges=Array.from({length:n*n},()=>[]);
 for(let z=0;z<n;z++)for(let x=0;x<n;x++)ok[z*n+x]=Number(funFree(x-55.5,z-55.5));
 for(let z=0;z<n;z++)for(let x=0;x<n;x++){const i=z*n+x;if(!ok[i])continue;for(const [dx,dz] of [[1,0],[-1,0],[0,1],[0,-1]]){const a=x+dx,b=z+dz,j=b*n+a;if(a<0||a>=n||b<0||b>=n||!ok[j])continue;if(funFree(x-55.5+dx*.5,z-55.5+dz*.5))edges[i].push(j);}}
 return funNav={n,ok,edges};
}
function funCell(x,z){const {n,ok}=funGrid();let best=-1,d=Infinity;const a=Math.round(x+55.5),b=Math.round(z+55.5);for(let j=b-3;j<=b+3;j++)for(let i=a-3;i<=a+3;i++){if(i<0||j<0||i>=n||j>=n||!ok[j*n+i])continue;const q=Math.hypot(i-55.5-x,j-55.5-z);if(q<d){best=j*n+i;d=q;}}return best;}
function funPoint(i){return [i%112-55.5,0,Math.floor(i/112)-55.5];}
function funPath(a,b){if(a<0||b<0)return [];const {edges}=funGrid(),prev=new Int32Array(edges.length).fill(-1),q=[a];prev[a]=a;for(let k=0;k<q.length&&prev[b]<0;k++)for(const v of edges[q[k]])if(prev[v]<0){prev[v]=q[k];q.push(v);}if(prev[b]<0)return [];const out=[];for(let i=b;i!==a;i=prev[i])out.push(funPoint(i));return out.reverse();}
function spawnPartygoers(people){const spots=[[-42,-42],[42,-42],[-42,42],[42,42],[-14,14],[14,-14]];partygoers=spots.map(([x,z],id)=>{let i=funCell(x,z);if(i<0)i=funCell(0,0);return {id:id+1,pos:funPoint(i),yaw:0,moving:false,chase:false,stun:0,next:0,path:[],goal:null};});}
function tickPartygoers(now,dt,people){
 if(world.variant!==3||!people.length)return;
 if(!partygoers.length)spawnPartygoers(people);
 const alive=people.filter(p=>!p.deadUntil&&!p.fly&&p.immuneUntil<=now);
 for(const e of partygoers){
  e.moving=false;if(e.stun>now){e.chase=false;continue;}
  const eye=[e.pos[0],1.5,e.pos[2]];
  const visible=alive.filter(p=>brDistance(eye,p.pos)<22&&brClear(eye,p.pos,FUN_STATIC)).sort((a,b)=>brDistance(eye,a.pos)-brDistance(eye,b.pos));
  const target=visible[0];if(target){e.chase=true;e.goal=[target.pos[0],0,target.pos[2]];e.memory=now+4500;}
  else if(!e.memory||e.memory<now){e.chase=false;if(!e.goal||Math.hypot(e.goal[0]-e.pos[0],e.goal[2]-e.pos[2])<1){let i=-1;for(let k=0;k<15&&i<0;k++)i=funCell(e.pos[0]+(Math.random()-.5)*36,e.pos[2]+(Math.random()-.5)*36);e.goal=i>=0?funPoint(i):e.pos.slice();e.next=0;}}
  if(now>=e.next&&e.goal){e.path=funPath(funCell(e.pos[0],e.pos[2]),funCell(e.goal[0],e.goal[2]));e.next=now+(e.chase?450:2200);}
  let dest=e.path[0];if(target&&funFree(target.pos[0],target.pos[2])&&brClear([e.pos[0],.4,e.pos[2]],[target.pos[0],.4,target.pos[2]],FUN_STATIC,.36))dest=e.goal;
  if(dest){const dx=dest[0]-e.pos[0],dz=dest[2]-e.pos[2],d=Math.hypot(dx,dz),step=Math.min(d,dt*(e.chase?3.65:1.35));if(d<.12){e.path.shift();}else{const x=e.pos[0]+dx/d*step,z=e.pos[2]+dz/d*step;if(funFree(x,z)){e.pos=[x,0,z];e.yaw=Math.atan2(dx,dz);e.moving=true;}else e.next=0;}}
  for(const p of alive)if(!p.deadUntil&&Math.hypot(e.pos[0]-p.pos[0],e.pos[2]-p.pos[2])<.8&&brClear([e.pos[0],1,e.pos[2]],[p.pos[0],1,p.pos[2]],FUN_STATIC)){if(killInRoom(p,now)){e.stun=now+1200;e.chase=false;e.goal=null;e.path=[];break;}}
 }
}
// Independent physics state for the two indoor worlds. All uses of the
// context are synchronous; no await or callbacks can interleave the swap.
const roomStates=new Map([0,2,3,4,5,6,7,8].map(v=>[v,{shiftAt:BR_FEATURES.map(()=>0),roomShiftCount:0,passageShiftCount:0,roomBits:BR_FEATURES.map(()=>0),roomRevision:0,roomEvents:[],fireworks:[],nextShift:0,shiftCursor:0,gameSeq:0,lastGameTick:0,partygoers:[]}]));
function captureRoom(){return {shiftAt,roomShiftCount,passageShiftCount,roomBits,roomRevision,roomEvents,fireworks,nextShift,shiftCursor,gameSeq,lastGameTick,partygoers};}
function loadRoom(c){({shiftAt,roomShiftCount,passageShiftCount,roomBits,roomRevision,roomEvents,fireworks,nextShift,shiftCursor,gameSeq,lastGameTick,partygoers}=c);}
function withRoom(v,fn){
 const target=roomStates.get(v);if(!target)throw Error('invalid physics room');
 const previous=world,old=captureRoom();world={variant:v,fromVariant:v,startsAt:0,duration:0};loadRoom(target);
 try{return fn();}finally{roomStates.set(v,captureRoom());loadRoom(old);world=previous;}
}
function roomSnapshot(now){
 const ts=stopFor(world.variant),visualNow=now;
 return {quest:world.variant===7||world.variant===8?questSnapshot(world.variant,now):null,testBot:world.variant===5?testBotControlSnapshot():null,enemies:world.variant===3?partygoers.map(e=>({id:e.id,pos:e.pos,yaw:e.yaw,moving:e.moving,chase:e.chase,stunned:e.stun>visualNow})):[],variant:world.variant,revision:roomRevision,bits:roomBits.join(''),shifts:roomShiftCount,passageShifts:passageShiftCount,shots:fireworks.map(q=>({id:q.id,owner:q.owner,pos:q.pos,vel:q.vel,at:q.at,explodeAt:q.explodeAt,bounces:q.bounces||0,bouncePos:q.bouncePos||null,bounceAt:q.bounceAt||0,rocket:q.rocket===true,massRocket:q.massRocket===true,surround:q.surround===true,frozenAt:ts&&stopRate(ts,now)===0?now:0})),events:roomEvents.filter(e=>visualNow-e.at<18000)};
}
function killInRoom(p,now){if(p.invincible===true||p.deadUntil||p.immuneUntil>now)return null;if(p.variant===8)questLoseLife(p,now);if(p.accountId)p.deaths=(p.deaths||0)+1;p.hp=0;p.healAfter=0;resetBlast(p);if(p.variant!==8)p.flyEnabled=false;p.fly=false;p.deadUntil=now+2600;p.rapidEnabled=false;if(timeScales.get(p.variant)?.owner===p.id)timeScales.delete(p.variant);p.seat=null;p.throwAt=0;p.releaseAt=0;p.pendingThrows=[];if(rocketSlots(p).length)p.rocketSlots=newRocketSlots(p,now+2600);p.running=false;p.walking=false;if(p.accountId){p.lastStable={variant:p.variant,pos:mapSpawn(p.variant)};queueProfile(p,true);}return {id:p.id,pos:[p.pos[0],Math.max(.05,p.pos[1]-1.65),p.pos[2]]};}
function explodeRoom(q,now,people,rects,hit){
 if(q.exploded)return;q.exploded=true;deflectFireworks(q,now,rects);
 if(world.variant===7){roomEvents.push({id:++gameSeq,at:now,pos:q.pos.slice(),victims:[],massRocket:q.massRocket===true});if(roomEvents.length>48)roomEvents.splice(0,roomEvents.length-48);return;}
 if(world.variant===8){questExplosion(q,hit,now,rects);roomEvents.push({id:++gameSeq,at:now,pos:q.pos.slice(),victims:[],massRocket:q.massRocket===true});if(roomEvents.length>48)roomEvents.splice(0,roomEvents.length-48);return;}
 if(world.variant===3)for(const e of partygoers)if(Math.hypot(e.pos[0]-q.pos[0],e.pos[2]-q.pos[2])<2.8&&brClear(q.pos,[e.pos[0],1,e.pos[2]],rects)){e.stun=now+6000;e.chase=false;e.path=[];e.next=0;}
 const victims=[];for(const p of people){
  if(!testBotCombatAllowed(p)||p.deadUntil||p.immuneUntil>now||!effectPositionOK(p.pos,world.variant)||(TEST_BOT_IDS.includes(q.owner)&&!p.bot))continue;
  const center=[p.pos[0],p.pos[1]-.65,p.pos[2]],distance=brDistance(center,q.pos),direct=p===hit;
  if(q.rocket){
   if(direct||(distance<ROCKET_PUSH_RADIUS&&brClear(q.pos,center,rects))){
    const victim=rocketBlast(p,q,now,direct,center,distance);if(victim)victims.push(victim);
   }
  }else if(!p.invincible&&(direct||(distance<2.15&&brClear(q.pos,center,rects)))){const victim=killInRoom(p,now);if(victim)victims.push(victim);}
 }
 roomEvents.push({id:++gameSeq,at:now,pos:q.pos.slice(),victims,massRocket:q.massRocket===true});
 if(roomEvents.length>48)roomEvents.splice(0,roomEvents.length-48);
}


const SHOT_GRID_CELL=6;
let shotGrid=null,shotById=null,shotCellById=null,shotMaxSpeed=0;
function shotCell(pos){return pos.map(v=>Math.floor(v/SHOT_GRID_CELL));}
function shotCellKey(x,y,z){return x+','+y+','+z;}
function indexShot(q){
 if(!shotGrid)return;
 const [x,y,z]=shotCell(q.pos),key=shotCellKey(x,y,z),previous=shotCellById.get(q.id);
 if(key===previous)return;
 if(previous!==undefined){const set=shotGrid.get(previous);if(set){set.delete(q);if(!set.size)shotGrid.delete(previous);}}
 let set=shotGrid.get(key);if(!set){set=new Set();shotGrid.set(key,set);}set.add(q);shotCellById.set(q.id,key);
}
function buildShotGrid(list){
 shotGrid=new Map();shotById=new Map();shotCellById=new Map();shotMaxSpeed=0;
 for(const q of list){if(q.exploded)continue;indexShot(q);shotById.set(q.id,q);shotMaxSpeed=Math.max(shotMaxSpeed,Math.hypot(...q.vel));}
}
function clearShotGrid(){shotGrid=null;shotById=null;shotCellById=null;shotMaxSpeed=0;}
function nearbyShots(pos,r){
 if(!shotGrid)return fireworks;
 const lo=shotCell(pos.map(v=>v-r)),hi=shotCell(pos.map(v=>v+r)),out=[];
 for(let x=lo[0];x<=hi[0];x++)for(let y=lo[1];y<=hi[1];y++)for(let z=lo[2];z<=hi[2];z++){
  const set=shotGrid.get(shotCellKey(x,y,z));if(set)for(const q of set)out.push(q);
 }
 return out;
}
function defenseTarget(q,now){
 const id=Number(q.autoKey?.slice(2)),other=shotById?shotById.get(id):fireworks.find(v=>v.id===id);
 return interceptionThreat(q.owner,other,now)?other:null;
}

const GUARD_REHOMING_DELAY=1500;
function isDefenseRocket(q){return q.guardIntercept===true||q.defenseIntercept===true||q.autoKey?.startsWith('s:')===true;}
function interceptionThreat(owner,q,now){
 return !!q&&!q.exploded&&q.owner!==owner&&(world.variant!==8||q.questReflect===owner||q.mothAttack===true||questEnemies().some(e=>e.type==='boss'&&e.id===owner)&&!q.mothAttack&&!q.mothGuard&&!q.questReflect)&&!isDefenseRocket(q)&&q.explodeAt>now&&!(q.guardDeflectUntil>now);
}
function interceptionContact(a,d,prior,dt,radius){
 if(dt<=1e-9)return null;
 const t=rocketProjectileImpact(a,d,prior,dt,radius);
 if(t===null)return null;
 const at=a.map((x,i)=>x+d[i]*t),targetAt=prior.pos.map((x,i)=>x+prior.vel[i]*dt*t);
 let n=targetAt.map((x,i)=>x-at[i]),length=Math.hypot(...n);
 const incoming=d.map((x,i)=>x/dt-prior.vel[i]);
 if(length<1e-6){n=incoming.slice();length=Math.hypot(...n);}
 if(length<1e-6)return null;
 n=n.map(x=>x/length);
 const closing=incoming.reduce((sum,x,i)=>sum+x*n[i],0);
 if(closing<=1e-5)return null;
 return {t,at:targetAt,n};
}
function bounceIntercept(interceptor,target,now,contact){
 if(!interceptionThreat(interceptor.owner,target,now)||!contact)return false;
 if(interceptor.mothGuard||target.mothAttack){target.pos=contact.at.slice();target.exploded=true;interceptor.exploded=true;return true;}
 // Game collision: cancel opposing normal momentum and return a fraction
 // as rebound. Glancing contacts retain the incoming tangential velocity.
 // No force points away from the player unless the shot itself came from there.
 const n=contact.n,relative=interceptor.vel.map((x,i)=>x-target.vel[i]);
 const closing=relative.reduce((sum,x,i)=>sum+x*n[i],0);
 if(closing<=1e-5)return false;
 const restitution=.30,impulse=(1+restitution)*closing*.5;
 let v=target.vel.map((x,i)=>x+impulse*n[i]);
 const cap=target.rocket?23:18,m=Math.hypot(...v);
 if(m>cap)v=v.map(x=>x*cap/m);
 target.pos=contact.at.slice();indexShot(target);target.vel=v;target.bounces=(target.bounces||0)+1;
 target.bouncePos=contact.at.slice();target.bounceAt=now;
 target.homingKey=null;target.guardDeflectUntil=now+GUARD_REHOMING_DELAY;
 target.deflectedUntil=Math.max(target.deflectedUntil||0,target.guardDeflectUntil);
 // Exactly one friendly interception rocket pays for one actual contact.
 interceptor.exploded=true;
 return true;
}

function deflectFireworks(source,now,rects){
 const radius=3.2;
 for(const other of nearbyShots(source.pos,radius)){
  if(other===source||other.exploded||now>=other.explodeAt)continue;
  // Mass volleys keep their own swarm intact; other players' explosions still deflect them.
  if(source.massRocket&&other.massRocket&&source.owner===other.owner)continue;
  const dx=other.pos[0]-source.pos[0],dy=other.pos[1]-source.pos[1],dz=other.pos[2]-source.pos[2],d2=dx*dx+dy*dy+dz*dz;
  if(d2>=radius*radius||!brClear(source.pos,other.pos,rects,.005))continue;
  const delta=[dx,dy,dz],dist=Math.sqrt(d2);
  const dir=dist>.015?delta.map(x=>x/dist):[Math.sin(other.id*2.4),.25,Math.cos(other.id*2.4)],force=(other.rocket?6:12)*(1-dist/radius);
  const v=other.vel.map((x,i)=>x+dir[i]*force+(i===1?force*.10:0)),speed=Math.hypot(...v),cap=other.rocket?23:20;
  other.vel=speed>cap?v.map(x=>x*cap/speed):v;
  other.bounces=(other.bounces||0)+1;other.bouncePos=other.pos.slice();other.bounceAt=now;
  if(other.rocket){other.homingKey=null;other.deflectedUntil=Math.max(other.deflectedUntil||0,now+220);}
 }
}
function launchRoom(p,now,aim){
 const yaw=aim?.yaw??p.yaw,pitch=Math.max(-.7,Math.min(.6,aim?.pitch??p.pitch)),fx=-Math.sin(yaw),fz=-Math.cos(yaw),rects=brRects(),start=[p.pos[0]+fx*.3,Math.max(.28,Math.min(combatCeiling(p.variant)-.40,p.pos[1]-.26)),p.pos[2]+fz*.3];
 if(!brClear(p.pos,start,rects,.06)){start[0]=p.pos[0];start[2]=p.pos[2];}
 fireworks.push({id:++gameSeq,owner:p.id,at:now,explodeAt:now+1750,pos:start,bounces:0,bouncePos:null,bounceAt:0,vel:[fx*6.6*Math.cos(pitch),2+Math.sin(pitch)*4.8,fz*6.6*Math.cos(pitch)]});
}

function rocketAimDistance(p,aim,rects){
 const c=Math.cos(aim.pitch),dir=[-Math.sin(aim.yaw)*c,Math.sin(aim.pitch),-Math.cos(aim.yaw)*c];
 let distance=Number.isFinite(aim.distance)?Math.max(.8,Math.min(ROCKET_AIM_RANGE,aim.distance)):ROCKET_AIM_RANGE;
 const end=p.pos.map((x,i)=>x+dir[i]*distance);
 let nearest=1;for(const r of rects){const t=brRayRect(p.pos,end,r);if(t!==null&&t>.002&&t<nearest)nearest=t;}
 return Math.max(.8,distance*nearest);
}
function rocketSpreadTarget(origin,aim,distance,random=Math.random){
 const a=aim.yaw,b=aim.pitch,c=Math.cos(b),dir=[-Math.sin(a)*c,Math.sin(b),-Math.cos(a)*c],right=[Math.cos(a),0,-Math.sin(a)],up=[Math.sin(a)*Math.sin(b),c,Math.cos(a)*Math.sin(b)];
 const radius=Math.sqrt(random()),angle=random()*Math.PI*2;
 return origin.map((v,k)=>v+dir[k]*distance+radius*(right[k]*Math.cos(angle)+up[k]*Math.sin(angle)));
}
function launchRocket(p,now,aim,i,distance,rects=brRects(),massRocket=false,rapidRocket=false){
 let start=rocketPosition(p,i,now);
 if(!brClear(p.pos,start,rects,.075))start=p.pos.slice();
 const target=rocketSpreadTarget(p.pos,aim,distance??rocketAimDistance(p,aim,rects)),v=target.map((x,k)=>x-start[k]),len=Math.hypot(...v)||1;
 const speed=manualRocketSpeed();
 fireworks.push({id:++gameSeq,owner:p.id,at:now,explodeAt:now+ROCKET_FLIGHT_MS,pos:start,vel:v.map(x=>x/len*speed),rocket:true,massRocket,rapidRocket,bounces:0});
}
// Lead the moving game projectile, not just its position in the last network tick.
function rocketInterceptLead(delta,vel,speed,maxLead=.8){
 const a=vel.reduce((sum,x)=>sum+x*x,0)-speed*speed,b=2*delta.reduce((sum,x,i)=>sum+x*vel[i],0),c=delta.reduce((sum,x)=>sum+x*x,0);
 let t=Infinity;
 if(Math.abs(a)<1e-8){if(b<0)t=-c/b;}
 else{const disc=b*b-4*a*c;if(disc>=0){for(const r of [(-b-Math.sqrt(disc))/(2*a),(-b+Math.sqrt(disc))/(2*a)])if(r>0)t=Math.min(t,r);}}
 if(!Number.isFinite(t))t=Math.sqrt(c)/(speed+Math.hypot(...vel)||1);
 return Math.min(maxLead,Math.max(0,t));
}
function steerRocket(q,dt,rects,people,enemies,now){
 if(q.surround){steerSurround(q,dt,people,enemies,now);return;}

 if(dt<=0||q.deflectedUntil>now)return;
 if(q.mothAttack){
  const target=people.find(p=>p.id===q.mothTarget&&!p.deadUntil&&p.immuneUntil<=now);
  if(target){const point=[target.pos[0],target.pos[1]-.55,target.pos[2]],delta=point.map((v,i)=>v-q.pos[i]),len=Math.hypot(...delta);if(len>.01&&len<=MOTH.homing&&brClear(q.pos,point,rects,.015))q.vel=delta.map(v=>v/len*MOTH.speed);}
  return;
 }
 if(isDefenseRocket(q)){
  const target=defenseTarget(q,now);
  // Lost targets do not erase interceptors in flight; they expire harmlessly.
  if(!target)return;
  const delta=target.pos.map((v,i)=>v-q.pos[i]),speed=q.guardIntercept?GUARD_INTERCEPT_SPEED:ROCKET_AUTO_SPEED;
  const lead=rocketInterceptLead(delta,target.vel,speed,.35);
  for(let i=0;i<3;i++)delta[i]+=target.vel[i]*lead;
  const len=Math.hypot(...delta);if(len>.01){
   const desired=delta.map(v=>v/len),current=q.vel.map(v=>v/(Math.hypot(...q.vel)||speed)),blend=Math.min(1,dt*42);
   const mixed=current.map((v,i)=>v*(1-blend)+desired[i]*blend),m=Math.hypot(...mixed);
   q.vel=(m>1e-6?mixed.map(v=>v/m):desired).map(v=>v*speed);
  }
  return;
 }
 const candidates=[];
 for(const p of people)if(testBotCombatAllowed(p)&&p.id!==q.owner&&(!TEST_BOT_IDS.includes(q.owner)||p.bot)&&!p.deadUntil&&!(p.immuneUntil>now)&&effectPositionOK(p.pos,world.variant))candidates.push({key:'p:'+p.id,point:[p.pos[0],p.pos[1]-.60,p.pos[2]]});
 for(const e of enemies)if(Array.isArray(e.pos))candidates.push({key:'e:'+e.id,point:questEnemyCenter(e)});
 if(q.autoKey?.startsWith('s:'))for(const other of fireworks)if(!other.exploded&&other!==q&&other.owner!==q.owner&&q.autoKey==='s:'+other.id)candidates.push({key:q.autoKey,point:other.pos.slice(),velocity:other.vel.slice()});
 const distance=t=>brDistance(q.pos,t.point),visible=t=>brClear(q.pos,t.point,rects,.015);
 let target=q.autoKey?candidates.find(t=>t.key===q.autoKey&&visible(t)):null;
 if(!target&&q.homingKey)target=candidates.find(t=>t.key===q.homingKey&&visible(t));
 if(!target){
  let best=3.000001;
  for(const t of candidates){const d=distance(t);if(d<best&&visible(t)){target=t;best=d;}}
 }
 if(!target){q.homingKey=null;return;}
 q.homingKey=target.key;
 const delta=target.point.map((v,i)=>v-q.pos[i]),speed=Math.hypot(...q.vel)||ROCKET_AUTO_SPEED,intercept=target.key.startsWith('s:');
 if(intercept&&target.velocity){const lead=rocketInterceptLead(delta,target.velocity,speed,.32);for(let i=0;i<3;i++)delta[i]+=target.velocity[i]*lead;}
 const len=Math.hypot(...delta);
 if(len<.01)return;
 // Game-only steering, retaining speed and swept collision handling.
 const desired=delta.map(v=>v/len),current=q.vel.map(v=>v/speed),blend=Math.min(1,dt*(intercept?28:18));
 const mixed=current.map((v,i)=>v*(1-blend)+desired[i]*blend),m=Math.hypot(...mixed);
 q.vel=(m>1e-6?mixed.map(v=>v/m):desired).map(v=>v*speed);
}
function autoTargets(p,people,rects,now){
 const origin=[p.pos[0],p.pos[1]-.35,p.pos[2]],targets=[],assignments=new Map();
 for(const q of fireworks)if(!q.exploded&&q.owner===p.id&&q.autoKey)assignments.set(q.autoKey,(assignments.get(q.autoKey)||0)+1);
 const add=(key,point,priority)=>{
  const dist=brDistance(origin,point);if(dist>ROCKET_AUTO_RANGE||dist<.1||!brClear(origin,point,rects,.015))return;
  const assigned=assignments.get(key)||0;
  if(assigned>=(priority===0?3:2))return;
  targets.push({key,point,priority,dist});
 };
 for(const q of fireworks)if(interceptionThreat(p.id,q,now))add('s:'+q.id,q.pos.slice(),0);
 for(const other of people)if(world.variant!==8&&world.variant!==7&&other!==p&&(!p.bot||other.bot)&&!other.deadUntil&&!(other.immuneUntil>now))add('p:'+other.id,[other.pos[0],other.pos[1]-.60,other.pos[2]],1);
 if(world.variant===8)for(const e of questEnemies())add('e:'+e.id,questEnemyCenter(e),1);
 if(world.variant===3)for(const e of partygoers)if(e.stun<=now)add('e:'+e.id,[e.pos[0],1.05,e.pos[2]],1);
 return targets.sort((a,b)=>a.priority-b.priority||a.dist-b.dist);
}
// Automatic defense is independent from the offensive full-auto switch.
function tickSuperGuard(p,rects,now){
 if(p.superGuard!==true||attackMode(p.superAttack)||p.rocketAutoPaused||p.deadUntil||p.floorFall||now-p.seen>2200||now<(p.guardNext||0))return 0;
 const slots=rocketSlots(p),ready=slots.map((at,i)=>at<=now?i:-1).filter(i=>i>=0);
 const cap=Math.min(18,ready.length,guardInterceptCapacity(p));if(cap<=0)return 0;
 const origin=[p.pos[0],p.pos[1]-.35,p.pos[2]],targets=[],assignments=new Map();
 for(const a of fireworks)if(!a.exploded&&a.owner===p.id&&a.autoKey)assignments.set(a.autoKey,(assignments.get(a.autoKey)||0)+1);
 for(const q of fireworks){
  if(!interceptionThreat(p.id,q,now))continue;
  const delta=q.pos.map((v,i)=>v-origin[i]),dist=Math.hypot(...delta);
  if(dist>GUARD_INTERCEPT_RANGE||!brClear(origin,q.pos,rects,.015))continue;
  // Prioritize shots projected to approach this player, then nearby shots and short fuses.
  const vv=q.vel.reduce((sum,v)=>sum+v*v,0),dot=delta.reduce((sum,v,i)=>sum+v*q.vel[i],0);
  const eta=vv>1e-6?Math.max(0,Math.min(1.3,-dot/vv)):0;
  const closest=Math.hypot(...delta.map((v,i)=>v+q.vel[i]*eta));
  const incoming=dot<0&&closest<2.4,urgent=dist<3.5||incoming;
  const assigned=assignments.get('s:'+q.id)||0;
  const desired=urgent?3:2;
  if(assigned<desired)targets.push({q,dist,eta,urgent,assigned,desired,score:(urgent?0:50)+dist+eta*2+Math.min(2,(q.explodeAt-now)/1000)});
 }
 targets.sort((a,b)=>a.score-b.score);
 const used=[],positions=new Map(ready.map(i=>[i,rocketPosition(p,i,now)]));
 // Round robin: each threat gets one interceptor before any gets a second or third.
 for(let pass=0;pass<3&&used.length<cap;pass++){
  for(const t of targets){
   if(used.length>=cap)break;
   if(t.assigned+pass>=t.desired)continue;
   let nearest=-1,bestRing=Infinity,bestDist=Infinity;
   for(let j=0;j<ready.length;j++){const i=ready[j],ring=guardRing(i),a=positions.get(i),d=(a[0]-t.q.pos[0])**2+(a[1]-t.q.pos[1])**2+(a[2]-t.q.pos[2])**2;if(ring<bestRing||ring===bestRing&&d<bestDist){nearest=j;bestRing=ring;bestDist=d;}}
   if(nearest<0)break;
   const i=ready.splice(nearest,1)[0];
   let start=positions.get(i).slice();
   if(!brClear(p.pos,start,rects,.075))start=origin.slice();
   if(!brClear(start,t.q.pos,rects,.015))start=origin.slice();
   const delta=t.q.pos.map((v,j)=>v-start[j]),lead=rocketInterceptLead(delta,t.q.vel,GUARD_INTERCEPT_SPEED,.7);
   for(let j=0;j<3;j++)delta[j]+=t.q.vel[j]*lead;
   const len=Math.hypot(...delta);
   const vel=len>.01?delta.map(v=>v/len*GUARD_INTERCEPT_SPEED):[0,GUARD_INTERCEPT_SPEED,0];
   fireworks.push({id:++gameSeq,owner:p.id,at:now,explodeAt:now+GUARD_INTERCEPT_LIFE,pos:start,vel,rocket:true,guardIntercept:true,bounces:0,autoKey:'s:'+t.q.id,homingKey:'s:'+t.q.id});
   used.push(i);
  }
 }
 if(used.length){scheduleRocketRefill(p,slots,used,now);p.guardNext=now+GUARD_INTERCEPT_INTERVAL;}
 return used.length;
}
function tickAutoRockets(p,people,rects,now){
 if(attackMode(p.superAttack))return 0;
 if(!p.rocketAutoVisible||!p.rocketAuto||p.rocketAutoPaused||p.deadUntil||p.floorFall||now-p.seen>2200||now<(p.rocketAutoNext||0))return 0;
 const slots=rocketSlots(p),ready=slots.map((at,i)=>({at,i})).filter(x=>x.at<=now).map(x=>x.i);
 let targets=autoTargets(p,people,rects,now);
 if(p.superGuard===true){
  // The independent guard routine handles projectile targets. Offensive auto waits until danger clears.
  if(fireworks.some(q=>interceptionThreat(p.id,q,now)&&brDistance(q.pos,p.pos)<GUARD_INTERCEPT_RANGE&&brClear(p.pos,q.pos,rects,.015)))return 0;
  targets=targets.filter(t=>t.priority!==0);
 }
 if(!targets.length)return 0;
 const defending=targets.some(t=>t.priority===0),reserve=Math.min(Math.max(0,slots.length-1),Math.floor(slots.length*(defending?ROCKET_AUTO_RESERVE:ROCKET_AUTO_ATTACK_RESERVE)/ROCKET_COUNT));
 const count=Math.min(rocketConfigured(p)?rocketVolleyCount(p):Infinity,defending?7:3,ready.length-reserve,fireworkCapacity());if(count<=0)return 0;
 let launched=0;const usedSlots=[];
 for(const target of targets){
  if(launched>=count)break;
  if(defending&&target.priority!==0)continue;
  if(p.superGuard===true)guardReadyOrder(p,ready,target.point,now);
  const k=p.superGuard===true?0:Math.floor(Math.random()*ready.length),i=ready.splice(k,1)[0];
  let start=rocketPosition(p,i,now);if(!brClear(p.pos,start,rects,.075))start=p.pos.slice();
  const threat=target.priority===0?fireworks.find(q=>'s:'+q.id===target.key):null;
  const delta=target.point.map((x,j)=>x-start[j]);
  if(threat){const lead=rocketInterceptLead(delta,threat.vel,ROCKET_AUTO_SPEED,.8);for(let j=0;j<3;j++)delta[j]+=threat.vel[j]*lead;}
  const len=Math.hypot(...delta);
  if(len<.05)continue;
  fireworks.push({id:++gameSeq,owner:p.id,at:now,explodeAt:now+ROCKET_FLIGHT_MS,pos:start,vel:delta.map(v=>v/len*ROCKET_AUTO_SPEED),rocket:true,bounces:0,defenseIntercept:target.priority===0,autoKey:target.key,homingKey:target.key});
  usedSlots.push(i);launched++;
 }
 if(launched){scheduleRocketRefill(p,slots,usedSlots,now);p.rocketAutoNext=now+ROCKET_AUTO_INTERVAL;}
 return launched;
}
function rocketProjectileImpact(a,d,target,dt,rad=.60){
 const r=a.map((v,i)=>v-target.pos[i]),v=d.map((x,i)=>x-target.vel[i]*dt);
 const c=r.reduce((sum,x)=>sum+x*x,0)-rad*rad;if(c<=0)return 0;
 const aa=v.reduce((sum,x)=>sum+x*x,0),b=r.reduce((sum,x,i)=>sum+2*x*v[i],0),disc=b*b-4*aa*c;
 if(aa<1e-10||disc<0)return null;
 const t=(-b-Math.sqrt(disc))/(2*aa);return t>=0&&t<=1?t:null;
}
function brWallImpact(a,d,r,pad=.075){
 let enter=-Infinity,exit=Infinity,normal=null;
 for(const k of [0,1,2]){
  const c=k===0?r.x:k===1?(r.top+(r.bottom||0))/2:r.z,h=(k===0?r.hx:k===1?(r.top-(r.bottom||0))/2:r.hz)+pad,p=a[k],v=d[k];
  if(Math.abs(v)<1e-10){if(p<c-h||p>c+h)return null;continue;}
  const near=(c-h-p)/v,far=(c+h-p)/v;
  const t=Math.min(near,far),u=Math.max(near,far);
  if(t>enter){enter=t;normal=[0,0,0];normal[k]=v>0?-1:1;}
  exit=Math.min(exit,u);
  if(enter>exit)return null;
 }
 if(!normal||enter>1||exit<0)return null;
 // Recover from numerical overlap without bouncing repeatedly at a surface.
 if(enter<0){
  const sides=[{gap:a[0]-(r.x-r.hx-pad),n:[-1,0,0]},{gap:r.x+r.hx+pad-a[0],n:[1,0,0]},
   {gap:a[2]-(r.z-r.hz-pad),n:[0,0,-1]},{gap:r.z+r.hz+pad-a[2],n:[0,0,1]},{gap:a[1]-(r.bottom||0)+pad,n:[0,-1,0]},{gap:r.top+pad-a[1],n:[0,1,0]}];
  const edge=sides.reduce((best,v)=>v.gap<best.gap?v:best);
  if(edge.gap<0||d.reduce((sum,v,i)=>sum+v*edge.n[i],0)>=0)return null;
  return {t:0,n:edge.n,push:edge.gap+.002};
 }
 return {t:enter,n:normal,push:.002};
}
function advanceFirework(q,dt,rects,now){
 const path=[q.pos.slice()],ceiling=combatCeiling(world.variant);
 let remain=dt;
 q.vel[1]-=5.2*dt;
 for(let i=0;i<6&&remain>1e-6;i++){
  const a=q.pos.slice(),d=q.vel.map(v=>v*remain);
  let hit=null;
  const consider=h=>{if(h&&h.t>=0&&h.t<=1&&(!hit||h.t<hit.t))hit=h;};
  for(const r of rects)consider(brWallImpact(a,d,r));
  if(d[1]<-1e-10&&a[1]+d[1]<.105)consider({t:Math.max(0,(.105-a[1])/d[1]),n:[0,1,0],push:.002});
  if(d[1]>1e-10&&a[1]+d[1]>ceiling-.12)consider({t:Math.max(0,(ceiling-.12-a[1])/d[1]),n:[0,-1,0],push:.002});
  if(!hit){q.pos=a.map((v,k)=>v+d[k]);path.push(q.pos.slice());break;}
  const impact=a.map((v,k)=>v+d[k]*hit.t);
  q.pos=impact.map((v,k)=>v+hit.n[k]*hit.push);
  q.pos[1]=Math.max(.105,Math.min(ceiling-.12,q.pos[1]));
  path.push(q.pos.slice());
  const vn=q.vel.reduce((sum,v,k)=>sum+v*hit.n[k],0);
  if(vn<0){
   const vertical=hit.n[1]!==0,normalKeep=vertical?.80:.87,tangentKeep=vertical?.94:.97;
   q.vel=q.vel.map((v,k)=>(v-vn*hit.n[k])*tangentKeep-vn*normalKeep*hit.n[k]);
   if(hit.n[1]>0&&q.vel[1]<.24)q.vel[1]=.24;
   q.bounces=(q.bounces||0)+1;q.bouncePos=impact;q.bounceAt=now;
  }
  remain*=1-hit.t;
 }
 q.pos[1]=Math.max(.105,Math.min(ceiling-.12,q.pos[1]));
 return path;
}
function shotTouchesPlayer(path,p){
 for(let i=1;i<path.length;i++){
  const a=path[i-1],b=path[i],dx=b[0]-a[0],dz=b[2]-a[2];
  const f=Math.max(0,Math.min(1,((p.pos[0]-a[0])*dx+(p.pos[2]-a[2])*dz)/(dx*dx+dz*dz||1)));
  const x=a[0]+dx*f,y=a[1]+(b[1]-a[1])*f,z=a[2]+dz*f;
  if(Math.hypot(p.pos[0]-x,p.pos[2]-z)<.55&&y>=p.pos[1]-1.55&&y<=p.pos[1]+.22)return true;
 }
 return false;
}

// Conservative swept bounds: skip distant walls without changing contact tests.
function rocketWallCandidates(a,d,rects,pad=.055){
 const eps=1e-8,loX=Math.min(a[0],a[0]+d[0])-pad-eps,hiX=Math.max(a[0],a[0]+d[0])+pad+eps,
 loY=Math.min(a[1],a[1]+d[1])-pad-eps,hiY=Math.max(a[1],a[1]+d[1])+pad+eps,
 loZ=Math.min(a[2],a[2]+d[2])-pad-eps,hiZ=Math.max(a[2],a[2]+d[2])+pad+eps;
 return rects.filter(r=>r.x+r.hx>=loX&&r.x-r.hx<=hiX&&r.z+r.hz>=loZ&&r.z-r.hz<=hiZ&&r.top>=loY&&(r.bottom||0)<=hiY);
}
function advanceRocket(q,dt,rects,people,now,stepStart){
 steerRocket(q,dt,rects,world.variant===7?[]:world.variant===8?(q.mothAttack?people:q.questReflect?people.filter(p=>p.id===q.questReflect):[]):people,world.variant===8?(q.questReflect?[]:questEnemies()):world.variant===3?partygoers:[],now);
 if(q.exploded)return false;
 const a=q.pos.slice(),d=q.vel.map(v=>v*dt);let best=1,impact=false,victim=null,intercept=null,terrain=null;
 const consider=(t,p=null,shot=null,surface=null)=>{if(t!==null&&t>=0&&t<=best){best=t;impact=true;victim=p;intercept=shot;terrain=surface;}};
 for(const r of rocketWallCandidates(a,d,rects)){const hit=brWallImpact(a,d,r,.055);if(hit)consider(hit.t,null,null,hit);}
 const floor=rocketGround(a[0]+d[0],a[2]+d[2],world.variant)+.08;
 if(d[1]<0&&a[1]+d[1]<floor)consider(Math.max(0,(floor-a[1])/d[1]),null,null,{n:[0,1,0],push:.003});
 if(!indoor(world.variant)&&a[1]+d[1]<=floor&&a[1]>rocketGround(a[0],a[2],world.variant)+.08)consider(1,null,null,{n:[0,1,0],push:.003});
 if((combatRoom(world.variant)||world.variant===7)&&d[1]>0&&a[1]+d[1]>combatCeiling(world.variant)-.08)consider((combatCeiling(world.variant)-.08-a[1])/d[1],null,null,{n:[0,-1,0],push:.003});
 function actor(pos,half,hit){const r={x:pos[0],z:pos[2],hx:half,hz:half,bottom:pos[1]-1.65,top:pos[1]+(hit?.type==='boss'?2.05:.22)};const v=brWallImpact(a,d,r,.055);if(v)consider(v.t,hit);}
 const defensive=isDefenseRocket(q);
 if(!defensive){
  for(const p of people)if(world.variant!==7&&(world.variant!==8||q.mothAttack||q.questReflect===p.id)&&testBotCombatAllowed(p)&&!p.deadUntil&&p.id!==q.owner&&(!TEST_BOT_IDS.includes(q.owner)||p.bot))actor(p.pos,.30,p.immuneUntil<=now?p:null);
   if(world.variant===8&&!q.questReflect&&!q.mothAttack)for(const e of questEnemies())actor([e.pos[0],(e.pos[1]||0)+(e.type==='slime'?.78:1.65),e.pos[2]],e.type==='boss'?1.20:e.type==='slime'?.52:.48,e);
  if(world.variant===3)for(const e of partygoers)actor([e.pos[0],1.95,e.pos[2]],.37,null);
 }else for(const other of nearbyShots(a,Math.hypot(...d)+Math.max(25,shotMaxSpeed)*dt+1)){
  if(other===q||!interceptionThreat(q.owner,other,now))continue;
  const prior=stepStart?.get(other.id)||other,contact=interceptionContact(a,d,prior,dt,q.guardIntercept?.85:.60);
  if(contact)consider(contact.t,null,{target:other,contact});
 }
 q.pos=a.map((v,k)=>v+d[k]*best);
 // Keep the initial spread alive against room surfaces; actor impacts stay unchanged.
 if(terrain&&surroundScattering(q,now)&&now<q.explodeAt){
  const n=terrain.n,normal=q.vel.reduce((sum,v,i)=>sum+v*n[i],0);
  const impactPos=q.pos.slice();
  q.pos=q.pos.map((v,i)=>v+n[i]*(terrain.push||.003));
  if(n[1]>0)q.pos[1]=Math.max(q.pos[1],rocketGround(q.pos[0],q.pos[2],world.variant)+.083);
  if(normal<0)q.vel=q.vel.map((v,i)=>v-2*normal*n[i]);
  q.bounces=(q.bounces||0)+1;q.bouncePos=impactPos;q.bounceAt=now;
  return true;
 }
 if(intercept&&bounceIntercept(q,intercept.target,now,intercept.contact)){const prior=stepStart?.get(intercept.target.id);if(prior)prior.remaining=dt*(1-best);roomEvents.push({id:++gameSeq,at:now,pos:q.pos.slice(),victims:[],intercept:true,massRocket:intercept.target.massRocket===true});if(roomEvents.length>48)roomEvents.splice(0,roomEvents.length-48);return false;}
 if(world.variant===8&&victim?.type&&QUEST_TYPES.includes(victim.type)&&questReflect(q,victim,now))return true;
 if(impact||now>=q.explodeAt){if(defensive){q.exploded=true;return false;}explodeRoom(q,now,people,rects,victim);return false;}return true;
}
function tickBackrooms(now=Date.now()){
 const ts=stopFor(world.variant),elapsed=Math.max(0,now-(lastGameTick||now)),lost=timeStepLoss.get(world.variant)||0;timeStepLoss.delete(world.variant);
 const gain=scaleStepGain.get(world.variant)||0;scaleStepGain.delete(world.variant);
 const dt=Math.min(.6,Math.max(0,(elapsed-lost+gain)/1000));lastGameTick=now;
 if(!roomActive(now))return;
 const people=[...sessionsV2.values()].filter(p=>p.variant===world.variant&&travelReady(p,now)&&now-p.seen<TTL&&p.pos&&effectPositionOK(p.pos,world.variant));
 const humans=people.slice();
 if(world.variant===7||world.variant===8)for(const p of humans)if(!ts||p.id===ts.owner)questAdvance(p,now);
 if(world.variant===7)questShotTick(now,dt,humans,questCamp);
 if(world.variant===8){if(!questPeople().length){questRun=null;fireworks=[];roomEvents=[];return;}questTick(now,dt,humans);}
 if(world.variant===6){
  for(const p of people){const rate=ts?(p.id===ts.owner?elapsed:elapsed-lost):elapsed*actorScale(p);tickHealth(p,now,Math.min(.6,Math.max(0,rate/1000)));}
  fireworks=[];roomEvents=[];return;
 }
 if(world.variant===5){if(!humans.length){testBots=[];testBattleWinner=null;testBattlePhase='setup';fireworks=[];roomEvents=[];return;}people.push(...getTestBots(now,humans[0]));}
 for(const p of people){
  if(!testBotCombatAllowed(p)||ts&&dt<=1e-8&&p.id!==ts.owner)continue;
  if(world.variant===8&&!p.bot&&p.deadUntil&&p.deadUntil<=now){questRespawn(p,now);continue;}
  if(!p.bot&&p.deadUntil&&p.deadUntil<=now){p.deadUntil=0;resetHealth(p);p.life=(p.life||0)+1;p.pos=indoor(world.variant)?brSpawn(p,people,now):mapSpawn(world.variant);p.immuneUntil=now+3200;p.fly=false;p.walking=false;p.running=false;}
  const healthDt=Math.min(.6,Math.max(0,(ts?(p.id===ts.owner?elapsed:elapsed-lost):elapsed*actorScale(p))/1000));tickHealth(p,now,healthDt);
  if(world.variant===7||world.variant===8){p.releaseAt=0;p.pendingThrows=[];}
  if(p.releaseAt&&now>=p.releaseAt&&!p.deadUntil){p.releaseAt=0;launchRoom(p,now,p.normalAim);p.normalAim=null;}
  if(!p.deadUntil&&p.pendingThrows?.length){const future=[];for(const aim of p.pendingThrows){if(aim.at<=now)launchRoom(p,now,aim);else future.push(aim);}p.pendingThrows=future;}
 }
 if(dt<=1e-8)return;
 if(indoor(world.variant)){shiftRooms(now,people);const steps=Math.max(1,Math.ceil(dt/.10));for(let i=0;i<steps;i++)tickPartygoers(now,dt/steps,people);}
 const rects=brRects();
 if(world.variant===5){for(const bot of testBots){const botDt=Math.min(.6,Math.max(0,(ts?elapsed-lost:elapsed*actorScale(bot))/1000));if(!ts||botDt>0)testBotStep(bot,testBots.find(q=>q!==bot),rects,now,botDt);}}
 if(!ts){const fighters=people.filter(testBotCombatAllowed);for(const p of fighters)tickSuperGuard(p,rects,now);for(const p of fighters)tickAutoRockets(p,fighters,rects,now);for(const p of fighters)tickRapidAttack(p,rects,now);}
 const steps=Math.max(1,Math.ceil(dt/.10)),stepDt=dt/steps;
 for(let step=0;step<steps;step++){
 const live=[];
 buildShotGrid(fireworks);
 const stepStart=new Map(fireworks.map(q=>[q.id,{pos:q.pos.slice(),vel:q.vel.slice()}]));
 const ordered=fireworks.slice().sort((a,b)=>Number(!!b.guardIntercept)-Number(!!a.guardIntercept)||Number(!!b.autoKey?.startsWith('s:'))-Number(!!a.autoKey?.startsWith('s:')));
 for(const q of ordered){
  if(q.exploded)continue;
  const moveDt=stepStart.get(q.id)?.remaining??stepDt;
  if(q.rocket){if(moveDt<=1e-9&&now<q.explodeAt||advanceRocket(q,Math.max(0,moveDt),rects,people,now,stepStart)){live.push(q);indexShot(q);}continue;}
  advanceFirework(q,moveDt,rects,now);indexShot(q);
  // Ordinary fireworks use their existing fuse timer only; rockets retain impact bursts.
  if(now>=q.explodeAt)explodeRoom(q,now,people,rects,null);else live.push(q);
 }
 fireworks=live.filter(q=>!q.exploded);clearShotGrid();}
 roomEvents=roomEvents.filter(e=>now-e.at<18000);
 if(world.variant===5)finishTestBattle();
}
function teleportInside(v,x,z){
 if(extraRoom(v)){const h=extraRoomSpec(v).half-.35;return Math.abs(x)<h&&Math.abs(z)<h;}
 if(v===5)return Math.abs(x)<TEST_HALF-.35&&Math.abs(z)<TEST_HALF-.35;
 if(v===0)return x>=-68.6&&x<=68.6&&z>=-68.6&&z<=71.6&&(Math.hypot((x-25)/9.4,(z-19)/6.5)>=1.035||Math.abs(x-25)<=10.35&&Math.abs(z-19)<=1.3);
 if(indoor(v))return Math.abs(x)<BR_HALF-.35&&Math.abs(z)<BR_HALF-.35;
 if(v===4)return z>33.2&&z<=88&&Math.abs(x)<17||z>=30&&z<=35&&Math.abs(x)<6.8||z>=7.2&&z<=33.5&&Math.abs(x)<2.12||Math.hypot(x,z+4)<12.32||z>=-20.6&&z<=-14.6&&Math.abs(x)<2.15||z>=-36.5&&z<=-20&&Math.abs(x)<5.65||z>=-56.8&&z<=-35.6&&Math.abs(x)<2.12||z>=-185&&z<=-56&&Math.abs(x)<17.5;
 return false;
}
function teleportDestination(p,aim,sight){
 const v=p.variant,rects=brRects(v),a=p.pos;
 const pointOK=q=>Array.isArray(q)&&q.length===3&&q.every(Number.isFinite);
 if(!sight||!pointOK(sight.origin)||!pointOK(sight.direction)||!pointOK(sight.point))return null;
 const origin=sight.origin,dir=sight.direction,target=sight.point;
 const n=Math.hypot(...dir),d=target.map((x,i)=>x-origin[i]),len=Math.hypot(...d);
 // The 205m camera clipping plane is a rendering limit, not a fixed warp length.
 if(Math.abs(n-1)>.02||len<.12||len>205.5||brDistance(origin,a)>6||d.reduce((sum,x,i)=>sum+x*dir[i],0)<len*.9995)return null;
 let end=target.slice();
 // Never accept a target behind the first intervening wall. The ray from the
 // actual camera is checked against the server's map-specific collision boxes.
 let first=1;
 for(const r of rects){const t=brRayRect(origin,target,r,.025);if(t!==null&&t>.002&&t<first)first=t;}
 if(first<1)end=origin.map((x,i)=>x+d[i]*first);
 const horizontal=Math.hypot(dir[0],dir[2]);
 const ux=horizontal>1e-5?dir[0]/horizontal:0,uz=horizontal>1e-5?dir[2]/horizontal:0;
 // A floor hit lands at the looked-at coordinates. If a wall or another
 // player occupies them, search only a small distance back from that hit.
 for(let back=0;back<=3.001;back+=.12){
  const x=end[0]-ux*back,z=end[2]-uz*back,foot=rocketGround(x,z,v);
  if(!teleportInside(v,x,z)||Math.hypot(x-a[0],z-a[2])<.12)continue;
  if(rects.some(r=>foot<r.top-.035&&foot+1.65>(r.bottom||0)&&Math.abs(x-r.x)<r.hx+.26&&Math.abs(z-r.z)<r.hz+.26))continue;
  if([...sessionsV2.values()].some(q=>q!==p&&q.variant===v&&q.ready&&!q.deadUntil&&Math.hypot(x-q.pos[0],z-q.pos[2])<.6))continue;
  return [x,foot+1.65,z];
 }
 return null;
}
function validAim(a){return a&&Number.isFinite(a.yaw)&&Math.abs(a.yaw)<=Math.PI+.001&&Number.isFinite(a.pitch)&&Math.abs(a.pitch)<=Math.PI/2+.001;}

function attackTarget(p,aim,rects){
 const c=Math.cos(aim.pitch),dir=[-Math.sin(aim.yaw)*c,Math.sin(aim.pitch),-Math.cos(aim.yaw)*c];
 const distance=rocketAimDistance(p,aim,rects),origin=p.pos;
 let target=origin.map((v,i)=>v+dir[i]*distance),key=null,best=distance+.4;
 const consider=(point,id)=>{
  const d=point.map((v,i)=>v-origin[i]),along=d.reduce((sum,v,i)=>sum+v*dir[i],0);
  if(along<.8||along>best||Math.hypot(...d.map((v,i)=>v-dir[i]*along))>1.1||!brClear(origin,point,rects,.015))return;
  best=along;target=point;key=id;
 };
 for(const q of sessionsV2.values())if(p.variant!==7&&p.variant!==8&&!p.bot&&q!==p&&q.variant===p.variant&&travelReady(q,Date.now())&&!q.deadUntil&&q.pos)consider([q.pos[0],q.pos[1]-.60,q.pos[2]],'p:'+q.id);
 if(p.variant===5&&testBattlePhase==='running')for(const bot of testBots)if(bot!==p&&!bot.deadUntil)consider([bot.pos[0],bot.pos[1]-.60,bot.pos[2]],'p:'+bot.id);
 if(p.variant===3)for(const e of partygoers)consider([e.pos[0],1.05,e.pos[2]],'e:'+e.id);
 if(p.variant===8)for(const e of questEnemies())consider([e.pos[0],e.type==='slime'?.55:1.05,e.pos[2]],'e:'+e.id);
 target[1]=Math.max(rocketGround(target[0],target[2],p.variant)+.22,target[1]);
 if(indoor(p.variant))target[1]=Math.min(BR_CEILING-.22,target[1]);
 return {target,key};
}

function surroundAttack(p,now,aim,slots,indices,rects){
 const count=indices.length,rotation=Math.random()*Math.PI*2,mode=surroundTargetMode(p.surroundMode);
 // Uniform coverage of all azimuths and nonnegative elevation, independent of aim.
 for(let j=0;j<count;j++){
  let origin=rocketPosition(p,indices[j],now);if(!brClear(p.pos,origin,rects,.075))origin=p.pos.slice();
  const y=(j+.5)/count,r=Math.sqrt(1-y*y),yaw=rotation+j*2.399963229728653;
  const speed=6+Math.random()*14;
  fireworks.push({id:++gameSeq,owner:p.id,at:now,explodeAt:now+SURROUND_LIFE_MS,pos:origin,vel:[-Math.sin(yaw)*r*speed,y*speed,-Math.cos(yaw)*r*speed],rocket:true,massRocket:true,surround:true,surroundMode:mode,surroundTarget:null,bounces:0});
 }
}
function fireSuperAttack(p,aim,rects,now){
 const mode=attackMode(p.superAttack);if(!mode||!validAim(aim)||now<(p.attackNext||0))return 0;
 const slots=rocketSlots(p),ready=slots.map((t,i)=>t<=now?i:-1).filter(i=>i>=0);
 const requested=mode==='rapid'?2+Math.floor(Math.random()*2):mode==='volley'?200:SUPER_ATTACK_COUNT;
 const roomCap=massFireworkCapacity(),cap=mode==='rapid'?Math.min(roomCap,Math.max(0,RAPID_FLIGHT_LIMIT-fireworks.filter(q=>q.rapidRocket&&!q.exploded&&q.owner===p.id).length)):roomCap;
 // A mass attack is atomic: wait for a full charge and room capacity, never silently truncate a salvo.
 if(ready.length<requested||cap<requested)return 0;
 const count=Math.min(ready.length,requested,cap);
 if(count<=0)return 0;
 // Rotate the selection so every visible waiting rocket is usable, not just a decorative pool.
 const cursor=(p.attackCursor||0)%SUPER_ATTACK_COUNT;
 ready.sort((a,b)=>(a-cursor+SUPER_ATTACK_COUNT)%SUPER_ATTACK_COUNT-(b-cursor+SUPER_ATTACK_COUNT)%SUPER_ATTACK_COUNT);
 const indices=ready.slice(0,count);
 p.attackCursor=(indices[count-1]+1)%SUPER_ATTACK_COUNT;
 if(mode==='surround')surroundAttack(p,now,aim,slots,indices,rects);
 else{const distance=rocketAimDistance(p,aim,rects);for(const i of indices)launchRocket(p,now,aim,i,distance,rects,true,mode==='rapid');}
 scheduleRocketRefill(p,slots,indices,now);
 p.attackNext=now+(mode==='rapid'?RAPID_INTERVAL_MS:mode==='volley'?2000:3000);
 p.rocketLast=now;
 return count;
}
function setRapidEnabled(p,on,now){
 p.rapidEnabled=on===true&&p.superAttack==='rapid';
 if(p.rapidEnabled){p.rapidPaused=false;p.attackNext=now;}
 return p.rapidEnabled;
}
function tickRapidAttack(p,rects,now){
 if(p.superAttack!=='rapid'||!p.rapidEnabled)return;
 if(now-p.seen>RAPID_LEASE_MS||p.deadUntil||p.floorFall){p.rapidEnabled=false;return;}
 if(p.rapidPaused||p.rocketAutoPaused)return;
 const speed=actorScale(p),bursts=speed>1?Math.min(8,Math.ceil(speed*.5)+1):1;
 for(let i=0;i<bursts;i++){const due=p.attackNext||now;if(due>now||!fireSuperAttack(p,{yaw:p.yaw,pitch:p.pitch},rects,now))break;if(speed>1)p.attackNext=Math.max(now-800,due)+RAPID_INTERVAL_MS;}
}

function roomCommand(p,s,res,now){
 const ts=stopFor(p.variant);if(ts&&p.id!==ts.owner){reply(res,423,{error:'time stopped'});return;}
 if(!roomActive(now)||!travelReady(p,now)||p.variant!==world.variant||!effectPositionOK(p.pos,world.variant)||p.deadUntil||p.floorFall){reply(res,409,{error:'not available'});return;}
 if(s.rocket===true){
  const slots=rocketSlots(p),aim=s.aim;
  if(typeof s.rapid==='boolean'){
   if(p.superAttack!=='rapid'||!slots.length){reply(res,403,{error:'rapid mode required'});return;}
   const on=setRapidEnabled(p,s.rapid,now);
   if(on&&validAim(aim)&&!p.rocketAutoPaused)fireSuperAttack(p,aim,brRects(),now);
   reply(res,200,{rocketSlots:slots,rocketStarts:rocketStarts(p),rapidOn:on,rocketAuto:false,rocketAutoVisible:p.rocketAutoVisible===true,serverTime:now});return;
  }
  if(p.superAttack==='rapid'){reply(res,400,{error:'use rapid toggle'});return;}
  if(typeof s.auto==='boolean'){if(!slots.length||!p.rocketAutoVisible||attackMode(p.superAttack)){reply(res,403,{error:'rocket mode required'});return;}p.rocketAuto=s.auto;p.rocketAutoNext=now;reply(res,200,{rocketSlots:slots,rocketStarts:rocketStarts(p),rocketAuto:p.rocketAuto,rocketAutoVisible:p.rocketAutoVisible===true,serverTime:now});return;}
  if(!slots.length||!validAim(aim)){reply(res,403,{error:'rocket mode required'});return;}
  if(attackMode(p.superAttack)){
   const count=fireSuperAttack(p,aim,brRects(),now);
   if(!count){reply(res,429,{error:'reloading or room capacity'});return;}
   reply(res,200,{rocketSlots:slots,rocketStarts:rocketStarts(p),rocketAuto:false,rocketAutoVisible:p.rocketAutoVisible===true,accepted:count,serverTime:now});return;
  }
  const ready=slots.map((t,i)=>({t,i})).filter(o=>o.t<=now).map(o=>o.i);
  const requested=rocketConfigured(p)?rocketVolleyCount(p):ROCKET_MIN_VOLLEY+Math.floor(Math.random()*(ROCKET_MAX_VOLLEY-ROCKET_MIN_VOLLEY+1));
  const count=Math.min(ready.length,fireworkCapacity(),requested);
  if((p.rocketLast||0)>now-350||count<1){reply(res,429,{error:'reloading'});return;}p.rocketLast=now;
  const rects=brRects(),distance=rocketAimDistance(p,aim,rects);
  if(p.superGuard===true){const c=Math.cos(aim.pitch);guardReadyOrder(p,ready,[p.pos[0]-Math.sin(aim.yaw)*c*distance,p.pos[1]+Math.sin(aim.pitch)*distance,p.pos[2]-Math.cos(aim.yaw)*c*distance],now);}
  else for(let j=ready.length-1;j>0;j--){const k=Math.floor(Math.random()*(j+1));[ready[j],ready[k]]=[ready[k],ready[j]];}
  for(let j=0;j<count;j++){launchRocket(p,now,aim,ready[j],distance,rects);}
  scheduleRocketRefill(p,slots,ready.slice(0,count),now);
  reply(res,200,{rocketSlots:slots,rocketStarts:rocketStarts(p),rocketAuto:p.rocketAuto===true,rocketAutoVisible:p.rocketAutoVisible===true,accepted:count,serverTime:now});return;
 }
 if(!combatRoom(p.variant)||p.variant===8){reply(res,409,{error:'normal firework in combat rooms only'});return;}
 const aims=Array.isArray(s.aims)?s.aims.slice(0,1):[s];
 if(!aims.length||!aims.every(validAim)){reply(res,400,{error:'invalid aim'});return;}
 const fireworkParty=false;
 if(!fireworkParty&&((p.cooldown||0)>now||p.releaseAt)){reply(res,429,{error:'cooldown'});return;}
 const count=Math.min(aims.length,fireworkCapacity(),fireworkParty?8:1);
 if(!count){reply(res,429,{error:'room effect capacity'});return;}
 p.throwAt=now;
 if(fireworkParty){
  p.pendingThrows=p.pendingThrows||[];
  for(let i=0;i<count;i++)p.pendingThrows.push({yaw:aims[i].yaw,pitch:aims[i].pitch,at:now+650});
  p.cooldown=0;
 }else{
  p.normalAim={yaw:aims[0].yaw,pitch:aims[0].pitch};p.releaseAt=now+650;p.cooldown=now+2100;
 }
 reply(res,200,{throwAt:p.throwAt,cooldown:p.cooldown,accepted:count,party:fireworkParty,serverTime:now});
}

// Voice signaling only: audio travels via WebRTC, never through this server.
const VOICE_RANGE=46,VOICE_TTL=4500,VOICE_MSG_TTL=20000;
let voiceSeq=0;
function voiceActive(p,now){return !!p&&p.voiceUntil>now&&now-p.seen<TTL&&travelReady(p,now)&&!p.deadUntil&&!p.floorFall&&Array.isArray(p.pos);}
function voiceNear(a,b,now){return a!==b&&a.variant===b.variant&&voiceActive(a,now)&&voiceActive(b,now)&&Math.hypot(a.pos[0]-b.pos[0],a.pos[1]-b.pos[1],a.pos[2]-b.pos[2])<=VOICE_RANGE;}
function cleanVoiceSignal(m){
 if(!m||typeof m.to!=='string'||m.to.length>80||typeof m.call!=='string'||!/^[a-z0-9-]{8,80}$/i.test(m.call)||typeof m.mid!=='string'||!/^[a-z0-9-]{8,80}$/i.test(m.mid))return null;
 const {to,call,mid,kind}=m;
 if(kind==='offer'||kind==='answer'){
  const s=m.data?.sdp;if(typeof s!=='string'||s.length>24000||!/^v=0\r?\n/.test(s)||!/^m=audio /m.test(s)||/^m=(?!audio )/m.test(s)||m.data.type!==kind)return null;
  return {to,call,mid,kind,data:{type:kind,sdp:s}};
 }
 if(kind==='ice'){
  const d=m.data;if(!d||typeof d.candidate!=='string'||!d.candidate.startsWith('candidate:')||d.candidate.length>2048)return null;
  const sdpMid=typeof d.sdpMid==='string'&&d.sdpMid.length<=100?d.sdpMid:null,sdpMLineIndex=Number.isInteger(d.sdpMLineIndex)&&d.sdpMLineIndex===0?0:null;
  if(sdpMid===null&&sdpMLineIndex===null)return null;
  return {to,call,mid,kind,data:{candidate:d.candidate,sdpMid,sdpMLineIndex,usernameFragment:typeof d.usernameFragment==='string'&&d.usernameFragment.length<=256?d.usernameFragment:null}};
 }
 if(kind==='bye')return {to,call,mid,kind,data:null};
 return null;
}
function voiceCommand(p,s,res,now){
 if(stopFor(p.variant)){p.voiceUntil=0;p.voiceMic=false;p.voiceInbox=[];reply(res,200,{self:p.id,peers:[],signals:[]});return;}
 if(s.enabled!==true){p.voiceUntil=0;p.voiceMic=false;p.voiceInbox=[];p.voiceSeen=new Map();reply(res,200,{self:p.id,peers:[],signals:[]});return;}
 if(now-(p.lastVoice||0)<120){reply(res,429,{error:'voice rate limit'});return;}p.lastVoice=now;
 if(!p.voiceUntil||p.voiceUntil<=now){p.voiceInbox=[];p.voiceSeen=new Map();}
 p.voiceUntil=now+VOICE_TTL;p.voiceMic=s.mic===true;
 const near=[...sessionsV2.values()].filter(q=>voiceNear(p,q,now)),byId=new Map(near.map(q=>[q.id,q]));
 p.voiceSeen=p.voiceSeen||new Map();
 for(const [k,at] of p.voiceSeen)if(now-at>VOICE_MSG_TTL)p.voiceSeen.delete(k);
 for(const raw of (Array.isArray(s.messages)?s.messages.slice(0,12):[])){
  const m=cleanVoiceSignal(raw);if(!m||p.voiceSeen.has(m.mid))continue;
  const q=byId.get(m.to);if(!q)continue;
  // One deterministic offerer per pair prevents simultaneous offers.
  if((m.kind==='offer'&&p.id>=q.id)||(m.kind==='answer'&&p.id<=q.id))continue;
  p.voiceSeen.set(m.mid,now);
  const box=q.voiceInbox=(q.voiceInbox||[]).filter(v=>now-v.at<VOICE_MSG_TTL);
  box.push({id:++voiceSeq,from:p.id,call:m.call,kind:m.kind,data:m.data,at:now});
  if(box.length>96)box.splice(0,box.length-96);
 }
 const ack=Number.isSafeInteger(s.ack)?Math.max(0,Math.min(s.ack,voiceSeq)):0;
 p.voiceInbox=(p.voiceInbox||[]).filter(v=>v.id>ack&&now-v.at<VOICE_MSG_TTL&&byId.has(v.from));
 reply(res,200,{self:p.id,peers:near.map(q=>({id:q.id,mic:q.voiceMic===true,pos:q.pos})),signals:p.voiceInbox.slice(0,24)});
}


function safeProfilePosition(v,pos){
 return [0,2,3,4,5,6,7,8].includes(v)&&effectPositionOK(pos,v)&&teleportInside(v,pos[0],pos[2])&&pos[1]>=.9&&pos[1]<=(indoor(v)?2.9:18);
}
const jsonObject=v=>v&&typeof v==='object'&&!Array.isArray(v)?v:{};
function decodeProfile(row){try{return jsonObject(JSON.parse(row.profile_json));}catch{return {};}}
function snapshotProfile(p){
 const v=p.variant===8?7:[0,2,3,4,5,6,7,8].includes(p.variant)?p.variant:0,stable=p.lastStable,point=stable?.variant===v&&safeProfilePosition(v,stable.pos)?stable.pos:mapSpawn(v);
 return {version:1,places:{...p.places,[v===7?'quest':'shrine']:{v,pos:point}},avatar:validAvatar(p.avatar)?cleanAvatar(p.avatar):null,variant:v,pos:point.slice(),secretMenu:p.secretMenu===true,questAdminEnabled:p.secretMenu===true&&p.questAdminEnabled===true,hp:Math.max(v===7?1:0,Math.ceil(playerHP(p))),
  permissions:{map:p.mapEnabled===true,fly:p.flyEnabled===true,timeStop:p.timeStopEnabled===true,timeScale:p.timeScaleEnabled===true,timeIndividual:p.timeIndividualEnabled===true,invincible:p.invincible===true,speed:p.speedMultiplier===3?3:p.speedMultiplier===2?2:1,teleport:p.teleportEnabled===true,rocket:normalRocketEnabled(p),superGuard:p.superGuard===true,superAttack:attackMode(p.superAttack),autoDisplay:p.rocketAutoVisible===true,miko:p.miko===true},
  rocketConfig:{orbit:rocketOrbitCount(p),volley:rocketConfigured(p)?rocketVolleyCount(p):null,refill:rocketRefillMode(p.rocketRefill),surroundMode:surroundTargetMode(p.surroundMode)},inventory:jsonObject(p.inventory),abilities:jsonObject(p.abilities),achievements:jsonObject(p.achievements),
  visited:[...new Set((p.visited||[v]).filter(x=>[0,2,3,4,5,6,7,8].includes(x)))],
  stats:{deaths:Math.max(0,p.deaths||0),playMs:Math.max(0,Math.floor(p.playMs||0))}};
}
function queueProfile(p,force=false){
 if(!p.accountId||!p.accountHash)return Promise.resolve(true);
 if(p.authChanging)return accountWrites.get(p.accountHash)||Promise.resolve(!p.saveError);
 const now=Date.now(),hash=p.accountHash;
 if(!force&&now-(p.lastSaveAttempt||0)<30000)return accountWrites.get(hash)||Promise.resolve(!p.saveError);
 p.lastSaveAttempt=now;
 const data=JSON.stringify(snapshotProfile(p)),previous=accountWrites.get(hash)||Promise.resolve(true);
 const work=previous.catch(()=>false).then(async()=>{
  if(data===p.savedProfile&&!p.saveError)return true;
  try{
   if(!await accountStore.save(p.accountId,hash,data,Date.now())){failedAccountWrites.delete(hash);p.saveError=true;return false;}
   p.savedProfile=data;p.savedAt=Date.now();p.saveError=false;failedAccountWrites.delete(hash);return true;
  }catch{p.saveError=true;failedAccountWrites.set(hash,{player:p,at:Date.now()});return false;}
 });
 accountWrites.set(hash,work);work.then(()=>{if(accountWrites.get(hash)===work)accountWrites.delete(hash);});return work;
}
function retryAccountSaves(now){
 for(const [hash,x] of failedAccountWrites)if(now-x.at>=30000&&!accountWrites.has(hash)){if(now-x.player.seen>3600000){failedAccountWrites.delete(hash);continue;}queueProfile(x.player,true);}
}
function accountInfo(p){return {id:p.accountId,name:p.name,savedAt:p.savedAt||0,saveError:!!p.saveError};}
function restoreAccount(row,token,now){
 const data=decodeProfile(row),perm=jsonObject(data.permissions),stats=jsonObject(data.stats);
 const p={id:row.id,accountId:row.id,accountHash:row.login_hash,accountExpires:Number(row.login_expires),name:row.name,seen:now,last:0,life:0,deadUntil:0,immuneUntil:now+3200,throwAt:0,releaseAt:0,pendingThrows:[],cooldown:0,fireworkParty:false};
 initializeTravel(p);const v=data.variant===8?7:[0,2,3,4,5,6,7,8].includes(data.variant)?data.variant:0;
 p.variant=v;p.pos=safeProfilePosition(v,data.pos)?data.pos.slice():mapSpawn(v);p.lastStable={variant:v,pos:p.pos.slice()};
 p.travel={variant:v,fromVariant:v,revision:++travelSeq,startsAt:0,duration:0,arrival:p.pos.slice(),reason:'join'};
 p.avatar=validAvatar(data.avatar)?cleanAvatar(data.avatar):null;
 p.places=jsonObject(data.places);p.secretMenu=false;p.questAdminEnabled=p.secretMenu&&data.questAdminEnabled===true;p.mapEnabled=perm.map===true;p.flyEnabled=perm.fly===true;p.timeStopEnabled=perm.timeStop===true;p.timeScaleEnabled=perm.timeScale===true;p.timeIndividualEnabled=perm.timeIndividual===true;p.invincible=perm.invincible===true;p.speedMultiplier=perm.speed===3?3:perm.speed===2?2:1;p.teleportEnabled=perm.teleport===true;
 const rocketConfig=jsonObject(data.rocketConfig);
 p.rocketOrbitCount=boundedRocketCount(rocketConfig.orbit,ROCKET_COUNT);p.rocketRefill=rocketRefillMode(rocketConfig.refill);p.surroundMode=surroundTargetMode(rocketConfig.surroundMode);
 if(Number.isInteger(rocketConfig.volley))p.rocketVolleyCount=boundedRocketCount(rocketConfig.volley,8);
 p.superAttack=attackMode(perm.superAttack);p.superGuard=!p.superAttack&&perm.superGuard===true;p.rocketNormalEnabled=perm.rocket===true;
 p.rocketSlots=p.superAttack||p.superGuard||perm.rocket===true?newRocketSlots(p,now):[];
 p.rocketAutoVisible=perm.autoDisplay===true;p.rocketAuto=false;
 p.miko=perm.miko===true&&![...sessionsV2.values()].some(q=>q.accountId!==p.accountId&&q.miko);
 p.inventory=jsonObject(data.inventory);p.abilities=jsonObject(data.abilities);p.achievements=jsonObject(data.achievements);if(p.inventory.questRpg)questProfile(p);if(Number.isFinite(data.hp)&&data.hp>0){p.hp=Math.min(maxHP(p),data.hp);if(p.hp<maxHP(p))p.healAfter=now+HP_REGEN_DELAY;}
 p.visited=[...new Set([...(Array.isArray(data.visited)?data.visited.filter(x=>[0,2,3,4,5,6,7,8].includes(x)):[]),v])];
 p.deaths=Number.isSafeInteger(stats.deaths)?Math.max(0,stats.deaths):0;p.playMs=Number.isSafeInteger(stats.playMs)?Math.max(0,stats.playMs):0;
 p.savedProfile=row.profile_json;p.savedAt=Number(row.updated_at)||now;p.lastSaveAttempt=now-Math.floor(Math.random()*15000);
 sessionsV2.set(token,p);return p;
}
async function resumeAccount(token,now,resetArrival=false){
 if(!accountLib.validToken(token))return {status:401};
 const existing=sessionsV2.get(token);
 if(existing?.accountId&&existing.accountExpires>now){
  if(existing.authChanging)return {status:409};
  if(resetArrival&&!stopFor(existing.variant)){existing.ready=false;existing.travel={variant:existing.variant,fromVariant:existing.variant,revision:++travelSeq,startsAt:0,duration:0,arrival:(existing.lastStable?.variant===existing.variant?existing.lastStable.pos:mapSpawn(existing.variant)).slice(),reason:'join'};existing.pos=existing.travel.arrival.slice();resetBlast(existing);existing.rocketAuto=false;existing.rapidEnabled=false;existing.seat=null;existing.floorFall=null;existing.seen=now;}
  return {status:200,p:existing};
 }
 if(existing){await queueProfile(existing,true);sessionsV2.delete(token);}
 if(accountLoads.has(token))return accountLoads.get(token);
 const task=(async()=>{
  const hash=accountLib.hash(token),pending=accountWrites.get(hash);if(pending)await pending;
  const failed=failedAccountWrites.get(hash);if(failed&&!await queueProfile(failed.player,true))return {status:503};
  const row=await accountStore.byToken(hash,now);if(!row)return {status:401};
  if([...sessionsV2.values()].some(p=>p.accountId===row.id&&p.accountHash!==hash))return {status:401};
  if(sessionsV2.size>=MAX_V2)return {status:503};
  return {status:200,p:restoreAccount(row,token,now)};
 })().catch(()=>({status:503}));
 accountLoads.set(token,task);try{return await task;}finally{if(accountLoads.get(token)===task)accountLoads.delete(token);}
}
function accountReply(p,token){return {token,name:p.name,avatar:p.avatar,secretMenu:p.secretMenu===true,questAdminEnabled:p.secretMenu===true&&p.questAdminEnabled===true,account:accountInfo(p)};}
function authAllowed(key,now){
 let v=authAttempts.get(key);if(!v||now-v.start>=60000){v={start:now,count:0};authAttempts.set(key,v);}
 return ++v.count<=8;
}
async function changeAccount(s,res,now){
 const name=accountLib.cleanName(s.name),password=s.password,newPassword=s.newPassword;
 if(!name||!accountLib.validPassword(password)||(newPassword!==''&&!accountLib.validPassword(newPassword))){reply(res,400,{error:'invalid credentials fields'});return;}
 const found=await resumeAccount(s.token,now);if(!found.p){reply(res,found.status,{error:'login required'});return;}
 const p=found.p;
 if(p.authChanging||authBusy>=8||!authAllowed('account:'+p.accountId,now)){reply(res,429,{error:'try later'});return;}
 authBusy++;p.authChanging=true;p.seen=now;
 let changed=false,oldHash=p.accountHash;
 try{
  const row=await accountStore.byToken(oldHash,now);
  if(!await accountLib.verifyPassword(password,row)){reply(res,401,{error:'wrong current password'});return;}
  const pending=accountWrites.get(oldHash);if(pending&&!await pending){reply(res,503,{error:'save unavailable'});return;}
  // A single SQL statement changes credentials while retaining the immutable ID and profile.
  const result=await accountStore.changeCredentials(row,name,newPassword,now);
  if(!result){reply(res,409,{error:'name taken or session changed'});return;}
  p.name=result.row.name;p.accountHash=result.row.login_hash;p.accountExpires=Number(result.row.login_expires);
  const token=result.token||s.token;
  if(token!==s.token){sessionsV2.delete(s.token);sessionsV2.set(token,p);failedAccountWrites.delete(oldHash);}
  p.seen=Date.now();changed=true;
  reply(res,200,accountReply(p,token));
 }finally{
  p.authChanging=false;authBusy--;
  if(changed)queueProfile(p,true);
 }
}
async function handleAccount(s,res){
 const now=Date.now(),action=s?.action;syncTimeStops(now);
 if(action==='status'){reply(res,200,{configured:accountStore.configured});return;}
 if(!accountStore.configured){reply(res,503,{error:'database not configured'});return;}
 prune(now);
 if(action==='change'){await changeAccount(s,res,now);return;}
 if(action==='resume'){
  const r=await resumeAccount(s.token,now,true);reply(res,r.status,r.p?accountReply(r.p,s.token):{error:'resume unavailable'});return;
 }
 if(action==='logout'){
  const r=await resumeAccount(s.token,now);if(!r.p){reply(res,r.status,{error:'login required'});return;}
  if(!await queueProfile(r.p,true)||!await accountStore.revoke(r.p.accountId,r.p.accountHash)){reply(res,503,{error:'save unavailable'});return;}
  sessionsV2.delete(s.token);reply(res,200,{ok:true});return;
 }
 if(action!=='register'&&action!=='login'){reply(res,400,{error:'invalid action'});return;}
 const name=accountLib.cleanName(s.name);
 if(!name||!accountLib.validPassword(s.password)){reply(res,400,{error:'invalid name or password'});return;}
 if(authBusy>=8||authAttempts.size>5000||!authAllowed(name.key,now)){reply(res,429,{error:'try later'});return;}
 authBusy++;
 try{
  let result;
  if(action==='register'){
   if(sessionsV2.size>=MAX_V2){reply(res,503,{error:'room full'});return;}
   const profile={version:1,avatar:validAvatar(s.avatar)?cleanAvatar(s.avatar):null,variant:0,pos:mapSpawn(0),permissions:{},inventory:{},abilities:{},achievements:{},visited:[0],stats:{deaths:0,playMs:0}};
   result=await accountStore.register(name,s.password,profile,now);
   if(!result){reply(res,409,{error:'name taken'});return;}
  }else{
   let row=await accountStore.byName(name.key);
   if(!await accountLib.verifyPassword(s.password,row)){reply(res,401,{error:'invalid credentials'});return;}
   if(winter.blocked.has(row.id)){reply(res,403,{error:'account suspended'});return;}
   const active=[...sessionsV2.entries()].filter(([,p])=>p.accountId===row.id);
   if(active.some(([,p])=>p.authChanging)){reply(res,409,{error:'account changing'});return;}
   if(!active.length&&sessionsV2.size>=MAX_V2){reply(res,503,{error:'room full'});return;}
   for(const [,p] of active)if(!await queueProfile(p,true)){reply(res,503,{error:'save unavailable'});return;}
   const pending=accountWrites.get(row.login_hash);if(pending)await pending;
   const failed=failedAccountWrites.get(row.login_hash);if(failed&&!await queueProfile(failed.player,true)){reply(res,503,{error:'save unavailable'});return;}
   const verifiedHash=row.password_hash;
   row=await accountStore.byName(name.key);if(!row||row.password_hash!==verifiedHash){reply(res,409,{error:'credentials changed; retry'});return;}
   result=await accountStore.rotate(row,now);
   if(!result){reply(res,409,{error:'login changed; retry'});return;}
   for(const [k,p] of sessionsV2)if(p.accountId===row.id)sessionsV2.delete(k);
  }
  if(sessionsV2.size>=MAX_V2){reply(res,503,{error:'room full'});return;}
  const p=restoreAccount(result.row,result.token,now);reply(res,200,accountReply(p,result.token));
 }finally{authBusy--;}
}

function playerAbilities(p){
 return {map:p.mapEnabled===true,fly:p.flyEnabled===true,timeStop:p.timeStopEnabled===true,timeScale:p.timeScaleEnabled===true,timeIndividual:p.timeIndividualEnabled===true,invincible:p.invincible===true,speed2:p.speedMultiplier===2,speed3:p.speedMultiplier===3,teleport:p.teleportEnabled===true,rocket:normalRocketEnabled(p),superGuard:p.superGuard===true,superAttack:attackMode(p.superAttack),attackRapid:p.superAttack==='rapid',attackVolley:p.superAttack==='volley',attackSurround:p.superAttack==='surround',rocketAutoDisplay:p.rocketAutoVisible===true,avatar:p.miko===true,...rocketConfigState(p)};
}
function abilitySnapshot(p){return {...playerAbilities(p),...combatSnapshot(p),questRpg:questState(p),secretMenu:p.secretMenu===true,questAdminEnabled:p.secretMenu===true&&p.questAdminEnabled===true,rapidOn:p.superAttack==='rapid'&&p.rapidEnabled===true,timeReadyAt:timeCooldowns.get(p.id)||0,rocketSlots:rocketSlots(p),rocketStarts:rocketStarts(p),rocketAuto:p.rocketAuto===true,rocketAutoVisible:p.rocketAutoVisible===true};}
function rosterFor(p,now){return [...sessionsV2.values()].filter(q=>q!==p&&(q.variant>=7)===(p.variant>=7)).map(q=>({id:q.id,name:q.name||'',variant:q.variant,model:q.avatar?.model??0,miko:q.miko===true,moving:!travelReady(q,now),...(p.secretMenu?{abilities:playerAbilities(q)}:{})}));}
function applyAdminAbility(p,s,ability,now){
 const selection=operationTargets(p,s);if(!selection)return {status:400,error:'invalid target'};
 const {people,scope}=selection,enabled=!people.every(q=>playerAbilities(q)[ability]);
 if(ability==='avatar'&&enabled&&(people.length!==1||[...sessionsV2.values()].some(q=>q!==people[0]&&q.miko)))return {status:409,error:'avatar in use / single player only'};
 let affected=0;
 for(const q of people){
  if(stopFor(q.variant)||playerAbilities(q)[ability]===enabled)continue;
  affected++;
  if(ability==='map')q.mapEnabled=enabled;
  if(ability==='invincible')q.invincible=enabled;
  if(ability==='timeStop')q.timeStopEnabled=enabled;
  if(ability==='timeScale')q.timeScaleEnabled=enabled;
  if(ability==='timeIndividual')q.timeIndividualEnabled=enabled;
  if(!enabled&&(ability==='timeScale'||ability==='timeIndividual')){const sc=timeScales.get(q.variant);if(sc?.owner===q.id&&sc.mode===(ability==='timeScale'?'all':'individual'))timeScales.delete(q.variant);}
  if(ability==='speed2'||ability==='speed3')q.speedMultiplier=enabled?(ability==='speed3'?3:2):1;
  if(ability==='fly'){q.flyEnabled=enabled;if(enabled)q.seat=null;else q.fly=false;}
  if(ability==='teleport')q.teleportEnabled=enabled;
  if(ability==='avatar')q.miko=enabled;
  if(ability==='rocketAutoDisplay'){q.rocketAutoVisible=enabled;q.rocketAuto=false;q.rocketAutoNext=0;}
  if(ability==='rocket'){
   if(enabled&&rocketOrbitCount(q)===0)q.rocketOrbitCount=ROCKET_COUNT;
   q.rocketNormalEnabled=enabled;
   if(!q.superGuard&&!attackMode(q.superAttack)){q.rocketSlots=enabled?newRocketSlots(q,now):[];q.rocketStarts=enabled?q.rocketStarts:[];q.rocketLast=0;q.rocketAuto=false;q.rocketAutoNext=0;}
  }
  if(ability==='superGuard'){
   const wasNormal=normalRocketEnabled(q);q.rocketNormalEnabled=wasNormal;q.superGuard=enabled;if(enabled){q.superAttack=null;q.rapidEnabled=false;q.attackNext=0;}
   q.rocketSlots=enabled||wasNormal?newRocketSlots(q,Math.max(now,q.deadUntil||0)):[];
   if(!q.rocketSlots.length){q.rocketStarts=[];q.rocketAuto=false;}
   q.rocketLast=0;q.rocketAutoNext=0;q.guardNext=0;
  }
  if(Object.hasOwn(ATTACK_MODES,ability)){
   const wasNormal=normalRocketEnabled(q);q.rocketNormalEnabled=wasNormal;
   q.superAttack=enabled?ATTACK_MODES[ability]:null;if(enabled)q.superGuard=false;
   q.rocketSlots=q.superAttack||q.superGuard||wasNormal?newRocketSlots(q,Math.max(now,q.deadUntil||0)):[];
   if(!q.rocketSlots.length)q.rocketStarts=[];
   q.rocketAuto=false;q.rocketAutoNext=0;q.rapidEnabled=false;q.attackNext=0;q.attackCursor=0;q.rocketLast=0;
  }
  queueProfile(q,true);
 }
 return {status:200,body:{action:'ability',ability,enabled,affected,scope,self:abilitySnapshot(p),roster:rosterFor(p,now),serverTime:now}};
}
function surroundConfigCommand(p,s,now){
 if(!p.secretMenu)return {status:403,error:'menu locked'};
 const code=typeof s.code==='string'?s.code.normalize('NFKC').trim():'';
 const m=code.match(/^包囲設定\s+(敵|敵のみ|人|人のみ|両方)$/);
 if(!m)return {status:400,error:'invalid surround config'};
 const mode=m[1]==='両方'?'both':m[1]==='人'||m[1]==='人のみ'?'players':'enemies';
 const selection=operationTargets(p,s);if(!selection)return {status:400,error:'invalid target'};
 let affected=0,skipped=0;
 for(const q of selection.people){
  if(stopFor(q.variant)){skipped++;continue;}
  q.surroundMode=mode;affected++;queueProfile(q,true);
 }
 return {status:200,body:{action:'surroundConfig',mode,affected,skipped,scope:selection.scope,self:abilitySnapshot(p),roster:rosterFor(p,now),serverTime:now}};
}
function rocketConfigCommand(p,s,now,panel=false){
 if(!panel&&!p.secretMenu)return {status:403,error:'menu locked'};
 let command=s;
 if(typeof s.code==='string'&&s.code.normalize('NFKC').trim().startsWith('ロケ花設定')){
  const input=s.code.normalize('NFKC').trim();
  const m=input.match(/^ロケ花設定\s+対象=(.+?)\s+浮遊=(-?\d+)\s+発射=(-?\d+)(?:\s+補充=(速い|早い|普通|遅い|fast|normal|slow))?$/)||input.match(/^ロケ花設定\s+(.+?)\s+(-?\d+)\s+(-?\d+)(?:\s+(速い|早い|普通|遅い|fast|normal|slow))?$/);
  if(!m)return {status:400,error:'invalid rocket config'};
  const who=m[1].trim();let scope='one',target='';
  if(who==='自分')scope='self';
  else if(who==='全員')scope='all';
  else{const found=[...sessionsV2.values()].filter(q=>q.id===who||q.name===who);if(found.length!==1)return {status:400,error:'invalid target'};target=found[0].id;}
  const refill=m[4]&&({'速い':'fast','早い':'fast','普通':'normal','遅い':'slow'}[m[4]]||m[4]);
  command={...s,scope,target,orbit:Number(m[2]),volley:Number(m[3]),...(refill?{refill}:{})};
 }
 if(!Number.isSafeInteger(command.orbit)||!Number.isSafeInteger(command.volley)||(command.refill!==undefined&&!Object.hasOwn(ROCKET_REFILL_MS,command.refill)))return {status:400,error:'invalid rocket config'};
 const selection=operationTargets(p,command);if(!selection)return {status:400,error:'invalid target'};
 const orbit=boundedRocketCount(command.orbit,ROCKET_COUNT),volley=boundedRocketCount(command.volley,8);let affected=0,skipped=0;
 for(const q of selection.people){
  if(stopFor(q.variant)){skipped++;continue;}
  const previous=rocketSlots(q).slice(),previousStarts=rocketStarts(q).slice(),oldFactor=rocketRefillDuration(q.rocketRefill),base=Math.max(now,q.deadUntil||0);
  q.rocketOrbitCount=orbit;q.rocketVolleyCount=volley;if(command.refill!==undefined)q.rocketRefill=command.refill;
  const ratio=rocketRefillDuration(q.rocketRefill)/oldFactor;
  q.rocketNormalEnabled=orbit>0;const activeOrbit=activeRocketOrbitCount(q);
  q.rocketSlots=Array.from({length:activeOrbit},(_,i)=>Number.isFinite(previous[i])?(previous[i]<=base?previous[i]:base+Math.round((previous[i]-base)*ratio)):rocketReadyAt(q,base,i-previous.length,activeOrbit-previous.length));
  q.rocketStarts=q.rocketSlots.map((ready,i)=>Number.isFinite(previous[i])?(previous[i]<=base?Math.min(ready,previousStarts[i]):Math.min(ready,base+Math.round((previousStarts[i]-base)*ratio))):rocketStartAt(q,base,ready,activeOrbit-previous.length));
  if(!activeOrbit||!volley){q.rocketAuto=false;q.rocketAutoNext=0;}
  affected++;queueProfile(q,true);
 }
 return {status:200,body:{action:'rocketConfig',orbit,volley,refill:command.refill,affected,skipped,scope:selection.scope,self:abilitySnapshot(p),roster:rosterFor(p,now),serverTime:now}};
}
function publicV2(p){return {id:p.id,snowCoat:p.snowCoat||0,stagger:p.variant===0?p.stagger||0:0,svLip:p.svLip||0,svPose:p.svPose||'',svGrip:p.svGrip,curls:p.curls,turns:p.turns,ballRadius:p.ballRadius,snowHand:p.variant===0?p.snowHand:null,wrists:p.variant===0?p.wrists:null,questPose:questPose(p),name:p.name||'',bot:p.bot===true,pos:p.pos,yaw:p.yaw,pitch:p.pitch,walking:p.walking,fly:p.fly,avatar:{...p.avatar,miko:p.miko===true},variant:p.variant,seat:Number.isInteger(p.seat)?p.seat:null,hp:Math.ceil(playerHP(p)),maxHP:maxHP(p),dead:!!p.deadUntil,running:p.running===true,speedMultiplier:p.speedMultiplier===3?3:p.speedMultiplier===2?2:1,throwAt:p.throwAt||0,scaleOffset:p.scaleOffset||0,scaleRate:actorScale(p),fireworkParty:false,superGuard:p.superGuard===true,superAttack:attackMode(p.superAttack),rocketSlots:rocketSlots(p),rocketStarts:rocketStarts(p),rocketRefill:rocketRefillMode(p.rocketRefill)};}


function shiftTimer(o,key,delta){if(Number.isFinite(o[key])&&o[key]>0)o[key]+=delta;}
const stopFor=v=>timeStops.get(v)||null;

const timeScales=new Map(),scaleWorldOffsets=new Map(),scaleStepGain=new Map();
const SCALE_MIN=.01,SCALE_MAX=10,SCALE_OWNER_LEASE=3500;
function scaleRate(value){return typeof value==='number'&&Number.isFinite(value)?Math.max(SCALE_MIN,Math.min(SCALE_MAX,value)):null;}
function scaleActorRate(state,id){
 if(!state)return 1;
 if(state.mode==='individual'&&id===state.target)return 1;
 if(id===state.owner&&!state.includeSelf)return 1;
 return state.rate;
}
function actorScale(p){return stopFor(p.variant)?1:scaleActorRate(timeScales.get(p.variant),p.id);}
function scaleSnapshot(p){
 const state=timeScales.get(p.variant),suspended=!!stopFor(p.variant);
 return {variant:p.variant,suspended,owner:state?.owner||null,mode:state?.mode||null,rate:state?.rate||1,includeSelf:state?.includeSelf===true,target:state?.target||null,self:state?.owner===p.id,selfRate:suspended?1:scaleActorRate(state,p.id),worldOffset:scaleWorldOffsets.get(p.variant)||0,selfOffset:p.scaleOffset||0};
}
function shiftScalePlayer(p,delta,now){
 if(!delta)return;
 p.scaleOffset=(p.scaleOffset||0)+delta;
 if(p.variant===7||p.variant===8)questShiftPlayer(p,delta);
 for(const k of ['deadUntil','immuneUntil','throwAt','releaseAt','cooldown','rocketLast','rocketAutoNext','guardNext','attackNext','portalLock','healAfter','blastUntil'])shiftTimer(p,k,delta);
 if(Array.isArray(p.rocketSlots))p.rocketSlots=p.rocketSlots.map(t=>t>0?t+delta:t);
 if(Array.isArray(p.rocketStarts))p.rocketStarts=p.rocketStarts.map(t=>t>0?t+delta:t);
 for(const a of p.pendingThrows||[])shiftTimer(a,'at',delta);
 if(p.floorFall)shiftTimer(p.floorFall,'at',delta);
}
function syncTimeScales(now){
 for(const [v,state] of timeScales){
  const elapsed=Math.max(0,now-state.at);state.at=now;
  const people=[...sessionsV2.values()].filter(p=>p.variant===v);if(v===5)people.push(...testBots);
  const owner=people.find(p=>p.id===state.owner&&p.ready&&!p.deadUntil&&!p.floorFall&&now-p.seen<=SCALE_OWNER_LEASE);
  const target=state.mode==='individual'?people.find(p=>p.id===state.target&&p.ready&&now-p.seen<=SCALE_OWNER_LEASE):true;
  if(!owner||!target||!(state.mode==='all'?owner.timeScaleEnabled:owner.timeIndividualEnabled)){
   timeScales.delete(v);continue;
  }
  // A hard stop temporarily takes precedence. Keep its previous scale setting and
  // avoid shifting the same deadlines twice; resume the saved rate after the stop.
  if(stopFor(v))continue;
  if(!elapsed)continue;
  const delta=elapsed*(1-state.rate);
  scaleWorldOffsets.set(v,(scaleWorldOffsets.get(v)||0)+delta);
  scaleStepGain.set(v,(scaleStepGain.get(v)||0)-delta);
  questShiftWorld(v,delta);
  const c=roomStates.get(v);
  if(c&&delta){
   for(const q of c.fireworks)for(const k of ['at','explodeAt','bounceAt','deflectedUntil','guardDeflectUntil','attackReleaseAt'])shiftTimer(q,k,delta);
   for(const e of c.roomEvents)shiftTimer(e,'at',delta);
   for(const e of c.partygoers)for(const k of ['stun','memory','next'])shiftTimer(e,k,delta);
   c.shiftAt=c.shiftAt.map(t=>t>0?t+delta:t);if(c.nextShift>0)c.nextShift+=delta;
  }
  for(const p of people)if(p.ready)shiftScalePlayer(p,elapsed*(1-scaleActorRate(state,p.id)),now);
  if(v===0&&delta){shiftTimer(shrineBell,'at',delta);shiftTimer(pondFeed,'at',delta);shiftTimer(pondFeed,'start',delta);}
 }
}
function scaleCommand(p,s,now){
 syncTimeScales(now);
 const old=timeScales.get(p.variant);
 if(s.enabled===false){
  if(old&&old.owner!==p.id)return {status:409,error:'time controlled by another player'};
  timeScales.delete(p.variant);return {status:200,body:{action:'timeScale',timeScale:scaleSnapshot(p),serverTime:now}};
 }
 const mode=s.mode,rate=scaleRate(s.rate);
 if(s.enabled!==true||!['all','individual'].includes(mode)||rate===null||typeof s.includeSelf!=='boolean')return {status:400,error:'invalid time scale'};
 if(!(mode==='all'?p.timeScaleEnabled:p.timeIndividualEnabled))return {status:403,error:'time scale not granted'};
 if(stopFor(p.variant)||old&&old.owner!==p.id)return {status:409,error:'time already controlled'};
 if(!travelReady(p,now)||p.deadUntil||p.floorFall)return {status:409,error:'not available'};
 const target=mode==='individual'?s.target:null;
 if(mode==='individual'&&(typeof target!=='string'||target===p.id||![...sessionsV2.values(),...(p.variant===5?testBots:[])].some(q=>q.id===target&&q.variant===p.variant&&travelReady(q,now)&&now-q.seen<=SCALE_OWNER_LEASE)))return {status:400,error:'choose a player in this map'};
 timeScales.set(p.variant,{owner:p.id,mode,rate,includeSelf:s.includeSelf,target,at:now});
 return {status:200,body:{action:'timeScale',timeScale:scaleSnapshot(p),serverTime:now}};
}

const clamp01=x=>Math.max(0,Math.min(1,x));
const smoothTime=x=>{x=clamp01(x);return x*x*(3-2*x);};
// Integrate the speed curve exactly: ramp-in 1 -> 0, 10 s hold,
// ramp-out 0 -> 1. All clocks remain in real epoch milliseconds, with
// the missing simulated time added to their deadlines before each tick.
function stopRate(ts,now){
 if(!ts)return 1;
 if(now<ts.freezeAt)return 1-smoothTime((now-ts.startsAt)/TIME_RAMP_MS);
 if(now<ts.resumeAt)return 0;
 return smoothTime((now-ts.resumeAt)/TIME_RAMP_MS);
}
function lostTime(ts,now){
 if(!ts)return 0;
 const x=clamp01((now-ts.startsAt)/TIME_RAMP_MS),a=TIME_RAMP_MS*(x*x*x-.5*x*x*x*x);
 const hold=Math.max(0,Math.min(TIME_STOP_MS,now-ts.freezeAt));
 const y=clamp01((now-ts.resumeAt)/TIME_RAMP_MS),b=TIME_RAMP_MS*(y-y*y*y+.5*y*y*y*y);
 return a+hold+b;
}
function stopState(p){
 const ts=stopFor(p.variant);if(!ts)return null;
 const {id,owner,variant,origin,startsAt,freezeAt,resumeAt,endsAt}=ts;
 return {id,owner,variant,origin,startsAt,freezeAt,resumeAt,endsAt,self:p.id===owner};
}
function syncTimeStops(now){
 for(const [v,ts] of timeStops){
  const loss=lostTime(ts,now),delta=Math.max(0,loss-ts.lost);
  if(delta>0){
   ts.lost=loss;timeStepLoss.set(v,(timeStepLoss.get(v)||0)+delta);
   questShiftWorld(v,delta);
   const c=roomStates.get(v);
   if(c){
    for(const q of c.fireworks)for(const k of ['at','explodeAt','bounceAt','deflectedUntil','guardDeflectUntil','attackReleaseAt'])shiftTimer(q,k,delta);
    for(const e of c.roomEvents)shiftTimer(e,'at',delta);
    for(const e of c.partygoers)for(const k of ['stun','memory','next'])shiftTimer(e,k,delta);
    c.shiftAt=c.shiftAt.map(t=>t>0?t+delta:t);if(c.nextShift>0)c.nextShift+=delta;
   }
   for(const p of [...sessionsV2.values(),...(v===5?testBots:[])]){
    if(p.variant!==v||p.id===ts.owner)continue;
    if(v===7||v===8)questShiftPlayer(p,delta);
    for(const k of ['deadUntil','immuneUntil','throwAt','releaseAt','cooldown','rocketLast','rocketAutoNext','guardNext','attackNext','portalLock','healAfter','blastUntil'])shiftTimer(p,k,delta);
    if(Array.isArray(p.rocketSlots))p.rocketSlots=p.rocketSlots.map(t=>t>0?t+delta:t);
    if(Array.isArray(p.rocketStarts))p.rocketStarts=p.rocketStarts.map(t=>t>0?t+delta:t);
    for(const a of p.pendingThrows||[])shiftTimer(a,'at',delta);
    if(p.floorFall)shiftTimer(p.floorFall,'at',delta);
    if(p.travel?.startsAt>0&&p.travel.startsAt+p.travel.duration>now-delta)shiftTimer(p.travel,'startsAt',delta);
   }
   if(v===0){shiftTimer(shrineBell,'at',delta);shiftTimer(pondFeed,'at',delta);shiftTimer(pondFeed,'start',delta);}
  }
  // Invalidate in-flight movement packets exactly as full suspension begins.
  if(!ts.locked&&now>=ts.freezeAt){
   ts.locked=true;
   for(const p of sessionsV2.values())if(p.variant===v&&p.id!==ts.owner){p.life=(p.life||0)+1;p.walking=false;p.running=false;}
  }
  if(now>=ts.endsAt){const sc=timeScales.get(v);if(sc)sc.at=Math.max(sc.at,ts.endsAt);timeStops.delete(v);}
 }
}
function startTimeStop(p,now){
 syncTimeStops(now);
 if(!p.timeStopEnabled)return {status:403,error:'time stop not granted'};
 if(stopFor(p.variant)||now<(timeCooldowns.get(p.id)||0))return {status:429,error:'time stop cooling down'};
 if(!travelReady(p,now)||p.deadUntil||p.floorFall||!effectPositionOK(p.pos,p.variant))return {status:409,error:'not available'};
 const freezeAt=now+TIME_RAMP_MS,resumeAt=freezeAt+TIME_STOP_MS,endsAt=resumeAt+TIME_RAMP_MS;
 const ts={id:++timeStopSeq,owner:p.id,variant:p.variant,origin:p.pos.slice(),startsAt:now,freezeAt,resumeAt,endsAt,lost:0,locked:false};
 timeStops.set(p.variant,ts);const sc=timeScales.get(p.variant);if(sc)sc.at=now;timeCooldowns.set(p.id,endsAt+TIME_STOP_COOLDOWN);
 for(const q of sessionsV2.values())if(q.variant===p.variant){q.voiceUntil=0;q.voiceMic=false;q.voiceInbox=[];}
 return {status:200,body:{action:'stopTime',timeStop:stopState(p),timeScale:scaleSnapshot(p),timeReadyAt:timeCooldowns.get(p.id),serverTime:now}};
}

function handleV2(s,res,route,isAdmin){
 const now=Date.now();syncTimeStops(now);syncTimeScales(now);prune(now);
 const token=typeof s.token==='string'?s.token:'';
 if(sessionsV2.get(token)?.authChanging){reply(res,409,{error:'account changing'});return;}
 const actor=sessionsV2.get(token),actorStop=actor&&stopFor(actor.variant);
 if(actorStop&&route!=='/api/presence-v2'&&route!=='/api/voice-v2'&&(actor.id!==actorStop.owner||route==='/api/bell-v2'||route==='/api/rebuild-v2')){reply(res,423,{error:'time stopped'});return;}
 if(route==='/api/voice-v2'){const p=sessionsV2.get(token);if(!p){reply(res,403,{error:'join first'});return;}voiceCommand(p,s,res,now);return;}
 if(route==='/api/quest-v2'){handleQuest(actor,s,res,now);return;}
 if(route==='/api/firework-v2'){const p=sessionsV2.get(token);if(!p){reply(res,403,{error:'join first'});return;}if(![0,2,3,4,5,7,8].includes(p.variant)||!travelReady(p,now)||([7,8].includes(p.variant)?s.rocket!==true:!combatRoom(p.variant)&&s.rocket!==true)){reply(res,409,{error:'not available'});return;}withRoom(p.variant,()=>roomCommand(p,s,res,now));return;}
 if(route==='/api/bell-v2'){
  const p=sessionsV2.get(token);if(!p){reply(res,403,{error:'join first'});return;}
  if(!travelReady(p,now)||!bellReach(p)){reply(res,409,{error:'not near bell'});return;}
  const bell=shrineBell;if(now-bell.at<1100){reply(res,429,{error:'bell ringing'});return;}
  shrineBell={seq:bell.seq+1,at:now};reply(res,200,{bell:shrineBell,serverTime:now});return;
 }
 if(route==='/api/rebuild-v2'){
  const p=sessionsV2.get(token);if(!p){reply(res,403,{error:'join first'});return;}
  if(!isAdmin&&!['warp','stopTime','timeScaleControl'].includes(s.menuAction)){reply(res,403,{error:'owner required'});return;}
  if(s.menuAction==='questAdminControl'){const r=questAdminCommand(p,s,now);reply(res,r.status,r.body||{error:r.error});return;}
   if(s.menuAction==='testBotControl'){if(p.variant!==5){reply(res,403,{error:'test room only'});return;}const r=withRoom(5,()=>testBotCommand(p,s,now));reply(res,r.status,r.body||{error:r.error});return;}
  if(s.menuAction==='timeScaleControl'){const r=scaleCommand(p,s,now);reply(res,r.status,r.body||{error:r.error});return;}
  if(s.menuAction==='stopTime'){const r=startTimeStop(p,now);reply(res,r.status,r.body||{error:r.error});return;}
  if(now-(p.lastCode||0)<1200){reply(res,429,{error:'try again later'});return;}p.lastCode=now;
  if(codeMatches(s.code,process.env.SHRINE_MENU_CODE||'2512639104121')){p.secretMenu=!p.secretMenu;if(!p.secretMenu)p.questAdminEnabled=false;queueProfile(p,true);reply(res,200,{action:'menu',open:p.secretMenu,questAdminEnabled:p.questAdminEnabled===true,serverTime:now});return;}
  const shortcut=typeof s.menuAction==='string'?s.menuAction:'';
  if(shortcut&&shortcut!=='warp'&&!p.secretMenu){reply(res,403,{error:'menu locked'});return;}
  if(shortcut==='lock'){p.secretMenu=false;p.questAdminEnabled=false;queueProfile(p,true);reply(res,200,{action:'menu',open:false,questAdminEnabled:false,serverTime:now});return;}
   if(shortcut==='questAdminDisplay'){p.questAdminEnabled=!p.questAdminEnabled;queueProfile(p,true);reply(res,200,{action:'questAdminDisplay',enabled:p.questAdminEnabled,serverTime:now});return;}
  if(shortcut==='fusuma'){
   if(stopFor(0)){reply(res,423,{error:'time stopped'});return;}
   if(!fusumaClosed&&[...sessionsV2.values()].some(q=>q.variant===0&&q.ready&&!q.deadUntil&&q.pos&&Math.abs(q.pos[0])<FUSUMA.hx+.28&&Math.abs(q.pos[2]-FUSUMA.z)<.38)){reply(res,409,{error:'doorway occupied'});return;}
   fusumaClosed=!fusumaClosed;reply(res,200,{action:'fusuma',fusuma:{closed:fusumaClosed},serverTime:now});return;
  }
  if(shortcut==='warp'){
   if(!p.teleportEnabled){reply(res,403,{error:'teleport disabled'});return;}
   if(!travelReady(p,now)||p.deadUntil||p.floorFall||!validAim(s.aim)||!effectPositionOK(p.pos,p.variant)){reply(res,409,{error:'warp unavailable'});return;}
   const target=withRoom(p.variant,()=>teleportDestination(p,s.aim,s.sight));
   if(!target){reply(res,409,{error:'no safe destination'});return;}
   p.pos=target;p.seat=null;resetBlast(p);p.life=(p.life||0)+1;p.walking=false;p.running=false;p.fly=false;if(![7,8].includes(p.variant))p.flyEnabled=false;p.portalLock=now+500;p.lastStable={variant:p.variant,pos:p.pos.slice()};queueProfile(p,true);
   reply(res,200,{action:'warp',pos:target,life:p.life,readyAt:now+1200,serverTime:now});return;
  }
  const directCode=typeof s.code==='string'?s.code.normalize('NFKC'):'';
   if(directCode.trim().startsWith('包囲設定')){const r=surroundConfigCommand(p,s,now);reply(res,r.status,r.body||{error:r.error});return;}
    if(shortcut==='rocketConfig'||directCode.trim().startsWith('ロケ花設定')){const r=rocketConfigCommand(p,s,now);reply(res,r.status,r.body||{error:r.error});return;}
  const ability=['map','fly','invincible','speed2','speed3','teleport','rocket','superGuard','attackRapid','attackVolley','attackSurround','rocketAutoDisplay','avatar','timeStop','timeScale','timeIndividual'].includes(shortcut)?shortcut:codeMatches(s.code,process.env.SHRINE_MIKO_CODE)?'avatar':directCode==='ロケ花121'?'rocket':directCode==='2512639104マップ'?'map':directCode==='2512639104'?'fly':null;
  if(ability){
   // Legacy capability codes remain personal unless the menu was separately unlocked.
   const command=p.secretMenu?s:{...s,scope:'self',target:''},r=applyAdminAbility(p,command,ability,now);
   reply(res,r.status,r.body||{error:r.error});return;
  }
  // Test space has no portal, no public menu shortcut, and only self-directed code entry/exit.
  const testTarget=codeMatches(s.code,process.env.SHRINE_TEST_CODE||'テストプレイ部屋')?5:p.variant===5&&codeMatches(s.code,process.env.SHRINE_TEST_EXIT_CODE||'テストプレイ終了')?0:-1;
  if(testTarget>=0){const moved=adminMove(p,{scope:'self'},testTarget,now);reply(res,200,{action:'world',...moved,serverTime:now});return;}
  const extraTarget=codeMatches(s.code,process.env.SHRINE_MODEL_ROOM_CODE||'モデル確認部屋')?6:codeMatches(s.code,process.env.SHRINE_QUEST_ROOM_CODE||'討伐依頼部屋')?7:(p.variant===6&&codeMatches(s.code,process.env.SHRINE_MODEL_EXIT_CODE||'モデル確認終了')||(p.variant===7||p.variant===8)&&codeMatches(s.code,process.env.SHRINE_QUEST_EXIT_CODE||'討伐依頼終了'))?0:-1;
  if(extraTarget>=0){if(p.variant===8&&!questRun?.completed&&!p.secretMenu){reply(res,409,{error:'finish the quest or lose all lives'});return;}const moved=adminMove(p,{scope:'self'},extraTarget,now);reply(res,200,{action:'world',...moved,serverTime:now});return;}
  const shortcuts={garden:0,backrooms:2,fun:3,twilight:4};const target=Object.hasOwn(shortcuts,shortcut)?shortcuts[shortcut]:codeMatches(s.code,process.env.SHRINE_GARDEN_CODE)?0:codeMatches(s.code,process.env.SHRINE_REBUILD_CODE)?0:codeMatches(s.code,process.env.SHRINE_BACKROOM_CODE)?2:codeMatches(s.code,process.env.SHRINE_FUN_CODE)?3:codeMatches(s.code,process.env.SHRINE_TWILIGHT_CODE)?4:-1;
  if(target<0){reply(res,403,{error:'code rejected'});return;}
  if(p.variant===8&&!questRun?.completed&&!p.secretMenu){reply(res,409,{error:'finish the quest or lose all lives'});return;}
   const result=adminMove(p,s,target,now);
  if(!result){reply(res,400,{error:'invalid target'});return;}
  reply(res,200,{action:'world',...result,serverTime:now});return;
 }
 if(!validState(s)||!validAvatar(s.avatar)){reply(res,400,{error:'invalid state'});return;}
 let p=sessionsV2.get(token),id=token;
 if(!p){if(sessionsV2.size>=MAX_V2){reply(res,503,{error:'room full'});return;}id=crypto.randomUUID();p={id:crypto.randomUUID(),seen:now,last:0,life:0,deadUntil:0,immuneUntil:now+2000,throwAt:0,releaseAt:0,pendingThrows:[],cooldown:0,fireworkParty:false};initializeTravel(p);sessionsV2.set(id,p);}
 if(s.entry&&p.entry!==s.entry&&['shrine','quest'].includes(s.entry)){
  const quest=s.entry==='quest';
  if(quest!==(p.variant>=7)){
   p.places=snapshotProfile(p).places;
   const a=p.places[s.entry],v=quest?7:[0,2,3,4,5,6].includes(a?.v)?a.v:0;
   p.variant=v;p.pos=a?.v===v&&safeProfilePosition(v,a.pos)?a.pos:mapSpawn(v);
   p.lastStable={variant:v,pos:p.pos.slice()};p.ready=false;p.seat=null;p.floorFall=null;resetBlast(p);resetHealth(p);
   p.travel={variant:v,fromVariant:v,revision:++travelSeq,startsAt:0,duration:0,arrival:p.pos.slice(),reason:'join'};
  }
  p.entry=s.entry;
 }
 if(isAdmin&&!p.entryMenu){p.secretMenu=true;p.entryMenu=true}
 if(!isAdmin){p.secretMenu=false;p.entryMenu=false;p.questAdminEnabled=false}
 if(now-p.last<75){reply(res,429,{error:'rate limit'});return;}
 const ts=stopFor(p.variant),affected=!!ts&&p.id!==ts.owner,frozen=affected&&stopRate(ts,now)===0;
 const previousSeen=p.seen,previousAvatar=JSON.stringify(p.avatar||null),ready=frozen?(travelReady(p,now)||(!p.ready&&p.travel.duration===0&&acceptTravelState(p,s,now))):acceptTravelState(p,s,now),variant=p.variant;
 const acceptPos=!frozen&&ready&&!p.deadUntil&&(s.life===undefined||s.life===p.life||!p.pos);
 if(acceptPos){if(extraRoom(variant)){const r=extraRoomSpec(variant),lim=r.half-.30;s={...s,pos:[Math.max(-lim,Math.min(lim,s.pos[0])),Math.max(1.65,Math.min(r.ceiling-.23,s.pos[1])),Math.max(-lim,Math.min(lim,s.pos[2]))]};}if(variant===5)s={...s,pos:[Math.max(-149.7,Math.min(149.7,s.pos[0])),Math.max(1.65,Math.min(TEST_CEILING-.23,s.pos[1])),Math.max(-149.7,Math.min(149.7,testPartitionClosed()?testPartitionZ(p.pos?.[2]??s.pos[2],s.pos[2]):s.pos[2]))]};const blocked=!(p.flyEnabled&&s.fly)&&(fusumaClosed&&variant===0&&brRayRect(p.pos,s.pos,FUSUMA,.24)!==null||[7,8].includes(variant)&&(variant===8?questRocks():QUEST_CAMP_RECTS).some(r=>Math.abs(s.pos[0]-r.x)<r.hx+.22&&Math.abs(s.pos[2]-r.z)<r.hz+.22&&s.pos[1]-1.65<r.top-.035));if(!blocked){if(!affected&&actorScale(p)<1&&p.pos){const real=Math.max(0,Math.min(1500,now-(p.last||now))),cap=.04+real*(p.blastUntil>now?.033:.017)*actorScale(p),d=s.pos.map((x,i)=>x-p.pos[i]),len=Math.hypot(...d);p.pos=len>cap?p.pos.map((x,i)=>x+d[i]*cap/len):s.pos;}else if(affected&&p.pos){const real=Math.max(0,Math.min(650,now-(p.last||now))),elapsed=Math.max(0,real-(lostTime(ts,now)-lostTime(ts,now-real))),cap=.20+elapsed*(p.blastUntil>now?.033:.018),d=s.pos.map((x,i)=>x-p.pos[i]),len=Math.hypot(...d);p.pos=len>cap?p.pos.map((x,i)=>x+d[i]*cap/len):s.pos;}else p.pos=s.pos;}p.yaw=s.yaw;p.pitch=s.pitch;}
 if(!frozen&&ready){
  p.seat=acceptShrineSeat(p,s,variant,variant);
  if(p.seat!==null){const q=shrineSeat(p.seat,variant);p.pos=[q.x,q.eye,q.z];}
  if(acceptPos&&!ts)acceptPondFeed(p,s,variant,variant,now);
 }else if(!frozen)p.seat=null;
 if(frozen){p.seen=now;p.last=now;if(!p.avatar)p.avatar=cleanAvatar(s.avatar);}else Object.assign(p,{svLip:ready&&Number.isFinite(s.svLip)?Math.min(1,Math.max(0,s.svLip)):0,svGrip:{left:s.svGrip?.left===true,right:s.svGrip?.right===true},svPose:ready&&([0,1,5].includes(variant)||quietRoom(variant))&&['wave','bow','sit','lie','crouch'].includes(s.svPose)?s.svPose:'',walking:ready&&!p.deadUntil&&s.walking,fly:ready&&!p.deadUntil&&p.flyEnabled===true&&s.fly,running:ready&&!p.deadUntil&&s.running===true,viewMode:s.viewMode==='third'?'third':s.viewMode==='first'||s.viewMode==='vr'?s.viewMode:'third',avatar:cleanAvatar(s.avatar),rocketAutoPaused:s.rocketAutoPaused===true,rapidPaused:!ready||!!p.deadUntil||!!ts||s.rapidPaused===true,seen:now,last:now});
 if(!ts&&!processFloorFall(p,s,now,acceptPos)&&acceptPos){
 const portal=portalFor(p,s,now);
 if(portal){
  if(portal.selection){
   if(!questPeople().length){questRun=newQuest(p.questSelection,now);const r=roomStates.get(8);r.fireworks=[];r.roomEvents=[];r.lastGameTick=now;}
   beginTravel(p,8,now,portal.arrival,'quest-rift');
  }else beginTravel(p,portal.to,now,portal.arrival,portal.victory?'quest-rift':'portal');
 }
}
 if(p.accountId&&!frozen){if(ready)p.playMs=(p.playMs||0)+Math.max(0,Math.min(2000,now-previousSeen)-(affected?lostTime(ts,now)-lostTime(ts,previousSeen):0));if(acceptPos&&p.variant===variant&&!p.deadUntil&&!p.fly&&!p.floorFall&&p.seat==null&&safeProfilePosition(variant,p.pos))p.lastStable={variant,pos:p.pos.slice()};queueProfile(p,previousAvatar!==JSON.stringify(p.avatar));}
 const all=[...sessionsV2.values()].filter(q=>(q.variant>=7)===(p.variant>=7)),visible=travelReady(p,now)?all.filter(x=>x!==p&&x.variant===p.variant&&travelReady(x,now)):[];
 const roster=rosterFor(p,now);
 reply(res,200,{winter:winter.sync(p,!acceptPos||ts?{...s,cast:null}:s,now),token:id,timeStop:stopState(p),timeScale:scaleSnapshot(p),account:p.accountId?accountInfo(p):null,miko:p.miko===true,players:[...(p.variant===5&&travelReady(p,now)?getTestBots(now,p).map(publicV2):[]),...visible.map(publicV2)],count:all.length,roomCount:visible.length+1,roster,world:p.travel,fusuma:{closed:fusumaClosed},noclipFloor:p.variant===0?{day:floorDay(now),id:dailyFloor(now).id}:null,bell:travelReady(p,now)&&p.variant===0?shrineBell:null,pondFeed:travelReady(p,now)&&p.variant===0?pondFeed:null,party:false,serverTime:now,self:{...abilitySnapshot(p),yaw:p.yaw,pitch:p.pitch,seat:p.seat,floorFall:p.floorFall||null,life:p.life||0,deadUntil:p.deadUntil||0,pos:p.pos,throwAt:p.throwAt||0,cooldown:p.cooldown||0,immuneUntil:p.immuneUntil||0},room:travelReady(p,now)&&[0,2,3,4,5,6,7,8].includes(p.variant)?withRoom(p.variant,()=>roomSnapshot(now)):null});
}
// Only called by the authenticated control panel. Game sessions never inherit panel credentials.
function inspectPlayer(q){
 const data={...playerAbilities(q),...combatSnapshot(q),variant:q.variant,pos:q.pos?.map(x=>Math.round(x*10)/10),surroundMode:surroundTargetMode(q.surroundMode),playMs:q.playMs,deaths:q.deaths};
 if(q.variant>=7){
  const r=questProfile(q);
  data.quest={gold:r.gold,exp:r.exp,potions:r.potions,stats:{...r.stats},owned:{...r.owned},lives:q.questAttempt?.remaining};
 }
 return data;
}
function panelControl(q,s,now){
 if(q.authChanging||stopFor(q.variant))return '時間停止やアカウント変更が終わってから操作してください';
 if(s.op==='heal'){
  if(q.deadUntil)return '復活後に操作してください';
  q.hp=maxHP(q);q.healAfter=0;
 }else if(s.op==='move'){
  if(q.variant>=7||![0,2,3,4,5,6].includes(s.map)||!travelReady(q,now)||q.deadUntil||q.floorFall)return '現在は移動できません';
  if(s.map!==q.variant){
   if(!beginTravel(q,s.map,now))return '移動中です';
  }else{
   q.pos=mapSpawn(q.variant);q.lastStable={variant:q.variant,pos:q.pos.slice()};q.seat=null;q.fly=false;q.walking=false;q.ready=false;resetBlast(q);
   q.travel={variant:q.variant,fromVariant:q.variant,revision:++travelSeq,startsAt:0,duration:0,arrival:q.pos.slice(),reason:'join'};
  }
 }else if(s.op==='fireworks'){
  if(![s.orbit,s.volley].every(n=>Number.isInteger(n)&&n>=0&&n<=ROCKET_LIMIT)||!['fast','normal','slow'].includes(s.refill)||!['players','both','enemies'].includes(s.surround))return 'ロケ花の設定値を確認してください';
  const r=rocketConfigCommand(q,{scope:'self',orbit:s.orbit,volley:s.volley,refill:s.refill},now,true);
  if(!r.body?.affected)return 'ロケ花の設定を反映できません';
  q.surroundMode=s.surround;
 }else if(s.op==='questEdit'){
  const r=questAdminCommand(q,{scope:'self',operation:s.operation,key:s.key,value:s.value},now,true);
  if(!r.body?.affected)return '討伐中の状態・数値・対象を確認してください';
 }else return '未対応の操作です';
}
const winter=require('./winter.cjs').festival(accountStore,sessionsV2,reply,applyAdminAbility,queueProfile,inspectPlayer,panelControl,shrineBed,outdoorRects.get(0),(p,damage,now)=>{if(!p.invincible&&!p.deadUntil&&!(p.immuneUntil>now)&&damage>0){p.hp=Math.max(0,playerHP(p)-damage);p.healAfter=now+HP_REGEN_DELAY;if(!p.hp)killInRoom(p,now)}},MAP_PORTALS.filter(q=>q.from===0));
const server=http.createServer((req,res)=>{
 const route=(req.url||'/').split('?')[0];
 if(req.method==='GET'&&(route==='/'||route==='/index.html')){res.writeHead(200,{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-cache','X-Content-Type-Options':'nosniff'});const stream=fs.createReadStream(PAGE);stream.on('error',()=>res.destroy());stream.pipe(res);return;}
 if(req.method==='GET'&&/^\/(admin|(shrine|subjugation)(\/admin)?)\/?$/.test(route)){
  res.writeHead(200,{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store','X-Frame-Options':'DENY'});
  fs.createReadStream(path.join(__dirname,route.endsWith('admin/')||route.endsWith('admin')?'admin.html':'world-v2.html')).pipe(res);return;
 }
 if(req.method==='GET'&&['/world-v2.html','/avatar-lab.html'].includes(route)){const filename=path.join(__dirname,route.slice(1));if(!fs.existsSync(filename)){reply(res,404,{error:'not found'});return;}res.writeHead(200,{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-cache','X-Content-Type-Options':'nosniff'});const stream=fs.createReadStream(filename);stream.on('error',()=>res.destroy());stream.pipe(res);return;}
 if(req.method==='GET'&&route==='/healthz'){reply(res,200,{ok:true});return;}
 if(!['/api/winter','/api/presence','/api/presence-v2','/api/rebuild-v2','/api/firework-v2','/api/bell-v2','/api/voice-v2','/api/account-v2','/api/quest-v2'].includes(route)){reply(res,404,{error:'not found'});return;}
 if(!cors(req,res)){reply(res,403,{error:'origin not allowed'});return;}
 if(req.method==='OPTIONS'){res.writeHead(204);res.end();return;}
 if(req.method!=='POST'){reply(res,405,{error:'method not allowed'});return;}
 let body='',tooLarge=false;req.setEncoding('utf8');req.on('data',c=>{if(tooLarge)return;body+=c;if(body.length>(route==='/api/voice-v2'?160000:2048)){tooLarge=true;reply(res,413,{error:'too large'});req.destroy();}});
 req.on('error',()=>{if(!res.headersSent)reply(res,400,{error:'request error'});});
 req.on('end',async()=>{if(tooLarge||res.headersSent)return;try{
  const s=JSON.parse(body);
  if(route==='/api/winter'){
   if(!req.headers['content-type']?.startsWith('application/json')||req.headers.origin&&new URL(req.headers.origin).host!==req.headers.host){reply(res,403,{error:'同じサイトから開いてください'});return}
   try{await winter.api(s,res,req)}catch{reply(res,503,{error:'保存先に接続できません'})}return}
  if(route==='/api/account-v2'||route==='/api/presence-v2'){try{await winter.init()}catch{reply(res,503,{error:'database unavailable'});return}}
  if(route==='/api/account-v2'){try{await handleAccount(s,res);}catch{if(!res.headersSent)reply(res,503,{error:'database unavailable'});}return;}
  if(route==='/api/presence-v2'&&accountStore.configured){prune(Date.now());const r=await resumeAccount(s?.token,Date.now());if(!r.p){reply(res,r.status,{error:'account login required'});return;}}
  if(route!=='/api/presence'){handleV2(s,res,route,winter.admin(req));return;}if(!validState(s)){reply(res,400,{error:'invalid state'});return;}
  const now=Date.now();prune(now);
  let token=typeof s.token==='string'?s.token:'',p=sessions.get(token);
  if(!p){if(sessions.size>=MAX){reply(res,503,{error:'room full'});return;}token=crypto.randomUUID();p={id:crypto.randomUUID(),color:crypto.randomInt(6),seen:now,last:0};sessions.set(token,p);}
  if(now-p.last<80){reply(res,429,{error:'rate limit'});return;}
  Object.assign(p,{pos:s.pos,yaw:s.yaw,pitch:s.pitch,walking:s.walking,fly:s.fly,skin:s.skin==='miko'?'miko':'standard',seen:now,last:now});
  const players=[];for(const other of sessions.values())if(other!==p)players.push({id:other.id,color:other.color,pos:other.pos,yaw:other.yaw,pitch:other.pitch,walking:other.walking,fly:other.fly,skin:other.skin||'standard'});
  reply(res,200,{token,players,count:sessions.size});
 }catch(e){reply(res,400,{error:'bad request'});}});
});
const accountTimer=setInterval(()=>{const now=Date.now();retryAccountSaves(now);for(const [k,v] of authAttempts)if(now-v.start>60000)authAttempts.delete(k);},5000);accountTimer.unref();
const gameTimer=setInterval(()=>{const now=Date.now();syncTimeStops(now);syncTimeScales(now);for(const [id,at] of timeCooldowns)if(at<=now)timeCooldowns.delete(id);for(const v of [0,2,3,4,5,6,7,8])withRoom(v,()=>tickBackrooms(now));},50);gameTimer.unref();
server.requestTimeout=10000;server.headersTimeout=10000;
if(require.main===module)server.listen(PORT,'0.0.0.0',()=>console.log('Shrine VR listening on '+PORT));
module.exports={server,validState,prune,sessions};
