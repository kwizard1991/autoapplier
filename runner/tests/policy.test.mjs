import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {run} from '../pipeline.mjs';

function fixture(t,{provenance,rows=[],cap=50,autoSubmit=false,previous=[]}={}){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'application-policy-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const put=(p,value)=>{const file=path.join(root,p);fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,JSON.stringify(value));};
  const now=new Date().toISOString();
  const c={id:'new',company:'New Fictional Company',title:'AI',location:'Berlin',language:'en',germanRequired:false,publishedAt:now,url:'https://fictional.example/job',description:'fictional',provenance:provenance??{verifiedAt:now,careersUrl:'https://fictional.example/careers',sourceUrl:'file:///fictional/postings.json'}};
  put('tracker-MASTER.json',rows);put('queue.json',{version:1,generatedAt:now,candidates:[c],unresolved:[],diagnostics:[]});fs.writeFileSync(path.join(root,'cv.pdf'),'%PDF fictional');
  if(previous.length){put('state/.application-registry.json',{version:1,stateDirs:previous.map((_,i)=>`state/application/previous${i}`)});previous.forEach((state,i)=>put(`state/application/previous${i}/state.json`,state));}
  const config={stateDir:'state/application',applications:{new:{answers:{},documents:['cv.pdf'],reviewed:true}},autoSubmit,weeklyCap:cap,maxPerRun:1,filters:{locations:['Berlin'],languages:['en'],maxAgeDays:30},browser:{mappingFile:'missing-mapping.json'}};
  return {root,config,c};
}
test('missing or malformed official provenance cannot pass screening; local file provenance is valid',async t=>{
  const now=new Date().toISOString();
  for(const provenance of [{verifiedAt:now},{verifiedAt:now,careersUrl:'',sourceUrl:'https://fictional.example/feed'},{verifiedAt:now,careersUrl:'javascript:alert(1)',sourceUrl:'https://fictional.example/feed'},{verifiedAt:now,careersUrl:'https://fictional.example/careers',sourceUrl:'not a URL'}]){
    const f=fixture(t,{provenance});const result=await run(f.root,f.config,'queue.json');assert.equal(Object.values(result.records)[0].status,'needs-input');
  }
  const f=fixture(t);const result=await run(f.root,f.config,'queue.json');assert.equal(Object.values(result.records)[0].status,'checked');
  f.c.url='https://www.linkedin.com/jobs/view/fictional';fs.writeFileSync(path.join(f.root,'queue.json'),JSON.stringify({version:1,generatedAt:now,candidates:[f.c],unresolved:[],diagnostics:[]}));
  const linkedin=await run(f.root,f.config,'queue.json');assert.equal(Object.values(linkedin.records)[0].status,'needs-input');
});
test('weekly cap counts separate recent historical tracker rows for the same company',async t=>{
  const applied=new Date().toISOString().slice(0,10);
  const rows=['Historical Fictional','Historical Fictional (Brand)'].map(company=>({company,stage:'Applied',applied}));
  const f=fixture(t,{rows,cap:2,autoSubmit:true});const result=await run(f.root,f.config,'queue.json');assert.match(Object.values(result.records)[0].reason,/limit/i);
});
test('weekly cap deduplicates mirrored receipts and uncertain attempts across state directories without collapsing distinct attempts',async t=>{
  const now=new Date().toISOString(),company='Historical Fictional';
  const receipt={id:'attempt-one',company,url:'https://fictional.example/old',submittedAt:now,reconciled:true};
  const record={company,status:'submission-unknown',attemptId:'attempt-one',updatedAt:now};
  const state={version:1,records:{historical:record},receipts:[receipt]};
  const rows=[{company,stage:'Applied',applied:now.slice(0,10),link:receipt.url}];
  const f=fixture(t,{rows,cap:2,autoSubmit:true,previous:[state,state]});const result=await run(f.root,f.config,'queue.json');assert.doesNotMatch(Object.values(result.records)[0].reason,/limit/i);
  const second={version:1,records:{other:{company,status:'submission-unknown',attemptId:'attempt-two',updatedAt:now}},receipts:[]};
  const g=fixture(t,{rows,cap:2,autoSubmit:true,previous:[state,second]});const blocked=await run(g.root,g.config,'queue.json');assert.match(Object.values(blocked.records)[0].reason,/limit/i);
});
