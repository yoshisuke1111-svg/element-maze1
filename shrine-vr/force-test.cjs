const assert=require('node:assert/strict'),impact=require('./impact.cjs');
function sim(zs,kind='r',offset=0){
 const p={id:'a',accountId:'a',ready:true,pos:[0,1.65,45],variant:0,yaw:0,pitch:0,seen:1000,blastTotal:[0,0,0]};
 const q={...p,id:'b',pos:[offset,1.65,42],blastTotal:[0,0,0]};
 const rects=zs.map(z=>({x:0,z,hx:6,hz:.15,top:3}));
 const g=impact(rects,new Map([[1,p],[2,q]]),()=>0);g.grants.add('a');
 g.sync(p,{cast:{n:1,k:kind}},1000);
 let high=0,peak=0,damaged=0;
 for(let t=1050;t<7500;t+=50){q.seen=p.seen=t;
  const out=g.sync(q,{},t);high=Math.max(high,q.pos[1]);peak=Math.max(peak,Math.abs(out.flight?.v[2]||0));damaged=out.damage.length;
 }
 return {distance:42-q.pos[2],high,peak,damaged,impulse:q.blastTotal};
}
const open=sim([]),walls=sim([28,17,5]);
console.log({open,walls});
assert(open.distance>50&&open.high<1.7&&open.peak>40);
assert(walls.damaged>=2&&walls.distance<open.distance);
assert(sim([],'p',7).peak>0);
assert(sim([],'b',12).impulse[0]!==0);
