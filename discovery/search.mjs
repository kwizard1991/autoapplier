import path from 'node:path';
import { lstat, mkdir, open, readFile, unlink } from 'node:fs/promises';
import { parse } from 'parse5';
import { createTransport, safeUrl } from './web.mjs';
import { rootedPath } from './paths.mjs';

const defaultQueries = [
  '("Head of AI" OR "Head of Data Science" OR "AI Lead" OR "Engineering Manager AI" OR "Founding AI Engineer" OR "Founder in Residence")',
  '("AI Engineer" OR "LLM Engineer" OR "Applied AI Engineer" OR "Forward Deployed Engineer")',
];
const allowedOptions = new Set(['root','output','queries','locations','sources','searchUrl','maxRequests','maxResultsPerQuery','timeoutMs','maxResponseBytes','allowLoopback','planOnly']);
const bounds = {maxRequests:[1,1000],maxResultsPerQuery:[1,50],timeoutMs:[100,60000],maxResponseBytes:[1024,10000000]};

function strings(value, label, maximum = 100) {
  if (!Array.isArray(value) || !value.length || value.length > maximum || [...value].some(x => typeof x !== 'string' || !x.trim() || x.length > 2000)) {
    throw new Error(`${label} must be a bounded nonempty string array`);
  }
  return [...new Set(value.map(x => x.trim()))];
}

async function catalog() {
  const data = JSON.parse(await readFile(new URL('./search-sources.json', import.meta.url), 'utf8'));
  if (data.version !== 1 || !Array.isArray(data.sources) || !data.sources.length) throw new Error('Invalid search source catalog');
  const ids = new Set();
  for (const source of data.sources) {
    if (!source || typeof source.id !== 'string' || !/^[a-z0-9-]+$/.test(source.id) || ids.has(source.id)) throw new Error('Invalid or duplicate search source ID');
    ids.add(source.id);
    for (const key of ['name','category','nativeUrl','accessNotes','workaround']) if (typeof source[key] !== 'string' || !source[key].trim()) throw new Error(`Missing source ${key}`);
    safeUrl(source.nativeUrl);
    source.hosts = strings(source.hosts, 'source hosts', 10).map(host => {
      const url = new URL(`https://${host}`);
      if (url.hostname !== host.toLowerCase() || url.host !== url.hostname || url.pathname !== '/' || url.search || url.hash || url.username || url.password) throw new Error('Source hosts must be exact hostnames');
      return url.hostname;
    });
  }
  return data.sources;
}

async function destinations(root, output) {
  if (typeof output !== 'string') throw new Error('Search output required');
  if (output.includes('\\')) throw new Error('Search output must use forward slash separators under state/discovery/');
  const parts = output.split(/[\\/]/).filter(x => x && x !== '.');
  if (parts[0] !== 'state' || parts[1] !== 'discovery' || parts.length < 3 || !output.endsWith('.json')) throw new Error('Search output must be a JSON file under state/discovery/');
  // Use ordinary portable names: Windows aliases and streams must never become
  // alternate spellings of protected files, even when planning on another OS.
  if (parts.some(segment => /[<>:"|?*\u0000-\u001f]|[. ]$/.test(segment)
    || /^(?:con|prn|aux|nul|conin\$|conout\$|com[1-9\u00b9\u00b2\u00b3]|lpt[1-9\u00b9\u00b2\u00b3])$/i.test(segment.split('.')[0].replace(/ +$/, '')))) {
    throw new Error('Search output requires ordinary portable file and directory names');
  }
  const target = await rootedPath(root, output);
  const report = await rootedPath(root, output.replace(/\.json$/, '.run.json'));
  if (parts.some(segment => ['last-run.json','resolved-companies.json','search-sources.json'].includes(segment.toLowerCase()))) throw new Error('Search output overlaps a protected discovery file');
  for (const file of [target, report]) {
    try { await lstat(file); throw new Error('Refusing to overwrite an existing search output or report'); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  return {target, report};
}

function htmlResults(html, base) {
  const document = parse(html), results = [];
  let explicitEmpty = false;
  const attributes = node => Object.fromEntries((node.attrs ?? []).map(a => [a.name,a.value]));
  const descendants = function*(root) {
    const pending = [root];
    while (pending.length) {
      const node = pending.pop();
      if (['script','style','template'].includes(node.nodeName)) continue;
      yield node;
      for (let i = (node.childNodes ?? []).length - 1; i >= 0; i--) pending.push(node.childNodes[i]);
    }
  };
  const text = node => [...descendants(node)].map(item => item.value ?? '').join(' ').trim();
  const nodes = [...descendants(document)], info = new Map(), byUrl = new Map();
  for (const node of nodes) {
    const attrs = attributes(node), classes = (attrs.class ?? '').split(/\s+/);
    const item = {attrs,classes,count:0,sole:null,previous:null,card:null};
    if (node.nodeName === 'a' && classes.includes('result__a') && attrs.href) {
      const raw = {url:attrs.href,title:text(node)};
      results.push(raw);item.count = 1;item.sole = raw;
      try {
        const url = canonicalResult(attrs.href,base);
        // A linked snippet can identify a unique result; duplicate anchors are ambiguous.
        byUrl.set(url,byUrl.has(url)?null:raw);
      } catch { /* Invalid links remain raw hits for the caller to reject. */ }
    }
    info.set(node,item);
    if (classes.some(x => ['no-results','no-results__message','result--no-result'].includes(x)) && /no (?:more )?results|no (?:documents|jobs|matches) found/i.test(text(node))) explicitEmpty = true;
  }
  // Index subtree identities once rather than searching a shared list per result.
  for (let i = nodes.length - 1; i >= 0; i--) {
    const item = info.get(nodes[i]);
    for (const child of nodes[i].childNodes ?? []) {
      const nested = info.get(child);
      if (!nested?.count) continue;
      item.sole = item.count || nested.count > 1 ? null : nested.sole;
      item.count = Math.min(2,item.count + nested.count);
    }
    if (item.count > 1) item.sole = null;
  }
  for (const node of nodes) {
    const item = info.get(node);
    const isCard = node.nodeName === 'article' || item.classes.some(value => ['result','result__body','web-result'].includes(value));
    item.card = isCard ? node : info.get(node.parentNode)?.card;
    let previous = null;
    for (const child of node.childNodes ?? []) {
      if (info.has(child)) info.get(child).previous = previous;
      if (child.tagName || child.nodeName === '#text' && child.value.trim()) previous = child;
    }
    if (!item.classes.includes('result__snippet')) continue;
    let raw = null;
    if (item.attrs.href) {
      try { raw = byUrl.get(canonicalResult(item.attrs.href,base)); } catch {}
    } else {
      raw = info.get(item.card)?.sole;
      if (!raw) {
        const adjacent = info.get(item.previous);
        // Plain sibling pairs and title wrappers establish adjacency. Other
        // layouts stay unassociated, with their original HTML retained in the cell.
        if (item.previous?.nodeName === 'a' || /^h[1-6]$/.test(item.previous?.nodeName ?? '') || adjacent?.classes.includes('result__body')) raw = adjacent?.sole;
      }
    }
    if (raw) {
      const snippet = text(node);
      if (raw.snippet === undefined) raw.snippet = snippet;
      else if (raw.snippet !== snippet) raw.snippets = [...new Set([...(raw.snippets ?? [raw.snippet]),snippet])];
    }
  }
  if (!results.length && !explicitEmpty) throw new Error('Unrecognized HTML search response; native/browser search may still work');
  return results;
}

function resultsFrom(response) {
  const input = response.text.replace(/^\uFEFF/, '').trim();
  if (/json/i.test(response.type) || /^[\[{]/.test(input)) {
    let data;
    try { data = JSON.parse(input); } catch { throw new Error('Malformed JSON search response'); }
    if (!data || !Array.isArray(data.results)) throw new Error('Unsupported JSON search response; expected results array');
    return data.results;
  }
  return htmlResults(input,response.url);
}

function canonicalResult(input, base) {
  let url = new URL(safeUrl(input, base));
  if (/(^|\.)duckduckgo\.com$/.test(url.hostname) && url.searchParams.has('uddg')) url = new URL(safeUrl(url.searchParams.get('uddg')));
  url.hash = '';
  for (const name of [...url.searchParams.keys()]) if (/^utm_/i.test(name) || ['fbclid','gclid'].includes(name)) url.searchParams.delete(name);
  return url.href;
}

async function saveNew(root, output, files, leads, report) {
  const recheck = async () => {
    for (const [relative, expected] of [[output,files.target],[output.replace(/\.json$/, '.run.json'),files.report]]) {
      if (await rootedPath(root, relative) !== expected) throw new Error('Search output root changed during collection');
    }
  };
  // Collection can take time: validate parents again before creating any directories.
  await recheck();
  await mkdir(path.dirname(files.target), {recursive:true});
  // Recheck newly created directories before exclusive writes; existing data is never replaced.
  await recheck();
  const created = [];
  try {
    for (const [file, value] of [[files.target,leads],[files.report,report]]) {
      await recheck();
      const handle = await open(file, 'wx');
      created.push(file);
      try { await handle.writeFile(JSON.stringify(value,null,2)+'\n','utf8'); }
      finally { await handle.close(); }
    }
  } catch (error) {
    // A changed root must not redirect cleanup into a different destination either.
    for (const file of created) await recheck().then(() => unlink(file)).catch(() => {});
    throw error;
  }
}

/** Collect unverified leads and unresolved indexed hits; employer verification remains a separate stage. */
export async function searchJobs(options) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) throw new Error('Search options required');
  for (const key of Object.keys(options)) if (!allowedOptions.has(key)) throw new Error(`Unknown search option: ${key}`);
  const settings = {maxRequests:80,maxResultsPerQuery:5,timeoutMs:8000,maxResponseBytes:2000000,allowLoopback:false,planOnly:false,searchUrl:'https://html.duckduckgo.com/html/',...options};
  if (typeof settings.root !== 'string' || !settings.root.trim()) throw new Error('Search root required');
  for (const [key,[min,max]] of Object.entries(bounds)) if (!Number.isSafeInteger(settings[key]) || settings[key] < min || settings[key] > max) throw new Error(`Invalid ${key}: expected integer ${min}..${max}`);
  for (const key of ['allowLoopback','planOnly']) if (typeof settings[key] !== 'boolean') throw new Error(`${key} must be boolean`);
  settings.searchUrl = safeUrl(settings.searchUrl);
  const sources = await catalog();
  const selectedIds = settings.sources === undefined ? sources.map(x => x.id) : strings(settings.sources,'sources');
  if (selectedIds.some(id => !sources.some(source => source.id === id))) throw new Error('Unknown search source ID');
  const selected = selectedIds.map(id => sources.find(source => source.id === id));
  const queries = strings(settings.queries === undefined ? defaultQueries : settings.queries,'queries');
  const locations = strings(settings.locations === undefined ? ['Berlin','Germany remote'] : settings.locations,'locations');
  if (selected.length * queries.length * locations.length > 1000) throw new Error('Search plan exceeds 1000 query cells');
  const files = await destinations(settings.root,settings.output);
  const report = {
    version:1,kind:'discovery-source-search',createdAt:new Date().toISOString(),planOnly:settings.planOnly,
    verification:'unverified discovery only; original employer posting verification is required before application queue export',
    requiredScreening:{publication:'30-day original employer publication window; an update or indexing date is insufficient',german:'German-required postings excluded; unknown requirements remain unresolved',location:'Berlin or Germany-eligible remote; remote alone does not establish work eligibility',duplicates:'Check existing applications and dead leads before recommendation'},
    provider:settings.searchUrl,sources:selected,limits:{maxRequests:settings.maxRequests,maxResultsPerQuery:settings.maxResultsPerQuery,timeoutMs:settings.timeoutMs,maxResponseBytes:settings.maxResponseBytes},
    cells:[],rawHits:[],unresolved:[],rejectedHits:[],requestsUsed:0,coverageComplete:false,status:'planned',
  };
  for (const source of selected) for (const query of queries) for (const location of locations) {
    const domains = source.hosts.map(host => `site:${host}`).join(' OR ');
    report.cells.push({id:report.cells.length,sourceId:source.id,query,location,searchQuery:`(${domains}) ${query} ${location}`,status:'planned',stage:'search_provider',truncated:false});
  }
  if (settings.planOnly) return {leads:[],report};
  const budget = {remaining:settings.maxRequests}, byUrl = new Map();
  for (const cell of report.cells) {
    const source = selected.find(item => item.id === cell.sourceId);
    if (budget.remaining <= 0) {
      Object.assign(cell,{status:'skipped_budget',reason:'Shared search request budget exhausted before this query',workaround:'Run a new bounded search for the remaining sources/queries or increase the explicitly configured budget'});
      continue;
    }
    try {
      const endpoint = new URL(settings.searchUrl);
      endpoint.searchParams.set('q',cell.searchQuery);
      const get = createTransport({timeoutMs:settings.timeoutMs,maxResponseBytes:settings.maxResponseBytes,automatic:{maxRequests:settings.maxRequests,maxRedirects:4,allowLoopback:settings.allowLoopback}});
      const response = await get(endpoint.href,budget);
      cell.response = {url:response.url,type:response.type.includes('json')?'json':'html',text:response.text};
      const hits = resultsFrom(response);
      cell.resultCount = hits.length;
      cell.truncated = hits.length > settings.maxResultsPerQuery;
      let complete = 0, unresolved = 0;
      for (const [resultIndex,raw] of hits.slice(0,settings.maxResultsPerQuery).entries()) {
        const provenance = {sourceId:source.id,query:cell.searchQuery,searchLocation:cell.location,discoveredAt:report.createdAt,cellId:cell.id,resultIndex};
        report.rawHits.push({raw,provenance});
        let url;
        try {
          if (!raw || typeof raw.url !== 'string') throw new Error('Search hit has no URL');
          url = canonicalResult(raw.url,response.url);
          const hostname = new URL(url).hostname;
          if (!source.hosts.some(host => hostname === host || hostname.endsWith('.'+host))) throw new Error('Search result hostname is outside the configured source domain');
        } catch (error) {
          report.rejectedHits.push({sourceId:source.id,url:raw?.url ?? null,raw,provenance,reason:error.message});
          continue;
        }
        const valid = ['company','title','location'].every(key => typeof raw[key] === 'string' && raw[key].trim() && raw[key].length <= 2000);
        if (!valid) {
          report.unresolved.push({url,searchTitle:typeof raw.title === 'string'?raw.title:null,raw,provenance,reason:'Trustworthy company, job title and actual location must be normalized before employer verification'});
          unresolved++;
          continue;
        }
        const existing = byUrl.get(url);
        if (existing) existing.provenance.push(provenance);
        else byUrl.set(url,{company:raw.company.trim(),title:raw.title.trim(),location:raw.location.trim(),url,provenance:[provenance],screening:{status:'unverified'}});
        complete++;
      }
      Object.assign(cell,{status:complete?'ok':hits.length?'needs_normalization':'empty_unverified',completeHits:complete,unresolvedHits:unresolved});
      if (!hits.length) cell.reason = 'Recognized empty search response; indexed search does not prove the board has no matching jobs';
      else if (!complete) cell.reason = 'Search hits require factual normalization or failed source-host checks';
      if (!complete || cell.truncated) cell.workaround = source.workaround;
    } catch (error) {
      const blocked = error.code === 'ACCESS_BLOCKED';
      Object.assign(cell,{status:blocked?'blocked':'unavailable',reason:`Search provider: ${error.message}`,workaround:`Use the source's native page ${source.nativeUrl}. ${source.workaround}`});
    }
  }
  const leads = [...byUrl.values()];
  report.requestsUsed = settings.maxRequests-budget.remaining;
  report.coverageComplete = report.cells.every(cell => cell.status === 'ok' && !cell.truncated && cell.unresolvedHits === 0) && report.rejectedHits.length === 0;
  report.status = report.coverageComplete?'complete':'partial';
  report.counts = {leads:leads.length,unresolved:report.unresolved.length,rejected:report.rejectedHits.length};
  report.hasFailures = report.cells.some(cell => ['blocked','unavailable','skipped_budget'].includes(cell.status));
  await saveNew(settings.root,settings.output,files,leads,report);
  return {leads,report};
}
