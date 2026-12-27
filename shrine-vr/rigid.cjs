'use strict';
// SI units. Spherical contact proxies, local broad phase and material impulses.
module.exports=function rigid(floor,rects,onHit=()=>{}){
 const bodies=[],walls=new Map(),cells=new Map(),MAX=360;
 const materials=[ // density, restitution, friction
  [620,.28,.52],[2250,.13,.71],[1450,.055,.91]
 ];
 const key=(x,z)=>x*4096+z,cell=x=>Math.floor(x/2);
 let serial=0,dirty=true;
 function put(map,k,b){const a=map.get(k);if(a)a.push(b);else map.set(k,[b])}
 function refresh(){
  walls.clear();
  for(const w of rects)for(let x=cell(w.x-w.hx-.65);x<=cell(w.x+w.hx+.65);x++)
   for(let z=cell(w.z-w.hz-.65);z<=cell(w.z+w.hz+.65);z++)put(walls,key(x,z),w);
  dirty=false;
 }
 function spawn(p,size,kind,dir=[0,0,0],energy=1){
  if(bodies.length>=MAX)return;
  const id=++serial,n=Math.sin(id*19.73+size[0]*31+energy*3);
  const [density,e,mu]=materials[kind],volume=size[0]*size[1]*size[2]*.64;
  const b={id,p:p.slice(),home:p.slice(),size,kind,v:[dir[0]*energy+n,1.2+Math.abs(n)*energy,dir[2]*energy-n],rot:[0,0,0],spin:[n*3,Math.cos(id)*3,Math.sin(id)*3],sleep:false,quiet:0,
   inv:1/Math.max(.1,density*volume),r:Math.min(.6,Math.max(.055,Math.cbrt(volume)*.55)),e,mu};
  bodies.push(b);return b;
 }
 function wake(b){b.sleep=false;b.quiet=0}
 function impulse(p,r,strength,dt=1,pull=false){
  for(const b of bodies){const d=b.p.map((x,i)=>x-p[i]),l=Math.hypot(...d);if(l>=r||l<.04)continue;
   wake(b);const dv=(1-l/r)*strength*dt*(pull?-1:1)*Math.min(1.6,Math.cbrt(8*b.inv));
   for(let i=0;i<3;i++)b.v[i]+=d[i]/l*dv;
  }
 }
 function contact(a,b,x,y,z,overlap){
  const v=a.v,w=b?b.v:zero;
  const dx=v[0]-w[0],dy=v[1]-w[1],dz=v[2]-w[2],speed=dx*x+dy*y+dz*z;
  if(b&&b.sleep&&speed<-.55)wake(b);
  const invB=b&&!b.sleep?b.inv:0,fa=a.inv/(a.inv+invB),fb=1-fa;
  const push=Math.max(0,overlap-.0002);
  a.p[0]+=x*push*fa;a.p[1]+=y*push*fa;a.p[2]+=z*push*fa;
  if(invB){b.p[0]-=x*push*fb;b.p[1]-=y*push*fb;b.p[2]-=z*push*fb}
  if(y>.55)a.support=true;if(b&&y<-.55)b.support=true;
  if(speed>=0)return;
  const j=-speed*(1+(speed<-.65?Math.min(a.e,b?b.e:1):0));
  const tx=dx-x*speed,ty=dy-y*speed,tz=dz-z*speed;
  const f=Math.min(1,j*(b?Math.sqrt(a.mu*b.mu):a.mu)/Math.max(.00001,Math.sqrt(tx*tx+ty*ty+tz*tz)));
  const ix=j*x-tx*f,iy=j*y-ty*f,iz=j*z-tz*f;
  v[0]+=ix*fa;v[1]+=iy*fa;v[2]+=iz*fa;
  if(invB){w[0]-=ix*fb;w[1]-=iy*fb;w[2]-=iz*fb}
  const roll=f*.5/a.r;
  a.spin[0]+=(y*tz-z*ty)*roll;a.spin[1]+=(z*tx-x*tz)*roll;a.spin[2]+=(x*ty-y*tx)*roll;
 }
 const zero=[0,0,0];
 function step(dt,now,players){
  if(dirty)refresh();
  cells.clear();const people=Array.from(players);
  for(const b of bodies){
   const p=b.p,v=b.v,r=b.r;
   b.support=false;
   if(!b.sleep){
    v[1]-=9.81*dt;
    for(let i=0;i<3;i++){p[i]+=v[i]*dt;b.rot[i]+=b.spin[i]*dt}
    const h=floor(p[0],p[2]);
    if(p[1]<h+r){
     let x=0,z=0;
     if(h<0){x=(floor(p[0]-.06,p[2])-floor(p[0]+.06,p[2]))/.12;z=(floor(p[0],p[2]-.06)-floor(p[0],p[2]+.06))/.12}
     const l=Math.sqrt(1+x*x+z*z);
     contact(b,null,x/l,1/l,z/l,h+r-p[1]);
    }
    for(const w of walls.get(key(cell(p[0]),cell(p[2])))||empty){
     const dx=p[0]-w.x,dz=p[2]-w.z,ox=w.hx+r-Math.abs(dx),oz=w.hz+r-Math.abs(dz),oy=w.top+r-p[1];
     if(ox<=0||oz<=0||oy<=0)continue;
     if(oy<ox&&oy<oz)contact(b,null,0,1,0,oy);
     else if(ox<oz)contact(b,null,Math.sign(dx)||1,0,0,ox);
     else contact(b,null,0,0,Math.sign(dz)||1,oz);
    }
    const speed2=v[0]**2+v[1]**2+v[2]**2;
    if(speed2>9&&now>(b.hitAfter||0))for(const q of people){
     if(q.variant!==0||q.deadUntil||!q.ready||!q.pos)continue;
     if(Math.hypot(p[0]-q.pos[0],Math.max(0,Math.abs(p[1]-q.pos[1]+.72)-.53),p[2]-q.pos[2])<r+.24){
      onHit(q,Math.min(20,Math.sqrt(speed2/b.inv)*.55),now);b.hitAfter=now+650;for(let i=0;i<3;i++)v[i]*=.45;break
     }
    }
    for(const i of [0,2])if(Math.abs(p[i])>72){p[i]=Math.sign(p[i])*72;v[i]*=-b.e}
   }
   put(cells,key(cell(p[0]),cell(p[2])),b);
  }
  for(const a of bodies){
   if(a.sleep)continue;
   const cx=cell(a.p[0]),cz=cell(a.p[2]);
   for(let i=cx-1;i<=cx+1;i++)for(let j=cz-1;j<=cz+1;j++)for(const b of cells.get(key(i,j))||empty){
    if(!b.sleep&&b.id<=a.id)continue;
    const x=a.p[0]-b.p[0],y=a.p[1]-b.p[1],z=a.p[2]-b.p[2],r=a.r+b.r,l2=x*x+y*y+z*z;
    if(l2>=r*r)continue;
    const l=Math.sqrt(l2);
    if(l<1e-6)contact(a,b,1,0,0,r);else contact(a,b,x/l,y/l,z/l,r-l);
   }
  }
  for(const b of bodies)if(!b.sleep){
   if(b.support){
    const damp=Math.exp(-dt*7);for(let i=0;i<3;i++)b.spin[i]*=damp;
    if(b.v[0]**2+b.v[1]**2+b.v[2]**2<.018){b.quiet+=dt;if(b.quiet>.32){b.sleep=true;b.v.fill(0);b.spin.fill(0)}continue}
   }b.quiet=0;
  }
 }
 const empty=[];
 function invalidate(){dirty=true;for(const b of bodies)if(b.sleep)wake(b)}
 function snapshot(repair,pos){return bodies.filter(b=>!pos||(b.p[0]-pos[0])**2+(b.p[2]-pos[2])**2<46**2).map(b=>[b.id,...b.p,...b.rot,...b.size,b.kind,...(repair?b.home:[])].map(v=>Math.round(v*1000)/1000))}
 return {bodies,spawn,impulse,step,invalidate,clear:()=>{bodies.length=0;dirty=true},snapshot};
};
