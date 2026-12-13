import { createTransport, safeUrl } from './web.mjs';
import { parsePage, companyIdentity, extractPostings, identity } from './extract.mjs';
import { atsEndpoint, extractATS } from './ats.mjs';

const defaults={enabled:true,searchUrl:'https://html.duckduckgo.com/html/',maxRequests:24,maxPages:12,maxDepth:3,maxSearchResults:6,maxRedirects:4,cacheTtlHours:24,allowLoopback:false};
export function validateAutomatic(input={}) {
 if(!input||typeof input!=='object'||Array.isArray(input))throw Error('automatic must be an object');
 for(const key of Object.keys(input))if(!Object.hasOwn(defaults,key))throw Error(`Unknown automatic setting: ${key}`);
 const result={...defaults,...input};
 for(const key of ['enabled','allowLoopback'])if(typeof result[key]!=='boolean')throw Error(`automatic.${key} must be boolean`);
 result.searchUrl=safeUrl(result.searchUrl);
 const bounds={maxRequests:[1,100],maxPages:[1,100],maxDepth:[0,8],maxSearchResults:[1,20],maxRedirects:[0,10],cacheTtlHours:[0,720]};
 for(const [key,[min,max]]of Object.entries(bounds))if(!Number.isInteger(result[key])||result[key]<min||result[key]>max)throw Error(`automatic.${key} must be between ${min} and ${max}`);
 return result;
}
function searchResults(response,limit) {
 let links;
 try {const data=JSON.parse(response.text);if(Array.isArray(data.results))links=data.results;}catch{}
 links??=parsePage(response.text,response.url).links;
 const result=[];
 for(const item of links){try{
  let candidate=safeUrl(item.url,response.url);const parsed=new URL(candidate);
  // Public HTML search uses redirect wrappers containing the destination URL.
  if(parsed.searchParams.has('uddg'))candidate=safeUrl(parsed.searchParams.get('uddg'));
  if(new URL(candidate).origin===new URL(response.url).origin&&!response.type.includes('json'))continue;
  if(!result.includes(candidate))result.push(candidate);
 }catch{}if(result.length>=limit)break;}
 return result;
}
const careersLink=link=>/career|vacanc|stellen|jobs|join[- /]?us|work[- /]?with/i.test(link.title+' '+new URL(link.url).pathname);
function editorialUrl(value){const url=new URL(value);return url.hostname.split('.').some(label=>/^(?:blogs?|news|newsroom|editorial)$/.test(label))||/\/(?:blogs?|news|newsroom|category|categories|authors?|feeds?|staff-profiles?|interviews?)(?:\/|$)/i.test(url.pathname);}
function relevantLink(link,lead){const path=new URL(link.url).pathname;
 if(editorialUrl(link.url))return false;
 if(/\/(?:careers?|jobs)\/(?:benefits|teams|locations|culture|values|life|faq|about|diversity)(?:\/|$)/i.test(path))return false;
 return careersLink(link)||identity(link.title).includes(identity(lead.title))||/\/(?:positions?|openings?|requisitions?)\//i.test(path);}
function frontierPriority(item,lead){
 if(item.adapter)return 100;
 const title=identity(item.title),target=identity(lead.title),location=identity(lead.location),path=new URL(item.url).pathname;
 if(target&&title.includes(target))return 90;
 if(/\/(?:positions?|jobs|requisitions?)\/[^/]+/i.test(path))return 80+(location&&title.includes(location)?5:0);
 if(/\/(?:listings?|search|open-positions?|openings?)(?:\/|$)/i.test(path))return 60;
 return 20;
}
export async function resolveAutomatic({lead,config,cached,budget}) {
 const automatic=validateAutomatic(config.automatic);config={timeoutMs:10000,maxResponseBytes:2_000_000,maxPostings:1000,...config,automatic};
 const diagnostics=[];let requestsUsed=0;
 const messages=()=>diagnostics.map(reason=>typeof reason==='string'?{status:'unavailable',reason}:reason);
 const empty=()=>({source:null,postings:[],sourceUrl:null,diagnostics:messages(),cacheEntry:null,requestsUsed});
 if(!automatic.enabled){diagnostics.push('Automatic lookup disabled');return empty();}
 const rawGet=createTransport(config);const responses=new Map();
 const get=async url=>{url=safeUrl(url);if(responses.has(url))return responses.get(url);try{const response=await rawGet(url,budget);responses.set(url,response);return response;}finally{requestsUsed=rawGet.requestsUsed;}};
 let seeds=[];const addSeed=value=>{try{const url=safeUrl(value);if(!seeds.includes(url))seeds.push(url);}catch(error){diagnostics.push(`Invalid company hint: ${error.message}`);}};
 const cacheFresh=cached&&identity(cached.company)===identity(lead.company)&&Number.isFinite(Date.parse(cached.verifiedAt))&&Date.now()-Date.parse(cached.verifiedAt)<automatic.cacheTtlHours*3600000;
 if(cacheFresh&&cached.companyUrl)addSeed(cached.companyUrl);
 else if(cached)diagnostics.push('Cached company resolution stale or invalid; discovering again');
 if(lead.companyUrl)addSeed(lead.companyUrl);
 if(lead.careersUrl)addSeed(lead.careersUrl);
 // Revalidated cache still follows the observed employer chain; stored ATS URLs alone are never trusted.
 if(!cacheFresh){try{const search=new URL(automatic.searchUrl);search.searchParams.set('q',`${lead.company} official careers`);seeds.push(...searchResults(await get(search.href),automatic.maxSearchResults));}catch(error){diagnostics.push(`Search unavailable: ${error.message}`);}}
 seeds=[...new Set(seeds)].filter(url=>!editorialUrl(url)).slice(0,automatic.maxSearchResults+2);
 const verified=[];
 for(const seed of seeds){
  if(verified.some(site=>new URL(site.response.url).origin===new URL(seed).origin))continue;
  try {const response=await get(seed);const page=parsePage(response.text,response.url);const basis=companyIdentity(page,lead.company,response.url);
   if(basis)verified.push({response,page,basis});else diagnostics.push(`Employer identity unverified at ${response.url}`);
  }catch(error){diagnostics.push(`Company page unavailable at ${seed}: ${error.message}`);}
 }
 if(verified.length!==1){diagnostics.push(verified.length?'Ambiguous company identity: multiple verified employer sites':'No verified employer site available');return empty();}
 const root=verified[0];const companyUrl=root.response.url;const queue=[{url:companyUrl,depth:0,chain:root.response.chain,initial:root}];const visited=new Set();const postings=[],listedPostings=[];let careersUrl=/\/(?:careers?|jobs)(?:\/|$)/i.test(new URL(companyUrl).pathname)?companyUrl:null,pages=0,incomplete=false;const allowedHosts=new Set([new URL(companyUrl).host]);
 while(queue.length&&pages<automatic.maxPages&&postings.length<config.maxPostings){
  queue.sort((a,b)=>frontierPriority(b,lead)-frontierPriority(a,lead));
  const item=queue.shift();if(visited.has(item.url))continue;visited.add(item.url);
  try {const response=item.initial?.response??await get(item.url);pages++;const page=item.initial?.page??parsePage(response.text,response.url);
   const chain=[...item.chain,...response.chain.filter(url=>item.chain.at(-1)!==url)];
   if(item.depth>0&&!careersUrl)careersUrl=response.url;
   allowedHosts.add(new URL(response.url).host);
   const evidence={company:lead.company,companyUrl,identityBasis:root.basis,linkChain:[...new Set(chain)],sourceUrl:response.url,verifiedAt:new Date().toISOString()};
   let extracted=extractPostings(page,lead.company,response.url,evidence,diagnostics);
   try{extracted.push(...extractATS(JSON.parse(response.text),response.url,evidence));}catch{}
   let confirmedCount=0;
   for(const posting of extracted){
    if(posting.declaredUrl){
     if(identity(posting.title)!==identity(lead.title))continue;
     listedPostings.push({...posting,url:posting.declaredUrl});
     if(item.depth>=automatic.maxDepth){incomplete=true;diagnostics.push(`Structured posting detail exceeds crawl depth at ${posting.declaredUrl}`);continue;}
     if(!visited.has(posting.declaredUrl))queue.push({url:posting.declaredUrl,title:posting.title,depth:item.depth+1,chain:evidence.linkChain,listed:true});
     continue;
    }
    confirmedCount++;allowedHosts.add(new URL(posting.url).host);postings.push({...posting,sourceUrl:response.url});
   }
   if(item.listed&&!confirmedCount){incomplete=true;diagnostics.push(`Declared posting detail contains no supported matching structured facts at ${response.url}`);}
   // A documented ATS API is another representation of the observed board/job,
   // so it consumes request/page budget without adding a guessed link hop.
   const endpoint=atsEndpoint(response.url);if(endpoint&&!visited.has(endpoint))queue.push({url:endpoint,depth:item.depth,chain:evidence.linkChain,adapter:true});
   if(item.depth>=automatic.maxDepth){if(!endpoint&&page.links.some(link=>relevantLink(link,lead)&&!visited.has(link.url)&&!evidence.linkChain.includes(link.url)))incomplete=true;continue;}
   const exactLinks=page.links.filter(link=>identity(link.title).includes(identity(lead.title)));
   const detail=/\/(?:positions?|jobs)\/[^/]+/i.test(new URL(response.url).pathname)||extracted.length>0;
   const links=page.links.filter(link=>{
    const path=new URL(link.url).pathname;
    const locale=path.match(/^\/([a-z]{2}(?:-[a-z]{2})?)\/careers/i)?.[1];const currentLocale=new URL(companyUrl).pathname.match(/^\/([a-z]{2}(?:-[a-z]{2})?)\/careers/i)?.[1];
    if(locale&&currentLocale&&locale.toLowerCase()!==currentLocale.toLowerCase())return false;
    if(exactLinks.includes(link))return true;
    if(detail&&/\/(?:jobs|positions?)\//i.test(path)){
     const label=identity(link.title),location=identity(lead.location);
     if(/^remote\b/.test(label)&&location&&label!==location&&!location.includes(label)&&!label.includes(location))return false;
     return true;
    }
    if(detail)return false;
    if(exactLinks.length&&/\/(?:jobs|positions?)\/[^/]+/i.test(path))return false;
    return true;
   }).toSorted((a,b)=>Number(identity(b.title).includes(identity(lead.title)))-Number(identity(a.title).includes(identity(lead.title))));
   for(const link of links){if(!relevantLink(link,lead)||visited.has(link.url))continue;
    // External destinations require a careers/ATS link observed on this verified chain.
    if(new URL(link.url).origin!==new URL(response.url).origin&&!careersLink(link)&&identity(link.title)!==identity(lead.title))continue;
    if(queue.length<automatic.maxPages*4)queue.push({url:link.url,title:link.title,depth:item.depth+1,chain:evidence.linkChain});else incomplete=true;
   }
  }catch(error){incomplete=true;diagnostics.push(`Careers page unavailable at ${item.url}: ${error.message}`);}
 }
 if(queue.some(item=>!visited.has(item.url))){incomplete=true;diagnostics.push('Automatic crawl page/depth or posting limit reached');}
 if(incomplete)diagnostics.push('Incomplete careers traversal cannot establish a unique matching requisition');
 const byUrl=new Map();const conflicts=new Set();
 for(const posting of [...postings,...listedPostings.filter(listed=>postings.some(confirmed=>confirmed.url===listed.url))]){const prior=byUrl.get(posting.url);if(prior){
   const differs=identity(prior.title)!==identity(posting.title)||['requisitionId','language','germanRequired','publishedAt','validThrough'].some(key=>prior[key]!=null&&posting[key]!=null&&prior[key]!==posting[key])||(prior.locations.length&&posting.locations.length&&prior.locations.map(identity).sort().join('|')!==posting.locations.map(identity).sort().join('|'));
   if(differs){conflicts.add(posting.url);diagnostics.push(`Conflicting structured posting metadata at ${posting.url}`);}
   else {
    for(const key of ['requisitionId','language','germanRequired','publishedAt','validThrough'])if(prior[key]==null&&posting[key]!=null)prior[key]=posting[key];
    if(!prior.locations.length&&posting.locations.length){prior.locations=posting.locations;prior.location=posting.location;}
   }
  }else byUrl.set(posting.url,posting);}
 const unique=incomplete||conflicts.size?[]:[...byUrl.values()];
 if(!unique.length)diagnostics.push('No supported structured JobPosting found; JavaScript-only or unsupported careers content may require another source');
 careersUrl??=companyUrl;
 const source={company:lead.company,careersUrl,allowedHosts:[...allowedHosts]};
 return {source,postings:unique,sourceUrl:unique[0]?.sourceUrl??careersUrl,diagnostics:messages(),requestsUsed,cacheEntry:{company:lead.company,companyUrl,careersUrl,verifiedAt:new Date().toISOString(),linkChain:unique[0]?.evidence.linkChain??[companyUrl]}};
}
