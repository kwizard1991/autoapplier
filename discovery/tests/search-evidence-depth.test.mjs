import assert from 'node:assert/strict';
import dns from 'node:dns';
import fs from 'node:fs';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { resolveAutomatic } from '../automatic.mjs';
import { parsePage } from '../extract.mjs';
import { searchJobs } from '../search.mjs';
import { createTransport } from '../web.mjs';

const html = 'text/html; charset=utf-8';
const json = 'application/json; charset=utf-8';
const sourceId = 'germantechjobs';
const boardUrl = 'https://germantechjobs.de/jobs/fictional-ai-engineer';
const query = 'Applied AI Engineer';
const location = 'Berlin';
const filler = '<div>'.repeat(4000) + 'Fictional employer site footer.' + '</div>'.repeat(4000);

async function workspace(t) {
  const root = await mkdtemp(join(tmpdir(), 'search-evidence-depth-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

async function fixture(t, routes) {
  const requests = [];
  const server = createServer((request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1');
    requests.push(url);
    const [status, type, body] = routes[url.pathname] ?? [404, html, 'Fixture route not found'];
    response.writeHead(status, { 'Content-Type': type });
    response.end(typeof body === 'function' ? body(server.address().port) : body);
  });
  t.after(() => new Promise(resolve => server.close(resolve)));
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return { origin: `http://127.0.0.1:${server.address().port}`, requests };
}

function searchOptions(root, searchUrl, output = 'state/discovery/results.json') {
  return { root, searchUrl, output, sources: [sourceId], queries: [query], locations: [location],
    allowLoopback: true, maxRequests: 1 };
}

function onlyCell(report, status) {
  assert.equal(report.cells.length, 1);
  const [cell] = report.cells;
  assert.equal(cell.status, status, JSON.stringify(cell));
  assert.equal(cell.sourceId, sourceId);
  return cell;
}

function assertProviderFailure(report, status) {
  const cell = onlyCell(report, status);
  assert.equal(cell.stage, 'search_provider');
  assert.ok(cell.reason, 'provider failure should have a diagnostic');
  return cell;
}

function containsValue(value, predicate) {
  if (predicate(value)) return true;
  return value !== null && typeof value === 'object' && Object.values(value).some(
    child => containsValue(child, predicate),
  );
}

function resultHtml(inside = '') {
  return `<article class="result results_links web-result">
    <h2 class="result__title"><a class="result__a" href="${boardUrl}">Applied AI Engineer</a></h2>
    ${inside}
  </article>`;
}

test('search-sidecar-preserves-provider-evidence', async t => {
  const root = await workspace(t);
  const raw = {
    url: `${boardUrl}?utm_source=fixture&utm_medium=feed#overview`,
    title: query,
    company: 'Fictional Example Robotics',
    location,
    snippet: 'Unique JSON evidence: builds tools for marine research.',
  };
  const snippet = 'Unique HTML evidence: builds tools for atmospheric research.';
  const { origin, requests } = await fixture(t, {
    '/json': [200, json, JSON.stringify({ results: [raw] })],
    '/html': [200, html, `<html><head><title>Job search results</title></head><body>
      ${resultHtml(`<a class="result__snippet" href="${boardUrl}">${snippet}</a>`)}
    </body></html>`],
  });

  await t.test('complete JSON record and canonical lead', async () => {
    const output = 'state/discovery/json-evidence.json';
    await searchJobs(searchOptions(root, `${origin}/json`, output));
    const leads = JSON.parse(await readFile(join(root, output), 'utf8'));
    const report = JSON.parse(await readFile(join(root, 'state/discovery/json-evidence.run.json'), 'utf8'));
    assert.equal(leads.length, 1);
    assert.equal(leads[0].url, boardUrl);
    const sentQuery = requests.find(url => url.pathname === '/json')?.searchParams.get('q');
    assert.ok(sentQuery);
    assert.equal(onlyCell(report, 'ok').searchQuery, sentQuery);
    assert.ok(containsValue(report, value => value !== null && typeof value === 'object' &&
      isDeepStrictEqual(value.raw, raw) && value.provenance?.query === sentQuery &&
      value.provenance?.sourceId === sourceId && value.provenance?.searchLocation === location),
    'sidecar should pair the complete original provider record with its exact query provenance');
  });

  await t.test('unresolved HTML snippet', async () => {
    const output = 'state/discovery/html-evidence.json';
    await searchJobs(searchOptions(root, `${origin}/html`, output));
    const report = JSON.parse(await readFile(join(root, 'state/discovery/html-evidence.run.json'), 'utf8'));
    const sentQuery = requests.find(url => url.pathname === '/html')?.searchParams.get('q');
    assert.ok(sentQuery);
    assert.equal(onlyCell(report, 'needs_normalization').searchQuery, sentQuery);
    const [unresolved] = report.unresolved;
    assert.equal(report.unresolved.length, 1);
    assert.equal(unresolved.url, boardUrl);
    assert.equal(unresolved.provenance.query, sentQuery);
    assert.ok(containsValue(unresolved.raw, value => value === snippet), 'HTML snippet should survive as raw evidence');
    for (const field of ['company', 'location']) {
      assert.ok(!unresolved[field] && !unresolved.raw[field], `HTML did not establish ${field}`);
    }
    assert.deepEqual(JSON.parse(await readFile(join(root, output), 'utf8')), []);
  });
});

function guardOutputFilesystem(t) {
  const touches = [];
  const readMethods = ['access', 'exists', 'lstat', 'readFile', 'readdir', 'readlink', 'realpath', 'stat'];
  const writeMethods = ['appendFile', 'copyFile', 'link', 'mkdir', 'open', 'rename', 'rm', 'symlink', 'unlink', 'writeFile'];
  const deviceComponent = /(?:^|[/\\])(?:NUL|COM1|CONIN\$|CONOUT\$) *(?:\.[^/\\]*)?(?:$|[/\\])/i;
  for (const [module, suffix] of [[fs.promises, ''], [fs, ''], [fs, 'Sync']]) {
    for (const method of [...readMethods, ...writeMethods]) {
      const name = method + suffix;
      const original = module[name];
      if (typeof original !== 'function') continue;
      t.mock.method(module, name, function (target, ...args) {
        const path = target instanceof URL ? fileURLToPath(target) : String(target);
        if (deviceComponent.test(path) || writeMethods.includes(method)) {
          touches.push({ name, path });
          throw new Error('Filesystem fixture intercepted an operation');
        }
        return original.call(this, target, ...args);
      });
    }
  }
  syncBuiltinESMExports();
  return touches;
}

test('search-output-dos-device-stems', async t => {
  const root = await workspace(t);
  const { origin, requests } = await fixture(t, {
    '/search': [200, json, '{"results":[]}'],
  });
  const base = searchOptions(root, `${origin}/search`, 'state/discovery/next search.json');
  await searchJobs({ ...base, planOnly: true });
  assert.equal(requests.length, 0);
  assert.deepEqual(await readdir(root), []);
  await searchJobs(base);
  assert.equal(requests.length, 1);
  assert.deepEqual(JSON.parse(await readFile(join(root, base.output), 'utf8')), []);

  const touches = guardOutputFilesystem(t);
  try {
    const unsupported = ['NUL .json', 'COM1 .json', 'CONIN$/next.json', 'CONOUT$/next.json'];
    for (const name of unsupported) {
      for (const planOnly of [true, false]) {
        await t.test(`${planOnly ? 'plan' : 'live'} rejects ${name}`, async () => {
          const output = `state/discovery/${name}`;
          const operationsBefore = touches.length;
          const requestsBefore = requests.length;
          try {
            await assert.rejects(searchJobs({ ...base, output, planOnly }), /output|path|reserved|portable|invalid/i);
          } finally {
            assert.deepEqual(touches.slice(operationsBefore), [], 'invalid path must be rejected before filesystem I/O');
            assert.equal(requests.length, requestsBefore, 'invalid path must be rejected before provider requests');
          }
        });
      }
    }
    assert.deepEqual(touches, []);
    assert.equal(requests.length, 1);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

function transportConfig(origin) {
  return {
    timeoutMs: 2000,
    maxResponseBytes: 100_000,
    automatic: { enabled: true, searchUrl: `${origin}/lookup`, maxRequests: 12, maxPages: 8,
      maxDepth: 3, maxSearchResults: 4, maxRedirects: 4, cacheTtlHours: 24, allowLoopback: true },
  };
}

test('verifier-deep-ordinary-html', async t => {
  const { origin } = await fixture(t, {
    '/careers': [200, html, `<!doctype html><html><head><title>Careers</title></head>
      <body><a href="/jobs/1">AI Engineer</a>${filler}</body></html>`],
  });
  const url = `${origin}/careers`;
  const get = createTransport(transportConfig(origin));
  const response = await get(url, { remaining: 12 });
  assert.equal(response.status, 200);
  const page = parsePage(response.text, response.url);
  assert.equal(page.title, 'Careers');
  assert.ok(page.links.some(link => link.url === `${origin}/jobs/1` && link.title === 'AI Engineer'));
});

test('search-provider-cloudflare-denial-on-503', async t => {
  const root = await workspace(t);
  const { origin } = await fixture(t, {
    '/denial': [503, html, `<!doctype html><html><head><title>Access denied | Example</title></head>
      <body><div id="cf-error-details"><h1>Sorry, you have been blocked</h1>
      <p>Cloudflare Ray ID: 123abc456def</p></div></body></html>`],
    '/maintenance': [503, html, '<html><head><title>Maintenance</title></head><body><h1>Scheduled maintenance</h1><p>We will be back shortly.</p></body></html>'],
  });
  const denial = await searchJobs(searchOptions(root, `${origin}/denial`, 'state/discovery/denial.json'));
  assertProviderFailure(denial.report, 'blocked');
  const maintenance = await searchJobs(searchOptions(root, `${origin}/maintenance`, 'state/discovery/maintenance.json'));
  assertProviderFailure(maintenance.report, 'unavailable');
});

test('search-provider-result-article-heading-is-not-a-gate', async t => {
  const root = await workspace(t);
  const { origin } = await fixture(t, {
    '/result-heading': [200, html, `<!doctype html><html><head><title>Search results</title></head><body>
      ${resultHtml('<section><h1>Access denied</h1><p>The role develops explanatory messages for access errors in our engineering tools.</p></section>')}
    </body></html>`],
    '/page-heading': [200, html, '<!doctype html><html><head><title>Example</title></head><body><main><h1>Access denied</h1></main></body></html>'],
  });
  const result = await searchJobs(searchOptions(root, `${origin}/result-heading`, 'state/discovery/result-heading.json'));
  onlyCell(result.report, 'needs_normalization');
  assert.deepEqual(result.leads, []);
  assert.equal(result.report.unresolved.length, 1);
  assert.equal(result.report.unresolved[0].url, boardUrl);
  const gate = await searchJobs(searchOptions(root, `${origin}/page-heading`, 'state/discovery/page-heading.json'));
  assertProviderFailure(gate.report, 'blocked');
});

test('search-and-verifier-accept-deep-bounded-html', async t => {
  const root = await workspace(t);
  const company = 'Fictional Atlas Research';
  const title = 'AI Engineer';
  const structured = value => `<script type="application/ld+json">${JSON.stringify(value)}</script>`;
  const { origin, requests } = await fixture(t, {
    '/search': [200, html, `<html><head><title>Job search results</title></head><body>${resultHtml()}${filler}</body></html>`],
    '/': [200, html, port => {
      const identity = { '@context': 'https://schema.org', '@type': 'Organization',
        name: company, url: `http://127.0.0.1:${port}/` };
      return `<html><head><title>${company}</title>${structured(identity)}</head>
        <body><h1>${company}</h1><a href="/jobs/1">${title}</a></body></html>`;
    }],
    '/jobs/1': [200, html, port => {
      const employer = `http://127.0.0.1:${port}`;
      const posting = { '@context': 'https://schema.org', '@type': 'JobPosting',
        title, url: `${employer}/jobs/1`, description: 'Build AI tools for scientific research. German is not required.',
        datePosted: new Date().toISOString().slice(0, 10),
        hiringOrganization: { '@type': 'Organization', name: company, sameAs: `${employer}/` },
        jobLocation: { '@type': 'Place', address: { '@type': 'PostalAddress', addressLocality: location, addressCountry: 'DE' } } };
      return `<html><head><title>${title} at ${company}</title>${structured(posting)}</head>
        <body><h1>${title}</h1>${filler}</body></html>`;
    }],
  });
  const search = await searchJobs(searchOptions(root, `${origin}/search`));
  onlyCell(search.report, 'needs_normalization');
  assert.equal(search.report.unresolved.length, 1);
  assert.equal(search.report.unresolved[0].url, boardUrl);

  const result = await resolveAutomatic({
    lead: { company, title, location },
    config: transportConfig(origin),
    cached: { company, companyUrl: `${origin}/`, verifiedAt: new Date().toISOString() },
    budget: { remaining: 12 },
  });
  assert.ok(requests.some(url => url.pathname === '/jobs/1'), 'verifier should follow the employer job link');
  assert.equal(result.postings.length, 1, JSON.stringify(result.diagnostics));
  assert.equal(result.postings[0].url, `${origin}/jobs/1`);
  assert.equal(result.postings[0].title, title);
});

test('search-provider-dns-hostname-does-not-determine-status', async t => {
  const root = await workspace(t);
  const requested = [];
  const originalLookup = dns.lookup;
  const originalLookupPromise = dns.promises.lookup;
  const hostnames = ['ordinary.invalid', 'authentication.invalid'];
  const errorFor = hostname => Object.assign(new Error(`getaddrinfo ENOTFOUND ${hostname}`), {
    code: 'ENOTFOUND', syscall: 'getaddrinfo', hostname,
  });
  t.mock.method(dns, 'lookup', (hostname, options, callback) => {
    if (!hostnames.includes(hostname)) return originalLookup(hostname, options, callback);
    requested.push(hostname);
    queueMicrotask(() => (callback ?? options)(errorFor(hostname)));
  });
  t.mock.method(dns.promises, 'lookup', async (hostname, ...args) => {
    if (!hostnames.includes(hostname)) return originalLookupPromise(hostname, ...args);
    requested.push(hostname);
    throw errorFor(hostname);
  });
  syncBuiltinESMExports();
  try {
    for (const [index, hostname] of hostnames.entries()) {
      const opts = searchOptions(root, `http://${hostname}/search`, `state/discovery/dns-${index}.json`);
      const { report } = await searchJobs(opts);
      const cell = assertProviderFailure(report, 'unavailable');
      assert.match(cell.reason, /ENOTFOUND/);
      assert.ok(cell.reason.includes(hostname), cell.reason);
    }
    assert.deepEqual(requested, hostnames);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});
