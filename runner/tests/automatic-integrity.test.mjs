import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import {run} from '../pipeline.mjs';

test('a durable receipt alone blocks another configuration before preparation',async t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'application-receipt-guard-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const put=(name,data)=>{const file=path.join(root,name);fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,JSON.stringify(data));};
  const now=new Date().toISOString(),url='https://fictional.example.test/jobs/one';
  put('tracker-MASTER.json',[]);
  put('state/.application-registry.json',{version:1,stateDirs:['state/application/earlier']});
  put('state/application/earlier/state.json',{version:1,records:{},receipts:[{company:'Fictional Receipted',url,submittedAt:now,reconciled:false}]});
  put('queue.json',{version:1,candidates:[{id:'one',company:'Fictional Receipted',title:'Engineer',location:'Berlin',url}]});
  const result=await run(root,{autoSubmit:true,stateDir:'state/application/next',preparation:{mode:'automatic'}},'queue.json');
  assert.match(Object.values(result.records)[0].reason,/existing company attempt/i);
});

test('changed preparation sources stop before a submission boundary',async t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'application-integrity-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  fs.mkdirSync(path.join(root,'profile'));fs.mkdirSync(path.join(root,'state'));
  fs.writeFileSync(path.join(root,'tracker-MASTER.json'),'[]');
  fs.writeFileSync(path.join(root,'state/dead-leads.md'),'# Decisions\n');
  fs.writeFileSync(path.join(root,'profile/facts.yaml'),'career:\n  - employer: Fictional Loom\n    title: Engineer\n    dates: 2018 - 2022\n    facts: [Built fictional archive retrieval.]\neducation: []\ncertifications: []\nskills_pool: {}\n');
  const profile=path.join(root,'profile/profile.yaml');
  fs.writeFileSync(profile,'identity:\n  full_name: Jamie Example\n  email: jamie@example.test\n');
  fs.writeFileSync(path.join(root,'profile/voice.md'),'Use direct language.\n');
  let submissions=0;
  const server=http.createServer((req,res)=>{
    res.setHeader('content-type','text/html');
    if(req.method==='POST'){submissions++;req.resume();return res.end('<h1>Application received</h1>');}
    fs.appendFileSync(profile,'# Source changed after preparation\n');
    res.end('<form method="post" action="/submit" enctype="multipart/form-data"><label>Email <input type="email" name="email" required></label><label>CV <input type="file" name="resume" required></label><button>Submit application</button></form>');
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>{server.closeAllConnections();server.close();});
  const url=`http://127.0.0.1:${server.address().port}/`,now=new Date().toISOString();
  const c={id:'integrity',company:'Fictional Integrity',title:'Archive Engineer',location:'Berlin',url,description:'Build fictional archive retrieval.',publishedAt:now,language:'en',germanRequired:false,provenance:{careersUrl:url,sourceUrl:url,verifiedAt:now}};
  fs.writeFileSync(path.join(root,'queue.json'),JSON.stringify({version:1,candidates:[c]}));
  const result=await run(root,{autoSubmit:true,weeklyCap:50,maxPerRun:1,stateDir:'state/application',applications:{},filters:{locations:['Berlin'],languages:['en'],maxAgeDays:30},preparation:{mode:'automatic',factsFile:'profile/facts.yaml',profileFile:'profile/profile.yaml',voiceFile:'profile/voice.md',archetype:'auto',coverLetter:true},browser:{adapter:'automatic',headless:true,timeoutMs:3000},model:{adapter:'none'}},'queue.json');
  const record=Object.values(result.records)[0];
  assert.equal(record.status,'needs-input');assert.match(record.reason,/source changed/i);
  assert.equal(record.attemptId,undefined);assert.equal(submissions,0);
});
