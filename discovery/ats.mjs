import { safeUrl } from './web.mjs';
import { languageOf, germanEvidence } from './extract.mjs';
export function atsEndpoint(value){
 const url=new URL(value);const parts=url.pathname.split('/').filter(Boolean);
 if(['boards.greenhouse.io','job-boards.greenhouse.io'].includes(url.hostname)&&parts.length===1)return `https://boards-api.greenhouse.io/v1/boards/${encodeURIComponent(parts[0])}/jobs?content=true`;
 if(['boards.greenhouse.io','job-boards.greenhouse.io'].includes(url.hostname)&&parts.length===3&&parts[1]==='jobs'&&/^\d+$/.test(parts[2]))return `https://boards-api.greenhouse.io/v1/boards/${encodeURIComponent(parts[0])}/jobs/${parts[2]}?content=true`;
 if(url.hostname==='jobs.lever.co'&&parts.length===1)return `https://api.lever.co/v0/postings/${encodeURIComponent(parts[0])}?mode=json`;
 return null;
}
export function extractATS(data,feedUrl,evidence){
 const feed=new URL(feedUrl);let jobs,kind,board;
 if(feed.hostname==='boards-api.greenhouse.io'&&/^\/v1\/boards\/[^/]+\/jobs(?:\/\d+)?$/.test(feed.pathname)){jobs=Array.isArray(data.jobs)?data.jobs:[data];kind='greenhouse';board=decodeURIComponent(feed.pathname.split('/')[3]);}
 else if(feed.hostname==='api.lever.co'&&/^\/v0\/postings\/[^/]+$/.test(feed.pathname)){jobs=data;kind='lever';board=decodeURIComponent(feed.pathname.split('/')[3]);}
 if(!Array.isArray(jobs))return [];
 const result=[];
 for(const job of jobs){
  if(typeof (job.title??job.text)!=='string')continue;let url;try{url=safeUrl(job.absolute_url??job.hostedUrl);}catch{continue;}
  const target=new URL(url);const hosts=kind==='greenhouse'?['boards.greenhouse.io','job-boards.greenhouse.io']:['jobs.lever.co'];
  if(!hosts.includes(target.hostname)||target.pathname.split('/').filter(Boolean)[0]!==board)continue;
  const description=job.content??job.descriptionPlain??job.description??'';
  const locations=kind==='greenhouse'?[job.location?.name].filter(Boolean):[...(job.categories?.allLocations??[job.categories?.location])].filter(Boolean);
  result.push({id:String(job.id??url),title:job.title??job.text,location:locations.join(' / '),locations,url,sourceUrl:feedUrl,publishedAt:null,validThrough:null,language:languageOf(job.inLanguage),germanRequired:germanEvidence(description),description,evidence:{...evidence,sourceUrl:feedUrl,fieldEvidence:`Employer-linked ${kind} public posting feed`}});
 }
 return result;
}
