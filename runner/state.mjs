import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import {localPath,readJSON,strict} from './config.mjs';

export function atomicJSON(file,value) {
  fs.mkdirSync(path.dirname(file),{recursive:true});
  const temp=file+'.'+randomUUID()+'.tmp';
  const fd=fs.openSync(temp,'wx');
  try {fs.writeFileSync(fd,JSON.stringify(value,null,2)+'\n');fs.fsyncSync(fd);} finally{fs.closeSync(fd);}
  fs.renameSync(temp,file);
}
export function acquireLock(root) {
  const file=localPath(root,'state/.application.lock');fs.mkdirSync(path.dirname(file),{recursive:true});
  let fd;try{fd=fs.openSync(file,'wx');}catch(e){if(e.code==='EEXIST')throw new Error('Application lock exists; inspect active process and manually clear stale lock');throw e;}
  fs.writeFileSync(fd,JSON.stringify({pid:process.pid,startedAt:new Date().toISOString()}));fs.closeSync(fd);
  return ()=>fs.unlinkSync(file);
}
export function openState(root,dir) {
  const file=localPath(root,dir+'/state.json');
  const state=fs.existsSync(file)?readJSON(file):{version:1,records:{},receipts:[]};
  strict(state,['version','records','receipts'],'state');
  if(state.version!==1||!state.records||typeof state.records!=='object'||Array.isArray(state.records)||!Array.isArray(state.receipts))throw new Error('Invalid application state');
  state.records=Object.assign(Object.create(null),state.records);
  const statuses=['discovered','screened','prepared','checked','filled','submitting','submitted','submission-unknown','needs-input','rejected'];
  for(const record of Object.values(state.records))if(!record||typeof record.company!=='string'||!statuses.includes(record.status))throw new Error('Invalid application record');
  for(const receipt of state.receipts)if(!receipt||typeof receipt.company!=='string'||typeof receipt.url!=='string'||!Number.isFinite(Date.parse(receipt.submittedAt))||typeof receipt.reconciled!=='boolean')throw new Error('Invalid submission receipt');
  for(const record of Object.values(state.records))if(record.status==='submitting'){record.status='submission-unknown';record.reason='Interrupted after submission boundary; manual reconciliation required';}
  const save=()=>atomicJSON(file,state);save();return {state,save};
}
export function registeredStates(root,dir){
  const file=localPath(root,'state/.application-registry.json');
  const registry=fs.existsSync(file)?readJSON(file):{version:1,stateDirs:[]};
  strict(registry,['version','stateDirs'],'application registry');
  if(registry.version!==1||!Array.isArray(registry.stateDirs)||registry.stateDirs.some(d=>typeof d!=='string'||!/^state\/application(?:\/[a-zA-Z0-9_-]+)*$/.test(d)))throw new Error('Invalid application registry');
  if(!registry.stateDirs.includes(dir)){registry.stateDirs.push(dir);atomicJSON(file,registry);}
  return registry.stateDirs.map(d=>openState(root,d));
}
