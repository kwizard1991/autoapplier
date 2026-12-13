import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createServer } from 'node:http';
import { run } from '../pipeline.mjs';
import { checkHistory } from '../history.mjs';

const copyRoot = process.cwd();
let root;
const initialProfile = 'identity:\n  full_name: Jamie Example\n  email: old@example.test\n';
const changedProfile = initialProfile.replace('old@example.test','new@example.test');
const facts = 'career:\n  - employer: Fictional Loom\n    title: Engineer\n    dates: 2018 - 2022\n    facts: [Built fictional archive retrieval.]\neducation: []\ncertifications: []\nskills_pool: {}\n';
const form = (action = '/submit', extra = '') => '<form method="post" action="' + action + '" enctype="multipart/form-data"><label>Email <input type="email" name="email" required></label><label>CV <input type="file" name="resume" required></label><button>Submit application</button></form>' + extra;

function put(relative, data) {
  const file = join(root, relative);
  fs.mkdirSync(join(file, '..'), { recursive: true });
  fs.writeFileSync(file, typeof data === 'string' ? data : JSON.stringify(data));
}

async function fixture(t, name, handler, trackerRows = [], configPatch = {}) {
  root = fs.mkdtempSync(join(tmpdir(), 'auto-rf-'));
  const fixtureRoot = root;
  t.after(() => fs.rmSync(fixtureRoot, {recursive:true,force:true,maxRetries:3}));
  fs.mkdirSync(join(root, 'scripts'));
  fs.copyFileSync(join(copyRoot, 'scripts/tracker.mjs'), join(root, 'scripts/tracker.mjs'));
  const data = 'review-' + name;
  put(data + '/facts.yaml', facts);
  put(data + '/profile.yaml', initialProfile);
  put(data + '/voice.md', 'Use direct language.\n');
  put('tracker-MASTER.json', trackerRows);
  const hits = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString();
    hits.push({ method: req.method, url: req.url, body });
    res.setHeader('content-type', 'text/html');
    if (handler(req, res, data)) return;
    if (req.url === '/submit') return res.end('<h1>Application received</h1>');
    res.end(form());
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = 'http://127.0.0.1:' + server.address().port;
  const url = base + '/job', now = new Date().toISOString();
  const candidate = { id: name, company:'Fictional ' + name, title:'Archive Engineer', location:'Berlin',url,description:'Build fictional archive retrieval.',publishedAt:now,language:'en',germanRequired:false,provenance:{careersUrl:url,sourceUrl:url,verifiedAt:now} };
  const config = {version:1,autoSubmit:true,weeklyCap:50,maxPerRun:1,stateDir:'state/application/'+name,trackerFile:'tracker-MASTER.json',applications:{},filters:{locations:['Berlin'],languages:['en'],maxAgeDays:30},preparation:{mode:'automatic',factsFile:data+'/facts.yaml',profileFile:data+'/profile.yaml',voiceFile:data+'/voice.md',archetype:'auto',coverLetter:true},browser:{adapter:'automatic',headless:true,timeoutMs:4000},model:{adapter:'none'},...configPatch};
  return { hits, base, candidate, config, data, async apply() {
    put(data+'/queue.json',{version:1,candidates:[candidate]});
    const result = await run(root,config,data+'/queue.json');
    return { result, record: Object.values(result.records)[0] };
  }};
}

test('input edits within preparation invalidate the exact source snapshot', async t => {
  const f = await fixture(t,'source', (req,res,data)=>{
    if(req.url!=='/rank')return false;
    put(data+'/profile.yaml',changedProfile);
    res.end(JSON.stringify({choices:[{message:{content:JSON.stringify({factIds:['career[0].facts[0]']})}}]}));
    return true;
  });
  f.config.model={adapter:'http',endpoint:f.base+'/rank',model:'fixture',maxRequests:1,maxTokens:20,maxResponseBytes:2048,timeoutMs:2000};
  const {record}=await f.apply();
  if (record.manifest) {
    const manifest=JSON.parse(fs.readFileSync(join(root,record.manifest),'utf8'));
    assert.equal(manifest.inputs.profile.sha256,createHash('sha256').update(initialProfile).digest('hex'));
    assert.notEqual(manifest.inputs.profile.sha256,createHash('sha256').update(changedProfile).digest('hex'));
  }
  const submit=f.hits.find(hit=>hit.url==='/submit');
  t.diagnostic(JSON.stringify({status:record.status,oldProfileInManifest:!!record.manifest,newEmailSent:!!submit?.body.includes('new@example.test')}));
  assert.equal(Boolean(submit),false);
  assert.equal(record.status,'needs-input');
  assert.equal(record.attemptId,undefined);
  assert.equal(f.hits.some(hit => hit.url === '/job'), false);
});

test('native form with automatic draft save stops before a pre-boundary POST', async t => {
  const script='<script>document.querySelector("input").addEventListener("input", function () { fetch("/draft", { method:"POST", body:this.value }); });</script>';
  const f=await fixture(t,'autosave',(req,res)=>{
    if(req.url==='/job'){res.end(form('/submit',script));return true;}
    if(req.url==='/draft'){res.end('Saved draft');return true;}
    return false;
  });
  const {record}=await f.apply();
  const posts=f.hits.filter(hit=>hit.method==='POST');
  t.diagnostic(JSON.stringify({status:record.status,postPaths:posts.map(hit=>hit.url),draftIncludedEmail:posts[0]?.body==='old@example.test'}));
  assert.deepEqual(posts.map(hit=>hit.url),[]);
  assert.equal(record.status,'needs-input');
  assert.equal(record.attemptId,undefined);
});

test('receipt reconciles a new role after a never-sent rejection without removing the earlier decision', async t => {
  const prior={company:'Fictional reconcile',role:'Other Engineer',link:'https://fictional.example.test/old',location:'Berlin',source:'Fictional fixture',stage:'Rejected',notes:'Never applied. Dead lead.'};
  const f=await fixture(t,'reconcile',()=>false,[prior]);
  const {result}=await f.apply();
  const receipt=result.receipts[0];
  const rows=JSON.parse(fs.readFileSync(join(root,'tracker-MASTER.json'),'utf8'));
  t.diagnostic(JSON.stringify({receiptReconciled:receipt?.reconciled,trackerStages:rows.map(row=>row.stage)}));
  assert.equal(receipt?.reconciled,true);
  assert.ok(rows.some(row=>row.role===prior.role&&row.stage==='Rejected'));
  assert.ok(rows.some(row=>row.role==='Archive Engineer'&&row.stage==='Applied'&&row.link===f.candidate.url));
});

test('legacy supplied mode cannot bypass an unknown automatic attempt at a recorded alias', async t => {
  const f=await fixture(t,'alias',()=>false);
  f.candidate.company='Fictional Copper Relay';
  delete f.config.preparation;
  f.config.browser={adapter:'playwright',headless:true,mappingFile:'mapping.json'};
  put('reviewed.pdf','Synthetic reviewed PDF');
  put('mapping.json',{version:1,allowedHosts:['127.0.0.1'],fields:[{answer:'email',selector:'[name=email]'}],uploads:[{document:0,selector:'[name=resume]'}],requiredAnswers:['email'],submitSelector:'button',successSelector:'h1',successText:'Application received'});
  f.config.applications.alias={reviewed:true,documents:['reviewed.pdf'],answers:{email:'fictional@example.test'}};
  put('state/.application-registry.json',{version:1,stateDirs:['state/application/earlier']});
  put('state/.application-identities.json',{version:1,groups:[{canonical:'fictional lantern workshop',aliases:['fictional copper relay']}]});
  put('state/application/earlier/state.json',{version:1,records:{prior:{candidateId:'prior',company:'Fictional Lantern Workshop',status:'submission-unknown',attemptId:'fictional-earlier',updatedAt:new Date().toISOString()}},receipts:[]});
  const {record}=await f.apply();
  const posts=f.hits.filter(hit=>hit.method==='POST').length;
  t.diagnostic(JSON.stringify({status:record.status,reason:record.reason,posts}));
  assert.equal(posts,0);
  assert.equal(record.status,'needs-input');
  assert.match(record.reason,/existing company attempt/i);
});

test('automatic preparation with an explicit mapping detects unknown required answers before attachments', async t => {
  const script='<label>Clearance number <input required name="clearance"></label><script>document.querySelector("[type=file]").addEventListener("change", function () { fetch("/file-chosen"); });</script>';
  const f=await fixture(t,'mapping',(req,res)=>{
    if(req.url==='/job'){res.end(form('/submit',script));return true;}
    if(req.url==='/file-chosen'){res.end('Fixture observed file selection');return true;}
    return false;
  },[],{browser:{adapter:'playwright',headless:true,mappingFile:'review-mapping/mapping.json',timeoutMs:4000}});
  put('review-mapping/mapping.json',{version:1,allowedHosts:['127.0.0.1'],fields:[{answer:'email',selector:'[name=email]'}],uploads:[{document:0,selector:'[name=resume]'}],requiredAnswers:['email'],submitSelector:'button',successSelector:'h1',successText:'Application received'});
  const {record}=await f.apply();
  const routes=f.hits.map(hit=>hit.url);
  t.diagnostic(JSON.stringify({status:record.status,reason:record.reason,routes}));
  assert.equal(record.status,'needs-input');
  assert.deepEqual(routes,['/job']);
});
test('document check manifest preserves flagged mechanical lint results', async t => {
  const f=await fixture(t,'lint',()=>false,[],{autoSubmit:false});
  put(f.data+'/facts.yaml',facts.replace('Built fictional archive retrieval.', 'Honed fictional archive retrieval.'));
  const {record}=await f.apply();
  assert.equal(record.status,'checked');
  const manifest=JSON.parse(fs.readFileSync(join(root,record.manifest),'utf8'));
  t.diagnostic(JSON.stringify({cvLint:manifest.qualityChecks.cv.lint,letterLint:manifest.qualityChecks.letter.lint}));
  assert.equal(manifest.qualityChecks.cv.lint,'pass-with-flags');
  assert.equal(manifest.qualityChecks.letter.lint,'pass-with-flags');
});

test('one Apply link can reach the separately verified employer host in queue provenance', async t => {
  const f=await fixture(t,'provenance',(req,res)=>{
    if(req.url==='/job') {
      res.end('<a href="http://localhost:'+new URL(f.base).port+'/form">Apply now</a>');
      return true;
    }
    return false;
  });
  f.candidate.provenance.careersUrl=f.base.replace('127.0.0.1','localhost')+'/careers';
  const {record}=await f.apply();
  t.diagnostic(JSON.stringify({status:record.status,reason:record.reason,routes:f.hits.map(hit=>hit.url)}));
  assert.equal(record.status,'submitted');
  assert.equal(f.hits.filter(hit=>hit.method==='POST').length,1);
});

test('fact restrictions attached after historic wording never become claims', async t => {
  const f=await fixture(t,'negative',()=>false,[],{autoSubmit:false});
  put(f.data+'/facts.yaml',facts.replace('facts: [Built fictional archive retrieval.]', 'facts:\n      - Built fictional archive retrieval.\n      - Predicted fictional sapphire demand. # Historic wording only. Do not claim this fact.'));
  const {record}=await f.apply();
  assert.equal(record.status,'checked');
  const manifest=JSON.parse(fs.readFileSync(join(root,record.manifest),'utf8'));
  for(const doc of Object.values(manifest.documents))assert.doesNotMatch(fs.readFileSync(join(root,doc.txt),'utf8'),/sapphire/);
});

test('a configured contradictory voice policy stops as unsupported', async t => {
  const f=await fixture(t,'voice-policy',()=>false,[],{autoSubmit:false});
  put(f.data+'/voice.md','Never use Hello. Begin with Dear hiring team instead.');
  const {record}=await f.apply();
  assert.equal(record.status,'needs-input');
  assert.match(record.reason,/unsupported voice.policy/i);
});

test('the bounded example voice guide works with fictional facts', async t => {
  const guide=fs.readFileSync(join(copyRoot,'tests/fixtures/voice.md'),'utf8');
  const f=await fixture(t,'bounded-voice',()=>false,[],{autoSubmit:false});
  put(f.data+'/voice.md',guide);
  const {record}=await f.apply();
  assert.equal(record.status,'checked');
  const manifest=JSON.parse(fs.readFileSync(join(root,record.manifest),'utf8'));
  assert.equal(manifest.voicePolicy.id,'plain-direct-v1');
  assert.equal(manifest.voicePolicy.checks,'pass');
  const text=fs.readFileSync(join(root,manifest.documents.letter.txt),'utf8');
  assert.match(text,/I'd/);assert.doesNotMatch(text,/not just|more than just|I am excited to apply/);
  put(f.data+'/voice.md',guide+'\nNever use Hello.');
  const changed=await f.apply();
  assert.equal(changed.record.status,'needs-input');assert.match(changed.record.reason,/unsupported voice.policy/i);
});

test('HTML descriptions decode entities without markup in grounded letters', async t => {
  const f=await fixture(t,'html',()=>false,[],{autoSubmit:false});
  f.candidate.description='<p>Build fictional archive retrieval &amp; relevance.</p><p>Improve archival searches.</p>';
  const {record}=await f.apply();
  assert.equal(record.status,'checked');
  const manifest=JSON.parse(fs.readFileSync(join(root,record.manifest),'utf8'));
  const text=fs.readFileSync(join(root,manifest.documents.letter.txt),'utf8');
  assert.match(text,/archive retrieval & relevance/);
  assert.doesNotMatch(text,/<p>|&amp;/);
});

test('a later owner posting reopening overrides only that policy URL and never real history', async t => {
  const f=await fixture(t,'reopening',()=>false,[],{autoSubmit:false});
  put('state/dead-leads.md',`- 2025-01-01 | ${f.candidate.company} | All roles | ${f.base}/careers | Killed: hours dealbreaker\n- 2025-01-02 | ${f.candidate.company} | ${f.candidate.title} | ${f.candidate.url} | Reopened by owner: posting-only exception\n`);
  assert.equal(checkHistory(root,f.candidate),null);
  assert.equal(checkHistory(root,{...f.candidate,url:f.base+'/other'}).status,'rejected');
  put('tracker-MASTER.json',[{company:f.candidate.company,role:'Prior',stage:'Applied',link:f.base+'/prior',applied:'2025-01-01'}]);
  assert.equal(checkHistory(root,f.candidate).status,'rejected');
});

test('custom alias identities survive omitted alias configuration and state-dir switches', async t => {
  const f=await fixture(t,'custom-alias',()=>false,[],{autoSubmit:false});
  put('aliases.json',{version:1,groups:[{canonical:'Fictional Parent',aliases:['Fictional Brand']}]});
  f.config.history={aliasesFile:'aliases.json'};f.candidate.company='Fictional Brand';
  await f.apply();
  const saved=JSON.parse(fs.readFileSync(join(root,f.config.stateDir,'state.json'),'utf8'));
  Object.assign(Object.values(saved.records)[0],{status:'submission-unknown',attemptId:'fictional-earlier'});
  put(f.config.stateDir+'/state.json',saved);
  f.config.stateDir='state/application/other-config';delete f.config.history;f.candidate.company='Fictional Parent';
  const {record}=await f.apply();
  assert.equal(record.status,'needs-input');assert.match(record.reason,/existing company attempt/i);
  assert.equal(f.hits.length,0);
});

test('hidden substantive consent stops before attachments while transport tokens work', async t => {
  let transportOnly=false;
  const f=await fixture(t,'hidden-consent',(req,res)=>{
    if(req.url==='/job'){res.end(form().replace('<button>',transportOnly?'<input type="hidden" name="csrf_token" value="fictional-transport"><input type="hidden" name="job_id" value="fictional-posting"><button>':'<input type="hidden" name="marketing_consent" value="yes"><button>'));return true;}
    return false;
  });
  const {record}=await f.apply();
  assert.equal(record.status,'needs-input');assert.match(record.reason,/hidden.*recorded choice/i);
  assert.equal(record.attemptId,undefined);assert.equal(f.hits.some(hit=>hit.method==='POST'),false);
  transportOnly=true;
  const positive=await f.apply();
  assert.equal(positive.record.status,'submitted');
  assert.equal(f.hits.filter(hit=>hit.method==='POST').length,1);
});
