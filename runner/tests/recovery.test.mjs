import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {run} from '../pipeline.mjs';
import http from 'node:http';

test('root-wide company attempt registry blocks uncertain attempt across state directories and branded company names',async t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'application-recovery-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const put=(p,v)=>{fs.mkdirSync(path.dirname(path.join(root,p)),{recursive:true});fs.writeFileSync(path.join(root,p),JSON.stringify(v));};
  put('tracker-MASTER.json',[]);
  put('state/application/first/state.json',{version:1,records:{'fictional labs':{company:'Fictional Labs',status:'submitting',updatedAt:new Date().toISOString(),attemptId:'one'}},receipts:[]});
  put('state/.application-registry.json',{version:1,stateDirs:['state/application/first']});
  put('queue.json',{version:1,generatedAt:new Date().toISOString(),candidates:[{id:'one',company:'Fictional Labs (Brand)',title:'AI',location:'Berlin',language:'en',germanRequired:false,publishedAt:new Date().toISOString(),url:'https://fictional.example/job',description:'fictional',provenance:{careersUrl:'https://fictional.example/careers',sourceUrl:'https://fictional.example/feed',leadUrl:null,verifiedAt:new Date().toISOString()}}],unresolved:[],diagnostics:[]});
  const config={stateDir:'state/application/second',applications:{},autoSubmit:true,weeklyCap:50,maxPerRun:1,filters:{locations:['Berlin'],languages:['en'],maxAgeDays:30}};
  const result=await run(root,config,'queue.json');
  assert.match(Object.values(result.records)[0].reason,/existing|uncertain|company/i);
  assert.equal(Object.values(result.records)[0].status,'needs-input');
});

test('uncertain first submission consumes maxPerRun and prevents a second company click',async t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'application-attempt-cap-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  let clicks=0;const server=http.createServer((req,res)=>{res.setHeader('content-type','text/html');if(req.url==='/submit'){clicks++;res.end('<p>Processing</p>');}else res.end('<form method="post" action="/submit"><input id="email" required><input id="cv" type="file" required><button id="submit">Submit</button></form>');});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));t.after(()=>{server.closeAllConnections();server.close();});
  const put=(p,v)=>fs.writeFileSync(path.join(root,p),JSON.stringify(v));
  const now=new Date().toISOString(),url=`http://127.0.0.1:${server.address().port}/`;
  const candidates=['First Company','Second Company'].map((company,i)=>({id:String(i),company,title:'AI',location:'Berlin',language:'en',germanRequired:false,publishedAt:now,url,description:'fixture',provenance:{careersUrl:'https://fictional.example/careers',sourceUrl:'https://fictional.example/feed',leadUrl:null,verifiedAt:now}}));
  put('tracker-MASTER.json',[]);put('queue.json',{version:1,generatedAt:now,candidates,unresolved:[],diagnostics:[]});fs.writeFileSync(path.join(root,'cv.pdf'),'%PDF-1.4 fictional');
  put('mapping.json',{version:1,allowedHosts:['127.0.0.1'],fields:[{answer:'email',selector:'#email'}],uploads:[{document:0,selector:'#cv'}],requiredAnswers:['email'],submitSelector:'#submit',successSelector:'#receipt',successText:'Application received'});
  const config={stateDir:'state/application',applications:Object.fromEntries(candidates.map(c=>[c.id,{answers:{email:'fictional@example.test'},documents:['cv.pdf'],reviewed:true}])),autoSubmit:true,weeklyCap:50,maxPerRun:1,filters:{locations:['Berlin'],languages:['en'],maxAgeDays:30},browser:{adapter:'playwright',mappingFile:'mapping.json',headless:true,timeoutMs:1000}};
  await run(root,config,'queue.json');assert.equal(clicks,1);
});
