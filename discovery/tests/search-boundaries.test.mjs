import assert from 'node:assert/strict';
import { once } from 'node:events';
import { renameSync, symlinkSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { searchJobs } from '../search.mjs';

const discoveryState = join('state', 'discovery');
const symlinkType = process.platform === 'win32' ? 'junction' : 'dir';
const firstResult = {
  company: 'Fictional Signal Lab',
  title: 'Applied AI Lead',
  location: 'Berlin',
  url: 'https://germantechjobs.de/jobs/fictional-signal-applied-ai-lead',
};
const secondResult = {
  company: 'Fictional Pattern Studio',
  title: 'Staff AI Engineer',
  location: 'Berlin',
  url: 'https://germantechjobs.de/jobs/fictional-pattern-staff-ai-engineer',
};

function sendResults(response, results = [firstResult]) {
  response.writeHead(200, { 'content-type': 'application/json' });
  response.end(JSON.stringify({ results }));
}

function assertLead(lead, { company, title, location, url }) {
  assert.deepEqual(
    { company: lead.company, title: lead.title, location: lead.location, url: lead.url },
    { company, title, location, url },
  );
  assert.ok(lead.provenance, 'The exported lead retains source provenance.');
}

async function fixture(t, respond) {
  const directory = await mkdtemp(join(tmpdir(), 'search-boundaries-'));
  const root = join(directory, 'selected-root');
  const requests = [];
  const server = createServer((request, response) => {
    requests.push(new URL(request.url, 'http://127.0.0.1').searchParams.get('q'));
    try {
      respond(response, requests.length);
    } catch (error) {
      response.destroy(error);
    }
  });

  t.after(async () => {
    try {
      if (server.listening) {
        const closed = once(server, 'close');
        server.close();
        server.closeAllConnections();
        await closed;
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  await mkdir(join(root, discoveryState), { recursive: true });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');

  return {
    directory,
    requests,
    options: {
      root,
      output: 'state/discovery/boundary-leads.json',
      queries: ['Applied AI Lead'],
      locations: ['Berlin'],
      sources: ['germantechjobs'],
      searchUrl: `http://127.0.0.1:${server.address().port}/search`,
      timeoutMs: 2000,
      allowLoopback: true,
    },
  };
}

test('search-output-root-replaced-during-collection rejects a redirected root before writing either artifact', async (t) => {
  const { directory, options, requests } = await fixture(t, (response) => {
    renameSync(options.root, movedRoot);
    symlinkSync(otherDirectory, options.root, symlinkType);
    sendResults(response);
  });
  const movedRoot = join(directory, 'moved-root');
  const otherDirectory = join(directory, 'other-directory');
  const redirectedOutput = join(otherDirectory, discoveryState);
  await mkdir(redirectedOutput, { recursive: true });

  await assert.rejects(searchJobs(options));
  assert.equal(requests.length, 1, 'The provider was contacted before the selected root was replaced.');
  assert.ok((await lstat(options.root)).isSymbolicLink(), 'The fixture replaced the selected root.');
  assert.deepEqual(await readdir(redirectedOutput), [], 'The redirected output directory remains empty.');
  assert.deepEqual(await readdir(join(movedRoot, discoveryState)), [], 'The original output directory remains empty.');
});

test('search-output-root-replaced-during-collection permits a stable pre-existing root link', async (t) => {
  const { directory, options, requests } = await fixture(t, (response) => sendResults(response));
  const linkedRoot = join(directory, 'linked-root');
  symlinkSync(options.root, linkedRoot, symlinkType);

  const { leads, report } = await searchJobs({ ...options, root: linkedRoot });
  assert.equal(requests.length, 1);
  assert.equal(leads.length, 1);
  assertLead(leads[0], firstResult);
  assert.equal(report.cells[0].status, 'ok');
  const savedLeads = JSON.parse(await readFile(join(options.root, options.output), 'utf8'));
  assert.equal(savedLeads.length, 1);
  assertLead(savedLeads[0], firstResult);
  const savedReport = JSON.parse(await readFile(join(options.root, discoveryState, 'boundary-leads.run.json'), 'utf8'));
  assert.equal(savedReport.kind, 'discovery-source-search');
});

for (const [description, challengeBody] of [
  ['human-verification text', '<html><body><h1>Verify you are human</h1><p>Complete the CAPTCHA.</p></body></html>'],
  ['the challenge form', '<html><body><form id="challenge-form" action="/anomaly.js" method="post"><input name="answer"></form></body></html>'],
]) {
  test(`search-provider-http-503-challenge and search-provider-challenge-http-error distinguish ${description} from an ordinary HTTP 503`, async (t) => {
    const { options, requests } = await fixture(t, (response, attempt) => {
      if (attempt === 3) {
        sendResults(response);
        return;
      }
      response.writeHead(503, { 'content-type': 'text/html; charset=utf-8' });
      response.end(attempt === 1 ? challengeBody : '<html><body><h1>Service Unavailable</h1></body></html>');
    });
    const queries = ['AI Leadership', 'Machine Learning Manager', 'Applied AI Lead'];

    const { leads, report } = await searchJobs({ ...options, queries, maxRequests: 3 });
    assert.equal(requests.length, 3);
    assert.equal(report.requestsUsed, 3);
    assert.deepEqual(report.cells.map(({ query }) => query), queries);
    assert.deepEqual(report.cells.map(({ status, stage }) => ({ status, stage })), [
      { status: 'blocked', stage: 'search_provider' },
      { status: 'unavailable', stage: 'search_provider' },
      { status: 'ok', stage: 'search_provider' },
    ]);
    assert.equal(report.hasFailures, true);
    assert.equal(leads.length, 1);
    assertLead(leads[0], firstResult);
    const savedLeads = JSON.parse(await readFile(join(options.root, options.output), 'utf8'));
    assert.equal(savedLeads.length, 1);
    assertLead(savedLeads[0], firstResult);
    t.diagnostic('A bounded HTTP 503 challenge is blocked, an ordinary HTTP 503 is unavailable, and the third cell retains its lead.');
  });
}

test('search-provider-json-challenge-phrase and search-valid-json-challenge-words preserve both complete records', async (t) => {
  const { options, requests } = await fixture(t, (response) => {
    sendResults(response, [{ ...firstResult, snippet: 'Investigate access denied errors' }, secondResult]);
  });

  const { leads, report } = await searchJobs(options);
  assert.equal(requests.length, 1);
  assert.equal(report.kind, 'discovery-source-search');
  assert.equal(report.cells.length, 1);
  assert.equal(report.cells[0].status, 'ok');
  assert.equal(report.hasFailures, false);
  assert.equal(leads.length, 2);
  const byUrl = new Map(leads.map((lead) => [lead.url, lead]));
  for (const result of [firstResult, secondResult]) {
    assert.ok(byUrl.has(result.url));
    assertLead(byUrl.get(result.url), result);
  }
  t.diagnostic('A 200 application/json response with the snippet "Investigate access denied errors" yields two discovery leads without a transport failure.');
});

const reservedNames = ['last-run.json', 'resolved-companies.json'];
if (process.platform === 'win32') {
  reservedNames.push('LAST-RUN.JSON', 'RESOLVED-COMPANIES.JSON');
}

for (const reservedName of reservedNames) {
  test(`search-reserved-path-components rejects output under absent ${reservedName} before requests`, async (t) => {
    const { options, requests } = await fixture(t, (response) => sendResults(response));
    const reservedPath = join(discoveryState, reservedName);
    const absoluteReservedPath = join(options.root, reservedPath);
    await assert.rejects(lstat(absoluteReservedPath), { code: 'ENOENT' });

    await assert.rejects(searchJobs({ ...options, output: `state/discovery/${reservedName}/leads.json` }));
    assert.equal(requests.length, 0);
    await assert.rejects(lstat(absoluteReservedPath), { code: 'ENOENT' });
  });
}
