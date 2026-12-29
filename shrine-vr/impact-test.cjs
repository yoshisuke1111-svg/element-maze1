const assert=require('node:assert/strict'),impact=require('./impact.cjs');
const wall={x:0,z:-3,hx:12,hz:.19,top:4},tree={x:0,z:-7,hx:.3066,hz:.3066,top:3.886};
const p={id:'one',accountId:'a',variant:0,ready:true,pos:[0,1.65,0],yaw:0,pitch:0,seen:1000};
const rects=[wall,tree],online=new Map([[1,p]]),g=impact(rects,online,()=>0);
let seq=0;
function cast(t,k){p.seen=t;return g.sync(p,k?{cast:{n:++seq,k}}:{},t)}
assert.equal(cast(1000,'p').shots.length,0);
g.grants.add('a');cast(1100,'p');const f=cast(1600);
assert.equal(f.damage.length,2);assert.equal(f.damage[1].stump,0);assert.equal(f.damage[0].parts.length,2);
g.repair();assert.deepEqual(rects,[wall,tree]);
rects.splice(0);cast(3200,'b');cast(4000,'r');assert.deepEqual(cast(4650).shots.map(a=>a.k),['p']);
g.repair();
const q={...p,id:'two',accountId:'b',pos:[0,1.65,-1.6],blastTotal:[0,0,0],seen:5100};
online.set(2,q);cast(5100,'r');assert.equal(cast(5400).damage.length,2);assert(q.blastTotal[2]<-8);
g.repair();q.pos[2]=-2;const old=q.blastTotal[2];cast(6200,'b');cast(6400);assert(q.blastTotal[2]<old);
console.log('PASS: grant, purple wall penetration, uprooting, repair, fusion, knockback and pull');
{
 const poles=[7.8,10.8].map(x=>({x,z:-5.4,hx:.16,hz:.16,top:2.3}));
 const room=impact(poles,new Map([[1,p]]),()=>0);room.grants.add('a');
 function sim(t,k){p.seen=t;return room.sync(p,k?{cast:{n:++seq,k}}:{},t)}
 p.pos=[7.8,1.65,0];sim(8000,'r');const after=sim(8500);
 assert(after.falls.some(a=>a.i===5));assert(after.waves.length);room.repair();
 assert.equal(poles.length,2);assert.equal(room.falls.length,0);
 p.pos=[0,1.65,20];p.pitch=-1.36;sim(10400,'p');const shot=sim(10800);
 assert(shot.digs.length);assert(shot.digs.every(d=>d[3]<=4));
 const sync=room.sync(p,{landBase:shot.landBase,landN:shot.digs.length},10800);
 assert.equal(sync.digs.length,0);assert(room.depth(0,19.55)>3.8);
 room.repair();assert.equal(room.depth(0,19.55),0);
 console.log('PASS: roof collapse, blast wave, depth cap, terrain delta and restoration');
}
{
 const posts=Array.from({length:70},(_,i)=>({x:0,z:-i*.6-2,hx:.13,hz:.13,top:2.2}));
 const room=impact(posts,new Map([[1,p]]),()=>0);room.grants.add('a');
 p.pos=[0,1.65,0];p.pitch=0;p.seen=13000;
 room.sync(p,{cast:{n:++seq,k:'p'}},13000);
 const first=room.sync(p,{},14000);
 const rest=room.sync(p,{damageBase:first.damageBase,damageN:first.damage.length},14900);
 assert.equal(first.damage.length+rest.damage.length,70);
 assert.equal(rest.start,first.damage.length);
 room.repair();assert.equal(posts.length,70);
 console.log('PASS: 70 supports, incremental sync, restore');
}
{
 const root={x:1,z:-10,hx:.3066,hz:.3066,top:3.886};
 const player={...p,pos:[0,1.65,0],seen:20000,pitch:0};
 const rects=[root],g=impact(rects,new Map([[1,player]]),()=>0);g.grants.add('a');
 const at=g.sync(player,{cast:{k:'b',n:++seq}},20000).shots[0].p;
 assert.equal(at[2],-10);
 for(let i=1;i<16;i++)g.sync(player,{},20000+i*180);
 assert.equal(g.floor(0,-10),-4);
 const logs=rects.filter(b=>b.log);assert(logs.length>3);
 for(const b of logs)assert(Math.abs(b.top-g.floor(b.x,b.z)-b.height)<.0001);
 g.repair();assert.equal(g.floor(0,-10),0);assert.deepEqual(rects,[root]);
 console.log('PASS: 10m blue, excavation, log contact, restoration');
}
