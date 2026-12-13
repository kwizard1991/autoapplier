import { mkdir, writeFile, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { candidateId, normalizeIdentity, httpUrl, validateQueue } from '../shared/contracts.mjs';
import { boundedRead, collectSource, loadLeads } from './sources.mjs';
import { rootedPath, outputPath, samePath } from './paths.mjs';
import { validateAutomatic, resolveAutomatic } from './automatic.mjs';
import { locationMatches } from './locations.mjs';

function keys(object, allowed, label) {
  if (!object || typeof object !== 'object' || Array.isArray(object)) throw new Error(`${label} must be an object`);
  for (const key of Object.keys(object)) if (!allowed.includes(key)) throw new Error(`Unknown ${label} key: ${key}`);
}
function list(value, label) {
  if (!Array.isArray(value) || !value.length || value.some(x => typeof x !== 'string' || !x.trim())) throw new Error(`${label} must be a nonempty string array`);
}
export function validateConfig(input) {
  keys(input, ['version','sources','filters','timeoutMs','maxLeads','maxPostings','maxResponseBytes','stateDir','automatic'], 'config');
  if (input.version !== 1) throw new Error('Unsupported discovery config version');
  const config = {timeoutMs:10000,maxLeads:1000,maxPostings:10000,maxResponseBytes:10_000_000,stateDir:'state/discovery',sources:[],...input};
  config.automatic = validateAutomatic(input.automatic);
  for (const [key,max] of Object.entries({timeoutMs:120000,maxLeads:100000,maxPostings:100000,maxResponseBytes:50_000_000})) {
    if (!Number.isSafeInteger(config[key]) || config[key] < 1 || config[key] > max) throw new Error(`Invalid ${key}`);
  }
  if (typeof config.stateDir !== 'string' || !config.stateDir.trim()) throw new Error('Invalid stateDir');
  if (!/^state[\\/]discovery(?:[\\/]|$)/u.test(config.stateDir) || config.stateDir.split(/[\\/]/u).includes('..')) throw new Error('stateDir must remain under state/discovery');
  if (!Array.isArray(config.sources) || config.sources.length > 1000) throw new Error('sources must be an array within 1000 sources');
  const companies = new Set();
  for (const source of config.sources) {
    keys(source, ['company','kind','file','board','careersUrl','allowedHosts'], 'source');
    if (typeof source.company !== 'string' || !source.company.trim()) throw new Error('Source company required');
    if (companies.has(normalizeIdentity(source.company))) throw new Error('Duplicate company source mapping');
    companies.add(normalizeIdentity(source.company));
    httpUrl(source.careersUrl, 'careersUrl');
    if (!['file','greenhouse'].includes(source.kind)) throw new Error('Unsupported source kind');
    if (source.kind === 'file' && (typeof source.file !== 'string' || !source.file.trim())) throw new Error('Source file required');
    if (source.kind === 'greenhouse' && (typeof source.board !== 'string' || !/^[a-zA-Z0-9_-]+$/u.test(source.board))) throw new Error('Invalid Greenhouse board');
    source.allowedHosts ??= source.kind === 'greenhouse' ? ['boards.greenhouse.io','job-boards.greenhouse.io'] : [];
    list(source.allowedHosts, 'allowedHosts');
    for (const host of source.allowedHosts) if (httpUrl(`https://${host}`).host !== host.toLowerCase() || host.includes('/') || host.includes('@')) throw new Error('allowedHosts must contain exact hostnames with optional ports');
  }
  config.filters ??= {};
  keys(config.filters, ['locations','titleIncludes','languages','maxAgeDays'], 'filters');
  for (const key of ['locations','titleIncludes','languages']) if (config.filters[key] !== undefined) list(config.filters[key], key);
  if (config.filters.maxAgeDays !== undefined && (!Number.isFinite(config.filters.maxAgeDays) || config.filters.maxAgeDays <= 0)) throw new Error('Invalid maxAgeDays');
  return config;
}
function screen(posting, source, filters, now) {
  if (typeof posting.language !== 'string' || (posting.description !== undefined && typeof posting.description !== 'string')) return 'invalid structured posting evidence';
  if (posting.closed === true || ['closed','expired','inactive'].includes(normalizeIdentity(posting.status))) return 'posting closed or expired';
  let url;
  try { url = httpUrl(posting.url); } catch { return 'invalid official application URL'; }
  if (/(^|\.)linkedin\.com$/u.test(url.hostname)) return 'LinkedIn is not an official application target';
  if (!source.allowedHosts.map(x => x.toLowerCase()).includes(url.host.toLowerCase())) return 'application host is not allowlisted';
  if (posting.germanRequired !== false) return posting.germanRequired === true ? 'German required' : 'German requirement evidence missing';
  if (!(filters.languages ?? ['en']).map(normalizeIdentity).includes(normalizeIdentity(posting.language))) return 'language evidence missing or unsupported';
  if (filters.locations && !filters.locations.map(normalizeIdentity).includes(normalizeIdentity(posting.location))) return 'location rejected';
  if (filters.titleIncludes && !filters.titleIncludes.some(x => normalizeIdentity(posting.title).includes(normalizeIdentity(x)))) return 'title rejected';
  if (filters.maxAgeDays !== undefined) {
    const time = typeof posting.publishedAt === 'string' ? Date.parse(posting.publishedAt) : NaN;
    if (!Number.isFinite(time) || time > now || now - time > filters.maxAgeDays * 86400000) return 'freshness unknown or outside configured age';
  }
  return null;
}
export async function atomicJson(file, value) {
  await mkdir(path.dirname(file), {recursive:true});
  const temporary = `${file}.${randomUUID()}.tmp`;
  try { await writeFile(temporary, `${JSON.stringify(value,null,2)}\n`, {flag:'wx'}); await rename(temporary,file); }
  finally { await rm(temporary,{force:true}); }
}

const titleKey = value => normalizeIdentity(value).replace(/[\p{P}\p{S}]+/gu,' ').replace(/\s+/gu,' ').trim();
function locations(posting) {
  return [...new Set([posting.location,...(Array.isArray(posting.locations)?posting.locations:[])].filter(x=>typeof x==='string'&&x.trim()))];
}
function automaticScreen(posting,source,filters,now) {
  let url;
  try {url=httpUrl(posting.url);} catch {return {reject:'invalid official application URL'};}
  if (/(^|\.)linkedin\.com$/u.test(url.hostname) || !source.allowedHosts?.map(x=>x.toLowerCase()).includes(url.host.toLowerCase())) return {reject:'application target is not employer-linked'};
  if (posting.closed===true || ['closed','expired','inactive'].includes(normalizeIdentity(posting.status))) return {reject:'posting closed or expired'};
  if (posting.validThrough) {
    const expires=Date.parse(posting.validThrough);
    if (Number.isFinite(expires)&&expires<now) return {reject:'posting expired'};
  }
  if (posting.germanRequired===true) return {reject:'German required'};
  if (filters.locations&&!filters.locations.some(x=>locationMatches(x,posting.matchedLocation??posting.location))) return {reject:'location rejected'};
  if (filters.titleIncludes&&!filters.titleIncludes.some(x=>normalizeIdentity(posting.title).includes(normalizeIdentity(x)))) return {reject:'title rejected'};
  if (typeof posting.language==='string' && !(filters.languages??['en']).map(normalizeIdentity).includes(normalizeIdentity(posting.language))) return {reject:'language rejected'};
  const date=typeof posting.publishedAt==='string'?Date.parse(posting.publishedAt):NaN;
  if (Number.isFinite(date) && (date>now || (filters.maxAgeDays!==undefined&&now-date>filters.maxAgeDays*86400000))) return {reject:'freshness outside configured age'};
  const reasons=[];
  if (!Number.isFinite(date)) reasons.push('publication date unknown');
  if (typeof posting.language!=='string'||!posting.language.trim()) reasons.push('language unknown');
  if (posting.germanRequired!==false) reasons.push('German requirement unknown');
  return {reasons};
}

export async function discover({root,configFile,inputFile,outputFile}) {
  const configPath = await rootedPath(root,configFile), inputPath = await rootedPath(root,inputFile);
  const config = validateConfig(JSON.parse(await boundedRead(configPath,1_000_000)));
  const sourceFiles = [];
  for (const source of config.sources) if (source.kind === 'file') sourceFiles.push(await rootedPath(root,source.file));
  const statePath = await rootedPath(root,path.join(config.stateDir,'last-run.json'));
  const companyCachePath = await rootedPath(root,path.join(config.stateDir,'resolved-companies.json'));
  const protectedPaths=[configPath,inputPath,...sourceFiles];
  if (protectedPaths.some(file=>samePath(file,statePath)||samePath(file,companyCachePath))) throw new Error('Discovery checkpoint overlaps an input');
  const queuePath = await outputPath(root,outputFile,[...protectedPaths,statePath,companyCachePath]);
  const leads = await loadLeads(inputPath,config);
  const now = Date.now(), verifiedAt = new Date(now).toISOString();
  const queue = {version:1,generatedAt:verifiedAt,candidates:[],unresolved:[],diagnostics:[]};
  let companyCache={version:1,entries:[]};
  if(config.automatic.enabled) {
    try {
      const saved=JSON.parse(await boundedRead(companyCachePath,config.maxResponseBytes));
      if(saved.version!==1||!Array.isArray(saved.entries)||saved.entries.length>config.maxLeads) throw new Error('Invalid company cache');
      companyCache=saved;
    } catch(error) {if(error.code!=='ENOENT') queue.diagnostics.push({status:'cache_ignored',reason:'Company cache unreadable or invalid; resolving again'});}
  }
  const budget={remaining:config.automatic.maxRequests};
  const cache = new Map(), ids = new Set();
  for (const lead of leads) {
    let source = config.sources.find(s => normalizeIdentity(s.company) === normalizeIdentity(lead.company));
    const unresolved = reason => queue.unresolved.push({company:lead.company,title:lead.title,location:lead.location,reason});
    if (!source) {
      if(!config.automatic.enabled) {unresolved('automatic discovery disabled and no configured official company source');continue;}
      const saved=companyCache.entries.find(e=>e&&normalizeIdentity(e.company)===normalizeIdentity(lead.company));
      const savedTime=Date.parse(saved?.resolution?.verifiedAt);
      const cached=Number.isFinite(savedTime)&&savedTime<=now&&now-savedTime<config.automatic.cacheTtlHours*3600000?saved.resolution:undefined;
      let resolved;
      try {resolved=await resolveAutomatic({lead,config,cached,budget});}
      catch(error) {unresolved(`automatic discovery failed: ${error.message}`);continue;}
      for(const d of resolved.diagnostics??[]) queue.diagnostics.push({company:lead.company,...d});
      if(resolved.source&&resolved.cacheEntry) {
        companyCache.entries=companyCache.entries.filter(e=>e&&normalizeIdentity(e.company)!==normalizeIdentity(lead.company));
        companyCache.entries.push({company:lead.company,resolution:resolved.cacheEntry});
        companyCache.entries=companyCache.entries.slice(-config.maxLeads);
      }
      if(!resolved.source || !Array.isArray(resolved.postings) || !resolved.postings.length) {unresolved(resolved.reason??resolved.diagnostics?.find(d=>d.reason)?.reason??'official company or posting could not be verified');continue;}
      source=resolved.source;
      const matches=new Map();
      for(const p of resolved.postings) {
        if(!p||typeof p.title!=='string'||titleKey(p.title)!==titleKey(lead.title)) continue;
        const matchedLocation=locations(p).find(x=>locationMatches(lead.location,x));
        if(!matchedLocation) continue;
        let target;try{target=httpUrl(p.url);target.hash='';}catch{continue;}
        matches.set(target.href,{...p,url:target.href,matchedLocation,location:matchedLocation.split(',')[0].trim()});
      }
      if(matches.size!==1) {unresolved(matches.size?'ambiguous official role match':'no exact official role and location match');continue;}
      const posting=[...matches.values()][0];
      const screened=automaticScreen(posting,source,config.filters,now);
      if(screened.reject) {unresolved(screened.reject);continue;}
      const id=candidateId(source.company,posting.url);
      if(ids.has(id)) {unresolved('duplicate lead for official posting');continue;}
      ids.add(id);
      const date=typeof posting.publishedAt==='string'&&Number.isFinite(Date.parse(posting.publishedAt))?posting.publishedAt:null;
      queue.candidates.push({id,company:source.company,title:posting.title,location:posting.location,locations:locations(posting),url:posting.url,publishedAt:date,language:posting.language??null,germanRequired:posting.germanRequired??null,description:posting.description??'',screening:{status:screened.reasons.length?'needs-input':'passed',reasons:screened.reasons},provenance:{careersUrl:source.careersUrl,sourceUrl:posting.sourceUrl??resolved.sourceUrl,leadUrl:lead.leadUrl||null,verifiedAt,locationEvidence:{lead:lead.location,matched:posting.matchedLocation},evidence:posting.evidence??resolved.evidence??null}});
      continue;
    }
    if (!cache.has(source)) {
      try { cache.set(source, await collectSource(source,root,config)); }
      catch(error) { cache.set(source,{error:error.message}); queue.diagnostics.push({company:source.company,status:'error',reason:error.message}); }
    }
    const collected = cache.get(source);
    if (collected.error) { unresolved(`source unavailable: ${collected.error}`); continue; }
    const matches = collected.postings.filter(p => p && normalizeIdentity(p.title) === normalizeIdentity(lead.title) && normalizeIdentity(p.location) === normalizeIdentity(lead.location));
    if (matches.length !== 1) { unresolved(matches.length ? 'ambiguous official role match' : 'no exact official role match (unmatched or expired)'); continue; }
    const posting = matches[0]; const reason = screen(posting,source,config.filters,now);
    if (reason) { unresolved(reason); continue; }
    const id = candidateId(source.company,posting.url);
    if (ids.has(id)) { unresolved('duplicate lead for official posting'); continue; }
    ids.add(id);
    queue.candidates.push({id,company:source.company,title:posting.title,location:posting.location,url:posting.url,publishedAt:posting.publishedAt ?? null,language:posting.language,germanRequired:posting.germanRequired,description:posting.description ?? '',provenance:{careersUrl:source.careersUrl,sourceUrl:collected.sourceUrl,leadUrl:lead.leadUrl || null,verifiedAt}});
  }
  validateQueue(queue);
  if(config.automatic.enabled) await atomicJson(companyCachePath,companyCache);
  await atomicJson(queuePath,queue);
  await atomicJson(statePath,{version:1,generatedAt:verifiedAt,input:inputPath,output:queuePath,candidates:queue.candidates.length,unresolved:queue.unresolved.length,diagnostics:queue.diagnostics});
  return queue;
}
