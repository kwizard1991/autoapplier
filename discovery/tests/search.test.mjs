import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { searchJobs } from '../search.mjs';

const exec = promisify(execFile);
const cli = fileURLToPath(new URL('../../scripts/discover.mjs', import.meta.url));
const catalogBytes = await readFile(new URL('../search-sources.json', import.meta.url));
const catalog = JSON.parse(catalogBytes);
const sourceIds = [
  'germantechjobs', 'wearedevelopers', 'berlinstartupjobs', 'wellfound', 'arbeitnow',
  'jobriver', 'get-in-it', 'golem', 'relocate', 'stepstone', 'xing', 'arbeitsagentur',
  'uncrowded', 'hunt', 'unlistedroles', 'landed',
];
const output = 'state/discovery/acceptance.json';
const sidecar = 'state/discovery/acceptance.run.json';

async function workspace(t) {
  const root = await mkdtemp(join(tmpdir(), 'discovery-search-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'state', 'discovery'), { recursive: true });
  await mkdir(join(root, 'discovery'));
  await writeFile(join(root, 'discovery', 'search-sources.json'), catalogBytes);
  return root;
}

async function provider(t, reply) {
  const requests = [];
  const server = createServer((request, response) => {
    requests.push({ method: request.method, query: new URL(request.url, 'http://fixture').searchParams.get('q') });
    reply(response, requests.length);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  return { requests, searchUrl: `http://127.0.0.1:${server.address().port}/search` };
}

function send(response, data, status = 200, contentType = 'application/json') {
  response.writeHead(status, { 'content-type': contentType });
  response.end(typeof data === 'string' ? data : JSON.stringify(data));
}

function options(root, searchUrl, overrides = {}) {
  return {
    root, output, searchUrl, allowLoopback: true,
    sources: ['germantechjobs'], queries: ['Head of AI'], locations: ['Berlin'],
    ...overrides,
  };
}

function host(id = 'germantechjobs') {
  return catalog.sources.find(source => source.id === id).hosts[0];
}

function record(url, title = 'Head of AI') {
  return { url, title, company: 'Fictional Example Robotics', location: 'Berlin' };
}

function reportObjects(value) {
  if (value === null || typeof value !== 'object') return [];
  return [value, ...Object.values(value).flatMap(reportObjects)];
}

function cellsWith(report, status) {
  return reportObjects(report).filter(value => value.status === status);
}

async function runCli(root, ...args) {
  try {
    const result = await exec(process.execPath, [cli, 'search', '--root', root, ...args], { timeout: 12_000 });
    return { ...result, code: 0 };
  } catch (error) {
    if (!Number.isInteger(error.code)) throw error;
    return { stdout: error.stdout, stderr: error.stderr, code: error.code };
  }
}

test('[1] the public catalog and offline default plan cover every source and both search themes', async t => {
  assert.equal(catalog.version, 1);
  const ids = catalog.sources.map(source => source.id);
  assert.equal(new Set(ids).size, ids.length);
  for (const id of sourceIds) assert.ok(ids.includes(id), `catalog is missing ${id}`);
  assert.ok(!ids.includes('honeypot'));
  for (const source of catalog.sources) {
    assert.ok(Array.isArray(source.hosts) && source.hosts.length > 0);
    for (const field of ['id', 'name', 'category', 'nativeUrl', 'accessNotes', 'workaround']) {
      assert.ok(source[field]?.length > 0, `${source.id} is missing ${field}`);
    }
  }

  const root = await workspace(t);
  const fixture = await provider(t, response => send(response, { results: [] }));
  const { leads, report } = await searchJobs({ root, output, searchUrl: fixture.searchUrl, allowLoopback: true, planOnly: true });
  assert.deepEqual(leads, []);
  const plan = JSON.stringify(report);
  for (const id of ids) assert.ok(plan.includes(`"${id}"`), `default plan is missing ${id}`);
  assert.match(plan, /Berlin/i);
  assert.match(plan, /germany.{0,30}remote|remote.{0,30}germany/i);
  assert.match(plan, /head of ai|director|founding|leadership/i);
  assert.match(plan, /engineer|hands.on/i);
  assert.deepEqual(fixture.requests, []);
  assert.deepEqual(await readdir(join(root, 'state', 'discovery')), []);

  const help = await exec(process.execPath, [cli, 'search', '--help']);
  assert.match(help.stdout, /discovery|verification/i);
  assert.match(help.stdout, /blocked|access/i);
  assert.match(help.stdout, /screen|filter|unverified/i);
  const runHelp = await exec(process.execPath, [cli, 'run', '--help']);
  assert.match(runHelp.stdout, /\brun\b/);
});

test('[2, 3] site queries yield complete leads, merge provenance and reject hostname lookalikes', async t => {
  const root = await workspace(t);
  const canonical = `https://jobs.${host()}/jobs/42`;
  const lookalike = `https://${host()}.example.test/jobs/43`;
  const prefixed = `https://not${host()}/jobs/44`;
  const fixture = await provider(t, (response, count) => send(response, { results: count === 1 ? [
    record(`${canonical}#details`), record(lookalike), record(prefixed),
    { title: 'Unknown employer and location', url: `https://${host()}/jobs/45` },
  ] : [record(canonical)] }));
  const queries = ['Head of AI', 'Founding AI Engineer'];
  const { leads, report } = await searchJobs(options(root, fixture.searchUrl, { queries }));

  assert.deepEqual(fixture.requests.map(({ method }) => method), ['GET', 'GET']);
  const domains = catalog.sources.find(source => source.id === 'germantechjobs').hosts;
  for (const [index, request] of fixture.requests.entries()) {
    assert.ok(request.query && domains.some(candidate => request.query.includes(`site:${candidate}`)));
    assert.ok(request.query.includes(queries[index]));
    assert.match(request.query, /Berlin/i);
  }
  assert.equal(leads.length, 1);
  const [{ company, title, location, url, provenance }] = leads;
  assert.deepEqual({ company, title, location, url }, record(canonical));
  assert.match(JSON.stringify(provenance), /Head of AI/);
  assert.match(JSON.stringify(provenance), /Founding AI Engineer/);
  assert.deepEqual(JSON.parse(await readFile(join(root, output), 'utf8')), leads);
  assert.deepEqual(JSON.parse(await readFile(join(root, sidecar), 'utf8')), report);
  assert.equal(report.version, 1);
  assert.equal(report.kind, 'discovery-source-search');
  const diagnostics = JSON.stringify(report);
  assert.match(diagnostics, /Unknown employer and location/);
  for (const excluded of [lookalike, prefixed]) assert.ok(diagnostics.includes(excluded));
  assert.match(diagnostics, /30.day|30 day/i);
  assert.match(diagnostics, /German/i);
  assert.match(diagnostics, /eligib/i);
  assert.match(diagnostics, /unverified|verification|"verified":false/i);
  assert.ok(cellsWith(report, 'ok').length > 0);
});

test('[2, 3] HTML result anchors and empty responses preserve uncertainty without generating leads', async t => {
  const root = await workspace(t);
  const job = `https://${host()}/jobs/html`;
  const bad = `https://${host()}.example.test/jobs/html`;
  const wrapper = url => `https://duckduckgo.com/l/?uddg=${encodeURIComponent(url)}`;
  const responses = [
    `<main><a href="${job}/navigation">Browse this board</a>` +
    `<a class="result__a" href="${wrapper(job)}">HTML result title</a>` +
    `<a class="result__a" href="${wrapper(bad)}">Off-site result</a></main>`,
    '<main><div class="no-results">No results found</div></main>',
    { results: [] },
  ];
  const fixture = await provider(t, (response, count) => {
    const data = responses[count - 1];
    send(response, data, 200, typeof data === 'string' ? 'text/html' : 'application/json');
  });
  const result = await runCli(root, '--output', output, '--search-url', fixture.searchUrl,
    '--allow-loopback', '--source', 'germantechjobs', '--query', 'Head of AI', '--query', 'AI Engineer', '--query', 'Founding AI Engineer', '--location', 'Berlin');
  assert.equal(result.code, 0, result.stderr);
  assert.doesNotThrow(() => JSON.parse(result.stdout));
  assert.equal(fixture.requests.length, 3);
  assert.deepEqual(JSON.parse(await readFile(join(root, output), 'utf8')), []);
  const report = JSON.parse(await readFile(join(root, sidecar), 'utf8'));
  assert.ok(cellsWith(report, 'needs_normalization').length >= 1);
  assert.ok(cellsWith(report, 'empty_unverified').length >= 2);
  const objects = reportObjects(report);
  assert.ok(objects.some(value => Object.values(value).includes(job)), 'the wrapped result URL should be available for normalization');
  assert.ok(!objects.some(value => value.title === 'Browse this board'), 'navigation anchor was treated as a hit');
  assert.match(JSON.stringify(report), /off.domain|hostname|outside.*domain|mismatch/i);
});

test('[2, 3] blocked provider cells and request budget preserve partial CLI output', async t => {
  const root = await workspace(t);
  const fixture = await provider(t, (response, count) => {
    if (count === 1) return send(response, 'Too Many Requests', 429, 'text/plain');
    const request = fixture.requests[count - 1];
    const board = request.query.includes(`site:${host('arbeitnow')}`) ? 'arbeitnow' : 'germantechjobs';
    send(response, { results: [record(`https://${host(board)}/jobs/73`), record(`https://${host(board)}/jobs/74`)] });
  });
  const result = await runCli(root, '--output', output, '--search-url', fixture.searchUrl, '--allow-loopback',
    '--source', 'germantechjobs', '--source', 'arbeitnow', '--query', 'Head of AI',
    '--location', 'Berlin', '--location', 'Germany remote', '--max-requests', '2', '--max-results-per-query', '1');
  assert.notEqual(result.code, 0);
  assert.equal(fixture.requests.length, 2);
  const leads = JSON.parse(await readFile(join(root, output), 'utf8'));
  assert.equal(leads.length, 1);
  assert.equal(leads[0].company, 'Fictional Example Robotics');
  const report = JSON.parse(await readFile(join(root, sidecar), 'utf8'));
  const blocked = cellsWith(report, 'blocked');
  assert.ok(blocked.some(cell => /provider|search.engine/i.test(JSON.stringify(cell))));
  assert.ok(blocked.some(cell => cell.reason && cell.workaround));
  assert.ok(cellsWith(report, 'skipped_budget').length >= 2);
  assert.ok(reportObjects(report).some(value => value.truncated === true));
  assert.match(JSON.stringify(report), /partial|"(?:\w*complete|coverage)":false/i);
});

test('[2] malformed, generic, challenge, timeout and oversized responses stay explicit', async t => {
  const root = await workspace(t);
  const fixture = await provider(t, (response, count) => {
    if (count === 1) return send(response, '{"results":');
    if (count === 2) return send(response, '<main><a href="/nav">Navigation</a></main>', 200, 'text/html');
    if (count === 3) return send(response, '<title>Just a moment...</title><p>Please verify you are human to continue</p>', 200, 'text/html');
    if (count === 4) return;
    send(response, { results: [record(`https://${host()}/jobs/78`, 'x'.repeat(2_000))] });
  });
  const { leads, report } = await searchJobs(options(root, fixture.searchUrl, {
    queries: ['AI Manager', 'AI Director', 'AI Principal', 'AI Engineer', 'AI Founder'],
    timeoutMs: 200, maxResponseBytes: 1024,
  }));
  assert.equal(fixture.requests.length, 5);
  assert.deepEqual(leads, []);
  assert.equal(cellsWith(report, 'ok').length, 0);
  assert.equal(cellsWith(report, 'empty_unverified').length, 0);
  assert.ok(cellsWith(report, 'blocked').length >= 1);
  const diagnostics = JSON.stringify(report);
  assert.match(diagnostics, /json/i);
  assert.match(diagnostics, /html|unrecognized|unsupported/i);
  assert.match(diagnostics, /timeout|timed.out|deadline/i);
  assert.match(diagnostics, /byte|too.large|size.limit/i);
});

test('[2] each query waits for the previous provider response', async t => {
  const root = await workspace(t);
  const overlappingRequests = [];
  let firstResponseSent = false;
  const fixture = await provider(t, (response, count) => {
    if (count === 1) {
      setTimeout(() => {
        firstResponseSent = true;
        send(response, { results: [] });
      }, 50);
      return;
    }
    if (!firstResponseSent) overlappingRequests.push(count);
    send(response, { results: [] });
  });

  const { report } = await searchJobs(options(root, fixture.searchUrl, {
    queries: ['Head of AI', 'AI Engineer', 'Founding AI Engineer'],
  }));

  assert.equal(fixture.requests.length, 3);
  assert.deepEqual(overlappingRequests, []);
  assert.equal(cellsWith(report, 'empty_unverified').length, 3);
});

test('[3] validation, preexisting files and linked output directories are rejected before requests', async t => {
  const root = await workspace(t);
  const fixture = await provider(t, response => send(response, { results: [] }));
  const base = options(root, fixture.searchUrl);
  for (const override of [
    { output: 'state/discovery/../../escape.json' }, { output: 'discovery/search-sources.json' },
    { output: 'state/discovery/acceptance.txt' }, { sources: ['unknown-board'] },
    { queries: [] }, { locations: [' '] }, { maxRequests: 0 }, { maxRequests: 1.5 },
    { maxResultsPerQuery: 51 }, { timeoutMs: 99 }, { maxResponseBytes: 1023 },
    { allowLoopback: 'true' }, { planOnly: 1 },
    { searchUrl: fixture.searchUrl.replace('http://', 'http://test:fixture@') },
  ]) await assert.rejects(() => searchJobs({ ...base, ...override }), JSON.stringify(override));

  await writeFile(join(root, output), 'existing lead input', { flag: 'wx' });
  await assert.rejects(() => searchJobs(base));
  assert.equal(await readFile(join(root, output), 'utf8'), 'existing lead input');
  await writeFile(join(root, sidecar), 'existing report', { flag: 'wx' });
  await assert.rejects(() => searchJobs({ ...base, output: 'state/discovery/acceptance.run.json' }));
  await rm(join(root, output));
  await assert.rejects(() => searchJobs(base));
  assert.equal(await readFile(join(root, sidecar), 'utf8'), 'existing report');

  const outside = join(root, 'outside');
  await mkdir(outside);
  await symlink(outside, join(root, 'state', 'discovery', 'linked'), 'junction');
  await assert.rejects(() => searchJobs({ ...base, output: 'state/discovery/linked/new.json' }));
  assert.deepEqual(await readdir(outside), []);

  const flags = ['--output', 'state/discovery/cli.json', '--search-url', fixture.searchUrl, '--allow-loopback'];
  for (const extra of [['--unknown-flag'], ['--query'], ['--output', 'state/discovery/duplicate.json']]) {
    const result = await runCli(root, ...flags, ...extra);
    assert.notEqual(result.code, 0);
    assert.ok(result.stderr.trim());
  }
  assert.deepEqual(fixture.requests, []);
});
