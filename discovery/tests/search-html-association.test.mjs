import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cpuUsage } from 'node:process';
import test from 'node:test';
import { searchJobs } from '../search.mjs';

const sourceId = 'wellfound';
const firstUrl = 'https://wellfound.com/jobs/1101-ai-engineer';
const secondUrl = 'https://wellfound.com/jobs/1102-head-of-ai';

async function serveSearch(t, html, options = {}) {
  const root = await mkdtemp(join(tmpdir(), 'search-html-association-'));
  t.after(() => rm(root, { force: true, recursive: true }));
  await mkdir(join(root, 'state', 'discovery'), { recursive: true });

  const requests = [];
  const server = createServer((request, response) => {
    requests.push(new URL(request.url, 'http://' + request.headers.host));
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    response.end(html);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const before = cpuUsage();
  const { leads, report } = await searchJobs({
    root,
    output: 'state/discovery/association.json',
    queries: ['AI engineer OR head of AI'],
    locations: ['Berlin'],
    sources: [sourceId],
    searchUrl: 'http://127.0.0.1:' + server.address().port + '/search',
    allowLoopback: true,
    ...options,
  });
  const elapsedCpu = cpuUsage(before);
  assert.equal(requests.length, 1);
  const request = requests[0];
  assert.equal(report.cells.length, 1);
  const cell = report.cells[0];
  assert.deepEqual(leads, []);
  assert.equal(cell.searchQuery, request.searchParams.get('q'));
  assert.match(cell.searchQuery, /site:wellfound\.com.*AI engineer OR head of AI.*Berlin/i);
  return { report, cell, request, root, elapsedCpu };
}

function assertHitProvenance(hit, cell, resultIndex) {
  assert.ok(hit, 'expected a considered hit');
  assert.equal(hit.provenance.query, cell.searchQuery);
  assert.equal(hit.provenance.sourceId, sourceId);
  assert.equal(hit.provenance.searchLocation, 'Berlin');
  assert.ok(Number.isFinite(Date.parse(hit.provenance.discoveredAt)));
  assert.ok(Number.isInteger(cell.id));
  assert.equal(hit.provenance.cellId, cell.id);
  assert.equal(hit.provenance.resultIndex, resultIndex);
}

function resultAnchor(url, title) {
  return `<a class="result__a" href="${url}">${title}</a>`;
}

test('search-html-snippet-stays-with-own-result', async (t) => {
  const secondSnippet = 'A linked description only for the second opportunity.';
  const { report, cell } = await serveSearch(t, `
    <main>
      ${resultAnchor(firstUrl, 'AI Engineer')}
      ${resultAnchor(secondUrl, 'Head of AI')}
      <a class="result__snippet" href="${secondUrl}">${secondSnippet}</a>
    </main>`);
  assert.equal(cell.status, 'needs_normalization');
  assert.equal(report.unresolved.length, 2);
  const first = report.unresolved.find(({ url }) => url === firstUrl);
  const second = report.unresolved.find(({ url }) => url === secondUrl);
  assert.ok(first);
  assert.ok(second);
  assert.equal(first.raw.snippet ?? '', '');
  assert.equal(second.raw.snippet, secondSnippet);
  assertHitProvenance(first, cell, 0);
  assertHitProvenance(second, cell, 1);
});

test('search-html-shared-parent-snippet-provenance', async (t) => {
  const firstSnippet = 'Build and evaluate retrieval for the first role.';
  const secondSnippet = 'Lead the research group in the second role.';
  const { report, cell } = await serveSearch(t, `
    <div>
      ${resultAnchor(firstUrl, 'AI Engineer')}
      <p class="result__snippet">${firstSnippet}</p>
      ${resultAnchor(secondUrl, 'Head of AI')}
      <p class="result__snippet">${secondSnippet}</p>
    </div>`);
  assert.equal(cell.status, 'needs_normalization');
  assert.equal(report.unresolved.length, 2);
  const first = report.unresolved.find(({ url }) => url === firstUrl);
  const second = report.unresolved.find(({ url }) => url === secondUrl);
  assert.ok(first);
  assert.ok(second);
  assert.equal(first.raw.snippet, firstSnippet);
  assert.equal(second.raw.snippet, secondSnippet);
  assertHitProvenance(first, cell, 0);
  assertHitProvenance(second, cell, 1);
});

for (const tag of ['article', 'div']) {
  test(`search-html-outer-card-snippet-preserved (${tag})`, async (t) => {
    const snippet = 'Design trustworthy search systems on the employer team.';
    const { report, cell } = await serveSearch(t, `
      <${tag} class="result">
        <div class="result__body"><h2>${resultAnchor(firstUrl, 'AI Engineer')}</h2></div>
        <p class="result__snippet">${snippet}</p>
      </${tag}>`);
    assert.equal(cell.status, 'needs_normalization');
    assert.equal(report.unresolved.length, 1);
    const [hit] = report.unresolved;
    assert.equal(hit.url, firstUrl);
    assert.equal(hit.raw.snippet, snippet);
    assertHitProvenance(hit, cell, 0);
  });
}

test('search-provider-result-only-quote-is-not-a-gate', async (t) => {
  await t.test('result title is retained', async (st) => {
    const { report, cell } = await serveSearch(st, `
      <article class="result">${resultAnchor(firstUrl, 'Access denied')}</article>`);
    assert.equal(cell.status, 'needs_normalization');
    assert.equal(report.unresolved.length, 1);
    assert.equal(report.unresolved[0].url, firstUrl);
    assert.equal(report.unresolved[0].raw.title, 'Access denied');
  });

  await t.test('standalone page-level heading is blocked', async (st) => {
    const { report, cell } = await serveSearch(st, '<!doctype html><h1>Access denied</h1>');
    assert.equal(cell.status, 'blocked');
    assert.equal(cell.stage, 'search_provider');
    assert.deepEqual(report.unresolved, []);
  });
});

test('search-html-ambiguous-snippet-evidence-keeps-original-response', async (t) => {
  const snippet = 'Unrelated provider description &amp; a second detail.';
  const html = `<!doctype html>
<main>
  <div>${resultAnchor(firstUrl, 'AI Engineer')}</div>
  <div>${resultAnchor(secondUrl, 'Head of AI')}</div>
  <aside><p class="result__snippet">${snippet}</p></aside>
</main>
`;
  const { report, cell, request, root } = await serveSearch(t, html);
  assert.equal(cell.status, 'needs_normalization');
  assert.equal(report.unresolved.length, 2);
  for (const [index, hit] of report.unresolved.entries()) {
    assert.equal(hit.raw.snippet ?? '', '');
    assert.equal(hit.raw.company ?? '', '');
    assert.equal(hit.raw.location ?? '', '');
    assertHitProvenance(hit, cell, index);
  }
  assert.equal(report.rawHits.length, 2);
  for (const [index, hit] of report.rawHits.entries()) {
    assert.equal(hit.raw.snippet ?? '', '');
    assertHitProvenance(hit, cell, index);
  }
  assert.deepEqual(cell.response, { url: request.href, type: 'html', text: html });
  const persisted = JSON.parse(await readFile(join(root, 'state', 'discovery', 'association.run.json'), 'utf8'));
  assert.deepEqual(persisted.cells[0].response, cell.response);
  assert.equal(JSON.stringify(persisted).split(JSON.stringify(html)).length - 1, 1);
});

test('search-html-capped-flat-results', { timeout: 30_000 }, async (t) => {
  const count = 5000;
  const anchors = Array.from({ length: count }, (_, index) =>
    resultAnchor('https://wellfound.com/jobs/' + index + '-ai-engineer', 'AI Engineer ' + index));
  const html = '<!doctype html><main>' + anchors.join('\n') + '</main>';
  const { report, cell, elapsedCpu } = await serveSearch(t, html, { maxResultsPerQuery: 1 });
  assert.equal(cell.status, 'needs_normalization');
  assert.equal(cell.resultCount, count);
  assert.equal(cell.truncated, true);
  assert.equal(report.status, 'partial');
  assert.equal(report.coverageComplete, false);
  assert.equal(report.unresolved.length, 1);
  assert.equal(report.rawHits.length, 1);
  assert.equal(report.unresolved[0].url, 'https://wellfound.com/jobs/0-ai-engineer');
  const cpuSeconds = (elapsedCpu.user + elapsedCpu.system) / 1_000_000;
  // Process CPU time avoids failures from scheduler delays and permits substantial machine variation.
  assert.ok(cpuSeconds < 2.5, `one capped search used ${cpuSeconds.toFixed(2)} seconds of CPU`);
  assertHitProvenance(report.unresolved[0], cell, 0);
  assertHitProvenance(report.rawHits[0], cell, 0);
});
