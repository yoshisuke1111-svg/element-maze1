'use strict';
const http=require('node:http'),fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const sessions=new Map(),sessionsV2=new Map(),TTL=12000,MAX=32,MAX_V2=12,PORT=Number(process.env.PORT)||3000;
let world={variant:0,fromVariant:0,revision:0,startsAt:0,duration:6000};
const PAGE=path.join(__dirname,'index.html'),PAGES_ORIGIN='https://yoshisuke1111-svg.github.io';
function prune(now=Date.now()){for(const room of [sessions,sessionsV2])for(const [k,v] of room)if(now-v.seen>TTL)room.delete(k);}
const clean=setInterval(prune,2000);clean.unref();
function reply(res,status,body){res.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'});res.end(JSON.stringify(body));}
function validState(s){return s&&Array.isArray(s.pos)&&s.pos.length===3&&s.pos.every(x=>typeof x==='number'&&Number.isFinite(x)&&Math.abs(x)<=100000)&&typeof s.yaw==='number'&&Number.isFinite(s.yaw)&&Math.abs(s.yaw)<=Math.PI+.001&&typeof s.pitch==='number'&&Number.isFinite(s.pitch)&&Math.abs(s.pitch)<=Math.PI/2+.001&&typeof s.walking==='boolean'&&typeof s.fly==='boolean'&&(s.skin===undefined||s.skin==='miko'||s.skin==='standard');}
function cors(req,res){const origin=req.headers.origin;if(!origin)return true;let same=false;try{const u=new URL(origin);same=u.host===req.headers.host&&(u.protocol==='https:'||u.protocol==='http:');}catch{}if(origin!==PAGES_ORIGIN&&!same)return false;res.setHeader('Access-Control-Allow-Origin',origin);res.setHeader('Vary','Origin');res.setHeader('Access-Control-Allow-Methods','POST, OPTIONS');res.setHeader('Access-Control-Allow-Headers','Content-Type');return true;}
function validAvatar(a){return a&&Number.isInteger(a.model)&&a.model>=0&&a.model<8&&Number.isInteger(a.height)&&a.height>=85&&a.height<=115&&['neutral','happy','sad','angry','surprised'].includes(a.expression)&&['hair','eyes','outfit','skin'].every(k=>typeof a[k]==='string'&&/^(?:#[0-9a-f]{6}|default)$/i.test(a[k]));}
const HANDS=['relaxed','open','fist','peace'];
function cleanAvatar(a){return {model:a.model,height:a.height,expression:a.expression,hair:a.hair,eyes:a.eyes,outfit:a.outfit,skin:a.skin,handPose:HANDS.includes(a.handPose)?a.handPose:'relaxed'};}
function codeMatches(value,key){if(!key||typeof value!=='string'||value.length>80)return false;const a=crypto.createHash('sha256').update(value).digest(),b=crypto.createHash('sha256').update(key).digest();return crypto.timingSafeEqual(a,b);}
function publicV2(p){return {id:p.id,pos:p.pos,yaw:p.yaw,pitch:p.pitch,walking:p.walking,fly:p.fly,avatar:{...p.avatar,miko:p.miko===true},variant:p.variant};}
function handleV2(s,res,route){
 const now=Date.now();prune(now);
 const token=typeof s.token==='string'?s.token:'';
 if(route==='/api/rebuild-v2'){
  const p=sessionsV2.get(token);if(!p){reply(res,403,{error:'join first'});return;}
  if(now-(p.lastCode||0)<1200){reply(res,429,{error:'try again later'});return;}p.lastCode=now;
  if(codeMatches(s.code,process.env.SHRINE_MIKO_CODE)){
   if(!p.miko&&Array.from(sessionsV2.values()).some(other=>other!==p&&other.miko)){reply(res,409,{error:'avatar in use'});return;}
   p.miko=!p.miko;reply(res,200,{action:'avatar',miko:p.miko,serverTime:now});return;
  }
  const target=codeMatches(s.code,process.env.SHRINE_GARDEN_CODE)?0:codeMatches(s.code,process.env.SHRINE_REBUILD_CODE)?1:codeMatches(s.code,process.env.SHRINE_BACKROOM_CODE)?2:-1;
  if(target<0){reply(res,403,{error:'code rejected'});return;}
  if(now<world.startsAt+world.duration+500){reply(res,409,{error:'world is changing'});return;}
  if(target===world.variant){reply(res,200,{action:'world',world,serverTime:now,unchanged:true});return;}
  world={variant:target,fromVariant:world.variant,revision:world.revision+1,startsAt:now+1500,duration:6000};
  reply(res,200,{action:'world',world,serverTime:now});return;
 }
 if(!validState(s)||!validAvatar(s.avatar)){reply(res,400,{error:'invalid state'});return;}
 let p=sessionsV2.get(token),id=token;
 if(!p){if(sessionsV2.size>=MAX_V2){reply(res,503,{error:'room full'});return;}id=crypto.randomUUID();p={id:crypto.randomUUID(),seen:now,last:0};sessionsV2.set(id,p);}
 if(now-p.last<75){reply(res,429,{error:'rate limit'});return;}
 const actualVariant=now<world.startsAt+world.duration/2?world.fromVariant:world.variant;
 Object.assign(p,{pos:s.pos,yaw:s.yaw,pitch:s.pitch,walking:s.walking,fly:s.fly,avatar:cleanAvatar(s.avatar),variant:[0,1,2].includes(s.variant)?s.variant:actualVariant,seen:now,last:now});
 reply(res,200,{token:id,miko:p.miko===true,players:Array.from(sessionsV2.values()).filter(x=>x!==p).map(publicV2),count:sessionsV2.size,world,serverTime:now});
}
const server=http.createServer((req,res)=>{
 const route=(req.url||'/').split('?')[0];
 if(req.method==='GET'&&(route==='/'||route==='/index.html')){res.writeHead(200,{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-cache','X-Content-Type-Options':'nosniff'});const stream=fs.createReadStream(PAGE);stream.on('error',()=>res.destroy());stream.pipe(res);return;}
 if(req.method==='GET'&&['/world-v2.html','/avatar-lab.html'].includes(route)){const filename=path.join(__dirname,route.slice(1));if(!fs.existsSync(filename)){reply(res,404,{error:'not found'});return;}res.writeHead(200,{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-cache','X-Content-Type-Options':'nosniff'});const stream=fs.createReadStream(filename);stream.on('error',()=>res.destroy());stream.pipe(res);return;}
 if(req.method==='GET'&&route==='/healthz'){reply(res,200,{ok:true});return;}
 if(!['/api/presence','/api/presence-v2','/api/rebuild-v2'].includes(route)){reply(res,404,{error:'not found'});return;}
 if(!cors(req,res)){reply(res,403,{error:'origin not allowed'});return;}
 if(req.method==='OPTIONS'){res.writeHead(204);res.end();return;}
 if(req.method!=='POST'){reply(res,405,{error:'method not allowed'});return;}
 let body='',tooLarge=false;req.setEncoding('utf8');req.on('data',c=>{if(tooLarge)return;body+=c;if(body.length>2048){tooLarge=true;reply(res,413,{error:'too large'});req.destroy();}});
 req.on('error',()=>{if(!res.headersSent)reply(res,400,{error:'request error'});});
 req.on('end',()=>{if(tooLarge||res.headersSent)return;try{
  const s=JSON.parse(body);if(route!=='/api/presence'){handleV2(s,res,route);return;}if(!validState(s)){reply(res,400,{error:'invalid state'});return;}
  const now=Date.now();prune(now);
  let token=typeof s.token==='string'?s.token:'',p=sessions.get(token);
  if(!p){if(sessions.size>=MAX){reply(res,503,{error:'room full'});return;}token=crypto.randomUUID();p={id:crypto.randomUUID(),color:crypto.randomInt(6),seen:now,last:0};sessions.set(token,p);}
  if(now-p.last<80){reply(res,429,{error:'rate limit'});return;}
  Object.assign(p,{pos:s.pos,yaw:s.yaw,pitch:s.pitch,walking:s.walking,fly:s.fly,skin:s.skin==='miko'?'miko':'standard',seen:now,last:now});
  const players=[];for(const other of sessions.values())if(other!==p)players.push({id:other.id,color:other.color,pos:other.pos,yaw:other.yaw,pitch:other.pitch,walking:other.walking,fly:other.fly,skin:other.skin||'standard'});
  reply(res,200,{token,players,count:sessions.size});
 }catch(e){reply(res,400,{error:'bad request'});}});
});
server.requestTimeout=10000;server.headersTimeout=10000;
if(require.main===module)server.listen(PORT,'0.0.0.0',()=>console.log('Shrine VR listening on '+PORT));
module.exports={server,validState,prune,sessions};
