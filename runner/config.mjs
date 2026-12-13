import fs from 'node:fs';
import path from 'node:path';

export function strict(value, keys, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label} must be an object`);
  for (const key of Object.keys(value)) if (!keys.includes(key)) throw new Error(`Unknown ${label} property: ${key}`);
}
export function localPath(root, name) {
  if (typeof name !== 'string' || !name || path.isAbsolute(name)) throw new Error('Path must be relative to root');
  const resolved = path.resolve(root, name);
  const inside = p => { const r = path.relative(root,p); return r === '' || (!r.startsWith('..') && !path.isAbsolute(r)); };
  if (!inside(resolved)) throw new Error('Path escapes root');
  let current = resolved;
  while (!fs.existsSync(current)) { const parent = path.dirname(current); if (parent === current) break; current=parent; }
  if (!inside(fs.realpathSync(current))) throw new Error('Path symlink escapes root');
  return resolved;
}
export function readJSON(file) { return JSON.parse(fs.readFileSync(file,'utf8')); }
export const example = {version:1,autoSubmit:false,weeklyCap:1,maxPerRun:1,stateDir:'state/application',trackerFile:'tracker-MASTER.json',filters:{locations:['Example City'],languages:['en'],maxAgeDays:30},applications:{},browser:{adapter:'playwright',headless:true,mappingFile:'mapping.json'},model:{adapter:'none'}};
export function loadConfig(root,file) {
  const c=readJSON(localPath(root,file));
  strict(c,[...Object.keys(example),'preparation','history'],'configuration');
  if (c.version!==1 || typeof c.autoSubmit!=='boolean') throw new Error('Configuration version 1 and explicit boolean autoSubmit required');
  for (const k of ['weeklyCap','maxPerRun']) if (!Number.isInteger(c[k]) || c[k]<1 || c[k]>50) throw new Error(`${k} must be 1..50`);
  for (const k of ['stateDir','trackerFile']) localPath(root,c[k]);
  if(!/^state\/application(?:\/[a-zA-Z0-9_-]+)*$/.test(c.stateDir))throw new Error('stateDir must be state/application or a named descendant');
  if (c.trackerFile!=='tracker-MASTER.json') throw new Error('trackerFile must be tracker-MASTER.json for public tracker CLI');
  strict(c.filters,['locations','languages','maxAgeDays'],'filters');
  for (const k of ['locations','languages']) if (!Array.isArray(c.filters[k]) || !c.filters[k].length || c.filters[k].some(v=>typeof v!=='string'||!v.trim())) throw new Error(`filters.${k} requires strings`);
  if (!Number.isFinite(c.filters.maxAgeDays)||c.filters.maxAgeDays<=0) throw new Error('maxAgeDays must be positive');
  strict(c.applications,Object.keys(c.applications||{}),'applications');
  for (const a of Object.values(c.applications)) {
    strict(a,['answers','documents','reviewed'],'application'); strict(a.answers,Object.keys(a.answers||{}),'answers');
    if (Object.values(a.answers).some(v=>!['string','boolean','number'].includes(typeof v))) throw new Error('Answers must be factual scalar values');
    if(c.preparation?.mode==='automatic') {
      if(a.documents!==undefined||a.reviewed!==undefined)throw new Error('Automatic preparation cannot claim supplied review');
    }else{
      if (!Array.isArray(a.documents)||a.documents.some(v=>typeof v!=='string')||typeof a.reviewed!=='boolean') throw new Error('Invalid reviewed documents');
      a.documents.forEach(v=>localPath(root,v));
    }
  }
  if(c.preparation!==undefined){
    strict(c.preparation,['mode','factsFile','profileFile','voiceFile','archetype','coverLetter'],'preparation');
    if(c.preparation.mode!=='automatic'||typeof c.preparation.coverLetter!=='boolean'||!['auto','leadership','ic','founder'].includes(c.preparation.archetype))throw new Error('Invalid preparation policy');
    for(const k of ['factsFile','profileFile','voiceFile'])localPath(root,c.preparation[k]);
  }
  if(c.history!==undefined){
    strict(c.history,['decisionFiles','aliasesFile'],'history');
    if(c.history.decisionFiles!==undefined){if(!Array.isArray(c.history.decisionFiles)||c.history.decisionFiles.some(v=>typeof v!=='string'))throw new Error('Invalid history decision files');c.history.decisionFiles.forEach(v=>localPath(root,v));}
    if(c.history.aliasesFile!==undefined)localPath(root,c.history.aliasesFile);
  }
  strict(c.browser,['adapter','headless','mappingFile','timeoutMs','allowedHosts'],'browser');
  if(!['playwright','automatic'].includes(c.browser.adapter)||typeof c.browser.headless!=='boolean') throw new Error('Unsupported browser adapter');
  if(c.browser.adapter==='playwright')localPath(root,c.browser.mappingFile);
  else if(c.preparation?.mode!=='automatic')throw new Error('Automatic browser requires automatic preparation');
  if(c.browser.allowedHosts!==undefined&&(!Array.isArray(c.browser.allowedHosts)||c.browser.allowedHosts.some(v=>typeof v!=='string'||!v||!/^([a-z0-9-]+\.)*[a-z0-9-]+$/i.test(v))))throw new Error('Invalid browser hosts');
  if(c.browser.timeoutMs!==undefined&&(!Number.isInteger(c.browser.timeoutMs)||c.browser.timeoutMs<1||c.browser.timeoutMs>120000))throw new Error('Invalid browser timeout');
  strict(c.model,['adapter','endpoint','model','apiKeyEnv','timeoutMs','maxRequests','maxResponseBytes','maxTokens'],'model');
  if(!['none','manual','http'].includes(c.model.adapter))throw new Error('Unsupported model adapter');
  return c;
}
