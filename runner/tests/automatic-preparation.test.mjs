import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { extractText } from 'unpdf';
import { prepareApplication } from '../preparation.mjs';

const facts = `career:
  - employer: Fictional Process Workshop
    title: Systems Specialist
    dates: Feb 2019 - Dec 2022
    location: Berlin
    facts:
      - Built amaranth inventory forecasts for the warehouse.
      - Improved dahlia archive retrieval using relevance evaluation.
      - 'UNCONFIRMED: built Violet container orchestration.'
      - 'Built forecasting services. Never claim that these processed a billion requests.'
      # Founder-only fact for founder-base CVs
      - Designed a periwinkle inventory scoring product.
      - Documented privacy review procedures.
  # USE ONLY on founder-track / founder-base CVs
  - employer: Fictional Saffron Foundry
    title: Co-Founder
    dates: Jan 2023 - Present
    facts:
      - Created a desert marigold audit platform.
  - employer: Fictional Garden Guild
    title: Architect
    dates: Jan 2023 - Present
    scope: founder-only
    facts:
      - Created a lavender scoring engine.
  - employer: Fictional Thistle Engineering # Founder only
    title: Architect
    dates: Oct 2018 - Jan 2019
    facts:
      - Created an iris forecasting engine.
education:
  - MSc Applied Statistics, Fictional Institute
skills_pool:
  engineering: [Python, Retrieval Ranking]
  venture: [Amaranth Ownership, Inventory Governance] # Only for founder-base CVs
certifications: []
`;

const profile = `identity:
  full_name: Jamie Example
  email: jamie@example.test
  city: Berlin
`;
const voice = 'Use plain, direct language. Avoid em dashes, semicolons and superlatives.\n';
const config = {
  stateDir: 'state/application',
  preparation: {
    mode: 'automatic', factsFile: 'profile/facts.yaml', profileFile: 'profile/profile.yaml',
    voiceFile: 'profile/voice.md', coverLetter: true, archetype: 'auto',
  },
};
const warehouse = {
  id: '../unsafe-candidate-id', company: 'Fictional Warehouse', title: 'Warehouse Engineer',
  description: 'Build amaranth inventory forecasts. Improve the accuracy of warehouse inventory data.',
  url: 'https://warehouse.example.test/jobs/warehouse',
};
const archives = {
  ...warehouse, id: 'archives', company: 'Fictional Archives', title: 'Archive Retrieval Engineer',
  description: 'Improve dahlia archive retrieval. Design relevance evaluation for archival searches.',
};

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'automatic-preparation-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, 'profile'));
  await Promise.all([
    writeFile(path.join(root, 'profile', 'facts.yaml'), facts),
    writeFile(path.join(root, 'profile', 'profile.yaml'), profile),
    writeFile(path.join(root, 'profile', 'voice.md'), voice),
  ]);
  return root;
}

async function artifact(root, name) {
  const bytes = await readFile(path.join(root, name));
  assert.equal(bytes.subarray(0, 5).toString(), '%PDF-');
  return extractText(new Uint8Array(bytes), { mergePages: true });
}

test('prepares distinct grounded role materials without exposing restricted claims', { timeout: 30_000 }, async t => {
  const root = await fixture(t);
  const first = await prepareApplication({ root, candidate: warehouse, config });
  const second = await prepareApplication({ root, candidate: archives, config });
  assert.equal(first.documents.length, 2);
  assert.equal(second.documents.length, 2);
  assert.ok(first.documents.every(name => name.replaceAll('\\', '/').startsWith('state/application/artifacts/')));
  const [cvA, letterA, cvB, letterB] = await Promise.all(
    [...first.documents, ...second.documents].map(name => artifact(root, name)),
  );
  assert.match(cvA.text, /amaranth inventory forecasts/);
  assert.match(cvB.text, /dahlia archive retrieval/);
  assert.notEqual(cvA.text, cvB.text);
  assert.match(letterA.text, /Fictional Warehouse/);
  assert.match(letterA.text, /Warehouse Engineer/);
  assert.match(letterA.text, /“(?:Build amaranth inventory forecasts|Improve the accuracy of\s+warehouse inventory data)/);
  assert.match(letterB.text, /“(?:Improve dahlia archive retrieval|Design relevance evaluation)/);
  for (const cv of [cvA, cvB]) {
    assert.match(cv.text, /Fictional Process Workshop/);
    assert.match(cv.text, /Systems Specialist/);
    assert.match(cv.text, /Feb 2019 - Dec 2022/);
    assert.ok(cv.totalPages >= 1 && cv.totalPages <= 2);
  }
  assert.doesNotMatch([cvA, letterA, cvB, letterB].map(item => item.text).join(' '),
    /Saffron Foundry|Garden Guild|Thistle Engineering|periwinkle inventory|Violet|a billion requests|Amaranth Ownership|Inventory Governance/i);
  const manifest = JSON.parse(await readFile(path.join(root, first.manifest), 'utf8'));
  assert.equal(manifest.candidateId, warehouse.id);
  assert.equal(manifest.provenance, 'automated');
  assert.ok(manifest.selectedFacts.cv.some(ref => ref.startsWith('career[')));
  assert.equal(manifest.qualityChecks.cv.pages, cvA.totalPages);
  const names = await readdir(path.dirname(path.join(root, first.manifest)));
  assert.equal(names.filter(name => name.endsWith('.html')).length, 2);
  assert.equal(names.filter(name => name.endsWith('.txt')).length, 2);
});

test('founder materials can use facts with explicit founder-only permission', { timeout: 30_000 }, async t => {
  const root = await fixture(t);
  const candidate = {
    ...warehouse, title: 'Co-Founder',
    description: 'Build a desert marigold audit platform and a periwinkle inventory scoring product.',
  };
  const result = await prepareApplication({ root, candidate, config });
  const cv = await artifact(root, result.documents[0]);
  assert.match(cv.text, /Fictional Saffron Foundry/);
  assert.match(cv.text, /Fictional Garden Guild/);
  assert.match(cv.text, /periwinkle inventory scoring product/);
  assert.match(cv.text, /Jan 2023 - Present/);
});

test('public archetype settings keep founder-only facts out of engineering and leadership CVs', { timeout: 30_000 }, async t => {
  const root = await fixture(t);
  for (const archetype of ['auto', 'ic', 'leadership']) {
    const candidate = { ...warehouse, title: 'Founding Engineer' };
    const prepared = await prepareApplication({ root, candidate, config: {
      ...config, preparation: { ...config.preparation, archetype, coverLetter: false },
    } });
    assert.equal(prepared.documents.length, 1);
    const cv = await artifact(root, prepared.documents[0]);
    assert.doesNotMatch(cv.text, /Saffron Foundry|Garden Guild|Thistle Engineering|periwinkle inventory/i);
  }
});

test('artifact storage cannot be redirected into another local directory', async t => {
  const root = await fixture(t);
  const state = path.join(root, config.stateDir);
  const elsewhere = path.join(root, 'profile', 'existing');
  await Promise.all([mkdir(state, { recursive: true }), mkdir(elsewhere)]);
  await symlink(elsewhere, path.join(state, 'artifacts'), 'junction');
  await assert.rejects(prepareApplication({ root, candidate: warehouse, config }), /artifact.*(path|directory|link)/i);
  assert.deepEqual(await readdir(elsewhere), []);
});

test('blocks a missing posting or an invalid required profile before publishing artifacts', async t => {
  const root = await fixture(t);
  await assert.rejects(prepareApplication({ root, candidate: { ...warehouse, description: '' }, config }), /description/i);
  await writeFile(path.join(root, 'profile', 'profile.yaml'), 'identity: []\n');
  await assert.rejects(prepareApplication({ root, candidate: warehouse, config }), /profile/i);
  await assert.rejects(readdir(path.join(root, config.stateDir, 'artifacts')), { code: 'ENOENT' });
});

test('model ranking uses permitted facts and rejects fabricated references', { timeout: 30_000 }, async t => {
  const root = await fixture(t);
  const payloads = [];
  const server = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    payloads.push(body);
    const factIds = payloads.length === 1 ? ['career[0].facts[1]'] : ['invented-fact'];
    response.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ factIds }) } }] }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const configured = { ...config, model: {
    adapter: 'http', endpoint: `http://127.0.0.1:${server.address().port}/rank`, model: 'fictional-ranker',
    timeoutMs: 2000, maxRequests: 2, maxResponseBytes: 1024, maxTokens: 128,
  } };
  const first = await prepareApplication({ root, candidate: warehouse, config: configured });
  const manifest = JSON.parse(await readFile(path.join(root, first.manifest), 'utf8'));
  assert.equal(manifest.ranking, 'model');
  assert.equal(manifest.selectedFacts.cv[0], 'career[0].facts[1]');
  assert.doesNotMatch(payloads[0], /Jamie Example|jamie@example|periwinkle|Violet|a billion requests|Saffron Foundry/);
  await assert.rejects(prepareApplication({ root, candidate: archives, config: configured }), /unknown.*fact/i);
  assert.equal(payloads.length, 2);
});
