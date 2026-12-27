'use strict';
// Fixed-step, metre-based material fragments. Sleeping bodies stay in the scene.
module.exports=function rigid(floor,rects,onHit=()=>{}){
 const bodies=[],MAX=360;let serial=0;
 const clamp=(v,a,b)=>Math.max(a,Math.min(b,v)),dist=Math.hypot;
 function spawn(p,size,kind,dir=[0,0,0],energy=1){
  if(bodies.length>=MAX)return;
  const id=++serial,n=()=>Math.sin(id*19.73+size[0]*31+energy*3);
  const b={id,p:p.slice(),home:p.slice(),size,kind,v:[dir[0]*energy+n(),1.2+Math.abs(n())*energy,dir[2]*energy-n()],rot:[0,0,0],spin:[n()*3,Math.cos(id)*3,Math.sin(id)*3],sleep:false,quiet:0};
  bodies.push(b);return b;
 }
 function impulse(p,r,strength,dt=1,pull=false){for(const b of bodies){const d=b.p.map((x,i)=>x-p[i]),l=dist(...d);if(l>=r||l<.04)continue;
  b.sleep=false;b.quiet=0;for(let i=0;i<3;i++)b.v[i]+=d[i]/l*(1-l/r)*strength*dt*(pull?-1:1);
 }}
 function step(dt,now,players){
  for(const b of bodies){if(b.sleep)continue;
   const prev=b.p.slice(),radius=Math.max(.07,Math.min(...b.size)*.5);
   b.v[1]-=9.81*dt;for(let i=0;i<3;i++){b.p[i]+=b.v[i]*dt;b.rot[i]+=b.spin[i]*dt}
   const ground=floor(b.p[0],b.p[2])+radius;
   if(b.p[1]<ground){b.p[1]=ground;b.v[1]=Math.abs(b.v[1])*.18;b.v[0]*=.77;b.v[2]*=.77;b.spin=b.spin.map(x=>x*.75);
    if(dist(...b.v)<.42){b.quiet+=dt;if(b.quiet>.25){b.sleep=true;b.v=[0,0,0]}}}
   for(const w of rects){if(b.p[1]-radius>w.top||Math.abs(b.p[0]-w.x)>w.hx+radius||Math.abs(b.p[2]-w.z)>w.hz+radius)continue;
    if(Math.abs(prev[0]-w.x)<=w.hx+radius&&Math.abs(prev[2]-w.z)<=w.hz+radius)continue;
    b.p=prev;b.v[0]*=-.27;b.v[2]*=-.27;break;}
   if(dist(...b.v)>3&&now>(b.hitAfter||0))for(const q of players){if(q.variant!==0||q.deadUntil||!q.ready||!q.pos)continue;if(dist(b.p[0]-q.pos[0],b.p[1]-q.pos[1]+.75,b.p[2]-q.pos[2])<radius+.38){onHit(q,Math.min(20,dist(...b.v)*1.8),now);b.hitAfter=now+650;b.v=b.v.map(v=>v*.45);break}}
   if(Math.abs(b.p[0])>72||Math.abs(b.p[2])>72){b.p[0]=clamp(b.p[0],-72,72);b.p[2]=clamp(b.p[2],-72,72);b.v=[0,0,0];b.sleep=true}
  }
  // Nearby fragments collide, without quadratic work for sleeping objects.
  for(let i=0;i<bodies.length;i++){const a=bodies[i];if(a.sleep)continue;
   for(let j=0;j<bodies.length;j++){const b=bodies[j];if(a===b||(!b.sleep&&j<i))continue;const dx=a.p[0]-b.p[0],dy=a.p[1]-b.p[1],dz=a.p[2]-b.p[2],r=(Math.min(...a.size)+Math.min(...b.size))*.45;if(Math.abs(dx)>r||Math.abs(dz)>r||Math.abs(dy)>r)continue;const l=dist(dx,dy,dz);if(l<.001||l>=r)continue;const n=[dx/l,dy/l,dz/l],v=n.reduce((s,x,k)=>s+x*(a.v[k]-b.v[k]),0);if(v<-.25){b.sleep=false;b.quiet=0;for(let k=0;k<3;k++){a.v[k]-=n[k]*v*.6;b.v[k]+=n[k]*v*.6;a.p[k]+=n[k]*(r-l)*.5}}}
  }
 }
 return {bodies,spawn,impulse,step,clear:()=>{bodies.length=0},snapshot:(repair,pos)=>bodies.filter(b=>!pos||Math.hypot(b.p[0]-pos[0],b.p[2]-pos[2])<46).map(b=>[b.id,...b.p,...b.rot,...b.size,b.kind,...(repair?b.home:[])].map(v=>Math.round(v*1000)/1000))};
};
