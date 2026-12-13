import http from 'node:http';
import https from 'node:https';
import { lookup } from 'node:dns/promises';
import { isIP, BlockList } from 'node:net';
import { challengePage } from './challenge-page.mjs';

const nonPublicV6=new BlockList();
for(const [address,prefix]of [['2001::',23],['2001:db8::',32],['2002::',16],['3fff::',20]])nonPublicV6.addSubnet(address,prefix,'ipv6');

export function publicAddress(address, allowLoopback = false) {
 const ip=address.toLowerCase();
 if (ip.startsWith('::ffff:')) return publicAddress(ip.slice(7),allowLoopback);
 if (isIP(ip)===4) {
  const [a,b]=ip.split('.').map(Number);
  if(a===127)return allowLoopback;
  return !(a===0||a===10||a===100&&b>=64&&b<=127||a===169&&b===254||a===172&&b>=16&&b<=31||a===192&&(b===168||b===0||b===2)||a===198&&(b===18||b===19||b===51)||a===203&&b===0||a>=224);
 }
 if(ip==='::1')return allowLoopback;
 return isIP(ip)===6&&/^[23]/.test(ip)&&!nonPublicV6.check(ip,'ipv6');
}
export function safeUrl(value,base) {
 const url=new URL(value,base);
 if(!['http:','https:'].includes(url.protocol)||url.username||url.password)throw Error('Only credential-free HTTP(S) URLs supported');
 url.hash='';return url.href;
}
export function createTransport(config) {
 const settings=config.automatic;let requests=0; const deadline=Date.now()+Math.max(config.timeoutMs,config.timeoutMs*Math.min(settings.maxRequests,4));
 const get=async function(input,budget) {
  let url=safeUrl(input);const chain=[];
  for(let redirects=0;;redirects++) {
   if(requests>=settings.maxRequests)throw Error('Automatic request limit reached');
   if(Date.now()>=deadline)throw Error('Automatic total time limit reached');
   const target=new URL(url);const hostname=target.hostname.replace(/^\[|\]$/g,'');
   const remaining=Math.max(1,Math.min(config.timeoutMs,deadline-Date.now()));
   let dnsTimer;
   const addresses=await Promise.race([lookup(hostname,{all:true,verbatim:true}),new Promise((_,reject)=>{dnsTimer=setTimeout(()=>reject(Error('DNS timeout')),remaining);})]).finally(()=>clearTimeout(dnsTimer));
   if(!addresses.length||addresses.some(x=>!publicAddress(x.address,settings.allowLoopback)))throw Error('Destination is not a public network address');
   if(budget&&budget.remaining<=0)throw Error('Automatic run request limit reached');
   requests++;if(budget)budget.remaining--;chain.push(url);
   const response=await new Promise((resolve,reject)=>{
    const pinned=addresses[0];
    const request=(target.protocol==='https:'?https:http).get(target,{headers:{'user-agent':'CareersDiscovery/1.0','accept':'text/html,application/json'},lookup:(_host,options,callback)=>options?.all?callback(null,[pinned]):callback(null,pinned.address,pinned.family)},res=>{
     if(res.statusCode>=300&&res.statusCode<400) {res.destroy();if(!res.headers.location){reject(Error('Redirect missing location'));return;}resolve({status:res.statusCode,location:res.headers.location});return;}
     // Known access failures need no body; inspect other bounded responses for challenge pages.
     if([401,403,429].includes(res.statusCode)){res.destroy();reject(Object.assign(Error(`HTTP ${res.statusCode}: unavailable or access restricted`),{code:'ACCESS_BLOCKED',statusCode:res.statusCode}));return;}
     let bytes=0;const chunks=[];
     res.on('data',chunk=>{
      bytes+=chunk.length;
      if(bytes>config.maxResponseBytes){
       // Reject through the promise before closing streams. Passing an Error to
       // destroy after a complete response can emit it on an already released socket.
       reject(Error('Response exceeds maxResponseBytes'));
       res.destroy();request.destroy();
      }else chunks.push(chunk);
     });
     res.on('error',reject);res.on('end',()=>resolve({status:res.statusCode,text:Buffer.concat(chunks).toString('utf8'),type:res.headers['content-type']??''}));
    });
    const timer=setTimeout(()=>request.destroy(Error('Request timeout')),remaining);request.on('close',()=>clearTimeout(timer));request.on('error',reject);
   });
   if(response.location){if(redirects>=settings.maxRedirects)throw Error('Redirect limit reached');url=safeUrl(response.location,url);continue;}
   // JSON, including malformed JSON, belongs to the caller's schema/parser path.
   // Page-level HTML evidence distinguishes access gates from ordinary job text.
   const input=response.text.replace(/^\uFEFF/,'').trimStart();
   const jsonBody=/json/i.test(response.type)||/^[\[{]/.test(input);
   if(!jsonBody&&challengePage(response.text))throw Object.assign(Error('Challenge or authentication page unavailable'),{code:'ACCESS_BLOCKED',statusCode:response.status});
   if(response.status!==200)throw Error(`HTTP ${response.status}: unavailable or access restricted`);
   return {...response,url,chain};
  }
 };
 Object.defineProperty(get,'requestsUsed',{get:()=>requests});return get;
}
