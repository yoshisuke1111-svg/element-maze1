'use strict';
// One shared simulation per shrine. All positions are in metres.
module.exports=function impact(rects,online,ground,hurt=()=>{},portals=[]){
 const original=rects.slice(),grants=new Set(),shots=[],damage=[],events=[];
 let tick=0,id=0,revision=Date.now();
 const len=Math.hypot,dist=(a,b)=>len(...a.map((n,i)=>n-b[i])),add=(a,d,t)=>a.map((n,i)=>n+d[i]*t);
 const digs=[],falls=[],waves=[];
 let landRev=revision,restoring=0;
 const brokenPortals=new Set(),rigid=require('./rigid.cjs')(floor,rects,hurt);
 const portalParts=portals.flatMap(q=>[-1,1].map(side=>({x:q.x+side*1.625,z:q.z,hx:.20,hz:.22,top:3.65,portal:q.id})));
 rects.push(...portalParts);original.push(...portalParts);
 const specs=[[0,-14.208,23.9575,14.787,4.12,2.91],[0,-9.155,13.32,6.1225,3.88,1.26],[-12.55,-10.9,5.15,5.65,3.05,.98],[12.55,-10.9,5.15,5.65,3.05,.98],[-8.35,-.15,4.35,4.2,3.1,1.03],[9.3,-5.4,3.85,1.1,2.3,.43],[-35,-34,6.3,5.3,3.13,1.48],[-28,26.55,6.5,5.45,3.08,1.15],[6.3,-3,4.42,2.98,2.89,.93],[-44,-19.5,7.4,5.4,3.22,1.4]];
 const isTree=b=>!b.log&&Math.abs(b.hx-b.hz)<.001&&b.top>2.7&&[.039,.044].some(k=>Math.abs(b.hx-b.top*k*1.04/.58)<.001);
 const supports=specs.map(([x,z,w,d,h],i)=>original.filter(b=>!isTree(b)&&Math.abs(b.x-x)<w/2&&Math.abs(b.z-z)<d/2&&b.top>=h-.24&&b.top<h+.65&&Math.min(b.hx,b.hz)<.6&&(i!==0?i!==1||b.z> -11:b.z< -11)));
 const patches=new Map(),tile=(x,z)=>Math.floor(x/4)*512+Math.floor(z/4);
 function depth(x,z){
  let v=0;
  for(const [a,b,r,h] of patches.get(tile(x,z))||[]){
   const k=1-((x-a)**2+(z-b)**2)/(r*r);
   if(k>0)v=Math.max(v,h*k*k);
  }
  return Math.min(4,v);
 }
 function floor(x,z){
  const d=depth(x,z);let y=d?-d:ground(x,z,0);
  for(const f of falls){
   const u=Math.abs(x-f.x)*2/f.w,v=Math.abs(z-f.z)*2/f.d;
   if(u<=1&&v<=1)y=Math.max(y,f.bottom-d+.16+.18*(f.rise*(1-v)**1.45+.18*v**9+.22*u**8+.085));
  }
  return y;
 }
 function dig(p,r,h){
  const x=p[0],z=p[2];
  if(digs.length>=2048||Math.abs(x)>68||Math.abs(z)>68||ground(x,z,0)!==0)return;
  h=Math.min(4,h);const old=depth(x,z);
  if(old>=h-.02)return;
  digs.push([x,z,r,h].map(v=>Math.round(v*100)/100));landRev++;
  const patch=digs.at(-1),[cx,cz,rad]=patch;
  for(let i=Math.floor((cx-rad)/4);i<=Math.floor((cx+rad)/4);i++)for(let j=Math.floor((cz-rad)/4);j<=Math.floor((cz+rad)/4);j++){
   const k=i*512+j;if(!patches.has(k))patches.set(k,[]);patches.get(k).push(patch)
  }
  for(let i=0;i<4;i++){const a=i*2.4;rigid.spawn([x+Math.cos(a)*r*.4,-.08,z+Math.sin(a)*r*.4],[.22,.17,.25],2,[Math.cos(a),0,Math.sin(a)],h*1.5)}
 }
 function checkRoofs(now){
  for(let i=0;i<specs.length;i++){
   if(falls.some(f=>f.i===i))continue;
   const [x,z,w,d,base,rise]=specs[i],points=supports[i];
   if(!points.length)continue;
   let weight=0,total=0,dx=0,dz=0;
   for(const b of points){
    const m=Math.max(.5,b.hx,b.hz);total+=m;
    let left=rects.includes(b)?1:0;
    if(!left)for(const c of rects)if(c.root&&c.root[0]===b.x&&c.root[1]===b.z)left+=Math.max(c.hx,c.hz)/Math.max(b.hx,b.hz);
    if(depth(b.x,b.z)>1.05)left=0;
    weight+=m*left;dx+=(b.x-x)*(1-left)*m;dz+=(b.z-z)*(1-left)*m;
   }
   const cascade=i===1&&falls.some(f=>f.i===0);
   if(!cascade&&weight>total*.5&&Math.hypot(dx/w,dz/d)/Math.max(.01,weight)<.42)continue;
   const at=now+(cascade?300:0),bottom=ground(x,z,0)+.14;
   falls.push({i,x,z,w,d,base,rise,at,bottom,dx:Math.sign(dx),dz:Math.sign(dz)});
   revision++;
   for(let j=0;j<8;j++)rigid.spawn([x+(j%4-1.5)*w/4,base+rise*.4,z+(Math.floor(j/4)-.5)*d/2],[w/8,.22,d/4],1,[Math.sign(dx),0,Math.sign(dz)],.6);
   for(const b of points)if(rects.includes(b))split(b,[b.x,1.35,b.z],1.65,[dx,0,dz],at,3);
  }
 }
 function wave(p,r,k,now,owner,skip){
  rigid.impulse(p,r,9);waves.push({id:++id,p:p.slice(),r,k,at:now});if(waves.length>16)waves.shift();
  for(const q of online.values()){
   if(!eligible(q,now)||q.id===owner||q.id===skip)continue;
   const c=q.pos.slice();c[1]-=.68;
   const l=dist(c,p);if(l>r)continue;
   hurt(q,Math.round(28*(1-l/r)),now);force(q,c.map((v,i)=>v-p[i]),36*(1-l/r)**1.3,now,false);
  }
 }
 function breakAround(p,r,k,now,dir,shot){
  for(const b of rects.slice()){
   if(b.log||b.top<.3)continue;
   const x=Math.max(b.x-b.hx,Math.min(p[0],b.x+b.hx)),z=Math.max(b.z-b.hz,Math.min(p[2],b.z+b.hz));
   const d=len(x-p[0],z-p[2],Math.max(0,p[1]-b.top));
   if(d>=r)continue;
   if(k==='p'&&shot?.origin&&(x-shot.origin[0])*dir[0]+(z-shot.origin[2])*dir[2]<-.25)continue;
   if(k==='p'&&(x-p[0])*dir[0]+(z-p[2])*dir[2]>1.2)continue;
   const key=(b.root||[b.x,b.z]).slice(0,2).join(',');
   if(shot){shot.broken??=new Map();const last=shot.broken.get(key);if(last&&len(last[0]-x,last[1]-z)<r*1.25)continue}
   const sign=k==='b'?-1:1,aim=k==='p'?dir:[(x-p[0])*sign,0,(z-p[2])*sign];
   if(split(b,[x,Math.min(b.top,Math.max(1,p[1])),z],Math.max(.74,Math.sqrt(r*r-d*d)*.87),aim,now,k==='p'?4:1.35+1.6*(1-d/r))&&shot)shot.broken.set(key,[x,z]);
  }
 }
 function burst(a,now,skip){
  wave(a.p,24,'r',now,a.owner,skip);breakAround(a.p,8,'r',now,a.d);
  if(a.p[1]<1.8)dig(a.p,5.5,Math.min(1.55,1.65-.49*a.p[1]));
 }
 function repair(now=0){if(now){if(!restoring)restoring=now+1650;shots.length=0;return;}
  restoring=0;flights.clear();rigid.clear();patches.clear();brokenPortals.clear();
  rects.splice(0,rects.length,...original);digs.length=falls.length=waves.length=0;landRev++;damage.length=events.length=shots.length=0;revision++;
 }
 function split(b,p,r,dir,now,energy){
  if(damage.length>=2048||b.log)return false;
  const tree=isTree(b);
  const axis=b.hx>b.hz?'x':'z',long=b['h'+axis],thin=Math.min(b.hx,b.hz);
  if(!tree&&(thin>1||b.top<.3||p[1]>b.top+.24))return false;
  const source=[b.x,b.z,b.hx,b.hz,b.top],root=b.root||[b.x,b.z,b.hx,b.hz,b.top],parts=[],center=p[axis==='x'?0:2],y=Math.max(.9,p[1]);
  const n=len(dir[0],dir[2]),dx=n>.01?dir[0]/n:0,dz=n>.01?dir[2]/n:-1;
  if(tree){
   const uproot=energy>1.5+b.hx*1.9;
   if(energy<1.1+b.hx)return false;
   const h=b.top/.58,stump=uproot?0:Math.min(b.top-.3,Math.max(.65,p[1]));
   if(stump)parts.push({...b,top:stump,height:stump,log:true});
   for(let t=.32;t<h-stump;t+=.44)parts.push({x:b.x+dx*t,z:b.z+dz*t,hx:b.hx*.69,hz:b.hz*.69,top:b.hx*1.35,height:b.hx*1.35,log:true});
   damage.push({tree:true,root,parts,dx,dz,stump,at:now});
  }else{
   const gap=long<.52?Math.max(1.4,r):Math.sqrt(Math.max(0,r*r-(y-1.04)**2));if(gap<.42)return false;
   const lo=b[axis]-long,hi=b[axis]+long;
   for(const [a,c] of [[lo,Math.min(hi,center-gap*.8)],[Math.max(lo,center+gap*.8),hi]]){
    if(c-a>.05)parts.push({...b,root,[axis]:(a+c)/2,['h'+axis]:(c-a)/2});
   }
   if(parts.length===1&&Math.max(parts[0].hx,parts[0].hz)>=long-.01)return false;
   const at=[p[0],y,p[2]];at[axis==='x'?2:0]=b[axis==='x'?'z':'x'];
   if(long<.52&&!parts.length){at[0]=b.x;at[2]=b.z}
   damage.push({source,root,parts,at:now,p:at,r,dx,dz,axis});
   if(b.portal)brokenPortals.add(b.portal);
   const pieces=Math.min(8,Math.max(2,Math.ceil(Math.min(long*2,gap*2)*2)));
   for(let j=0;j<pieces;j++){const f=(j+.5)/pieces-.5,pt=at.slice();pt[axis==='x'?0:2]+=f*Math.min(long*2,gap*1.6);pt[1]=Math.max(.15,Math.min(b.top-.15,y+Math.sin(j*3.4)*r*.45));rigid.spawn(pt,[axis==='x'?.38:.18,.26+(j%3)*.11,axis==='x'?.18:.38],thin<.23?0:1,[dx,0,dz],energy)}
  
  }
  rects.splice(rects.indexOf(b),1,...parts);revision++;return true;
 }
 function settleLogs(){
  for(const b of rects)if(b.log)b.top=floor(b.x,b.z)+b.height;
 }
 const eligible=(q,now)=>q.variant===0&&q.ready&&q.pos&&!q.deadUntil&&now-q.seen<8000;
 const flights=new Map();
 function launch(q,impulse,now){
  if(q.invincible||q.deadUntil||q.immuneUntil>now||!q.blastTotal)return;
  let f=flights.get(q);
  if(!f||f.epoch!==q.blastEpoch){q.landed=null;f={epoch:q.blastEpoch,p:q.pos.slice(),v:[0,0,0],at:now};flights.set(q,f)}
  f.v=add(f.v,impulse,1);
  const speed=len(...f.v);if(speed>52)f.v=f.v.map(x=>x*52/speed);
  q.blastTotal=add(q.blastTotal,impulse,1);q.stagger=now+320;q.blastUntil=now+600;q.seat=null;
 }
 function force(q,dir,v,now){
  const n=len(...dir)||1;
  launch(q,[dir[0]*v/n,Math.max(-15,Math.min(14,dir[1]*v/n)),dir[2]*v/n],now);
 }
 function moveBodies(dt,now){
  for(const [q,f] of flights){
   if(!eligible(q,now)||q.invincible||q.blastEpoch!==f.epoch){flights.delete(q);continue}
   const v=f.v,p=f.p;
   const steps=Math.max(1,Math.ceil(len(...v)*dt/.16)),h=dt/steps;
   for(let j=0;j<steps;j++){
    v[1]-=9.81*h;
    const a=add(p,v,h);
    if(Math.abs(a[0])>68.9||a[2]<-68.9||a[2]>71.9){v[0]=v[2]=0;a[0]=p[0];a[2]=p[2]}
    const b=rects.find(w=>a[1]-1.65<w.top-.04&&Math.abs(a[0]-w.x)<w.hx+.22&&Math.abs(a[2]-w.z)<w.hz+.22);
    if(b){
     const speed=len(v[0],v[2]),loss=10+Math.min(b.hx,b.hz)*24;
     const hit=[a[0],Math.min(b.top,a[1]-.57),a[2]];
     if(speed>loss&&split(b,hit,1.65,v,now,speed/7)){
      const k=Math.sqrt(1-(loss/speed)**2)*.92;v[0]*=k;v[2]*=k;
     }else{
      if(speed>10)hurt(q,Math.min(28,speed*.65),now);
      v[0]=v[2]=0;a[0]=p[0];a[2]=p[2];
     }
    }
    const bed=floor(a[0],a[2])+1.65,contact=a[1]<=bed;
    if(contact){
     if(v[1]<-8){dig(a,1.15,Math.min(.65,-v[1]*.035));hurt(q,Math.min(20,-v[1]*.8),now)}
     a[1]=bed;v[1]=v[1]<-5?-v[1]*.16:Math.max(0,v[1]);
    }
    const speed=len(v[0],v[2]),drag=Math.max(0,1-h*(.003*speed+(contact?8.6/Math.max(speed,.001):0)));
    v[0]*=drag;v[2]*=drag;
    for(let k=0;k<3;k++)p[k]=a[k];
    if(q.deadUntil)break;
   }
   if(q.deadUntil){flights.delete(q);continue}
   q.pos=p.slice();q.stagger=now+300;q.blastUntil=now+500;
   if((len(...v)<.25&&p[1]<=floor(p[0],p[2])+1.66)||now-f.at>7000){
    flights.delete(q);q.landed={p:p.slice(),epoch:f.epoch};q.stagger=now+180;
   }
  }
 }
 function advance(a,dt,now){
  if(a.end<=now)return false;
  const blue=a.k==='b',purple=a.k==='p',r=purple?8:blue?18:.27;
  if(!blue)a.p=add(a.p,a.d,dt*(purple?25:18));
  const p=a.p;
  if(a.k==='r'){
   const b=shots.find(b=>b.k==='b'&&b.end>now&&dist(b.p,p)<1.1);
   if(b){b.end=0;a.k='p';a.origin=p.slice();a.end=now+8000;wave(p,3.4,'p',now,a.owner);return true}
  }
  if(Math.abs(p[0])>70||Math.abs(p[2])>70)return false;
  const bed=floor(p[0],p[2]);
  if(blue)rigid.impulse(p,18,46,dt,true);
  if(blue&&now>=(a.pulse||0)){
   a.pulse=now+320;breakAround(p,6,'b',now,a.d,a);
   if(p[1]<1.7)dig(p,6,Math.min(4,.75+depth(p[0],p[2])));
  }
  if(purple&&(!a.last||dist(a.last,p)>1.45)){
   a.last=p.slice();rigid.impulse(p,10,6);breakAround(p,8,'p',now,a.d,a);
   if(p[1]<2.1)dig(p,8,Math.min(4,5.5-p[1]));
  }
  if(!blue&&!purple&&(p[1]<=bed+.26||rects.some(b=>len(Math.max(0,Math.abs(p[0]-b.x)-b.hx),Math.max(0,Math.abs(p[2]-b.z)-b.hz),Math.max(0,p[1]-b.top))<r))){
   burst(a,now);return false;
  }
  if(purple&&p[1]<-4)return false;
  for(const q of online.values()){
   if(!eligible(q,now)||q.id===a.owner||a.hit.has(q.id))continue;
   const c=q.pos.slice();c[1]-=.65;const distance=dist(c,p);
   if(purple&&a.origin&&c.reduce((n,x,i)=>n+(x-a.origin[i])*a.d[i],0)<-.25)continue;
   if(blue){
    if(distance<r&&distance>.25&&!q.invincible&&!(q.immuneUntil>now)&&q.blastTotal){
     const v=Math.min(42,52*(1-distance/r))*dt;
     launch(q,p.map((x,i)=>(x-c[i])*v/distance),now);
     q.blastUntil=now+600;q.seat=null;if(distance<1.45&&now>(q.blueHurtAfter||0)){hurt(q,12,now);q.blueHurtAfter=now+450;q.stagger=now+350;}
    }
   }else if(len(c[0]-p[0],c[2]-p[2],Math.max(0,Math.abs(c[1]-p[1])-.58))<r+.32){
    a.hit.add(q.id);hurt(q,purple?96:54,now);const side=c.map((x,i)=>x-p[i]),along=side.reduce((u,x,i)=>u+x*a.d[i],0);
    const radial=side.map((x,i)=>x-along*a.d[i]);
    force(q,purple?a.d.map((x,i)=>x+radial[i]*.45):a.d,purple?39:46,now);
    if(!purple){burst(a,now,q.id);return false}
   }
  }
  return true;
 }
 function sync(p,s,now){
  if(restoring&&now>=restoring)repair();
  const prev=revision,terrain=landRev;
  let t=Math.max(tick||now,now-2400);
  while(!restoring&&t<now&&(shots.length||flights.size||rigid.bodies.some(b=>!b.sleep))){const step=Math.min(12,now-t);t+=step;
   if(t>now-500&&rigid.bodies.length)rigid.step(step/1000,t,online.values());
   for(let i=shots.length-1;i>=0;i--)if(!advance(shots[i],step/1000,t))shots.splice(i,1);
   if(flights.size)moveBodies(step/1000,t);
  }tick=now;
  if(prev!==revision||terrain!==landRev){for(const b of rects.slice()){
   if(!isTree(b))continue;
   if(depth(b.x,b.z)>.48){
    const x=b.x,z=b.z;
    split(b,[x,1,z],1,[depth(x+.2,z)-depth(x-.2,z),0,depth(x,z+.2)-depth(x,z-.2)],now,4)
   }
  }
  checkRoofs(now);settleLogs();rigid.invalidate()}
  const allow=grants.has(p.accountId),a=s.cast;
  if(a&&Number.isSafeInteger(a.n)&&a.n>(p.castN||0)){
   p.castN=a.n;
   if(!restoring&&allow&&!(p.stagger>now)&&eligible(p,now)&&!s.rapidPaused&&now>=(p.castReady||0)&&shots.length<24&&['b','r','p'].includes(a.k)){
    const pitch=Math.max(-1.4,Math.min(1.4,p.pitch||0)),c=Math.cos(pitch),d=[-Math.sin(p.yaw)*c,Math.sin(pitch),-Math.cos(p.yaw)*c];
    const k=a.k,blue=k==='b';p.castReady=now+(k==='p'?1800:620);
    const o=p.pos.slice();o[1]-=.16;
    let at=add(o,d,blue?10:.35);
    if(blue)for(let j=.36;j<10;j+=.1){
     const pt=add(o,d,j);
     if(pt[1]<floor(pt[0],pt[2])+.28||rects.some(b=>Math.abs(pt[0]-b.x)<b.hx+.2&&Math.abs(pt[2]-b.z)<b.hz+.2&&pt[1]<b.top)){
      at=add(o,d,Math.max(.25,j-.3));break;
     }
    }
    shots.push({id:++id,k,p:at,d,origin:o,owner:p.id,hit:new Set(),end:now+(blue?4200:k==='p'?8000:3000)});
   }
  }
  const from=s.landBase===landRev-digs.length&&Number.isInteger(s.landN)&&s.landN>=0&&s.landN<=digs.length?s.landN:0;
  const start=Number.isInteger(s.damageN)&&s.damageN>0&&s.damageN<=damage.length&&s.damageBase===revision-damage.length-falls.length?s.damageN:0;
  const rows=rigid.snapshot(restoring,p.pos);
  const delta=!!p.debrisCache&&s.debrisAck===p.debrisSeq;
  const next=new Map(),rubble=[],removed=[];
  for(const row of rows){
   const old=delta&&p.debrisCache.get(row[0]);
   if(!old||old.length!==row.length||row.some((x,i)=>x!==old[i]))rubble.push(row);
   next.set(row[0],row)
  }
  if(delta)for(const id of p.debrisCache.keys())if(!next.has(id))removed.push(id);
  p.debrisCache=next;p.debrisSeq=(p.debrisSeq||0)+1;
  const f=flights.get(p);
  const flight=f?{p:f.p.slice(),v:f.v.slice()}:p.landed&&p.landed.epoch===p.blastEpoch?{p:p.landed.p,v:[0,0,0],end:true}:null;
  p.landed=null;
  return {flight,repairAt:restoring,portals:[...brokenPortals],rubble,removed,delta,debrisSeq:p.debrisSeq,damageBase:revision-damage.length-falls.length,start,landBase:landRev-digs.length,from,digs:digs.slice(from),falls,waves:waves.filter(w=>now-w.at<950),allow,ack:p.castN,revision,damage:s.impactRev===revision?undefined:damage.slice(start),shots:shots.filter(a=>a.end>now).map(({id,k,p,d,end})=>({id,k,p,d,end}))};
 }
 return {sync,repair,grants,depth,falls,floor,gateDown:(x,z)=>!rects.some(b=>Math.abs(Math.abs(b.x-x)-2.35)<.01&&Math.abs(b.z-z)<.01&&b.top>4.5),portalBroken:id=>brokenPortals.has(id),rigid};
};
