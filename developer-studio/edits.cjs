'use strict';
const fail=(message,status=400)=>{throw Object.assign(Error(message),{status})};
const root='shrine-vr/', test=root+'dev-test/';
const digest=s=>require('node:crypto').createHash('sha256').update(JSON.stringify(s)).digest('hex');
function parse(source){
 if(typeof source!=='string'||source.length>3000000)fail('修正データを貼り付けてください');
 const raw=source.trim().replace(/^```(?:json|text)?\s*\n([\s\S]*)\n```$/i,'$1').replace(/\r\n/g,'\n');
 if(raw.startsWith('{')){
  try{return JSON.parse(raw)}catch{fail('JSONの括弧・引用符・改行を確認してください')}
 }
 const lines=raw.split('\n'),changes=[];
 if(lines.shift()!=='@@ 神社VR')fail('先頭に「@@ 神社VR」が必要です。書式例を確認してください');
 let message='',op,key;
 const keys={'検索':'find','開始':'from','終了':'to','コード':'code','確認':'check','版':'sha'};
 const types={'置換':'replace','前に追加':'before','後に追加':'after','削除':'remove','新規':'create','全体入替':'write','ファイル削除':'delete'};
 for(const line of lines){
  if(line.startsWith('@@ ')){
   const [,name,arg]=line.match(/^@@ (\S+)(?: (.*))?$/)||[];
   if(name==='メモ'&&!op){message=arg;continue}
   if(Object.hasOwn(types,name)&&arg){op={op:types[name],path:arg.trim()};changes.push(op);key=null;continue}
   if(op&&Object.hasOwn(keys,name)&&!arg){key=keys[name];if(Object.hasOwn(op,key))fail('項目の重複：'+name);op[key]=[];continue}
   fail('不明な行：'+line.slice(0,80));
  }
  if(!key){if(!line.trim())continue;fail('操作と項目を指定してください')}
  op[key].push(line.replace(/^\\(?=@@ )/,''));
 }
 for(const c of changes)for(const k in c)if(Array.isArray(c[k]))c[k]=c[k].join('\n');
 return {message,changes};
}
function unique(s,q){
 if(typeof q!=='string'||!q.trim())fail('検索する文字列を指定してください');
 const i=s.indexOf(q);
 if(i<0)fail('該当箇所がありません。最新のコードをコピーしてください');
 if(s.indexOf(q,i+1)>=0)fail('複数箇所に一致しました。前後の行も含めてください');
 return i;
}
function apply(s,c,sha){
 if(!['replace','remove','before','after','write','create','delete'].includes(c.op))fail('不明な操作');
 for(const k of Object.keys(c))if(!['op','path','code','check','sha','find','from','to'].includes(k))fail('不明な項目：'+k);
 if(c.sha!==undefined&&c.sha!==sha)fail('指定した版と一致しません',409);
 if(['write','delete'].includes(c.op)&&!sha)fail('対象がありません');
 if(['write','delete'].includes(c.op)&&!c.sha)fail('全体入替・ファイル削除には「版」が必要です');
 const full=['write','delete','create'].includes(c.op);
 if((s===null)!==(c.op==='create'))fail(s===null?'ファイルがありません':'同名のファイルがあります');
 if((s===null)!==(!sha))fail('新規作成と別の操作を混在できません');
 if(full&&['find','from','to'].some(k=>k in c))fail('ファイル操作の範囲指定はできません');
 const del=['remove','delete'].includes(c.op);
 if(del?'code'in c:typeof c.code!=='string'||!c.code.length)fail(del?'削除にはコードを指定しません':'変更後のコードが必要です');
 const original=s??'',format=v=>typeof v==='string'&&original.includes('\r\n')?v.replace(/\r?\n/g,'\r\n'):v;
 let i=0,j=original.length;
 if(!full){
  if('find'in c){
   if('from'in c||'to'in c)fail('検索と開始・終了の併用はできません');
   const find=format(c.find);i=unique(s,find);j=i+find.length;
  }else{
   const from=format(c.from),to=format(c.to);i=unique(s,from);const end=unique(s,to);
   if(end<i+from.length)fail('開始と終了の順序が不正です');j=end+to.length;
  }
  if(c.op==='before')j=i;
  if(c.op==='after')i=j;
 }
 const next=del?'':format(c.code),updated=c.op==='delete'?null:original.slice(0,i)+next+original.slice(j);
 if(updated===s)fail('変更がありません');
 return {updated,hunk:{line:original.slice(0,i).split('\n').length,old:original.slice(i,j),next,op:c.op}};
}
function planner({tree,read,filePath,syntax,history,gh}){
 return async function plan(branch,input){
  const live=branch==='main',current=await tree(branch);
  if(current.sha!==input.base)fail('別の更新があります。再読み込みして確認し直してください',409);
  let spec;
  if(input.undo===true){
   const tip=await gh('/commits/'+current.sha);
   if(tip.parents.length!==1||!tip.commit.message.startsWith(live?'神社VR更新 · ':'開発テスト · ')||!tip.files?.length||tip.files.length>12)fail('直近の更新は一括復元の対象外です。ファイルの履歴を開いてください');
   const changes=[];
   for(const f of tip.files){
    if(!['added','removed','modified'].includes(f.status))fail('この変更はファイル別に確認してください');
    const path=filePath(f.filename,!live),sha=current.files.find(x=>x.path===path)?.sha;
    if(f.status==='added')changes.push({path,op:'delete',sha});
    else changes.push({path,op:sha?'write':'create',sha,code:(await read(path,tip.parents[0].sha)).content});
   }
   spec={message:'一括復元 '+current.sha.slice(0,8),changes};
  }else if(input.restore){
   const {path,revision}=input.restore;
   filePath(path,!live);
   if(!/^[0-9a-f]{40}$/.test(revision)||!(await history(path,branch)).some(h=>h.sha===revision))fail('履歴の版を確認してください');
   let old;try{old=await read(path,revision)}catch(e){if(e.status!==404)throw e}
   const sha=current.files.find(f=>f.path===path)?.sha;
   if(!old&&!sha)fail('復元できる内容がありません');
   spec={message:'復元 '+revision.slice(0,8),changes:[{path,sha,op:old?sha?'write':'create':'delete',...(old?{code:old.content}:{})}]};
  }
  if(!spec)spec=parse(input.source);
  if(!Array.isArray(spec.changes)||!spec.changes.length||spec.changes.length>60)fail('操作は1〜60件までです');
  const groups=new Map();
  for(const c of spec.changes){
   if(!c||typeof c.path!=='string')fail('ファイル名が必要です');
   const p=filePath(c.path.startsWith(root)?c.path:(live?root:test)+c.path,!live);
   if(live&&p.startsWith(test))fail('テスト用コードは公開できません');
   if(live&&c.op==='delete'&&/^(world-v2\.html|server\.cjs|accounts\.cjs|index\.html|winter\.cjs|snowplay\.cjs|fortunes\.cjs|admin\.html)$/.test(p.slice(root.length)))fail('ゲームの主要ファイルは削除できません');
   if(!groups.has(p))groups.set(p,[]);
   groups.get(p).push(c);
  }
  if(groups.size>12)fail('対象は12ファイルまでです');
  let total=0;const entries=[],diff=[];
  for(const [p,ops] of groups){
   try{
    const file=current.files.find(f=>f.path===p);
    if(file?.mode&&file.mode!=='100644')fail('通常ファイルだけ編集できます');
    const base=file?(await read(p,current.sha)).content:null;
    let s=base;const hunks=[];
    for(const op of ops){
     if(ops.length>1&&['write','create','delete'].includes(op.op))fail('ファイル全体の操作は単独で指定してください');
     const {updated,hunk}=apply(s,op,file?.sha);
     total+=hunk.old.length+hunk.next.length;
     if(total>4000000||updated?.length>1048576)fail('変更量が多すぎます');
     s=updated;hunks.push(hunk);
    }
    if(s===base)fail('変更がありません');
    for(const op of ops)if('check'in op&&(!s||typeof op.check!=='string'||!op.check.trim()||!s.replace(/\r\n/g,'\n').includes(op.check.replace(/\r\n/g,'\n'))))fail('変更後の文字列テストに失敗しました');
    if(s!==null){if(!s.trim()&&live)fail('本番ファイルは空にできません');syntax(p,s,live)}
    entries.push({path:p,type:'blob',mode:'100644',...(s===null?{sha:null}:{content:s})});
    diff.push({path:p,hunks,checks:ops.filter(o=>'check'in o).length});
   }catch(e){if(e.status)e.message=p+'\n'+e.message;throw e}
  }
  const message=String(spec.message||'部分修正').replace(/[\r\n]/g,' ').slice(0,100);
  return {current,entries,preview:{base:current.sha,message,diff,hash:digest([branch,current.sha,entries,message])}};
 }
}
module.exports={planner,parse,apply};
