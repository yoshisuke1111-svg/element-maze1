'use strict';
const http=require('node:http'),fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const sessions=new Map(),sessionsV2=new Map(),TTL=12000,MAX=32,MAX_V2=12,PORT=Number(process.env.PORT)||3000;
// Each session owns its map and transition. Portals are fixed world-space
// entrances; the existing map codes authorize explicit admin moves.
const MAP_PORTALS=[
 {id:'garden-twilight',from:0,to:4,x:16,z:39,arrival:[0,1.65,82.5],label:'黄昏の一本道',style:'torii'},
 {id:'twilight-garden',from:4,to:0,x:0,z:86,arrival:[16,1.65,36.5],label:'神社へ',style:'forest'},
 {id:'backrooms-garden',from:2,to:0,x:-3.5,z:-5.4,arrival:[0,1.65,64],label:'非常口',style:'exit'},
 {id:'backrooms-fun',from:2,to:3,x:45.5,z:42,arrival:[-3.5,1.65,-2],label:'Fun!',style:'party'},
 {id:'fun-backrooms',from:3,to:2,x:-3.5,z:-5.4,arrival:[45.5,1.65,39.4],label:'EXIT',style:'exit'}
];
// One concealed floor panel per JST calendar day, shared by all players.
// Candidate panels are actual floor tiles in the three sanctuary rooms.
const SHRINE_INTERIOR={sx:1.85,sz:1.55,originZ:-8.69,x0:-4.4,z0:-14.75,dx:.88,dz:.66,cols:10,rows:5,y:1.105};
const NOCLIP_SPOTS=[[1,1],[4,1],[8,1],[1,3],[4,3],[8,3]].map(([col,row],id)=>{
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
let travelSeq=0;
function mapSpawn(v){return v===4?[0,1.65,83]:v===2||v===3?[-3.5,1.65,-3.5]:[0,1.65,64];}
function travelReady(p,now){return !!p?.ready&&!!p.travel&&now>=p.travel.startsAt+p.travel.duration;}
function initializeTravel(p){p.variant=0;p.pos=mapSpawn(0);p.yaw=0;p.pitch=0;p.ready=false;p.travel={variant:0,fromVariant:0,revision:++travelSeq,startsAt:0,duration:0,arrival:p.pos.slice(),reason:'join'};}
function beginTravel(p,target,now,arrival=mapSpawn(target),reason='admin'){
 if(![0,2,3,4].includes(target)||p.variant===target||p.travel?.startsAt>0&&now<p.travel.startsAt+p.travel.duration)return false;
 // Walk-through entrances switch directly. Only code-directed travel fractures the world.
 const from=p.variant,instant=reason!=='admin',startsAt=instant?now:now+450,duration=instant?0:8400;
 p.travel={variant:target,fromVariant:from,revision:++travelSeq,startsAt,duration,arrival:arrival.slice(),reason};
 p.variant=target;p.pos=arrival.slice();p.ready=false;p.portalLock=startsAt+duration+1600;
 Object.assign(p,{seat:null,floorFall:null,deadUntil:0,throwAt:0,releaseAt:0,pendingThrows:[],normalAim:null,cooldown:0,immuneUntil:startsAt+duration+3200,running:false,walking:false,fly:false,lastSpawn:null,voiceUntil:0,voiceMic:false,voiceInbox:[],voiceSeen:new Map()});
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
 if(!q||p.pos[1]<1.15||p.pos[1]>2.25||(q.style==='party'?!funEntryContains(p.pos,q,.15):Math.hypot(p.pos[0]-q.x,p.pos[2]-q.z)>1.35))return null;
 return q;
}
function acceptTravelState(p,s,now){
 const w=p.travel;
 if(now<w.startsAt+w.duration||s.variant!==w.variant||s.travelRevision!==w.revision)return false;
 p.ready=true;return true;
}
function adminMove(p,s,target,now){
 const scope=s.scope===undefined?'self':s.scope;
 if(!['self','one','all'].includes(scope))return null;
 const people=scope==='self'?[p]:scope==='all'?[...sessionsV2.values()]:[...sessionsV2.values()].filter(q=>q.id===s.target);
 if(!people.length)return null;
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
 if(!q||actualVariant!==variant||p.deadUntil||s.fly||s.walking||Math.hypot(s.pos[0]-q.x,s.pos[2]-q.z)>1.75||Array.from(sessionsV2.values()).some(o=>o!==p&&o.variant===variant&&o.seat===q.id))return null;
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
function prune(now=Date.now()){for(const room of [sessions,sessionsV2])for(const [k,v] of room)if(now-v.seen>TTL)room.delete(k);}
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
 for(const [k,p,c,e] of [[0,a[0],r.x,r.hx+pad],[1,a[1],r.top/2,r.top/2+pad],[2,a[2],r.z,r.hz+pad]]){
  const d=b[k]-p;if(Math.abs(d)<1e-9){if(Math.abs(p-c)>e)return null;continue;}
  let t=(c-e-p)/d,u=(c+e-p)/d;if(t>u)[t,u]=[u,t];lo=Math.max(lo,t);hi=Math.min(hi,u);if(lo>hi)return null;
 }
 return lo;
}
function brClear(a,b,rects,pad=0){return !rects.some(r=>{const t=brRayRect(a,b,r,pad);return t!==null&&t<.985;});}


const BR_STATIC=brStaticRects(),BR_FEATURES=brFeatureDefs(),FUN_LAYOUT=funLayout(),FUN_STATIC=[...FUN_LAYOUT.walls,...FUN_LAYOUT.tables,...FUN_LAYOUT.chairs];
let shiftAt=BR_FEATURES.map(()=>0);let roomShiftCount=0,passageShiftCount=0;
let roomBits=BR_FEATURES.map(()=>0),roomRevision=0,roomEvents=[],fireworks=[],nextShift=0,shiftCursor=0,gameSeq=0,lastGameTick=0;
const MAX_FIREWORKS=96;
const ROCKET_COUNT=9,ROCKET_EMERGE=1000;
const ROCKET_LAYOUT=[[-.91,.32,.50],[-.62,.14,1.42],[-1.0,.48,-.58],[-.38,.76,.94],[0,.86,-.92],[.38,.76,.94],[1.0,.48,-.58],[.62,.14,1.42],[.91,.32,.50]];
function rocketSlots(p){return Array.isArray(p.rocketSlots)?p.rocketSlots:[];}
function rocketPosition(p,i,now){
 const [x,y,baseZ]=ROCKET_LAYOUT[i],z=baseZ+.05*Math.sin(now*.0017+i*1.27),a=p.yaw||0,c=Math.cos(a),s=Math.sin(a),bob=.037*Math.sin(now*.003+i*1.7);
 return [p.pos[0]+c*x-s*z,Math.min(BR_CEILING-.28,p.pos[1]+y+bob),p.pos[2]-s*x-c*z];
}
function fireworkCapacity(){let pending=0;for(const p of sessionsV2.values())if(p.variant===world.variant&&p.ready)pending+=(p.pendingThrows||[]).length+(p.releaseAt?1:0);return Math.max(0,MAX_FIREWORKS-fireworks.length-pending);}
function brRects(variant=world.variant){return variant===3?FUN_STATIC:BR_STATIC.concat(BR_FEATURES.map((f,i)=>f.positions[roomBits[i]]));}
function roomActive(now){return indoor(world.variant)&&now>=world.startsAt+world.duration;}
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
  for(const p of alive)if(!p.deadUntil&&Math.hypot(e.pos[0]-p.pos[0],e.pos[2]-p.pos[2])<.8&&brClear([e.pos[0],1,e.pos[2]],[p.pos[0],1,p.pos[2]],FUN_STATIC)){killInRoom(p,now);e.stun=now+1200;e.chase=false;e.goal=null;e.path=[];break;}
 }
}
// Independent physics state for the two indoor worlds. All uses of the
// context are synchronous; no await or callbacks can interleave the swap.
const roomStates=new Map([2,3].map(v=>[v,{shiftAt:BR_FEATURES.map(()=>0),roomShiftCount:0,passageShiftCount:0,roomBits:BR_FEATURES.map(()=>0),roomRevision:0,roomEvents:[],fireworks:[],nextShift:0,shiftCursor:0,gameSeq:0,lastGameTick:0,partygoers:[]}]));
function captureRoom(){return {shiftAt,roomShiftCount,passageShiftCount,roomBits,roomRevision,roomEvents,fireworks,nextShift,shiftCursor,gameSeq,lastGameTick,partygoers};}
function loadRoom(c){({shiftAt,roomShiftCount,passageShiftCount,roomBits,roomRevision,roomEvents,fireworks,nextShift,shiftCursor,gameSeq,lastGameTick,partygoers}=c);}
function withRoom(v,fn){
 const target=roomStates.get(v);if(!target)throw Error('invalid physics room');
 const previous=world,old=captureRoom();world={variant:v,fromVariant:v,startsAt:0,duration:0};loadRoom(target);
 try{return fn();}finally{roomStates.set(v,captureRoom());loadRoom(old);world=previous;}
}
function roomSnapshot(now){
 return {enemies:world.variant===3?partygoers.map(e=>({id:e.id,pos:e.pos,yaw:e.yaw,moving:e.moving,chase:e.chase,stunned:e.stun>now})):[],variant:world.variant,revision:roomRevision,bits:roomBits.join(''),shifts:roomShiftCount,passageShifts:passageShiftCount,shots:fireworks.map(q=>({id:q.id,owner:q.owner,pos:q.pos,vel:q.vel,at:q.at,explodeAt:q.explodeAt,bounces:q.bounces||0,bouncePos:q.bouncePos||null,bounceAt:q.bounceAt||0,rocket:q.rocket===true})),events:roomEvents.filter(e=>now-e.at<18000)};
}
function killInRoom(p,now){p.deadUntil=now+2600;p.throwAt=0;p.releaseAt=0;p.pendingThrows=[];if(rocketSlots(p).length)p.rocketSlots=Array.from({length:ROCKET_COUNT},(_,i)=>now+2600+ROCKET_EMERGE+i*115);p.running=false;p.walking=false;return {id:p.id,pos:[p.pos[0],Math.max(.05,p.pos[1]-1.65),p.pos[2]]};}
function explodeRoom(q,now,people,rects,hit){
 if(world.variant===3)for(const e of partygoers)if(Math.hypot(e.pos[0]-q.pos[0],e.pos[2]-q.pos[2])<2.8&&brClear(q.pos,[e.pos[0],1,e.pos[2]],rects)){e.stun=now+6000;e.chase=false;e.path=[];e.next=0;}
 const victims=[];for(const p of people){
  if(p.deadUntil||p.immuneUntil>now||!brPositionOK(p.pos))continue;
  const center=[p.pos[0],p.pos[1]-.65,p.pos[2]];
  if(p===hit||(brDistance(center,q.pos)<2.15&&brClear(q.pos,center,rects)))victims.push(killInRoom(p,now));
 }
 roomEvents.push({id:++gameSeq,at:now,pos:q.pos.slice(),victims});
 if(roomEvents.length>18)roomEvents.splice(0,roomEvents.length-18);
}
function launchRoom(p,now,aim){
 const yaw=aim?.yaw??p.yaw,pitch=Math.max(-.7,Math.min(.6,aim?.pitch??p.pitch)),fx=-Math.sin(yaw),fz=-Math.cos(yaw),rects=brRects(),start=[p.pos[0]+fx*.3,Math.max(.28,Math.min(2.65,p.pos[1]-.26)),p.pos[2]+fz*.3];
 if(!brClear(p.pos,start,rects,.06)){start[0]=p.pos[0];start[2]=p.pos[2];}
 fireworks.push({id:++gameSeq,owner:p.id,at:now,explodeAt:now+1750,pos:start,bounces:0,bouncePos:null,bounceAt:0,vel:[fx*6.6*Math.cos(pitch),2+Math.sin(pitch)*4.8,fz*6.6*Math.cos(pitch)]});
}

function launchRocket(p,now,aim,i){
 const a=aim.yaw,b=aim.pitch,dir=[-Math.sin(a)*Math.cos(b),Math.sin(b),-Math.cos(a)*Math.cos(b)];
 let start=rocketPosition(p,i,now),rects=brRects();
 if(!brClear(p.pos,start,rects,.075))start=p.pos.slice();
 const target=p.pos.map((v,k)=>v+dir[k]*30),v=target.map((v,k)=>v-start[k]),len=Math.hypot(...v)||1;
 fireworks.push({id:++gameSeq,owner:p.id,at:now,explodeAt:now+2700,pos:start,vel:v.map(x=>x/len*16),rocket:true,bounces:0});
}
function brWallImpact(a,d,r,pad=.075){
 let enter=-Infinity,exit=Infinity,normal=null;
 for(const k of [0,1,2]){
  const c=k===0?r.x:k===1?r.top/2:r.z,h=(k===0?r.hx:k===1?r.top/2:r.hz)+pad,p=a[k],v=d[k];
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
   {gap:a[2]-(r.z-r.hz-pad),n:[0,0,-1]},{gap:r.z+r.hz+pad-a[2],n:[0,0,1]},{gap:a[1]+pad,n:[0,-1,0]},{gap:r.top+pad-a[1],n:[0,1,0]}];
  const edge=sides.reduce((best,v)=>v.gap<best.gap?v:best);
  if(edge.gap<0||d.reduce((sum,v,i)=>sum+v*edge.n[i],0)>=0)return null;
  return {t:0,n:edge.n,push:edge.gap+.002};
 }
 return {t:enter,n:normal,push:.002};
}
function advanceFirework(q,dt,rects,now){
 const path=[q.pos.slice()];
 let remain=dt;
 q.vel[1]-=5.2*dt;
 for(let i=0;i<6&&remain>1e-6;i++){
  const a=q.pos.slice(),d=q.vel.map(v=>v*remain);
  let hit=null;
  const consider=h=>{if(h&&h.t>=0&&h.t<=1&&(!hit||h.t<hit.t))hit=h;};
  for(const r of rects)consider(brWallImpact(a,d,r));
  if(d[1]<-1e-10&&a[1]+d[1]<.105)consider({t:Math.max(0,(.105-a[1])/d[1]),n:[0,1,0],push:.002});
  if(d[1]>1e-10&&a[1]+d[1]>BR_CEILING-.12)consider({t:Math.max(0,(BR_CEILING-.12-a[1])/d[1]),n:[0,-1,0],push:.002});
  if(!hit){q.pos=a.map((v,k)=>v+d[k]);path.push(q.pos.slice());break;}
  const impact=a.map((v,k)=>v+d[k]*hit.t);
  q.pos=impact.map((v,k)=>v+hit.n[k]*hit.push);
  q.pos[1]=Math.max(.105,Math.min(BR_CEILING-.12,q.pos[1]));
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
 q.pos[1]=Math.max(.105,Math.min(BR_CEILING-.12,q.pos[1]));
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

function advanceRocket(q,dt,rects,people,now){
 const a=q.pos.slice(),d=q.vel.map(v=>v*dt);let best=1,impact=false,victim=null;
 const consider=(t,p=null)=>{if(t!==null&&t>=0&&t<=best){best=t;impact=true;victim=p;}};
 for(const r of rects){const hit=brWallImpact(a,d,r,.055);if(hit)consider(hit.t);}
 if(d[1]<0&&a[1]+d[1]<.08)consider((.08-a[1])/d[1]);
 if(d[1]>0&&a[1]+d[1]>BR_CEILING-.08)consider((BR_CEILING-.08-a[1])/d[1]);
 function actor(pos,half,hit){const r={x:pos[0],z:pos[2],hx:half,hz:half,top:pos[1]+.22};const v=brWallImpact(a,d,r,.055);if(v)consider(v.t,hit);}
 for(const p of people)if(!p.deadUntil&&p.id!==q.owner)actor(p.pos,.30,p.immuneUntil<=now?p:null);
 if(world.variant===3)for(const e of partygoers)actor([e.pos[0],1.95,e.pos[2]],.37,null);
 q.pos=a.map((v,k)=>v+d[k]*best);
 if(impact||now>=q.explodeAt){explodeRoom(q,now,people,rects,victim);return false;}return true;
}
function tickBackrooms(now=Date.now()){
 const dt=Math.min(.1,Math.max(0,(now-(lastGameTick||now))/1000));lastGameTick=now;
 if(!roomActive(now))return;
 const people=[...sessionsV2.values()].filter(p=>p.variant===world.variant&&travelReady(p,now)&&now-p.seen<TTL&&p.pos&&brPositionOK(p.pos));
 for(const p of people){
  if(p.deadUntil&&p.deadUntil<=now){p.deadUntil=0;p.life=(p.life||0)+1;p.pos=brSpawn(p,people,now);p.immuneUntil=now+3200;p.fly=false;p.walking=false;p.running=false;}
  if(p.releaseAt&&now>=p.releaseAt&&!p.deadUntil){p.releaseAt=0;launchRoom(p,now,p.normalAim);p.normalAim=null;}
  if(!p.deadUntil&&p.pendingThrows?.length){const future=[];for(const aim of p.pendingThrows){if(aim.at<=now)launchRoom(p,now,aim);else future.push(aim);}p.pendingThrows=future;}
 }
 shiftRooms(now,people);tickPartygoers(now,dt,people);
 const rects=brRects(),live=[];
 for(const q of fireworks){
  if(q.rocket){if(advanceRocket(q,dt,rects,people,now))live.push(q);continue;}
  const path=advanceFirework(q,dt,rects,now);
  const hit=people.find(p=>!p.deadUntil&&p.immuneUntil<=now&&(p.id!==q.owner||now-q.at>350)&&shotTouchesPlayer(path,p));
  if(hit||now>=q.explodeAt)explodeRoom(q,now,people,rects,hit);else live.push(q);
 }
 fireworks=live;roomEvents=roomEvents.filter(e=>now-e.at<18000);
}
function validAim(a){return a&&Number.isFinite(a.yaw)&&Math.abs(a.yaw)<=Math.PI+.001&&Number.isFinite(a.pitch)&&Math.abs(a.pitch)<=Math.PI/2+.001;}
function roomCommand(p,s,res,now){
 if(!roomActive(now)||!travelReady(p,now)||p.variant!==world.variant||!brPositionOK(p.pos)||p.deadUntil){reply(res,409,{error:'not available'});return;}
 if(s.rocket===true){
  const slots=rocketSlots(p),aim=s.aim;
  if(!slots.length||!validAim(aim)){reply(res,403,{error:'rocket mode required'});return;}
  const ready=slots.map((t,i)=>({t,i})).filter(o=>o.t<=now).map(o=>o.i);
  if((p.rocketLast||0)>now-350||ready.length<2||fireworkCapacity()<2){reply(res,429,{error:'reloading'});return;}
  const count=Math.min(ready.length,fireworkCapacity(),2+(Math.random()<.5?1:0));p.rocketLast=now;
  for(let j=0;j<count;j++){const i=ready[j];launchRocket(p,now,aim,i);slots[i]=now+ROCKET_EMERGE+280+j*135;}
  reply(res,200,{rocketSlots:slots,accepted:count,serverTime:now});return;
 }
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
const VOICE_RANGE=24,VOICE_TTL=4500,VOICE_MSG_TTL=20000;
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

function publicV2(p){return {id:p.id,pos:p.pos,yaw:p.yaw,pitch:p.pitch,walking:p.walking,fly:p.fly,avatar:{...p.avatar,miko:p.miko===true},variant:p.variant,seat:Number.isInteger(p.seat)?p.seat:null,dead:!!p.deadUntil,running:p.running===true,throwAt:p.throwAt||0,fireworkParty:false,rocketSlots:rocketSlots(p)};}
function handleV2(s,res,route){
 const now=Date.now();prune(now);
 const token=typeof s.token==='string'?s.token:'';
 if(route==='/api/voice-v2'){const p=sessionsV2.get(token);if(!p){reply(res,403,{error:'join first'});return;}voiceCommand(p,s,res,now);return;}
 if(route==='/api/firework-v2'){const p=sessionsV2.get(token);if(!p){reply(res,403,{error:'join first'});return;}if(!indoor(p.variant)||!travelReady(p,now)){reply(res,409,{error:'not available'});return;}withRoom(p.variant,()=>roomCommand(p,s,res,now));return;}
 if(route==='/api/bell-v2'){
  const p=sessionsV2.get(token);if(!p){reply(res,403,{error:'join first'});return;}
  if(!travelReady(p,now)||!bellReach(p)){reply(res,409,{error:'not near bell'});return;}
  const bell=shrineBell;if(now-bell.at<1100){reply(res,429,{error:'bell ringing'});return;}
  shrineBell={seq:bell.seq+1,at:now};reply(res,200,{bell:shrineBell,serverTime:now});return;
 }
 if(route==='/api/rebuild-v2'){
  const p=sessionsV2.get(token);if(!p){reply(res,403,{error:'join first'});return;}
  if(now-(p.lastCode||0)<1200){reply(res,429,{error:'try again later'});return;}p.lastCode=now;
  if(codeMatches(s.code,process.env.SHRINE_MIKO_CODE)){
   if(!p.miko&&Array.from(sessionsV2.values()).some(other=>other!==p&&other.miko)){reply(res,409,{error:'avatar in use'});return;}
   p.miko=!p.miko;reply(res,200,{action:'avatar',miko:p.miko,serverTime:now});return;
  }
  if(typeof s.code==='string'&&s.code.normalize('NFKC')==='ロケ花121'){
    p.rocketSlots=rocketSlots(p).length?[]:Array.from({length:ROCKET_COUNT},(_,i)=>now+ROCKET_EMERGE+i*115);
    p.rocketLast=0;reply(res,200,{action:'rocket',rocketSlots:p.rocketSlots,serverTime:now});return;
   }
  const target=codeMatches(s.code,process.env.SHRINE_GARDEN_CODE)?0:codeMatches(s.code,process.env.SHRINE_REBUILD_CODE)?0:codeMatches(s.code,process.env.SHRINE_BACKROOM_CODE)?2:codeMatches(s.code,process.env.SHRINE_FUN_CODE)?3:codeMatches(s.code,process.env.SHRINE_TWILIGHT_CODE)?4:-1;
  if(target<0){reply(res,403,{error:'code rejected'});return;}
  const result=adminMove(p,s,target,now);
  if(!result){reply(res,400,{error:'invalid target'});return;}
  reply(res,200,{action:'world',...result,serverTime:now});return;
 }
 if(!validState(s)||!validAvatar(s.avatar)){reply(res,400,{error:'invalid state'});return;}
 let p=sessionsV2.get(token),id=token;
 if(!p){if(sessionsV2.size>=MAX_V2){reply(res,503,{error:'room full'});return;}id=crypto.randomUUID();p={id:crypto.randomUUID(),seen:now,last:0,life:0,deadUntil:0,immuneUntil:now+2000,throwAt:0,releaseAt:0,pendingThrows:[],cooldown:0,fireworkParty:false};initializeTravel(p);sessionsV2.set(id,p);}
 if(now-p.last<75){reply(res,429,{error:'rate limit'});return;}
 const ready=acceptTravelState(p,s,now),variant=p.variant;
 const acceptPos=ready&&!p.deadUntil&&(s.life===undefined||s.life===p.life||!p.pos);
 if(acceptPos){p.pos=s.pos;p.yaw=s.yaw;p.pitch=s.pitch;}
 if(ready){
  p.seat=acceptShrineSeat(p,s,variant,variant);
  if(p.seat!==null){const q=shrineSeat(p.seat,variant);p.pos=[q.x,q.eye,q.z];}
  if(acceptPos)acceptPondFeed(p,s,variant,variant,now);
 }else p.seat=null;
 Object.assign(p,{walking:ready&&!p.deadUntil&&s.walking,fly:ready&&!p.deadUntil&&s.fly,running:ready&&indoor(variant)&&!p.deadUntil&&s.running===true,viewMode:s.viewMode==='third'?'third':s.viewMode==='first'||s.viewMode==='vr'?s.viewMode:'third',avatar:cleanAvatar(s.avatar),seen:now,last:now});
 if(!processFloorFall(p,s,now,acceptPos)&&acceptPos){const portal=portalFor(p,s,now);if(portal)beginTravel(p,portal.to,now,portal.arrival,'portal');}
 const all=[...sessionsV2.values()],visible=travelReady(p,now)?all.filter(x=>x!==p&&x.variant===p.variant&&travelReady(x,now)):[];
 const roster=all.filter(x=>x!==p).map(x=>({id:x.id,variant:x.variant,model:x.avatar?.model??0,miko:x.miko===true,moving:!travelReady(x,now)}));
 reply(res,200,{token:id,miko:p.miko===true,players:visible.map(publicV2),count:all.length,roomCount:visible.length+1,roster,world:p.travel,noclipFloor:p.variant===0?{day:floorDay(now),id:dailyFloor(now).id}:null,bell:travelReady(p,now)&&p.variant===0?shrineBell:null,pondFeed:travelReady(p,now)&&p.variant===0?pondFeed:null,party:false,serverTime:now,self:{rocketSlots:rocketSlots(p),seat:p.seat,floorFall:p.floorFall||null,life:p.life||0,deadUntil:p.deadUntil||0,pos:p.pos,throwAt:p.throwAt||0,cooldown:p.cooldown||0,immuneUntil:p.immuneUntil||0},room:travelReady(p,now)&&indoor(p.variant)?withRoom(p.variant,()=>roomSnapshot(now)):null});
}
const server=http.createServer((req,res)=>{
 const route=(req.url||'/').split('?')[0];
 if(req.method==='GET'&&(route==='/'||route==='/index.html')){res.writeHead(200,{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-cache','X-Content-Type-Options':'nosniff'});const stream=fs.createReadStream(PAGE);stream.on('error',()=>res.destroy());stream.pipe(res);return;}
 if(req.method==='GET'&&['/world-v2.html','/avatar-lab.html'].includes(route)){const filename=path.join(__dirname,route.slice(1));if(!fs.existsSync(filename)){reply(res,404,{error:'not found'});return;}res.writeHead(200,{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-cache','X-Content-Type-Options':'nosniff'});const stream=fs.createReadStream(filename);stream.on('error',()=>res.destroy());stream.pipe(res);return;}
 if(req.method==='GET'&&route==='/healthz'){reply(res,200,{ok:true});return;}
 if(!['/api/presence','/api/presence-v2','/api/rebuild-v2','/api/firework-v2','/api/bell-v2','/api/voice-v2'].includes(route)){reply(res,404,{error:'not found'});return;}
 if(!cors(req,res)){reply(res,403,{error:'origin not allowed'});return;}
 if(req.method==='OPTIONS'){res.writeHead(204);res.end();return;}
 if(req.method!=='POST'){reply(res,405,{error:'method not allowed'});return;}
 let body='',tooLarge=false;req.setEncoding('utf8');req.on('data',c=>{if(tooLarge)return;body+=c;if(body.length>(route==='/api/voice-v2'?160000:2048)){tooLarge=true;reply(res,413,{error:'too large'});req.destroy();}});
 req.on('error',()=>{if(!res.headersSent)reply(res,400,{error:'request error'});});
 req.on('end',()=>{if(tooLarge||res.headersSent)return;try{
  const s=JSON.parse(body);if(route!=='/api/presence'){handleV2(s,res,route);return;}if(!validState(s)){reply(res,400,{error:'invalid state'});return;}
  const now=Date.now();prune(now);
  let token=typeof s.token==='string'?s.token:'',p=sessions.get(token);
  if(!p){if(sessions.size>=MAX){reply(res,503,{error:'room full'});return;}token=crypto.randomUUID();p={id:crypto.randomUUID(),color:crypto.randomInt(6),seen:now,last:0};sessions.set(token,p);}
  if(now-p.last<80){reply(res,429,{error:'rate limit'});return;}
  Object.assign(p,{pos:s.pos,yaw:s.yaw,pitch:s.pitch,walking:s.walking,fly:s.fly,skin:s.skin==='miko'?'miko':'standard',seen:now,last:now});
  const players=[];for(const other of sessions.values())if(other!==p)players.push({id:other.id,color:other.color,pos:other.pos,yaw:other.yaw,pitch:other.pitch,walking:other.walking,fly:other.fly,skin:other.skin||'standard'});
  reply(res,200,{token,players,count:sessions.size});
 }catch(e){reply(res,400,{error:'bad request'});}});
});
const gameTimer=setInterval(()=>{const now=Date.now();for(const v of [2,3])withRoom(v,()=>tickBackrooms(now));},50);gameTimer.unref();
server.requestTimeout=10000;server.headersTimeout=10000;
if(require.main===module)server.listen(PORT,'0.0.0.0',()=>console.log('Shrine VR listening on '+PORT));
module.exports={server,validState,prune,sessions};
