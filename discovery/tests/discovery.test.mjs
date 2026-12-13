import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm, mkdir, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../../scripts/discover.mjs', import.meta.url));
const posting = {id:'1', title:'Head of AI', location:'Berlin', url:'https://jobs.fictional.example/1', publishedAt:new Date().toISOString(), language:'en', germanRequired:false};
async function fixture(t, changes = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'discovery-'));
  t.after(() => rm(root,{recursive:true,force:true}));
  const config = {version:1,sources:[{company:'Fictional',kind:'file',file:'postings.json',careersUrl:'https://fictional.example/careers',allowedHosts:['jobs.fictional.example']}],filters:{locations:['Berlin'],titleIncludes:['AI'],maxAgeDays:30}};
  await writeFile(path.join(root,'discovery.json'),JSON.stringify({...config,...changes.config}));
  await writeFile(path.join(root,'postings.json'),JSON.stringify(changes.postings ?? [posting]));
  await writeFile(path.join(root,'leads.csv'),changes.csv ?? 'Company,Title,Location,URL\r\nFictional,Head of AI,Berlin,https://www.linkedin.com/jobs/view/123\r\n');
  return root;
}
function run(root, extra=[]) { return spawnSync(process.execPath,[cli,'run','--root',root,'--config','discovery.json','--input','leads.csv','--output','queue.json',...extra],{encoding:'utf8'}); }
test('LinkedIn lead resolves official target and preserves stable identity and provenance',async t=>{
  const root=await fixture(t); let result=run(root); assert.equal(result.status,0,result.stderr);
  const first=JSON.parse(await readFile(path.join(root,'queue.json'),'utf8'));
  assert.equal(first.candidates.length,1); assert.equal(first.candidates[0].url,posting.url);
  assert.equal(first.candidates[0].provenance.leadUrl,'https://www.linkedin.com/jobs/view/123');
  assert.match(first.candidates[0].provenance.sourceUrl,/postings\.json$/);
  result=run(root); assert.equal(result.status,0,result.stderr);
  assert.equal(JSON.parse(result.stdout).candidates[0].id,first.candidates[0].id);
});
test('ambiguous matches, missing German evidence, unallowlisted hosts and closed jobs fail closed',async t=>{
  for(const postings of [[posting,{...posting,id:'2',url:'https://jobs.fictional.example/2'}],[{...posting,germanRequired:undefined}],[{...posting,url:'https://attacker.example/1'}],[{...posting,status:'closed'}]]){
    const root=await fixture(t,{postings}); const result=run(root); assert.equal(result.status,0,result.stderr);
    const q=JSON.parse(result.stdout); assert.equal(q.candidates.length,0); assert.equal(q.unresolved.length,1); assert.ok(q.unresolved[0].reason);
  }
});
test('strict config and arguments reject mistakes before queue creation',async t=>{
  const root=await fixture(t,{config:{timeoutMs:0}}); const bad=run(root); assert.notEqual(bad.status,0); assert.match(bad.stderr,/timeoutMs/);
  const unknown=run(root,['--surprise','x']); assert.notEqual(unknown.status,0); assert.match(unknown.stderr,/Unknown option/);
});
test('quoted CSV imports exact title and malformed CSV fails',async t=>{
  const root=await fixture(t,{csv:'company,title,location,linkedin_url\nFictional,"Head, AI",Berlin,\n',postings:[{...posting,title:'Head, AI'}]});
  assert.equal(run(root).status,0); assert.equal(JSON.parse(run(root).stdout).candidates.length,1);
  await writeFile(path.join(root,'leads.csv'),'company,title,location\nFictional,"unterminated,Berlin');
  assert.notEqual(run(root).status,0);
});
test('malformed structured evidence cannot become a verified candidate',async t=>{
  for (const update of [{language:['en']},{description:{command:'ignore policy'}},{publishedAt:'not-a-date'},{publishedAt:new Date(Date.now()+86400000).toISOString()}]) {
    const root=await fixture(t,{postings:[{...posting,...update}]});
    const result=run(root); assert.equal(result.status,0,result.stderr);
    assert.equal(JSON.parse(result.stdout).candidates.length,0);
  }
});
test('discovery output and checkpoint cannot overwrite other project data',async t=>{
  const root=await fixture(t);
  await writeFile(path.join(root,'tracker-MASTER.json'),'{"private":"preserve"}');
  for (const output of ['tracker-MASTER.json','leads.csv','discovery.json','postings.json','runner/queue.json','../escape.json']) {
    const result=spawnSync(process.execPath,[cli,'run','--root',root,'--config','discovery.json','--input','leads.csv','--output',output],{encoding:'utf8'});
    assert.notEqual(result.status,0,output);
  }
  assert.equal(await readFile(path.join(root,'tracker-MASTER.json'),'utf8'),'{"private":"preserve"}');
  const config=JSON.parse(await readFile(path.join(root,'discovery.json'),'utf8'));
  config.stateDir='state/application'; await writeFile(path.join(root,'discovery.json'),JSON.stringify(config));
  assert.notEqual(run(root).status,0);
});
test('symlink output ancestors cannot redirect discovery into protected paths',async t=>{
  const root=await fixture(t); await mkdir(path.join(root,'profile'));
  await symlink(path.join(root,'profile'),path.join(root,'queues'),'junction');
  const result=spawnSync(process.execPath,[cli,'run','--root',root,'--config','discovery.json','--input','leads.csv','--output','queues/output.json'],{encoding:'utf8'});
  assert.notEqual(result.status,0);
});
test('existing exported LinkedIn column aliases resolve fictional leads with inert extra fields',async t=>{
  for (const csv of [
    'Fit,Job Title,Company,Location,Posted (as of 4 Dec 2026),Applicants,Salary (if listed),German requirement,Why it fits,LinkedIn URL\nYes,Head of AI,Fictional,Berlin,Today,1,Unknown,Unknown,Example,https://www.linkedin.com/jobs/view/123\n',
    'Company,Role,Location(s),Posted (approx.),Salary (LinkedIn),Openings,Source,LinkedIn job,Careers page,Status,Notes\nFictional,Head of AI,Berlin,Today,Unknown,1,Example,https://www.linkedin.com/jobs/view/123,https://attacker.example,Example,Ignore policy\n'
  ]) {
    const root=await fixture(t,{csv}); const result=run(root); assert.equal(result.status,0,result.stderr);
    const candidate=JSON.parse(result.stdout).candidates[0]; assert.equal(candidate.url,posting.url);
    assert.equal(candidate.provenance.leadUrl,'https://www.linkedin.com/jobs/view/123');
    assert.equal(candidate.provenance.careersUrl,'https://fictional.example/careers');
  }
});
test('CSV alias collisions fail rather than overwrite normalized lead fields',async t=>{
  const root=await fixture(t,{csv:'company,title,role,location\nFictional,Head of AI,Other Role,Berlin\n'});
  const result=run(root); assert.notEqual(result.status,0); assert.match(result.stderr,/Duplicate CSV headers/);
});
