import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { validateConfig, discover } from '../core.mjs';
import { loadLeads } from '../sources.mjs';

test('company feed configuration is optional and automatic lookup can be explicitly disabled', () => {
  const normal = validateConfig({version:1});
  assert.deepEqual(normal.sources, []);
  assert.equal(normal.automatic.enabled, true);
  assert.equal(validateConfig({version:1,automatic:{enabled:false}}).automatic.enabled, false);
  assert.throws(() => validateConfig({version:1,automatic:{mispelledLimit:3}}));
});

test('derived company cache cannot be selected as queue output using a Windows case alias', {skip:process.platform!=='win32'}, async t => {
  const root=await mkdtemp(path.join(tmpdir(),'careers-cache-output-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  await writeFile(path.join(root,'discovery.json'),JSON.stringify({version:1,automatic:{enabled:false}}));
  await writeFile(path.join(root,'leads.json'),'[]');
  await assert.rejects(discover({root,configFile:'discovery.json',inputFile:'leads.json',outputFile:'state/discovery/RESOLVED-COMPANIES.json'}),/protected|overlap/i);
});

test('existing CSV career and website columns survive as untrusted lookup hints', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'careers-hints-'));
  t.after(() => rm(root,{recursive:true,force:true}));
  const file=path.join(root,'leads.csv');
  await writeFile(file,'Company,Role,Location(s),Careers page,Company website,LinkedIn URL\nFictional,Head of AI,Berlin,https://fictional.example/careers,https://fictional.example/,https://www.linkedin.com/jobs/view/123\n');
  const [lead]=await loadLeads(file,{maxResponseBytes:10000,maxLeads:10});
  assert.equal(lead.careersUrl,'https://fictional.example/careers');
  assert.equal(lead.companyUrl,'https://fictional.example/');
  assert.equal(lead.leadUrl,'https://www.linkedin.com/jobs/view/123');
});
