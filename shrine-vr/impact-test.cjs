const assert=require('node:assert/strict'),impact=require('./impact.cjs');
const wall={x:0,z:-3,hx:4,hz:.19,top:4},tree={x:0,z:-7,hx:.3066,hz:.3066,top:3.886};
const p={id:'one',accountId:'a',variant:0,ready:true,pos:[0,1.65,0],yaw:0,pitch:0,seen:1000};
const rects=[wall,tree],online=new Map([[1,p]]),g=impact(rects,online,()=>0);
let seq=0;
function cast(t,k){p.seen=t;return g.sync(p,k?{cast:{n:++seq,k}}:{},t)}
assert.equal(cast(1000,'p').shots.length,0);
g.grants.add('a');cast(1100,'p');const f=cast(1600);
assert.equal(f.damage.length,2);assert.equal(f.damage[1].stump,0);assert.equal(f.damage[0].parts.length,2);
g.repair();assert.deepEqual(rects,[wall,tree]);
rects.splice(0);cast(3200,'b');cast(4000,'r');assert.deepEqual(cast(4300).shots.map(a=>a.k),['p']);
g.repair();rects.push(wall);
const q={...p,id:'two',accountId:'b',pos:[0,1.65,-1.6],blastTotal:[0,0,0],seen:5100};
online.set(2,q);cast(5100,'r');assert.equal(cast(5400).damage.length,1);assert(q.blastTotal[2]<-8);
g.repair();q.pos[2]=-2;const old=q.blastTotal[2];cast(6200,'b');cast(6400);assert(q.blastTotal[2]<old);
console.log('PASS: grant, purple wall penetration, uprooting, repair, fusion, knockback and pull');
