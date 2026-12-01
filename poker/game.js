/* POKER FIVE SOLO — single-page, no server, no account, no real-money betting.
 * Five-card draw: ante, first betting, exchange, final betting, showdown.
 * CPU sees its own cards and public chip/betting information only. */
(()=>{
'use strict';
const R=window.PokerSoloRules;
const root=document.getElementById('app');
if(!root||!R){if(root)root.textContent='ゲームの読み込みに失敗しました。更新して再試行してください。';return;}
const KEY='poker-five-solo-v1',SETTINGS='poker-five-solo-options-v1';
const $=s=>document.querySelector(s);
const escape=s=>String(s??'').replace(/[&<>"']/g,x=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[x]));
const yen=n=>Math.round(n||0).toLocaleString('ja-JP');
const clamp=(n,min,max)=>Math.max(min,Math.min(max,n));
const rankName=r=>r===14?'A':r===13?'K':r===12?'Q':r===11?'J':r===10?'10':String(r);
const suitName=s=>({S:'♠',H:'♥',D:'♦',C:'♣'}[s]||'★');
const defaults={name:'あなた',cpuCount:3,jokers:1,starting:1500,ante:20,betStep:50,maxDraw:5,skill:65,speed:'normal',motion:true};
let prefs={...defaults},state=null,selected=new Set(),cpuTimer=null,animationRound=-1;
function load(){
 try{
  const p=JSON.parse(localStorage.getItem(SETTINGS)||'null');
  if(p&&typeof p==='object')prefs={...defaults,...p};
 }catch(_){}
 try{
  const s=JSON.parse(localStorage.getItem(KEY)||'null');
  if(s && s.v===1 && Array.isArray(s.players) && s.players.length>=2 && s.players.length<=6 &&
     ['bet1','draw','bet2','showdown','gameover'].includes(s.phase)){
    state=s;
  }
 }catch(_){}
}
function save(){
 try{
  localStorage.setItem(SETTINGS,JSON.stringify(prefs));
  if(state)localStorage.setItem(KEY,JSON.stringify(state));
  else localStorage.removeItem(KEY);
 }catch(_){}
}
function log(message){
 state.log.push(message);
 if(state.log.length>80)state.log=state.log.slice(-80);
 state.message=message;
}
function chipsInPot(){return state.players.reduce((n,p)=>n+p.committed,0);}
function inHand(p){return p.hand.length===5&&!p.folded;}
function livePlayers(){return state.players.filter(inHand);}
function bettor(p){return inHand(p)&&!p.allIn&&p.stack>0;}
function advanceIndex(after,allowed){
 const set=new Set(allowed);
 for(let k=1;k<=state.players.length;k++){
  const i=(after+k)%state.players.length;
  if(set.has(i))return i;
 }
 return null;
}
function takeChips(p,amount){
 const n=Math.min(p.stack,Math.max(0,Math.floor(amount)));
 p.stack-=n;p.committed+=n;p.streetBet+=n;
 if(p.stack===0)p.allIn=true;
 return n;
}
function phaseName(phase){
 return {bet1:'第1ベット',draw:'カード交換',bet2:'最終ベット',showdown:'結果発表',gameover:'ゲーム終了'}[phase]||'準備中';
}
function reset(){
 clearTimeout(cpuTimer);cpuTimer=null;state=null;selected.clear();animationRound=-1;save();render();
}
function newGame(){
 const cfg={...prefs,
  name:String(prefs.name||'あなた').trim().slice(0,16)||'あなた',
  cpuCount:clamp(Number(prefs.cpuCount)||3,1,5),
  jokers:clamp(Number(prefs.jokers)||0,0,4),
  starting:clamp(Number(prefs.starting)||1500,100,10000),
  ante:clamp(Number(prefs.ante)||20,1,500),
  betStep:clamp(Number(prefs.betStep)||50,5,1000),
  maxDraw:clamp(Number(prefs.maxDraw ?? 5),0,5),
  skill:clamp(Number(prefs.skill)||65,1,100),
  speed:['fast','normal'].includes(prefs.speed)?prefs.speed:'normal'
 };
 state={
  v:1,config:cfg,round:0,dealer:-1,players:Array.from({length:cfg.cpuCount+1},(_,i)=>({
   id:i,name:i===0?cfg.name:'CPU '+i,isCPU:i!==0,stack:cfg.starting,
   committed:0,streetBet:0,hand:[],folded:false,allIn:false,drawn:false,
   last:'待機',lastPrize:0
  })),deck:[],discards:[],phase:'showdown',turn:null,toAct:[],
  currentBet:0,streetRaises:0,drawQueue:[],log:[],message:'',result:null,seq:0,
  humanFolded:false
 };
 startHand(true);
}
function startHand(first=false){
 if(!state)return;
 const living=state.players.filter(p=>p.stack>0);
 if(living.length<2){
  state.phase='gameover';state.turn=null;
  log('ゲーム終了。残りチップのあるプレイヤーは '+(living[0]?.name||'なし')+' です。');
  save();render();return;
 }
 state.round++;
 state.dealer=advanceIndex(state.dealer,living.map(p=>p.id));
 state.deck=R.shuffle(R.deck(state.config.jokers));
 state.discards=[];state.result=null;state.toAct=[];state.drawQueue=[];
 state.phase='bet1';state.currentBet=0;state.streetRaises=0;selected.clear();
 for(const p of state.players){
  Object.assign(p,{committed:0,streetBet:0,hand:[],folded:false,allIn:false,drawn:false,last:'待機',lastPrize:0});
  if(p.stack>0){
   for(let j=0;j<5;j++)p.hand.push(state.deck.pop());
   takeChips(p,state.config.ante);
   p.last='アンティ '+yen(p.committed);
  }
 }
 state.seq++;
 log('第'+state.round+'ハンド：アンティ '+yen(state.config.ante)+' チップ。');
 startBetting('bet1');
}
function startBetting(phase){
 state.phase=phase;state.currentBet=0;state.streetRaises=0;
 for(const p of state.players)p.streetBet=0;
 state.toAct=state.players.filter(bettor).map(p=>p.id);
 state.turn=advanceIndex(state.dealer,state.toAct);
 state.seq++;
 if(state.toAct.length===0){finishStreet();return;}
 log(phase==='bet1'?'第1ベットを開始。':'最終ベットを開始。');
 save();render();
}
function finishStreet(){
 if(livePlayers().length<=1){showdown();return;}
 if(state.phase==='bet1'){startDraw();return;}
 if(state.phase==='bet2'){showdown();return;}
}
function actBet(id,action){
 if(!state||!['bet1','bet2'].includes(state.phase)||state.turn!==id||!state.toAct.includes(id))return false;
 const p=state.players[id];
 if(!bettor(p))return false;
 const call=Math.max(0,state.currentBet-p.streetBet);
 if(action==='fold'){
  p.folded=true;p.last='フォールド';log(p.name+'：フォールド');
 }else if(action==='call'){
  const paid=takeChips(p,call);
  p.last=call===0?'チェック':paid<call?'オールイン '+yen(paid):'コール '+yen(paid);
  log(p.name+'：'+p.last);
 }else if(action==='raise'){
  if(state.streetRaises>=3||p.stack<call+state.config.betStep)return false;
  const previous=state.currentBet;
  const paid=takeChips(p,call+state.config.betStep);
  state.currentBet=p.streetBet;state.streetRaises++;
  p.last=previous===0?'ベット '+yen(paid):'レイズ '+yen(paid);
  log(p.name+'：'+p.last);
  state.toAct=state.players.filter(q=>q.id!==id&&bettor(q)).map(q=>q.id);
 }else return false;
 state.toAct=state.toAct.filter(i=>i!==id&&bettor(state.players[i]));
 state.seq++;
 if(livePlayers().length<=1){showdown();return true;}
 if(state.toAct.length===0){finishStreet();return true;}
 state.turn=advanceIndex(id,state.toAct);
 save();render();return true;
}
function startDraw(){
 state.phase='draw';state.turn=null;selected.clear();
 state.drawQueue=state.players.filter(inHand).map(p=>p.id);
 const order=[];
 let idx=state.dealer;
 for(let i=0;i<state.players.length;i++){
  idx=(idx+1)%state.players.length;
  if(state.drawQueue.includes(idx))order.push(idx);
 }
 state.drawQueue=order;
 state.seq++;
 log('カード交換へ。0〜'+state.config.maxDraw+'枚を選んで交換。');
 advanceDraw();
}
function advanceDraw(){
 state.drawQueue=state.drawQueue.filter(i=>!state.players[i].drawn&&inHand(state.players[i]));
 if(!state.drawQueue.length){startBetting('bet2');return;}
 state.turn=state.drawQueue[0];state.seq++;
 save();render();
}
function takeFromDeck(){
 if(!state.deck.length){
  if(!state.discards.length)throw Error('カードが足りません。');
  state.deck=R.shuffle(state.discards.splice(0));
 }
 return state.deck.pop();
}
function exchange(id,indexes){
 if(!state||state.phase!=='draw'||state.turn!==id)return false;
 const p=state.players[id],limit=state.config.maxDraw;
 const positions=[...new Set(indexes)].sort((a,b)=>a-b);
 if(positions.length>limit||positions.some(i=>!Number.isInteger(i)||i<0||i>4))return false;
 const discarded=positions.map(i=>p.hand[i]);
 const next=p.hand.slice();
 for(const i of positions)next[i]=takeFromDeck();
 state.discards.push(...discarded);
 p.hand=next;p.drawn=true;p.last=positions.length+'枚交換';
 log(p.name+'：'+p.last);
 state.seq++;selected.clear();
 advanceDraw();return true;
}
function cpuBetChoice(p){
 // Fair AI: reads only its own hand and public state; never any opponent hand.
 const tier=R.evaluate5(p.hand).score[0],value=R.evaluate5(p.hand).score[1]||0;
 const call=Math.max(0,state.currentBet-p.streetBet),pot=chipsInPot();
 const skill=state.config.skill,quality=tier*0.17+(value-8)*.009;
 const isDrawn=state.phase==='bet2';
 const pressure=call/Math.max(1,p.stack+pot*.11);
 const cautious=.32+(skill/100)*.52;
 const risk=quality+(isDrawn?.04:0);
 if(call>0&&pressure>risk*.6+.21 && tier===0 &&Math.random()<cautious)return 'fold';
 if(call>0&&pressure>.75&&tier<=1&&Math.random()<cautious)return 'fold';
 const canRaise=state.streetRaises<3&&p.stack>=call+state.config.betStep;
 const raisingChance=Math.min(.82,Math.max(.03,
   .04+quality*(.65+skill/280)+(tier>=2?.19:0)+(tier>=5?.20:0)-
   (call>0?.13:0)+(100-skill)/1050));
 if(canRaise&&Math.random()<raisingChance)return 'raise';
 return 'call';
}
function cpuStep(){
 if(!state||state.turn===null)return;
 const p=state.players[state.turn];if(!p||!p.isCPU)return;
 if(['bet1','bet2'].includes(state.phase)){
  actBet(p.id,cpuBetChoice(p));
 }else if(state.phase==='draw'){
  const indices=R.chooseBotDiscards(p.hand,state.config.maxDraw,state.config.skill,state.config.jokers);
  exchange(p.id,indices);
 }
}
function scheduleCPU(){
 clearTimeout(cpuTimer);cpuTimer=null;
 if(!state||state.turn==null||!state.players[state.turn]?.isCPU)return;
 const seq=state.seq;
 const delay=state.config.speed==='fast'?120:470;
 cpuTimer=setTimeout(()=>{if(state&&state.seq===seq)try{cpuStep();}catch(e){console.error(e);log('CPUエラー：'+e.message);save();render();}},delay);
}
function showdown(){
 if(!state)return;
 state.phase='showdown';state.turn=null;state.toAct=[];state.drawQueue=[];
 const live=livePlayers();
 const rated=new Map(live.map(p=>[p.id,R.evaluate5(p.hand)]));
 const positive=[...new Set(state.players.map(p=>p.committed).filter(Boolean))].sort((a,b)=>a-b);
 const payouts=Object.fromEntries(state.players.map(p=>[p.id,0]));
 let last=0;const pots=[];
 for(const limit of positive){
  const contributors=state.players.filter(p=>p.committed>=limit);
  const amount=(limit-last)*contributors.length;last=limit;
  if(amount<=0)continue;
  const eligible=contributors.filter(p=>inHand(p));
  let winners=[];
  if(eligible.length){
   const highest=eligible.reduce((best,p)=>{
     const score=rated.get(p.id).score;
     return !best||R.compare(score,best)>0?score:best;
   },null);
   winners=eligible.filter(p=>R.compare(rated.get(p.id).score,highest)===0);
  }else{
   // A forfeited side tier cannot award folded players; return unmatched chips.
   winners=contributors;
  }
  winners.sort((a,b)=>((a.id-state.dealer+state.players.length)%state.players.length)-
                        ((b.id-state.dealer+state.players.length)%state.players.length));
  const base=Math.floor(amount/winners.length),remainder=amount%winners.length;
  winners.forEach((p,i)=>payouts[p.id]+=base+(i<remainder?1:0));
  pots.push({amount,winners:winners.map(p=>p.id)});
 }
 for(const p of state.players){
  p.lastPrize=payouts[p.id]||0;
  p.stack+=p.lastPrize;
 }
 const winners=live.filter(p=>p.lastPrize>0);
 const bestName=winners.sort((a,b)=>b.lastPrize-a.lastPrize)[0]?.name||'勝者なし';
 state.result={payouts,pots,revealed:live.map(p=>({
  id:p.id,name:p.name,hand:p.hand,score:rated.get(p.id),prize:p.lastPrize
 }))};
 state.seq++;
 log(live.length===1?bestName+' が不戦勝！':bestName+' が勝利！');
 save();render();
}
function strengthOf(p){return state.config.skill;}
function cardFace(card,index,clickable){
 const red=['H','D'].includes(card.s),joker=!!card.j;
 const rank=joker?'J':rankName(card.r),suit=joker?'★':suitName(card.s);
 const active=selected.has(index);
 return '<button class="play-card '+(red?'red ':'')+(joker?'joker ':'')+(active?'selected':'')+
 '" type="button" data-act="card" data-index="'+index+'" aria-label="'+escape(joker?'ジョーカー':rank+' '+suit)+
 (active?' 選択中':'')+'" aria-pressed="'+active+'" style="--i:'+index+'" '+
 (!clickable?'disabled':'')+'><span class="corner">'+rank+'<small>'+suit+'</small></span>'+
 '<span class="center-suit">'+(joker?'✦':suit)+'</span>'+
 '<span class="corner bottom">'+rank+'<small>'+suit+'</small></span></button>';
}
function miniCard(card){
 const red=['H','D'].includes(card.s),joker=!!card.j;
 return '<span class="mini-card '+(red?'red ':'')+(joker?'joker':'')+'">'+
 (joker?'★':rankName(card.r)+suitName(card.s))+'</span>';
}
function setupView(){
 const v=prefs;
 return '<div class="page-intro"><div class="eyebrow">A PRIVATE TABLE · ONE PLAYER VS CPU</div>'+
 '<h1>今夜は、5枚で勝負。</h1><p>本物のカードを卓に出すような動きを、スマホでも。<br>登録・インストールなしで遊べる、ポーカー単体版。</p></div>'+
 '<section class="setup-card"><div class="card-title"><span>対局の設定</span><span class="header-pill">5枚ドロー</span></div>'+
 '<div class="form-grid">'+
 field('あなたの名前','<input id="name" maxlength="16" value="'+escape(v.name)+'" autocomplete="off">')+
 field('CPU人数','<select id="cpuCount">'+[1,2,3,4,5].map(n=>'<option value="'+n+'" '+(Number(v.cpuCount)===n?'selected':'')+'>'+n+'人</option>').join('')+'</select>')+
 field('ジョーカー','<select id="jokers">'+[0,1,2,3,4].map(n=>'<option value="'+n+'" '+(Number(v.jokers)===n?'selected':'')+'>'+n+'枚</option>').join('')+'</select>')+
 field('初期持ちチップ','<select id="starting">'+[500,1000,1500,3000,5000].map(n=>'<option value="'+n+'" '+(Number(v.starting)===n?'selected':'')+'>'+yen(n)+'</option>').join('')+'</select>')+
 field('アンティ','<select id="ante">'+[5,10,20,50,100].map(n=>'<option value="'+n+'" '+(Number(v.ante)===n?'selected':'')+'>'+n+'チップ</option>').join('')+'</select>')+
 field('ベット／レイズ単位','<select id="betStep">'+[10,25,50,100,200].map(n=>'<option value="'+n+'" '+(Number(v.betStep)===n?'selected':'')+'>'+n+'チップ</option>').join('')+'</select>')+
 field('最大交換枚数','<select id="maxDraw">'+[0,1,2,3,4,5].map(n=>'<option value="'+n+'" '+(Number(v.maxDraw)===n?'selected':'')+'>'+n+'枚</option>').join('')+'</select>')+
 field('CPUの強さ','<input id="skill" type="range" min="1" max="100" value="'+Number(v.skill||65)+'" step="1"><span id="skillText">レベル '+Number(v.skill||65)+'</span>')+
 field('CPUの速さ','<select id="speed"><option value="normal" '+(v.speed!=='fast'?'selected':'')+'>自然なテンポ</option><option value="fast" '+(v.speed==='fast'?'selected':'')+'>高速</option></select>')+
 field('演出','<select id="motion"><option value="on" '+(v.motion!==false?'selected':'')+'>カードの動き ON</option><option value="off" '+(v.motion===false?'selected':'')+'>カードの動き OFF</option></select>')+
 '</div><div class="setup-footer"><div class="subcopy">カード交換は1回・ベットは前後2回。CPUは他人の伏せ札を読まない。すべて架空のチップじゃ。</div>'+
 '<button class="primary" data-act="start">テーブルへ座る <span aria-hidden="true">›</span></button></div></section>'+
 '<p class="rules-note">※オンライン部屋ではなく、この端末の中でCPUと遊ぶ版。ゲーム途中の状態はブラウザに自動保存するぞ。</p>';
}
function field(label,body){return '<label class="field"><span>'+label+'</span>'+body+'</label>';}
function progressMarkup(){
 const order=['bet1','draw','bet2','showdown'];
 return '<div class="phase-track">'+order.map((p,i)=>{
  const here=order.indexOf(state.phase),current=i===here?' on':i<here?' done':'';
  return '<span class="phase-dot'+current+'">'+({bet1:'① ベット',draw:'② 交換',bet2:'③ 最終ベット',showdown:'④ 勝負'}[p])+'</span>';
 }).join('')+'</div>';
}
function opponentMarkup(p){
 const current=p.id===state.turn;
 const showCards=state.phase==='showdown'&&inHand(p);
 return '<div class="opponent '+(current?'current ':'')+(p.folded?'folded':'')+'">'+
 '<div class="opp-title">'+escape(p.name)+(p.id===state.dealer?'<span class="dealer">D</span>':'')+'</div>'+
 '<div class="opp-cards">'+(p.hand.length?showCards?
 p.hand.map(c=>miniCard(c)).join(''):p.hand.map((_,i)=>'<span class="card-back" style="--deg:'+(i-2)*4+'deg"></span>').join(''):'—')+'</div>'+
 '<div class="opp-meta">'+yen(p.stack)+' チップ · '+(!p.hand.length?'脱落':p.folded?'降りた':p.allIn?'ALL-IN':'参加中')+'</div>'+
 '<div class="opp-status">'+escape(p.last)+'</div></div>';
}
function controlsMarkup(){
 const p=state.players[0];
 if(state.phase==='showdown')return '<h3>ハンド終了</h3><div class="button-row">'+
 '<button class="primary" data-act="next">次のハンドへ</button>'+
 '<button class="secondary" data-act="setup">最初から設定</button></div>'+
 '<p class="hint">勝負のあとで全員の役と配当を確認できるぞ。</p>';
 if(state.phase==='gameover')return '<h3>対局終了</h3><div class="button-row"><button class="primary" data-act="setup">新しいゲーム</button></div>';
 if(state.turn!==0 || p.folded || p.hand.length!==5){
  return '<h3>'+phaseName(state.phase)+'</h3><p class="hint">'+
 (state.turn!=null?escape(state.players[state.turn].name)+' の行動中。':'次の展開へ移行中。')+
 '</p><div class="button-row"><button class="ghost" data-act="fast">CPUの操作を'+(state.config.speed==='fast'?'通常速度に':'早送りに')+'</button></div>';
 }
 if(state.phase==='draw'){
  return '<h3>交換するカードを選ぶ <span class="header-pill">'+selected.size+'/'+state.config.maxDraw+'枚</span></h3>'+
 '<div class="button-row"><button class="primary" data-act="exchange">'+
 (selected.size?'選んだ'+selected.size+'枚を交換':'交換せずに進む')+'</button>'+
 '<button class="secondary" data-act="clear">選択を解除</button></div>'+
 '<p class="hint">カードをタップして選択。選ばなければ交換せず進むことができる。交換したカードは手札に戻らない（山札がなくなったときは再シャッフル）。</p>';
 }
 const call=Math.max(0,state.currentBet-p.streetBet);
 const canRaise=state.streetRaises<3&&p.stack>=call+state.config.betStep;
 return '<h3>あなたのアクション <span class="header-pill">'+
 (call?'コール '+yen(Math.min(call,p.stack)):'チェック可能')+'</span></h3>'+
 '<div class="button-row">'+
 '<button class="secondary" data-act="call">'+(call?'コール '+yen(Math.min(call,p.stack))+' チップ':'チェック')+'</button>'+
 '<button class="primary" data-act="raise" '+(canRaise?'':'disabled')+'>'+
 (state.currentBet?'レイズ':'ベット')+' +'+yen(state.config.betStep)+'</button>'+
 '<button class="danger" data-act="fold">フォールド</button></div>'+
 '<p class="hint">レイズは1回につき'+yen(state.config.betStep)+'チップ（1ラウンド最大3回）。コール額が手持ちより多い場合はオールイン。余分なベットは分配時に返される。</p>';
}
function resultMarkup(){
 if(!state.result)return '';
 const z=state.result;
 return '<section class="showdown"><h2>ショーダウン</h2><p>'+
 (z.pots.length>1?'ポットを分けて配当を計算したぞ。':'手札の役と高いカードを比べて勝敗を決定。')+'</p>'+
 '<div class="showdown-list">'+z.revealed.map(p=>'<div class="showdown-player '+(p.prize>0?'winner':'')+'">'+
 '<strong>'+escape(p.name)+(p.prize?' · +'+yen(p.prize)+'チップ':'')+'</strong>'+
 '<div class="mini-cards">'+p.hand.map(miniCard).join('')+'</div>'+
 '<small>'+p.score.name+'</small></div>').join('')+'</div>'+
 '<p style="margin-top:13px">ポット配分：'+z.pots.map((pot,i)=>'第'+(i+1)+'ポット '+yen(pot.amount)).join(' ／ ')+'</p></section>';
}
function gameView(){
 const s=state,p=s.players[0],myTurn=s.turn===0;
 const selector=s.phase==='draw'&&myTurn&&inHand(p);
 const redraw=s.round!==animationRound;
 if(redraw)animationRound=s.round;
 const label=s.phase==='showdown'?'勝負がついたぞ':s.phase==='gameover'?'対局終了':
 myTurn?'あなたの手番':s.turn===null?'準備中':s.players[s.turn]?.name+' の手番';
 return '<div class="info-row"><span class="info-chip">第 <strong>'+s.round+'</strong> ハンド</span>'+
 '<span class="info-chip">ジョーカー <strong>'+s.config.jokers+'</strong>枚</span>'+
 '<span class="info-chip">CPU強度 <strong>'+s.config.skill+'</strong></span>'+
 '<span class="info-chip active">'+phaseName(s.phase)+'</span></div>'+
 '<div class="game-grid"><div class="game-main"><div class="turn-banner"><div><h2>'+escape(label)+'</h2>'+
 '<p>'+escape(s.message)+'</p></div><span class="round-label">♠ '+yen(chipsInPot())+' CHIP</span></div>'+
 '<div class="felt-table" aria-label="ポーカーテーブル"><div class="opponents">'+s.players.filter(p=>p.id!==0).map(opponentMarkup).join('')+'</div>'+
 '<div class="center-bet"><small>TABLE POT</small><div class="pot-number">'+yen(chipsInPot())+' <span>CHIPS</span></div>'+
 '<div class="pot-chips"><span class="chip red">25</span><span class="chip blue">100</span><span class="chip">500</span></div>'+
 '<div class="table-action">'+escape(s.message)+'</div><div class="table-faded">POKER FIVE · PRIVATE TABLE</div></div></div>'+
 '<section class="my-area"><div class="my-head"><strong>'+escape(p.name)+' の手札 '+(s.dealer===0?' ◉ 親':'')+'</strong>'+
 '<span>所持 '+yen(p.stack)+' ／ 賭け済 '+yen(p.committed)+'</span></div>'+
 '<div class="hand '+(redraw&&s.config.motion?'dealing':'')+'">'+p.hand.map((card,i)=>cardFace(card,i,selector)).join('')+'</div>'+
 '<p class="hand-hint">'+(p.folded?'このハンドはフォールドしました。':
 selector?'交換したいカードをタップすると、少し浮き上がって選択されます。':
 s.phase==='showdown'?'結果と配当は下の一覧で確認できます。':
 '手札は自分だけに見えています。CPUの伏せ札は結果まで非公開。')+'</p></section>'+
 '<section class="action-panel">'+controlsMarkup()+'</section>'+resultMarkup()+'</div>'+
 '<aside class="side-column"><section class="side-panel"><h3>テーブルの状況</h3>'+
 stat('ポット',yen(chipsInPot()))+stat('現在のベット',yen(s.currentBet))+stat('参加人数',livePlayers().length+'人')+
 stat('アンティ',yen(s.config.ante))+stat('ディーラー',escape(s.players[s.dealer]?.name))+
 '<div style="margin-top:13px">'+progressMarkup()+'</div></section>'+
 '<section class="side-panel"><h3>対局ログ</h3>'+
 '<ol class="history" reversed>'+s.log.slice(-16).reverse().map(x=>'<li>'+escape(x)+'</li>').join('')+'</ol></section></aside></div>';
}
function stat(n,v){return '<div class="stat"><span>'+n+'</span><strong>'+v+'</strong></div>';}
function render(){
 const isHome=!state;
 $('#homeBtn').hidden=isHome;
 root.innerHTML=isHome?setupView():gameView();
 scheduleCPU();
}
function readSetup(){
 const val=id=>$('#'+id)?.value;
 prefs={
  name:String(val('name')||'あなた').slice(0,16),
  cpuCount:clamp(parseInt(val('cpuCount'),10)||3,1,5),
  jokers:clamp(parseInt(val('jokers'),10)||0,0,4),
  starting:clamp(parseInt(val('starting'),10)||1500,100,10000),
  ante:clamp(parseInt(val('ante'),10)||20,1,500),
  betStep:clamp(parseInt(val('betStep'),10)||50,5,1000),
  maxDraw:clamp(parseInt(val('maxDraw'),10)??5,0,5),
  skill:clamp(parseInt(val('skill'),10)||65,1,100),
  speed:val('speed')==='fast'?'fast':'normal',
  motion:val('motion')!=='off'
 };
 save();
}
root.addEventListener('input',e=>{
 if(e.target.id==='skill'){
  const el=$('#skillText');if(el)el.textContent='レベル '+e.target.value;
 }
});
root.addEventListener('click',e=>{
 const button=e.target.closest('[data-act]');if(!button||button.disabled)return;
 const act=button.dataset.act;
 if(act==='start'){readSetup();newGame();return;}
 if(act==='setup'){reset();return;}
 if(act==='next'){startHand();return;}
 if(act==='fast'){state.config.speed=state.config.speed==='fast'?'normal':'fast';save();render();return;}
 if(!state)return;
 if(act==='card'&&state.phase==='draw'&&state.turn===0){
  const idx=Number(button.dataset.index);
  if(selected.has(idx))selected.delete(idx);
  else if(selected.size<state.config.maxDraw)selected.add(idx);
  render();return;
 }
 if(act==='clear'){selected.clear();render();return;}
 if(act==='exchange'){exchange(0,[...selected]);return;}
 if(['fold','call','raise'].includes(act)){actBet(0,act);return;}
});
$('#homeBtn').addEventListener('click',()=>{
 if(state && !['showdown','gameover'].includes(state.phase)&&!window.confirm('この対局を終了して設定へ戻りますか？'))return;
 reset();
});
$('#helpBtn').addEventListener('click',()=>{
 window.alert('POKER FIVE SOLO｜5枚ドロー\n\n① 全員がアンティを出し、5枚配られる\n② 第1ベット：チェック／コール／レイズ／フォールド\n③ カードを0〜5枚交換（1回）\n④ 最終ベット\n⑤ 役を比較して勝敗決定（同点は配当を分割）\n\n役はハイカード→ワンペア→ツーペア→スリーカード→ストレート→フラッシュ→フルハウス→フォーカード→ストレートフラッシュ→ロイヤルストレートフラッシュ→ファイブカードの順。ジョーカーは好きなカードの代わりになる。最大4枚。\n\n全チップは架空のゲーム用。CPUは相手の伏せ札を見ない。');
});
window.PokerSoloDebug={
 getState:()=>state,reset,newGame,startHand,actBet,exchange,showdown,render,
 cpuStep,rules:R,
 getPlayers:()=>state?.players||[]
};
load();
render();
})();