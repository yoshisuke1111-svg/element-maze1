/* POKER FIVE SOLO rules engine. Self-contained, browser and Node compatible.
 * Joker rules: 0-4 wild cards; five of a kind beats a royal straight flush.
 * CPU exchange sampling sees only the CPU's own hand and an abstract full deck. */
(function(root,factory){
  const api=factory();
  if(typeof module==='object'&&module.exports)module.exports=api;
  else root.PokerSoloRules=api;
})(typeof globalThis!=='undefined'?globalThis:this,function(){
'use strict';
const SUITS=['S','H','D','C'];
const NAMES=['ハイカード','ワンペア','ツーペア','スリーカード','ストレート','フラッシュ','フルハウス','フォーカード','ストレートフラッシュ','ロイヤルストレートフラッシュ','ファイブカード'];
function deck(jokers=0){
  if(!Number.isInteger(jokers)||jokers<0||jokers>4)throw Error('ジョーカー枚数は0〜4です');
  const cards=[];
  for(const suit of SUITS)for(let rank=2;rank<=14;rank++)cards.push({id:suit+rank,s:suit,r:rank});
  for(let i=1;i<=jokers;i++)cards.push({id:'J'+i,s:'J',r:0,j:true});
  return cards;
}
function shuffle(cards,random=Math.random){
  for(let i=cards.length-1;i>0;i--){
    const k=Math.min(i,Math.floor(random()*(i+1)));[cards[i],cards[k]]=[cards[k],cards[i]];
  }
  return cards;
}
function compare(a,b){
  for(let i=0;i<Math.max(a.length,b.length);i++){
    if((a[i]||0)!==(b[i]||0))return a[i]>b[i]?1:-1;
  }
  return 0;
}
function naturalScore(cards){
  const counts=new Map();for(const c of cards)counts.set(c.r,(counts.get(c.r)||0)+1);
  const groups=[...counts].map(([rank,n])=>({rank,n})).sort((a,b)=>b.n-a.n||b.rank-a.rank);
  const ranks=cards.map(c=>c.r).sort((a,b)=>b-a);
  const distinct=[...counts.keys()].sort((a,b)=>a-b);
  const flush=cards.every(c=>c.s===cards[0].s)&&distinct.length===5;
  let straight=0;
  if(distinct.length===5){
    if(distinct[4]-distinct[0]===4)straight=distinct[4];
    else if(distinct.join(',')==='2,3,4,5,14')straight=5;
  }
  if(groups[0].n===5)return [10,groups[0].rank];
  if(flush&&straight===14)return [9,14];
  if(flush&&straight)return [8,straight];
  if(groups[0].n===4)return [7,groups[0].rank,groups[1].rank];
  if(groups[0].n===3&&groups[1].n===2)return [6,groups[0].rank,groups[1].rank];
  if(flush)return [5,...ranks];
  if(straight)return [4,straight];
  if(groups[0].n===3)return [3,groups[0].rank,...groups.slice(1).map(x=>x.rank).sort((a,b)=>b-a)];
  if(groups[0].n===2&&groups[1].n===2)return [2,...groups.slice(0,2).map(x=>x.rank).sort((a,b)=>b-a),groups[2].rank];
  if(groups[0].n===2)return [1,groups[0].rank,...groups.slice(1).map(x=>x.rank).sort((a,b)=>b-a)];
  return [0,...ranks];
}
function evaluate5(cards){
  if(!Array.isArray(cards)||cards.length!==5)throw Error('5枚の手札が必要です');
  const wild=cards.filter(c=>c.j).length;
  if(!wild){const score=naturalScore(cards);return {score,name:NAMES[score[0]]};}
  const natural=cards.filter(c=>!c.j);
  const sameSuit=natural.every(c=>c.s===natural[0]?.s);
  const suit=sameSuit?(natural[0]?.s||'S'):'X';
  const assigned=[];let best=null;
  function search(start,left){
    if(left===0){
      const score=naturalScore([...natural,...assigned]);
      if(!best||compare(score,best)>0)best=score;
      return;
    }
    for(let r=start;r<=14;r++){
      assigned.push({r,s:suit});search(r,left-1);assigned.pop();
    }
  }
  search(2,wild);
  return {score:best,name:NAMES[best[0]]};
}
function chooseBotDiscards(hand,maxDraw=5,skill=65,jokersInDeck=0,random=Math.random){
  if(hand.length!==5)return [];
  const level=Math.min(100,Math.max(1,Number(skill)||65));
  const current=evaluate5(hand);
  if(current.score[0]>=4)return [];
  const wild=hand.filter(c=>c.j).length;
  const known=new Set(hand.map(c=>c.id));
  const unseen=deck(jokersInDeck).filter(c=>!known.has(c.id));
  // One-sample planning for extremely joker-heavy hands keeps mobile devices responsive.
  const sampleCount=wild>=3?2:wild===2?8:level>=85?54:level>=55?30:12;
  const utility=[0,6,15,27,44,57,77,105,153,176,240];
  function value(cards){
    const r=evaluate5(cards).score;
    return utility[r[0]]+(r[1]||0)*.07+(r[2]||0)*.012;
  }
  let winner=[],best=-Infinity;
  for(let mask=0;mask<32;mask++){
    const keep=[],discard=[];
    for(let i=0;i<5;i++)((mask>>i)&1?discard:keep).push(i);
    if(discard.length>maxDraw||discard.some(i=>hand[i].j))continue;
    let average=0;
    if(!discard.length)average=value(hand);
    else{
      for(let trial=0;trial<sampleCount;trial++){
        const cards=unseen.slice();
        // Drawing from a hypothetical unseen deck, not the actual server / round pile.
        for(let i=0;i<discard.length;i++){
          const j=i+Math.floor(random()*(cards.length-i));
          [cards[i],cards[j]]=[cards[j],cards[i]];
        }
        const imagined=keep.map(i=>hand[i]).concat(cards.slice(0,discard.length));
        average+=value(imagined);
      }
      average=average/sampleCount-discard.length*.04;
    }
    if(average>best){best=average;winner=discard;}
  }
  if(level<35 && random()>.62){
    // Easy CPUs occasionally break a weak made hand, never intentionally break straights+.
    const candidates=[[],winner,hand.map((_,i)=>i).filter(i=>!hand[i].j)].filter(x=>x.length<=maxDraw);
    return candidates[Math.floor(random()*candidates.length)].slice();
  }
  return winner;
}
return {deck,shuffle,compare,evaluate5,NAMES,chooseBotDiscards};
});