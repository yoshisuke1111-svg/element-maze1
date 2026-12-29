'use strict';
// Positions and radii in metres. Integrate once per room, never once per player.
module.exports=function snowPlay(ground,rects,online,impact){
 const balls=[],trails=new Map(),spots=[],max=120;
 let serial=0,tick=0,dirty=false,depth=0,worldFight=true;
 const length=Math.hypot,limit=(v,a,b)=>Math.min(b,Math.max(a,v));
 const near=(a,b)=>length(a.x-b.x,a.z-b.z);
 const roofs=[
  [0,-8.69-3.56*1.55,12.95*1.85,9.54*1.55,4.12,2.91],
  [0,-8.69-.30*1.55,7.2*1.85,3.95*1.55,3.88,1.26],
  [-12.55,-10.9,5.15,5.65,3.05,.98],[12.55,-10.9,5.15,5.65,3.05,.98],
  [-8.35,-.15,4.35,4.2,3.1,1.03],[9.3,-5.4,3.85,1.1,2.30,.43],
  [-35,-34,6.3,5.3,3.13,1.48],[-28,26.55,6.5,5.45,3.08,1.15],
  [6.3,-3,4.42,2.98,2.89,.93],[-44,-19.5,7.4,5.4,3.22,1.4]
 ];
 const gates=[[0,8.5],[0,30],[0,57],[-35,-7],[-35,-17],[-35,-26]];
 function overhead(b,h){
  if(b.y+h<2)return;
  for(const [x,z,w,d,base,rise] of roofs){
   if(impact?.falls.some(f=>f.x===x&&Math.abs(f.z-z)<.01))continue;
   const u=Math.abs(b.x-x)*2/w,t=Math.abs(b.z-z)*2/d;
   if(u>1||t>1)continue;
   const top=base+rise*(1-t)**1.45+.18*t**9+.22*u**8+.085;
   if(b.y+h>top-.31&&b.y-h<top)return [top,.31,z];
  }
  for(const [x,z] of gates){
   if(impact?.gateDown?.(x,z))continue;
   const a=Math.abs(b.x-x),c=Math.abs(b.z-z);
   if(a>3.37+b.r||c>.44+b.r)continue;
   const top=4.71+.38*(a/3.37)**4;
   if(b.y+h>top-.3&&b.y-h<top)return [top,.3,z];
   if(c<.265+b.r&&a<2.91+b.r&&b.y+h>4.16&&b.y-h<4.46)return [4.46,.30,z];
   if(c<.185+b.r&&a<3.02+b.r&&b.y+h>3.11&&b.y-h<3.35)return [3.35,.24,z];
   if(c<.17+b.r&&a<.28+b.r&&b.y+h>3.24&&b.y-h<4.29)return [4.29,1.05,z];
  }
 }
 function level(x,z){
  const y=ground(x,z,0);
  if(impact){const surface=impact.floor(x,z);if(surface!==y)return surface}
  if(Math.abs(x)<9&&z< -10&&z> -22)return y;
  return (y||(Math.abs(x)<2.35&&z>=-7?.075:-.02))+depth;
 }
 function create(x,y,z,r=.105){
  const b={id:++serial,x,y,z,r,u:0,v:0,w:0,flat:1,base:0,holder:null};balls.push(b);dirty=true;return b;
 }
 function free(b){
  if(!b)return;
  for(const a of balls)if(a.base===b.id){a.base=0;a.u=.35;free(a)}
  b.base=0;b.holder=null;dirty=true;
 }
 function act(p,s,now,weather){
  const a=s.snowOp;
  if(!a||!Number.isSafeInteger(a.n)||a.n<1||a.n<=p.lastSnowOp)return;
  p.lastSnowOp=a.n;p.snowError='';p.snowThrownId=0;
  const bad=msg=>{p.snowError=msg};
  if(!p.ready||p.fly||p.deadUntil||!weather.fight||depth<.001)return bad('今は雪遊びができません');
  const [x,y,z]=p.pos,dx=-Math.sin(p.yaw),dz=-Math.cos(p.yaw);
  const target=balls.find(b=>b.id===a.id&&!b.holder&&length(x-b.x,z-b.z)<1.85+b.r&&Math.abs(b.y-y)<2.05);
  let b=balls.find(b=>b.holder===p.id);
  if(a.kind==='pick'){
   if(!target||b)return bad('雪玉に近づいてください');
   free(target);target.holder=p.id;target.u=target.v=target.w=0;return;
  }
  if(a.kind==='push'){
   if(!target||b||now-(p.lastPush||0)<300)return;
   p.lastPush=now;free(target);target.u=dx*2.45;target.w=dz*2.45;target.v=.22;return;
  }
  if(!['put','throw'].includes(a.kind))return;
  if(a.held&&(!b||b.id!==a.held))return bad('雪玉をもう一度拾ってください');
  if(a.kind==='throw'&&(!Array.isArray(s.ball)||s.ball.length!==3||!s.ball.every(Number.isFinite)||Math.abs(length(...s.ball)-1)>.05))return bad('投げ直してください');
  if(!b&&balls.length>=max)return bad('雪玉がいっぱいです。落ちている雪玉を使ってください');
  if(a.kind==='put'&&a.id&&!target)return bad('置く場所に近づいてください');
  let base=target;
  if(a.kind==='put'&&base){
   for(let i=0;i<balls.length;i++){const top=balls.find(o=>o.base===base.id);if(!top)break;base=top}
   if(base.y+base.r>y+.5)return bad('手が届きません');
  }
  if(!b)b=create(x,y,z);
  free(b);b.flat=1;b.u=b.v=b.w=0;
  if(a.kind==='put'){
   b.x=base?base.x:x+dx*.83;b.z=base?base.z:z+dz*.83;
   b.y=base?base.y+base.r*base.flat+b.r-.012:level(b.x,b.z)+b.r;
   b.base=base?.id||0;
  }else{
   const off=Array.isArray(s.launch)&&s.launch.length===3&&s.launch.every(Number.isFinite)&&length(...s.launch)<1.75?s.launch:[0,0,0];
   b.x=x+off[0];b.y=y+off[1];b.z=z+off[2];
   const v=Math.min(12,1.65/b.r);b.u=s.ball[0]*v;b.v=s.ball[1]*v+1.8;b.w=s.ball[2]*v;
   b.by=p.id;b.until=now+400;p.snowThrownId=b.id;
  }
 }
 function stick(b,wall,oldX,oldZ,now){
  const nx=Math.abs(oldX-wall.x)-wall.hx, nz=Math.abs(oldZ-wall.z)-wall.hz;
  const axis=nx>nz?0:2,sign=Math.sign(axis===0?oldX-wall.x:oldZ-wall.z)||1;
  const x=axis===0?wall.x+sign*(wall.hx+.012):b.x,z=axis===2?wall.z+sign*(wall.hz+.012):b.z;
  spots.push([b.id,x,b.y,z,b.r*1.35,axis,sign,now]);if(spots.length>160)spots.shift();
  free(b);b.gone=true;dirty=true;
 }
 function advance(b,dt,now){
  if(b.gone)return;
  if(b.holder){
   const p=Array.from(online.values()).find(person=>person.id===b.holder);
   if(worldFight&&depth>=.001&&p&&p.variant===0&&!p.deadUntil&&now-p.seen<8000){b.x=p.pos[0];b.z=p.pos[2];b.y=p.pos[1]-.25;return}
   free(b);
  }
  if(b.base)return;
  const oldX=b.x,oldZ=b.z,h=b.r*b.flat;
  if(!b.u&&!b.v&&!b.w&&Math.abs(b.y-level(b.x,b.z)-h)<.0002)return;
  dirty=true;
  b.v-=9.81*dt;b.x+=dt*b.u;b.z+=dt*b.w;b.y+=dt*b.v;
  const hit=()=>{if(length(b.u,b.v,b.w)>6)b.flat=.69;b.u*=-.19;b.w*=-.19;b.v*=.33;b.x=oldX;b.z=oldZ};
  if(Math.abs(b.x)>68||Math.abs(b.z)>68)hit();
  else for(const wall of rects){
   if(b.y-h<wall.top&&Math.abs(b.x-wall.x)<wall.hx+b.r&&Math.abs(b.z-wall.z)<wall.hz+b.r&&
     !(Math.abs(oldX-wall.x)<wall.hx+b.r&&Math.abs(oldZ-wall.z)<wall.hz+b.r)){if(length(b.u,b.v,b.w)>3){stick(b,wall,oldX,oldZ,now);return}hit();break}
  }
  const cover=overhead(b,h);
  if(cover){
   const [top,thick,z]=cover;
   if(b.y>=top-thick/2){b.y=top+h;b.v=0;b.w+=(b.z>=z?1:-1)*dt*3}
   else{b.y=top-thick-h;b.v=-Math.abs(b.v)*.2}
  }
  if(length(b.u,b.w)>1)for(const p of online.values()){
   if(p.variant!==0||!p.pos||p.deadUntil||p.id===b.by&&now<b.until)continue;
   if(length(b.x-p.pos[0],b.z-p.pos[2])<.24+b.r&&b.y>p.pos[1]-1.65&&b.y<p.pos[1]+.19){hit();break}
  }
  const floor=level(b.x,b.z);
  if(b.y<=floor+h){
   b.y=floor+h;if(b.v< -2.3){b.u*=.26;b.w*=.26}b.v=b.v< -2.3?-b.v*.18:0;
   const speed=length(b.u,b.w),movement=length(b.x-oldX,b.z-oldZ);
   if(!b.v&&movement&&depth>.002&&b.r<.51&&floor>=depth-.026){
    const k=Math.round(b.x*5)+','+Math.round(b.z*5);
    const used=trails.get(k)||0;
    const take=Math.min(Math.max(0,depth*.62-used),movement*depth*3);
    if(take>0){
     b.r=Math.min(.51,Math.cbrt(b.r**3+.04*take*3/(4*Math.PI)));
     trails.set(k,used+take);if(trails.size>1500)trails.delete(trails.keys().next().value);
    }
   }
   const f=speed?Math.max(0,1-dt*1.85/speed):0;b.u*=f;b.w*=f;
  }
  for(const o of balls){
   if(b===o||o.holder||Math.abs(b.x-o.x)>b.r+o.r)continue;
   const d=near(b,o),gap=b.r+o.r;
   if(length(d,b.y-o.y)>=gap-.002)continue;
   if(b.y>o.y&&d<gap*.46&&b.v<=0&&length(b.u,b.w)<1.3&&!balls.some(t=>t.base===o.id)){
    b.base=o.id;b.x=o.x;b.z=o.z;b.y=o.y+o.r*o.flat+h-.012;b.u=b.v=b.w=0;break;
   }
   const nx=(b.x-o.x)/(d||1)||(!d?1:0),nz=(b.z-o.z)/(d||1);
   const force=Math.max(0,-(b.u*nx+b.w*nz));
   if(force>1){free(o);o.u-=nx*force*.45;o.w-=nz*force*.45}
   b.x=o.x+nx*gap;b.z=o.z+nz*gap;b.u+=nx*force*1.18;b.w+=nz*force*1.18;
  }
 }
 function sync(p,s,now,world){
  const nextDepth=world.depth/100;
  if(nextDepth!==depth)for(const b of balls)if(!b.holder&&(b.base||Math.abs(b.y-level(b.x,b.z)-b.r*b.flat)<.004))b.y+=nextDepth-depth;
  depth=nextDepth;worldFight=world.fight;
  let left=Math.min(1,Math.max(0,(now-(tick||now))/1000));tick=now;
  while(left>1e-6){const dt=Math.min(left,.012);for(const b of balls)advance(b,dt,now-left*1000+dt*1000);left-=dt}
  for(let i=balls.length-1;i>=0;i--)if(balls[i].gone)balls.splice(i,1);
  for(let i=spots.length-1;i>=0;i--)if(now-spots[i][7]>(world.weather==='clear'?150000:900000)){spots.splice(i,1);dirty=true}
  // The hand displaces local snow, using the same cell-volume budget as rolling balls.
  if(world.fight&&depth>.002&&now-(p.snowBrushAt||0)>140){
   p.snowBrushAt=now;
   for(const w of Object.values(p.wrists||{})){const [x,y,z]=p.pos.map((v,i)=>v+w[i]);if(Math.abs(y-level(x,z))>.16)continue;
    const key=Math.round(x*5)+','+Math.round(z*5),old=trails.get(key)||0;
    trails.set(key,Math.min(depth*.85,old+depth*.18));dirty=true;if(trails.size>1500)trails.delete(trails.keys().next().value);
   }
  }
  act(p,s,now,world);
  return {spots:spots.filter(b=>length(b[1]-p.pos[0],b[3]-p.pos[2])<28),radius:balls.find(b=>b.holder===p.id)?.r||.105,ack:p.lastSnowOp,error:p.snowError,thrown:p.snowThrownId||0,hand:balls.find(b=>b.holder===p.id)?.id||0,
   balls:balls.filter(b=>!b.holder).map(b=>[b.id,b.x,b.y,b.z,b.r,b.flat,b.base,b.u,b.v,b.w]),
   furrows:Array.from(trails).filter(([k])=>{const [a,c]=k.split(',');return length(a/5-p.pos[0],c/5-p.pos[2])<12}).slice(-160)};
 }
 function snapshot(){dirty=false;return JSON.stringify({serial,depth,balls:balls.map(({id,x,y,z,r,flat,base})=>({id,x,y,z,r,flat,base})),trails:[...trails],spots})}
 function load(data){const state=JSON.parse(data);serial=state.serial;spots.push(...(state.spots||[]));depth=state.depth;for(const a of state.balls)balls.push({...a,u:0,v:0,w:0,holder:null});for(const [k,v] of state.trails)trails.set(k,v)}
 return {sync,snapshot,load,changed:()=>dirty,retry:()=>{dirty=true}};
};
