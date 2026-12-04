import path from 'node:path';
import {fileURLToPath} from 'node:url';
const hosts=new Set(['mostrapraeu.web.app','discordia-testes-eme.web.app','discordia-testes-m1.web.app','discordia-testes-m2.web.app','discordia-testes-m3.web.app','discordia-testes-m4.web.app','discordia-testes-m5.web.app','kookyo.online','kookyo-online.web.app']);
export function applicationUrl(raw:string):string {
 const u=new URL(raw);if(u.protocol!=='https:'||!hosts.has(u.hostname)||u.port||u.username||u.password||u.pathname!=='/'||u.search)throw new Error('UNTRUSTED_APP_URL');return u.href;
}
export function sameOrigin(raw:string,origin:string):boolean {try{const u=new URL(raw);return u.origin===origin&&u.protocol==='https:'&&!u.username&&!u.password;}catch{return false;}}
export function localPage(raw:string,file:string):boolean {try{return new URL(raw).protocol==='file:'&&path.resolve(fileURLToPath(raw))===path.resolve(file);}catch{return false;}}
export function externalUrl(raw:string):boolean {try{const u=new URL(raw);return raw.length<=4096&&u.protocol==='https:'&&!u.username&&!u.password;}catch{return false;}}
export function authNavigation(raw:string,origin:string):boolean {
 if(raw==='about:blank')return true;if(sameOrigin(raw,origin))return true;
 try{const u=new URL(raw);return externalUrl(raw)&&u.hostname==='accounts.google.com';}catch{return false;}
}
export const permitted=new Set(['media','mediaKeySystem','fullscreen','pointerLock','clipboard-sanitized-write']);
const backupKeys=new Set(['discordia:prefs','discordia:rooms','discordia:user-sections']);
export function safeBackup(value:unknown):Record<string,string>|null {
 if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).length>3)return null;
 const out:Record<string,string>={};let size=0;
 for(const [k,v] of Object.entries(value)){
  if(!backupKeys.has(k)||typeof v!=='string'||v.length>16000)return null;size+=v.length;if(size>20000)return null;
  try{const parsed=JSON.parse(v);if(!parsed||typeof parsed!=='object')return null;
   if(k==='discordia:prefs'&&(Array.isArray(parsed)||Object.keys(parsed).some(x=>!['name','emoji','color','chatSide','historyLimit','resolution','mic','pcAudio','adaptiveVolume','theme','filterOffensive','autoDownscale'].includes(x))||Object.values(parsed).some(x=>!['string','boolean','number'].includes(typeof x)||typeof x==='string'&&x.length>48)))return null;
   if(k==='discordia:rooms'&&(!Array.isArray(parsed)||parsed.length>12||parsed.some(r=>!r||typeof r!=='object'||Object.keys(r).some(x=>!['id','name','lastUsed'].includes(x))||typeof r.id!=='string'||!/^[a-z0-9]{7}$/i.test(r.id)||typeof r.name!=='string'||r.name.length>64||!Number.isSafeInteger(r.lastUsed)||r.lastUsed<0)))return null;
   if(k==='discordia:user-sections'&&(Array.isArray(parsed)||Object.keys(parsed).some(x=>!['create','join','recent','settings'].includes(x))||Object.values(parsed).some(x=>typeof x!=='boolean')))return null;
  }catch{return null;}out[k]=v;
 }
 return out;
}
