import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import {
  mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, writeFile,
} from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { searchJobs } from '../search.mjs';

const sourceId = 'germantechjobs';
const sourceHost = 'germantechjobs.de';
const location = 'Fixture Berlin';
const discoveryState = path.join('state', 'discovery');
const cli = fileURLToPath(new URL('../../scripts/discover.mjs', import.meta.url));
const runCommand = promisify(execFile);

function reply(response, status, contentType, body) {
  response.writeHead(status, { 'Content-Type': contentType });
  response.end(body);
}

function replyWithResults(response, results) {
  reply(response, 200, 'application/json', JSON.stringify({ results }));
}

async function createFixture(t, handleRequest) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'search-regressions-'));
  const requests = [];
  const handlerErrors = [];
  const server = createServer(async (request, response) => {
    try {
      const requestUrl = new URL(request.url, 'http://127.0.0.1');
      const query = requestUrl.searchParams.get('q');
      requests.push(query);
      assert.equal(request.method, 'GET');
      assert.equal(requestUrl.pathname, '/search');
      assert.ok(query?.includes(`site:${sourceHost}`));
      await handleRequest(response, query);
    } catch (error) {
      handlerErrors.push(error);
      reply(response, 500, 'text/plain', 'Fixture handler failed');
    }
  });
  t.after(async () => {
    try {
      await new Promise(resolve => {
        server.close(resolve);
        server.closeAllConnections();
      });
    } finally {
      await rm(root, { force: true, recursive: true });
    }
    assert.deepEqual(handlerErrors, []);
  });
  await mkdir(path.join(root, discoveryState), { recursive: true });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const options = {
    root,
    output: 'state/discovery/leads.json',
    sources: [sourceId],
    queries: ['Fixture Engineer'],
    locations: [location],
    searchUrl: `http://127.0.0.1:${server.address().port}/search`,
    allowLoopback: true,
    timeoutMs: 2000,
  };
  return { root, options, requests };
}

async function readJson(file) {
  return JSON.parse(await readFile(file, 'utf8'));
}

function containsValue(value, expected) {
  if (value === expected) return true;
  return value !== null && typeof value === 'object'
    && Object.values(value).some(child => containsValue(child, expected));
}

function assertHitWithQuery(entries, rawHit, query, otherQuery) {
  const hit = entries.find(entry => containsValue(entry, rawHit.url));
  assert.ok(hit, `Report omitted hit ${rawHit.url}`);
  for (const [field, value] of Object.entries(rawHit)) {
    assert.ok(containsValue(hit, value), `Report omitted ${field} for ${rawHit.url}`);
  }
  assert.ok(containsValue(hit, query), 'Hit must identify the exact executed search query');
  assert.ok(!containsValue(hit, otherQuery), 'Hit must retain only its own query provenance');
}

test('SEARCH-IMPROVER-01 search-provider-challenge-html', async t => {
  const challenge = '<html><body><form id="challenge-form" action="/anomaly.js?fixture=1">'
    + '<input name="challenge-token"></form></body></html>';
  const cases = [
    { name: 'HTTP 202 with challenge', status: 202, body: challenge, expected: 'blocked' },
    { name: 'HTTP 200 with challenge', status: 200, body: challenge, expected: 'blocked' },
    {
      name: 'HTTP 202 without challenge',
      status: 202,
      body: '<html><body><p>The search is still pending.</p></body></html>',
      expected: 'unavailable',
    },
  ];
  for (const scenario of cases) {
    await t.test(scenario.name, async subtest => {
      const { options, requests } = await createFixture(subtest, response => {
        reply(response, scenario.status, 'text/html', scenario.body);
      });
      const { leads, report } = await searchJobs(options);

      assert.deepEqual(leads, []);
      assert.equal(requests.length, 1);
      assert.equal(report.cells.length, 1);
      const [cell] = report.cells;
      assert.equal(cell.status, scenario.expected);
      if (scenario.expected === 'blocked') assert.equal(cell.stage, 'search_provider');
    });
  }
});

test('SEARCH-IMPROVER-02 search-sidecar-incomplete-hit-fields', async t => {
  const firstQuery = 'Fixture Staff Engineer';
  const secondQuery = 'Fixture Technical Lead';
  const incomplete = {
    url: `https://${sourceHost}/jobs/incomplete`,
    title: 'Fixture Staff Engineer',
    company: 'Fixture Missing Location',
    snippet: 'A distinct provider excerpt for the incomplete record.',
  };
  const complete = {
    url: `https://${sourceHost}/jobs/complete`,
    title: 'Fixture Senior Engineer',
    company: 'Fixture Complete Company',
    location,
  };
  const offDomain = {
    url: 'https://other.example.invalid/jobs/off-domain',
    title: 'Fixture Technical Lead',
    company: 'Fixture External Company',
    location,
    snippet: 'A distinct provider excerpt for the rejected record.',
  };
  const { root, options, requests } = await createFixture(t, (response, query) => {
    if (query.includes(firstQuery)) return replyWithResults(response, [incomplete, complete]);
    assert.ok(query.includes(secondQuery), `Unexpected search query ${query}`);
    replyWithResults(response, [offDomain]);
  });

  const { leads } = await searchJobs({ ...options, queries: [firstQuery, secondQuery] });
  const report = await readJson(path.join(root, discoveryState, 'leads.run.json'));

  assert.equal(requests.length, 2);
  const firstCell = report.cells.find(cell => cell.query === firstQuery);
  const secondCell = report.cells.find(cell => cell.query === secondQuery);
  assert.ok(firstCell && secondCell, 'Report must identify both search cells');
  assert.deepEqual(requests, [firstCell.searchQuery, secondCell.searchQuery]);
  assertHitWithQuery(report.unresolved, incomplete, requests[0], requests[1]);
  assertHitWithQuery(report.rejectedHits, offDomain, requests[1], requests[0]);
  assert.equal(leads.length, 1);
  const [{ provenance, ...lead }] = leads;
  assert.equal(lead.company, complete.company);
  assert.equal(lead.title, complete.title);
  assert.equal(lead.location, complete.location);
  assert.equal(lead.url, complete.url);
  assert.ok(containsValue(provenance, requests[0]));
  assert.deepEqual(await readJson(path.join(root, options.output)), leads);
});

test('SEARCH-IMPROVER-03 search-rejects-null-query-location-overrides', async t => {
  const { root, options, requests } = await createFixture(t, response => {
    replyWithResults(response, []);
  });
  for (const field of ['queries', 'locations']) {
    for (const value of [null, Array(1)]) {
      await assert.rejects(
        () => searchJobs({ ...options, [field]: value }),
        `Expected ${field} to reject ${value === null ? 'null' : 'a sparse array'}`,
      );
      assert.equal(requests.length, 0, 'Validation must happen before making requests');
      assert.deepEqual(await readdir(path.join(root, discoveryState)), []);
    }
  }
});

test('SEARCH-IMPROVER-05 standing freshness cutoff follows the sweep date', async () => {
  const original = await readFile(new URL('../SEARCH-SOURCES.md', import.meta.url), 'utf8');
  const procedure = original.replace(/[*`]/g, '');
  const paragraphs = procedure.split(/\r?\n\s*\r?\n/);
  const thirtyDays = /\b30(?:[- ]calendar)?[- ]days?\b/i;
  const sweepDate = /\b(?:sweep date|date of (?:the |each |that )?sweep|date you (?:run|conduct) the sweep)\b/i;
  assert.ok(
    paragraphs.some(paragraph => /\b(freshness|cutoff|publication)\b/i.test(paragraph)
      && thirtyDays.test(paragraph) && sweepDate.test(paragraph)),
    'The standing freshness rule must calculate its 30-day window from the sweep date',
  );
  for (const paragraph of paragraphs.filter(item => /\b12 November(?: 2026)?\b/i.test(item))) {
    assert.match(paragraph, /\b12 December 2026\b/i);
    assert.match(
      paragraph,
      /\b(?:example|historical|for the 12 December 2026 sweep|sweep on 12 December 2026)\b/i,
    );
    assert.doesNotMatch(paragraph, /\btoday\b[^.!?\n]*\b12 November\b/i);
  }
});

test('search-output-posix-separators', async t => {
  const { root, options, requests } = await createFixture(t, response => {
    replyWithResults(response, []);
  });
  const writtenFile = path.join(root, discoveryState, 'separators.json');
  let result;
  try {
    result = await searchJobs({ ...options, output: 'state\\discovery\\separators.json' });
  } catch {
    assert.equal(requests.length, 0, 'Rejecting a separator must take place before collection');
    assert.deepEqual(await readdir(path.join(root, discoveryState)), []);
    return;
  }

  assert.equal(requests.length, 1);
  assert.deepEqual(await readJson(writtenFile), result.leads);
  const report = await readJson(path.join(root, discoveryState, 'separators.run.json'));
  assert.equal(report.kind, 'discovery-source-search');
});

test('search-output-parent-changed-during-collection', async t => {
  let replaceParent;
  let parentWasReplaced = false;
  const { root, options, requests } = await createFixture(t, async response => {
    await replaceParent();
    parentWasReplaced = true;
    replyWithResults(response, []);
  });
  const parent = path.join(root, discoveryState);
  const previousParent = path.join(root, 'state', 'previous-discovery');
  const target = await mkdtemp(path.join(os.tmpdir(), 'search-link-target-'));
  t.after(() => rm(target, { force: true, recursive: true }));
  const sentinel = path.join(target, 'untouched.txt');
  await writeFile(sentinel, 'isolated fixture content');
  replaceParent = async () => {
    await rename(parent, previousParent);
    await symlink(target, parent, process.platform === 'win32' ? 'junction' : 'dir');
  };

  await assert.rejects(() => searchJobs({
    ...options,
    output: 'state/discovery/nested/leads.json',
  }));

  assert.equal(requests.length, 1);
  assert.ok(parentWasReplaced, 'The fixture must replace the parent while collection is active');
  assert.deepEqual(await readdir(target), ['untouched.txt']);
  assert.equal(await readFile(sentinel, 'utf8'), 'isolated fixture content');
});

test('search-cli-access-error-stream', async t => {
  const successfulQuery = 'Fixture Exported Engineer';
  const limitedQuery = 'Fixture Limited Engineer';
  const successfulHit = {
    url: `https://${sourceHost}/jobs/exported`,
    title: successfulQuery,
    company: 'Fixture Preserved Company',
    location,
  };
  const { root, options, requests } = await createFixture(t, (response, query) => {
    if (query.includes(successfulQuery)) return replyWithResults(response, [successfulHit]);
    assert.ok(query.includes(limitedQuery), `Unexpected search query ${query}`);
    reply(response, 429, 'text/plain', 'Too many requests');
  });
  const args = [
    cli, 'search', '--root', root, '--output', options.output, '--source', sourceId,
    '--query', successfulQuery, '--query', limitedQuery, '--location', location,
    '--search-url', options.searchUrl, '--allow-loopback',
  ];

  await assert.rejects(runCommand(process.execPath, args, { timeout: 10000 }), error => {
    assert.equal(error.code, 1);
    assert.doesNotThrow(() => JSON.parse(error.stdout), 'Stdout must contain valid JSON');
    assert.match(error.stderr, /\b(?:429|blocked|rate[ -]limit(?:ed|ing)?)\b/i);
    return true;
  });
  assert.equal(requests.length, 2);
  const leads = await readJson(path.join(root, options.output));
  const report = await readJson(path.join(root, discoveryState, 'leads.run.json'));
  assert.equal(leads.length, 1);
  assert.equal(leads[0].url, successfulHit.url);
  assert.equal(report.cells.find(cell => cell.query === successfulQuery)?.status, 'ok');
  assert.equal(report.cells.find(cell => cell.query === limitedQuery)?.status, 'blocked');
});
