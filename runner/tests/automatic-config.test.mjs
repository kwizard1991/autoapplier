import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {example,loadConfig} from '../config.mjs';

test('automatic configuration needs explicit local preparation and validates paths/hosts', t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'application-config-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const c={...example,preparation:{mode:'automatic',factsFile:'profile/facts.yaml',profileFile:'profile/profile.yaml',voiceFile:'profile/voice.md',archetype:'auto',coverLetter:true},browser:{adapter:'automatic',headless:true},history:{decisionFiles:['state/dead-leads.md']}};
  const load=()=>{fs.writeFileSync(path.join(root,'config.json'),JSON.stringify(c));return loadConfig(root,'config.json');};
  assert.equal(load().browser.adapter,'automatic');
  c.preparation.factsFile='../private.yaml';assert.throws(load,/escapes/);
  c.preparation.factsFile='profile/facts.yaml';c.browser.allowedHosts=['https://example.test'];assert.throws(load,/host/i);
  delete c.browser.allowedHosts;delete c.preparation;assert.throws(load,/preparation/i);
});
