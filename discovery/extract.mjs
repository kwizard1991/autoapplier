import { parse } from 'parse5';
import { safeUrl } from './web.mjs';
export const identity=value=>String(value??'').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu,' ').trim();
export function languageOf(value){
 const name=typeof value==='object'?(value?.alternateName??value?.name):value;
 if(typeof name!=='string')return null;
 const normalized=name.trim().toLowerCase();if(normalized==='english')return 'en';if(normalized==='german'||normalized==='deutsch')return 'de';
 return /^[a-z]{2,3}(?:[-_][a-z0-9]+)*$/i.test(normalized)?normalized.split(/[-_]/)[0]:null;
}
export function germanEvidence(description){
 const text=String(description??'').replace(/<[^>]*>/g,' ').replace(/\s+/g,' ');
 const optional=/\bgerman\s+(?:(?:is|language is)\s+)?(?:optional|not required|not necessary)|\bno german\s+(?:is\s+)?required/i.test(text);
 const withoutNegatives=text.replace(/\b(?:german\s+(?:(?:is|language is)\s+)?(?:optional|not required|not necessary)|no german\s+(?:is\s+)?required)/gi,'');
 if(/\bgerman\s+(?:is\s+)?(?:required|mandatory|essential)|\b(?:fluent|native|business[- ]fluent)\s+(?:in\s+)?german|\b(?:require|requires|requiring)\s+(?:fluent\s+)?german/i.test(withoutNegatives))return true;
 return optional?false:null;
}
const text=node=>(node.value??'')+(node.childNodes??[]).map(text).join(' ');
export function parsePage(html,url) {
 const document=parse(html);const links=[],structured=[];let title='',canonical=null;
 function walk(node){
  const attrs=Object.fromEntries((node.attrs??[]).map(a=>[a.name,a.value]));
  if(node.nodeName==='title')title=text(node).trim();
  if(node.nodeName==='a'&&attrs.href){try{links.push({url:safeUrl(attrs.href,url),title:text(node).trim()});}catch{}}
  if(node.nodeName==='link'&&attrs.rel?.split(/\s+/).includes('canonical')){try{canonical=safeUrl(attrs.href,url);}catch{}}
  if(node.nodeName==='script'&&attrs.type?.toLowerCase()==='application/ld+json'){try{structured.push(JSON.parse(text(node)));}catch{}}
  for(const child of node.childNodes??[])walk(child);
 }
 walk(document);
 const nodes=[];function flatten(value){if(Array.isArray(value))value.forEach(flatten);else if(value&&typeof value==='object'){nodes.push(value);if(value['@graph'])flatten(value['@graph']);}}
 structured.forEach(flatten);
 return {links,nodes,title,canonical};
}
export function hasType(node,type){return [node['@type']].flat().some(t=>t===type||t===`https://schema.org/${type}`||t===`http://schema.org/${type}`);}
export function companyIdentity(page,company,url) {
 const name=identity(company);const origin=new URL(url).origin;
 const organizations=page.nodes.filter(node=>hasType(node,'Organization')||hasType(node,'Corporation'));
 if(organizations.some(node=>node.name&&identity(node.name)!==name))return null;
 for(const node of page.nodes){if(!hasType(node,'Organization')&&!hasType(node,'Corporation'))continue;
  if(identity(node.name)!==name||typeof node.url!=='string'||!node.url.trim())continue;
  try{if(new URL(node.url,url).origin===origin)return 'Organization name and URL';}catch{}
 }
 // A complete brand title, plus the observed careers link, supports simple employer sites.
 const title=identity(page.title);const parts=page.title.split(/[|–—]/u).map(identity);
 const neutral=new Set(['home','official','official site','official website','careers','jobs','welcome']);
 const domainBrand=identity(new URL(url).hostname.split('.').at(-2)).replace(/ /g,'')===name.replace(/ /g,'');
 const brandCareers=domainBrand&&(title.startsWith(name+' careers')||title.startsWith(name+' jobs'));
 const brand=brandCareers||title===name||(parts.includes(name)&&parts.every(part=>part===name||neutral.has(part)));
 return domainBrand&&brand&&page.links.some(link=>/career|jobs|vacanc|stellen/i.test(link.title+' '+new URL(link.url).pathname))?'Brand title and careers link':null;
}
function locationsOf(job){
 const items=[job.jobLocation].flat().filter(Boolean);const output=[];
 for(const item of items){if(typeof item==='string'){output.push(item);continue;}const address=item.address??item;
  const country=typeof address.addressCountry==='object'?address.addressCountry.name:address.addressCountry;
  const parts=[address.addressLocality,address.addressRegion,country].filter(x=>typeof x==='string'&&x.trim());if(parts.length)output.push(parts.join(', '));else if(item.name)output.push(item.name);
 }
 if(job.jobLocationType==='TELECOMMUTE'&&!output.length)output.push('Remote');return output;
}
export function extractPostings(page,company,url,evidence,diagnostics) {
 const output=[];
 for(const job of page.nodes.filter(n=>hasType(n,'JobPosting'))){
  const organization=typeof job.hiringOrganization==='string'?job.hiringOrganization:job.hiringOrganization?.name;
  if(organization&&identity(organization)!==identity(company)){diagnostics.push(`Rejected hiringOrganization mismatch at ${url}`);continue;}
  if(typeof job.title!=='string'||!job.title.trim())continue;
  const locations=locationsOf(job);const postingUrl=url;let declaredUrl=null;
  // The fetched page establishes provenance. A structured URL may point at another employer.
  try{const declared=safeUrl(job.url??page.canonical??url,url);const candidate=new URL(declared),actual=new URL(url);
   if(candidate.origin!==actual.origin){diagnostics.push(`Rejected unlinked external structured posting URL at ${url}`);continue;}
   if(candidate.pathname!==actual.pathname||candidate.search!==actual.search)declaredUrl=declared;
  }catch{diagnostics.push(`Invalid structured posting URL at ${url}`);continue;}
  const rawLanguage=job.inLanguage??job.language;const language=languageOf(rawLanguage);
  const proseGerman=germanEvidence(job.description);const germanRequired=proseGerman===true?true:typeof job.germanRequired==='boolean'?job.germanRequired:proseGerman;
  const identifier=typeof job.identifier==='object'?job.identifier?.value:job.identifier;
  output.push({id:String(identifier??declaredUrl??postingUrl),requisitionId:identifier==null?null:String(identifier),title:job.title.trim(),location:locations.join(' / '),locations,url:postingUrl,declaredUrl,publishedAt:typeof job.datePosted==='string'?job.datePosted:null,validThrough:typeof job.validThrough==='string'?job.validThrough:null,language,germanRequired,description:typeof job.description==='string'?job.description:'',evidence:{...evidence,postingUrl:url,fieldEvidence:'JobPosting structured data'}});
 }
 return output;
}
