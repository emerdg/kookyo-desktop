import {createServer,type Server} from 'node:http';
import {randomBytes,randomUUID,timingSafeEqual} from 'node:crypto';
import {shell} from 'electron';
type Success={idToken:string};
type Result=Success|{error:string};
type Task={id:string;redirectTo:string;nonce:string;server:Server;timer:NodeJS.Timeout;result:Promise<Result>;finish:(r:Result)=>void;done:boolean};
const HANDOFF_PATH='/auth/desktop';
const JWT=/^[A-Za-z0-9_-]{10,2048}\.[A-Za-z0-9_-]{10,4096}\.[A-Za-z0-9_-]{10,1024}$/;
/**
 * Google login for the desktop app through Firebase Auth.
 * The system browser opens the site's own handoff page, which obtains a Google
 * ID token and returns it once to an ephemeral loopback listener bound to a
 * random nonce. The renderer then signs in/links with Firebase. No token is
 * logged or written to disk; the browser is redirected away from the loopback URL.
 */
export class NativeOAuth {
 private task:Task|undefined;
 constructor(private readonly siteOrigin:string,private readonly timeoutMs=120000){
  if(!Number.isInteger(timeoutMs)||timeoutMs<50||timeoutMs>120000)throw new Error('INVALID_OAUTH_TIMEOUT');
  const u=new URL(siteOrigin);if(u.protocol!=='https:'||u.origin!==siteOrigin)throw new Error('INVALID_OAUTH_ORIGIN');
 }
 async begin():Promise<{requestId:string;redirectTo:string}>{
  if(this.task)throw new Error('OAUTH_BUSY');
  let finish!:(r:Result)=>void;const result=new Promise<Result>(resolve=>{finish=resolve;});
  const t:Task={id:randomUUID(),redirectTo:'',nonce:randomBytes(32).toString('base64url'),server:createServer(),timer:setTimeout(()=>{},0),result,finish,done:false};
  this.task=t;let requests=0;
  const complete=(r:Result)=>{if(t.done)return;t.done=true;clearTimeout(t.timer);t.finish(r);t.server.close();if('error'in r&&this.task===t)this.task=undefined;};
  t.finish=finish;clearTimeout(t.timer);t.timer=setTimeout(()=>complete({error:'OAUTH_TIMEOUT'}),this.timeoutMs);
  t.server.requestTimeout=5000;t.server.headersTimeout=5000;t.server.keepAliveTimeout=1000;t.server.maxHeadersCount=16;
  t.server.on('request',(req,res)=>{
   res.setHeader('Content-Type','text/plain; charset=utf-8');res.setHeader('Cache-Control','no-store');res.setHeader('Referrer-Policy','no-referrer');res.setHeader('Content-Security-Policy',"default-src 'none'; frame-ancestors 'none'; base-uri 'none'");res.setHeader('X-Content-Type-Options','nosniff');
   const reject=(status:number)=>{res.statusCode=status;res.end('Pedido recusado.');};
   const leave=(outcome:'done'|'failed')=>{res.statusCode=303;res.setHeader('Location',`${this.siteOrigin}${HANDOFF_PATH}#${outcome}`);res.end();};
   if(++requests>32){reject(429);complete({error:'OAUTH_LOCAL_LIMIT'});return;}
   if(!t.redirectTo||req.method!=='GET'||!req.url||req.url.length>8192||req.headers.host!==new URL(t.redirectTo).host){reject(400);return;}
   const u=new URL(req.url,t.redirectTo),nonce=u.searchParams.get('nonce')??'';
   const actual=Buffer.from(nonce),expected=Buffer.from(t.nonce);
   if(t.done||u.origin!==new URL(t.redirectTo).origin||u.pathname!=='/auth/callback'||actual.length!==expected.length||!timingSafeEqual(actual,expected)){reject(403);return;}
   const idToken=u.searchParams.get('id_token');
   if(u.searchParams.has('error')||!idToken||!JWT.test(idToken)||[...u.searchParams.keys()].some(k=>k!=='nonce'&&k!=='id_token')){leave('failed');complete({error:'AUTH_CALLBACK_FAILED'});return;}
   leave('done');complete({idToken});
  });
  try{
   await new Promise<void>((resolve,reject)=>{t.server.once('error',reject);t.server.listen(0,'127.0.0.1',()=>resolve());});
   const address=t.server.address();if(!address||typeof address==='string')throw new Error('OAUTH_LISTEN_FAILED');
   t.redirectTo=`http://127.0.0.1:${address.port}/auth/callback?nonce=${t.nonce}`;
   return {requestId:t.id,redirectTo:t.redirectTo};
  }catch{complete({error:'OAUTH_LISTEN_FAILED'});this.task=undefined;throw new Error('OAUTH_LISTEN_FAILED');}
 }
 /** Opens only this site's handoff page, bound to the current loopback return. */
 async open(id:unknown,raw:unknown):Promise<void>{
  const t=this.require(id);if(typeof raw!=='string'||raw.length>8192)throw new Error('INVALID_OAUTH_URL');
  const u=new URL(raw);
  if(u.origin!==this.siteOrigin||u.pathname!==HANDOFF_PATH||u.search||u.username||u.password)throw new Error('INVALID_OAUTH_URL');
  const params=new URLSearchParams(u.hash.slice(1));
  if(params.get('return')!==t.redirectTo||!['login','link','reauth'].includes(params.get('mode')??'')||[...params.keys()].some(k=>k!=='return'&&k!=='mode'))throw new Error('INVALID_OAUTH_URL');
  await shell.openExternal(u.href);
 }
 async wait(id:unknown):Promise<Success>{
  const t=this.require(id);try{const r=await t.result;if('error'in r)throw new Error(r.error);return r;}finally{t.server.close();clearTimeout(t.timer);if(this.task===t)this.task=undefined;}
 }
 cancel(id?:unknown):void {const t=this.task;if(!t||id!==undefined&&id!==t.id)return;clearTimeout(t.timer);t.server.close();if(!t.done){t.done=true;t.finish({error:'OAUTH_CANCELLED'});}this.task=undefined;}
 private require(id:unknown):Task{if(typeof id!=='string'||id!==this.task?.id)throw new Error('OAUTH_REQUEST_MISMATCH');return this.task;}
}
