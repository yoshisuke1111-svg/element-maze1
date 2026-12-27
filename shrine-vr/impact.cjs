'use strict';
// One shared simulation per shrine. All positions are in metres.
module.exports=function impact(rects,online,ground){
 const original=rects.slice(),grants=new Set(),shots=[],damage=[],events=[];
 let tick=0,id=0,revision=Date.now();
 const len=Math.hypot,dist=(a,b)=>len(...a.map((n,i)=>n-b[i])),add=(a,d,t)=>a.map((n,i)=>n+d[i]*t);
 function repair(){
  rects.splice(0,rects.length,...original);damage.length=events.length=shots.length=0;revision++;
 }
 function split(b,p,r,dir,now,energy){
  if(damage.length>=48||b.log)return false;
  const tree=Math.abs(b.hx-b.hz)<.001&&b.top>2.7&&[.039,.044].some(k=>Math.abs(b.hx-b.top*k*1.04/.58)<.001);
  const axis=b.hx>b.hz?'x':'z',long=b['h'+axis],thin=Math.min(b.hx,b.hz);
  if(!tree&&(thin>1||b.top<.85||p[1]>b.top+.24))return false;
  const source=[b.x,b.z,b.hx,b.hz,b.top],root=b.root||[b.x,b.z,b.hx,b.hz,b.top],parts=[],center=p[axis==='x'?0:2],y=Math.max(.9,p[1]);
  const n=len(dir[0],dir[2]),dx=n>.01?dir[0]/n:0,dz=n>.01?dir[2]/n:-1;
  if(tree){
   const uproot=energy>1.5+b.hx*1.9;
   if(energy<1.1+b.hx)return false;
   const h=b.top/.58,stump=uproot?0:.78;
   if(stump)parts.push({...b,top:stump,log:true});
   for(let t=.32;t<h*.78;t+=.44)parts.push({x:b.x+dx*t,z:b.z+dz*t,hx:b.hx*.69,hz:b.hz*.69,top:b.hx*1.35,log:true});
   damage.push({tree:true,root,parts,dx,dz,stump,at:now});
  }else{
   const gap=Math.sqrt(Math.max(0,r*r-(y-1.04)**2));if(gap<.42)return false;
   const lo=b[axis]-long,hi=b[axis]+long;
   for(const [a,c] of [[lo,Math.min(hi,center-gap*.8)],[Math.max(lo,center+gap*.8),hi]]){
    if(c-a>.05)parts.push({...b,root,[axis]:(a+c)/2,['h'+axis]:(c-a)/2});
   }
   const at=[p[0],y,p[2]];at[axis==='x'?2:0]=b[axis==='x'?'z':'x'];
   damage.push({source,root,parts,at:now,p:at,r,dx,dz});
  }
  rects.splice(rects.indexOf(b),1,...parts);revision++;return true;
 }
 const eligible=(q,now)=>q.variant===0&&q.ready&&q.pos&&!q.deadUntil&&now-q.seen<8000;
 function force(q,dir,v,now){
  if(q.invincible||!q.blastTotal)return;
  const n=len(dir[0],dir[2])||1;
  const impulse=[dir[0]/n*v,Math.min(5,v*.32),dir[2]/n*v];
  q.blastTotal=add(q.blastTotal,impulse,1);q.stagger=now+Math.min(850,v*65);q.blastUntil=now+1800;q.seat=null;
  if(v>=9){
   const d=[dir[0]/n,0,dir[2]/n];
   for(let t=.2;t<3.8;t+=.14){
    const p=add(q.pos,d,t);p[1]-=.53;
    const b=rects.find(b=>Math.abs(p[0]-b.x)<b.hx+.23&&Math.abs(p[2]-b.z)<b.hz+.23&&p[1]<b.top);
    if(b){split(b,p,1.34,d,now,v/6);break}
   }
  }
 }
 function advance(a,dt,now){
  if(a.end<=now)return false;
  const blue=a.k==='b',purple=a.k==='p',r=purple?.59:blue?.56:.24;
  if(!blue)a.p=add(a.p,a.d,dt*(purple?25:18));
  const p=a.p;
  if(a.k==='r'){
   const b=shots.find(b=>b.k==='b'&&b.end>now&&dist(b.p,p)<.91);
   if(b){b.end=0;a.k='p';a.end=now+1850;return true}
  }
  if(Math.abs(p[0])>70||Math.abs(p[2])>70||p[1]<ground(p[0],p[2],0)-.1)return false;
  for(const q of online.values()){
   if(!eligible(q,now)||q.id===a.owner||a.hit.has(q.id))continue;
   const c=q.pos.slice();c[1]-=.65;const distance=dist(c,p);
   if(blue?distance<5:len(c[0]-p[0],c[2]-p[2],Math.max(0,Math.abs(c[1]-p[1])-.58))<r+.32){
    a.hit.add(q.id);force(q,blue?p.map((v,i)=>v-c[i]):a.d,blue?Math.min(8,distance*2.5):purple?13:11,now);
    if(!blue&&!purple)return false;
   }
  }
  if(!blue)for(const b of rects){
   const x=Math.max(0,Math.abs(p[0]-b.x)-b.hx),z=Math.max(0,Math.abs(p[2]-b.z)-b.hz);
   if(len(x,z,Math.max(0,p[1]-b.top))>r)continue;
   if(!split(b,p,purple?1.85:1.27,a.d,now,purple?4:1.88)||!purple)return false;
   break;
  }
  return true;
 }
 function sync(p,s,now){
  let t=Math.max(tick||now,now-2400);
  while(t<now&&shots.length){const step=Math.min(12,now-t);t+=step;
   for(let i=shots.length-1;i>=0;i--)if(!advance(shots[i],step/1000,t))shots.splice(i,1);
  }tick=now;
  const allow=grants.has(p.accountId),a=s.cast;
  if(a&&Number.isSafeInteger(a.n)&&a.n>(p.castN||0)){
   p.castN=a.n;
   if(allow&&!(p.stagger>now)&&eligible(p,now)&&!s.rapidPaused&&now>=(p.castReady||0)&&shots.length<24&&['b','r','p'].includes(a.k)){
    const pitch=Math.max(-1.4,Math.min(1.4,p.pitch||0)),c=Math.cos(pitch),d=[-Math.sin(p.yaw)*c,Math.sin(pitch),-Math.cos(p.yaw)*c];
    const k=a.k,blue=k==='b';p.castReady=now+(k==='p'?1800:620);
    const o=p.pos.slice();o[1]-=.16;
    let at=add(o,d,blue?4.4:.35);
    if(blue)for(let j=.36;j<4.4;j+=.1){
     const pt=add(o,d,j);
     if(rects.some(b=>Math.abs(pt[0]-b.x)<b.hx+.2&&Math.abs(pt[2]-b.z)<b.hz+.2&&pt[1]<b.top)){
      at=add(o,d,Math.max(.25,j-.3));break;
     }
    }
    shots.push({id:++id,k,p:at,d,owner:p.id,hit:new Set(),end:now+(blue?4200:2000)});
   }
  }
  return {allow,ack:p.castN,revision,damage:s.impactRev===revision?undefined:damage,shots:shots.filter(a=>a.end>now).map(({id,k,p,d,end})=>({id,k,p,d,end}))};
 }
 return {sync,repair,grants};
};
