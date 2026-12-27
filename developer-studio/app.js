'use strict';
const $=id=>document.getElementById(id), state={branch:'live',base:null,files:[],selected:null,changes:new Map(),csrf:null,busy:false};
const test='shrine-vr/dev-test/', names={'snowplay.cjs':['環境','雪玉・積み重ね'],'world-v2.html':['ゲーム本体','3D世界・操作・アバター'],'index.html':['起動画面','ログイン・起動設定'],'server.cjs':['通信・サーバー','ゲームサーバー'],'accounts.cjs':['アカウント','ユーザー管理'],'admin.html':['管理者機能','管理画面'],'avatar-lab.html':['アバター','外見テスト'],'fortunes.cjs':['イベント','おみくじ'],'winter.cjs':['環境','雪・冬の動作'],'winter-test.cjs':['環境','冬のテスト'],'ACCOUNTS.md':['資料','アカウント仕様']};
function status(s,error=false){$('status').textContent=s;$('status').className=error?'error':''}
async function api(url,body){const r=await fetch('/api/'+url,{method:body===undefined?'GET':'POST',headers:body===undefined?{}:{'Content-Type':'application/json','X-Studio-CSRF':state.csrf||''},body:body===undefined?undefined:JSON.stringify(body)}),j=await r.json();if(!r.ok){if(r.status===401&&!['login','session'].includes(url)){state.csrf=null;$('studio').hidden=true;$('login').hidden=false;$('logout').hidden=true;status('ログインの有効期限が切れました。再度ログインしてください。',true)}throw Error(j.error||'通信エラー')}return j}
async function task(fn){if(state.busy)return;state.busy=true;try{await fn()}catch(e){status(e.message,true)}finally{state.busy=false}}
function node(tag,text,cls){const e=document.createElement(tag);if(text!==undefined)e.textContent=text;if(cls)e.className=cls;return e}
function button(text,fn){const b=node('button',text);b.onclick=fn;return b}
function detail(root,label){let d=[...root.children].find(e=>e.tagName==='DETAILS'&&e.dataset.group===label);if(!d){d=node('details');d.dataset.group=label;d.open=true;d.append(node('summary',label));root.append(d)}return d}
function draw(){const root=$('tree');root.replaceChildren();const q=$('search').value.trim().toLowerCase();for(const f of state.files){const parts=f.path.slice('shrine-vr/'.length).split('/'),file=parts.pop(),cat=names[file]||['その他',file],isTest=f.path.startsWith(test);let folders=isTest?['テスト用ファイル',...parts.slice(1)]:parts.length?parts:[cat[0]];const label=isTest?file:cat[1];if(!(f.path+' '+label+' '+folders.join(' ')).toLowerCase().includes(q))continue;let dst=root;for(const folder of folders)dst=detail(dst,folder);const b=button(label,()=>task(()=>openFile(f.path)));b.className='file'+(f.path===state.selected?' active':'');b.append(node('small',file));dst.append(b)}
 if(!root.children.length)root.append(node('p','該当するファイルがありません。','muted'))}
function queue(){const root=$('pending');root.replaceChildren();$('count').textContent=state.changes.size;for(const [p,c] of state.changes){const row=node('div',undefined,'entry');row.append(node('span',({add:'追加',replace:'入れ替え',delete:'削除'})[c.action]+'：'+p.slice('shrine-vr/'.length)),button('取り消す',()=>{state.changes.delete(p);queue()}));root.append(row)}$('apply').disabled=!state.changes.size||state.branch==='live';}
function canWrite(p){return state.branch==='sandbox'&&p?.startsWith(test)}
async function openFile(p){if(state.selected&&$('code').value!==state.original&&!confirm('未予約の編集を破棄しますか？'))return;const data=await api('file?branch='+state.branch+'&path='+encodeURIComponent(p));state.selected=p;state.original=data.content;$('title').textContent=names[p.split('/').pop()]?.[1]||p.split('/').pop();$('filepath').textContent=p;$('code').value=data.content;$('code').readOnly=!canWrite(p);$('editArea').hidden=false;$('copy').disabled=false;$('replace').hidden=$('del').hidden=$('upload').parentElement.hidden=!canWrite(p);$('history').hidden=state.branch!=='live'&&!canWrite(p);draw();if(!$('history').hidden)await showHistory(p)}
async function showHistory(p){const versions=await api('history?branch='+state.branch+'&path='+encodeURIComponent(p));$('versions').replaceChildren();if(!versions.length)$('versions').append(node('p','履歴がありません。','muted'));for(const v of versions){const row=node('div',undefined,'version'),s=node('span',v.message);s.append(node('small',new Date(v.date).toLocaleString('ja-JP')+' · '+v.sha.slice(0,7)));row.append(s,button('復元を確認',()=>work(()=>inspect({path:p,revision:v.sha}))));$('versions').append(row)}}
$('deletedHistory').onclick=()=>task(async()=>{const f=prompt('削除したファイル名（例：武器/刀.js）');if(!f)return;const p=(state.branch==='live'?'shrine-vr/':test)+f.trim();if(state.files.some(x=>x.path===p)){await openFile(p);return}state.selected=null;state.original='';$('title').textContent='削除済みファイルの履歴';$('filepath').textContent=p;$('editArea').hidden=false;$('code').value='';$('code').readOnly=true;$('replace').hidden=$('del').hidden=$('upload').parentElement.hidden=true;$('history').hidden=false;$('copy').disabled=true;await showHistory(p)});

async function load(){resetReview();state.base=null;const live=state.branch==='live';
 $('target').textContent=live?'本番 ・ main':'練習用 ・ dev-test';
 $('usage').textContent=live?'貼り付けて差分を確認し、最後に公開します。':'記入例を使って更新と復元を練習できます。';
 document.querySelector('.queue').hidden=live;
 const d=await api('files?branch='+state.branch);state.base=d.sha;state.files=d.files;state.selected=null;$('editArea').hidden=true;$('copy').disabled=true;$('title').textContent='ファイルを選択';$('filepath').textContent='';$('notice').textContent=state.branch==='live'?'ゲーム本体の編集は修正データから行います。':'安全なテストブランチ。dev-test 内だけを変更できます。本番には反映されません。';$('add').disabled=state.branch==='live';$('deletedHistory').hidden=false;$('sandbox').classList.toggle('selected',state.branch==='sandbox');$('live').classList.toggle('selected',state.branch==='live');draw();queue()}
function stage(c){state.changes.set(c.path,c);queue();status('更新予定に追加しました。まだGitHubには反映されていません。')}
$('loginForm').onsubmit=e=>{e.preventDefault();task(async()=>{const password=new FormData(e.currentTarget).get('password');$('loginForm').reset();const r=await api('login',{password});state.csrf=r.csrf;$('loginForm').reset();$('login').hidden=true;$('studio').hidden=false;$('logout').hidden=false;await load();status('ログインしました')})};
$('logout').onclick=()=>task(async()=>{await api('logout',{});location.reload()});
for(const mode of ['sandbox','live'])$(mode).onclick=()=>task(async()=>{if(state.changes.size&&!confirm('予約した変更を破棄しますか？'))return;if(state.selected&&$('code').value!==state.original&&!confirm('未予約の編集を破棄しますか？'))return;if($('patch').value&&!confirm('修正データを消して切り替えますか？'))return;$('patch').value='';state.changes.clear();state.branch=mode;await load()});
$('reload').onclick=()=>task(async()=>{if((state.changes.size||state.selected&&$('code').value!==state.original)&&!confirm('編集中の内容を破棄しますか？'))return;state.changes.clear();await load();status('再読み込みしました')});
$('search').oninput=draw;
$('copy').onclick=()=>task(async()=>{await navigator.clipboard.writeText($('code').value);status('コピーしました')});
$('replace').onclick=()=>{if(canWrite(state.selected)){stage({path:state.selected,action:'replace',content:$('code').value});state.original=$('code').value}};
$('del').onclick=()=>{if(canWrite(state.selected)&&confirm('削除を予約しますか？'))stage({path:state.selected,action:'delete'})};
$('add').onclick=()=>{$('newForm').reset();$('newDialog').showModal()};$('cancelNew').onclick=()=>$('newDialog').close();
$('newForm').onsubmit=e=>{e.preventDefault();const p=test+$('newPath').value.trim();if(state.files.some(f=>f.path===p)){status('既にあるファイルは入れ替えを使ってください',true);return}stage({path:p,action:'add',content:$('newCode').value});$('newDialog').close()};
for(const [input,code] of [['upload','code'],['newUpload','newCode']])$(input).onchange=()=>task(async()=>{const f=$(input).files[0];if(!f)return;if(f.size>1024*1024)throw Error('ファイルは1MBまでです');$(code).value=await f.text();if(input==='newUpload'&&!$('newPath').value)$('newPath').value=f.name;$(input).value=''});
$('clear').onclick=()=>{state.changes.clear();queue()};
$('apply').onclick=()=>task(async()=>{if(!confirm(state.changes.size+'件の変更をテスト環境に反映しますか？'))return;const r=await api('update',{base:state.base,changes:[...state.changes.values()],message:$('message').value});state.changes.clear();await load();status('更新しました：'+r.sha.slice(0,7))});
const format=`神社VR開発室用に、修正データだけをコードブロック1個で返してください。先頭は「@@ 神社VR」、次に「@@ メモ 短い説明」。以後、操作ごとに「@@ 置換 ファイル名」「@@ 検索」「元の文字列」「@@ コード」「新しい文字列」の順で各行を記載。文字列はそのまま複数行可。検索は1か所に完全一致。範囲なら検索の代わりに「@@ 開始」と「@@ 終了」の各次行に一意な文字列を記載し、両端を含めて置換。ほかの操作は「前に追加」「後に追加」「削除」（コード不要）「新規」（検索不要）。「全体入替」「ファイル削除」には「@@ 版」の次行に元のファイルのSHAが必要。各操作の最後に任意で「@@ 確認」の次行に更新後に存在すべき文字列。区切り前の余分な空行は入れない。操作行と項目行だけを @@ で始める。実際のコードが @@ で始まる場合は先頭にバックスラッシュを1個付ける。元コードが足りなければ推測せず必要な範囲を聞いてください。`;
$('instructions').textContent=format;
let review=null;
function resetReview(){
 review=null;$('review').hidden=true;$('diff').replaceChildren();$('progress').textContent='';
}
function report(msg,bad=false){$('progress').textContent=msg;$('progress').className=bad?'error':''}
function work(fn){return task(async()=>{try{await fn()}catch(e){report(e.message,true);$('progress').scrollIntoView({block:'nearest'})}})}
function cleanEditor(){
 if(state.changes.size||state.selected&&$('code').value!==state.original)throw Error('先にファイル編集を保存するか取り消してください');
}
async function inspect(restore,undo=false){
 cleanEditor();resetReview();
 const input={base:state.base,...(undo?{undo:true}:restore?{restore}:{source:$('patch').value})},branch=state.branch;
 report('最新のファイルで照合・検証中…');
 const r=await api('preview?branch='+branch,input);
 if(!restore&&!undo&&input.source!==$('patch').value)throw Error('入力が変わりました。もう一度確認してください');
 review={branch,input,hash:r.hash,count:r.diff.length};
 const live=branch==='live';
 report((live?'本番候補':'テスト用')+' ／ '+r.diff.length+'ファイル　検証済み・未保存');
 const box=$('diff');box.append(node('h3',r.message));
 for(const f of r.diff){
  const block=node('section',undefined,'change');
  block.append(node('strong',f.path),node('small',(/\.(?:html|cjs|js|mjs|json)$/i.test(f.path)&&f.hunks[0].op!=='delete'?'構文確認済み':'範囲確認済み')+' ・ 文字列テスト '+f.checks+'件'));
  for(const h of f.hunks){
   block.append(node('div',h.line+'行目付近　'+({replace:'置換',remove:'削除',before:'前に追加',after:'後に追加',write:'全体入替',delete:'ファイル削除',create:'新規'})[h.op]));
   for(const [label,code,style] of [['変更前',h.old,'minus'],['変更後',h.next,'plus']]){
    if(code.length)block.append(node('small',label),node('pre',code,style));
   }
  }
  box.append(block);
 }
 $('publish').textContent=live?'本番に公開':'テスト環境に保存';
 $('review').hidden=false;$('progress').scrollIntoView({block:'start'});
}
$('patch').oninput=resetReview;
$('discard').onclick=resetReview;
$('undo').onclick=()=>work(()=>inspect(null,true));
$('inspect').onclick=()=>work(()=>inspect());
$('example').onclick=()=>{
 if($('patch').value&&!confirm('入力中の修正データを記入例に置き換えますか？'))return;
 resetReview();$('patch').value=state.branch==='sandbox'?`@@ 神社VR
@@ メモ 雪の試作
@@ 置換 動作確認.js
@@ 検索
export const testValue = 1;
@@ コード
export const testValue = 2;
@@ 確認
testValue = 2`:`@@ 神社VR
@@ メモ 部分修正の例
@@ 置換 world-v2.html
@@ 検索
ここに更新前のコード
@@ コード
ここに更新後のコード`;
};
$('promptCopy').onclick=()=>work(async()=>{
 const f=state.files.find(f=>f.path===state.selected);
 const selection=$('code').value.slice($('code').selectionStart,$('code').selectionEnd);
 await navigator.clipboard.writeText(format+(f?'\n対象 '+f.path+'\n版 '+f.sha+'\n'+selection:''));
 report(f&&selection?'依頼文と選択した範囲をコピーしました':'依頼文をコピーしました。元のコードも一緒に渡してください');
});
$('publish').onclick=()=>work(async()=>{
 cleanEditor();const r=review;
 if(!r||r.branch!==state.branch)throw Error('もう一度確認してください');
 const live=state.branch==='live';
 if(!confirm(live?'本番の'+r.count+'ファイルを更新します。GitHubへの保存後にゲームが再デプロイされます。公開しますか？':'テスト環境に保存しますか？'))return;
 $('review').hidden=true;review=null;report('保存中…');
 const result=await api('publish?branch='+r.branch,{...r.input,hash:r.hash,confirm:live?'main':'shrine-dev-sandbox'});
 if(!r.input.restore&&$('patch').value===r.input.source)$('patch').value='';
 const msg=(live?'GitHubに保存しました。Renderの反映には時間がかかります。':'テスト環境に保存しました。')+'　'+result.sha.slice(0,8);
 try{await load()}catch{report(msg+'　一覧を再読み込みしてください',true);return}
 report(msg);
});
task(async()=>{const r=await api('session');if(r.direct){$('patInfo').hidden=false;$('credential').textContent='GitHub 専用トークン';$('loginForm').querySelector('input').autocomplete='off'}if(!r.ready){$('setup').hidden=false;$('loginForm').hidden=true;return}if(r.authenticated){state.csrf=r.csrf;$('login').hidden=true;$('studio').hidden=false;$('logout').hidden=false;await load()}});
