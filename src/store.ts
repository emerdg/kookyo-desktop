import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {app} from 'electron';
import {safeBackup} from './security';
const filePath=(origin:string)=>path.join(app.getPath('userData'),'storage-v2-'+createHash('sha256').update(origin).digest('hex').slice(0,24)+'.json');
export function loadBackup(origin:string):Record<string,string>{
 try{const value=JSON.parse(fs.readFileSync(filePath(origin),'utf8'));if(value.origin!==origin)return {};return safeBackup(value.localStorage)??{};}catch{return {};}
}
export function saveBackup(origin:string,data:Record<string,string>):void {
 const safe=safeBackup(data);if(!safe)return;
 try{const file=filePath(origin);fs.mkdirSync(path.dirname(file),{recursive:true,mode:0o700});const tmp=file+'.tmp';fs.writeFileSync(tmp,JSON.stringify({origin,savedAt:new Date().toISOString(),localStorage:safe}),{mode:0o600});fs.chmodSync(tmp,0o600);fs.renameSync(tmp,file);}catch{/* preserve existing backup on write failure */}
}
