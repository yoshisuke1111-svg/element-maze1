'use strict';
const http=require('node:http'),fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const sessions=new Map(),TTL=12000,MAX=32,PORT=Number(process.env.PORT)||3000;
const PAGE=path.join(__dirname,'index.html'),PAGES_ORIGIN='https://yoshisuke1111-svg.github.io';
function prune(now=Date.now()){for(const [k,v] of sessions)if(now-v.seen>TTL)sessions.delete(k);}
const clean=setInterval(prune,2000);clean.unref();
function reply(res,status,body){res.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'});res.end(JSON.stringify(body));}
function validState(s){return s&&Array.isArray(s.pos)&&s.pos.length===3&&s.pos.every(x=>typeof x==='number'&&Number.isFinite(x)&&Math.abs(x)<=100000)&&typeof s.yaw==='number'&&Number.isFinite(s.yaw)&&Math.abs(s.yaw)<=Math.PI+.001&&typeof s.pitch==='number'&&Number.isFinite(s.pitch)&&Math.abs(s.pitch)<=Math.PI/2+.001&&typeof s.walking==='boolean'&&typeof s.fly==='boolean'&&(s.skin===undefined||s.skin==='miko'||s.skin==='standard');}
function cors(req,res){const origin=req.headers.origin;if(!origin)return true;let same=false;try{const u=new URL(origin);same=u.host===req.headers.host&&(u.protocol==='https:'||u.protocol==='http:');}catch{}if(origin!==PAGES_ORIGIN&&!same)return false;res.setHeader('Access-Control-Allow-Origin',origin);res.setHeader('Vary','Origin');res.setHeader('Access-Control-Allow-Methods','POST, OPTIONS');res.setHeader('Access-Control-Allow-Headers','Content-Type');return true;}
const server=http.createServer((req,res)=>{
 const route=(req.url||'/').split('?')[0];
 if(req.method==='GET'&&(route==='/'||route==='/index.html')){res.writeHead(200,{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-cache','X-Content-Type-Options':'nosniff'});const stream=fs.createReadStream(PAGE);stream.on('error',()=>res.destroy());stream.pipe(res);return;}
 if(req.method==='GET'&&route==='/healthz'){reply(res,200,{ok:true});return;}
 if(route!=='/api/presence'){reply(res,404,{error:'not found'});return;}
 if(!cors(req,res)){reply(res,403,{error:'origin not allowed'});return;}
 if(req.method==='OPTIONS'){res.writeHead(204);res.end();return;}
 if(req.method!=='POST'){reply(res,405,{error:'method not allowed'});return;}
 let body='',tooLarge=false;req.setEncoding('utf8');req.on('data',c=>{if(tooLarge)return;body+=c;if(body.length>2048){tooLarge=true;reply(res,413,{error:'too large'});req.destroy();}});
 req.on('error',()=>{if(!res.headersSent)reply(res,400,{error:'request error'});});
 req.on('end',()=>{if(tooLarge||res.headersSent)return;try{
  const s=JSON.parse(body);if(!validState(s)){reply(res,400,{error:'invalid state'});return;}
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
