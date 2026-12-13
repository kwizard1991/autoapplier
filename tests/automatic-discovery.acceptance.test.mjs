import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtemp, writeFile, readFile, mkdir, cp, rm, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Black-box tests: only documented CLI contracts and fictional HTTP fixtures.
const project = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const company = 'Lumen Orchard Labs';
const title = 'Head of AI';
const linkedin = 'https://www.linkedin.com/jobs/view/fictional-lumen-123';
const jsonld = value => `<script type="application/ld+json">${JSON.stringify(value)}</script>`;
const html = body => `<!doctype html><html lang="en"><body>${body}</body></html>`;

async function cli(script, root, args, timeoutMs = 12000) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(project, 'scripts', script), ...args, '--root', root], {
      cwd: project, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '', stderr = '';
    child.stdout.on('data', data => { stdout += data; });
    child.stderr.on('data', data => { stderr += data; });
    const timer = setTimeout(() => { child.kill(); reject(new Error(`CLI exceeded ${timeoutMs}ms: ${stderr}`)); }, timeoutMs);
    child.on('error', error => { clearTimeout(timer); reject(error); });
    child.on('close', code => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
  });
}

async function fixture(t, options = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'careers-acceptance-'));
  const hits = [];
  let mode = options.mode ?? 'normal';
  let origin;
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, origin);
    hits.push(url.pathname);
    res.setHeader('content-type', 'text/html; charset=utf-8');
    if (url.pathname === '/search') {
      assert.ok(url.searchParams.get('q'), 'search transport receives q');
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ results: [{ url: `${origin}/${mode === 'bait' ? 'aggregator' : 'employer'}`, title: company }] }));
    } else if (url.pathname === '/employer') {
      if (mode === 'redirect-loop' || mode === 'credential-redirect') {
        res.statusCode = 302;
        res.setHeader('location', mode === 'redirect-loop' ? `${origin}/employer` : origin.replace('http://', 'http://fixture:secret@') + '/jobs/one');
        res.end(); return;
      }
      if (mode === 'withdrawn') { res.statusCode = 410; res.end('Company site removed'); return; }
      res.end(html(jsonld({ '@context': 'https://schema.org', '@type': 'Organization', name: company, url: `${origin}/employer` }) +
        `<h1>${company}</h1><a href="/careers">Careers</a>`));
    } else if (url.pathname === '/careers') {
      if (mode === 'closed') { res.end(html('<h1>Careers</h1><p>No open positions.</p>')); return; }
      const links = mode === 'ambiguous' ? ['/jobs/one', '/jobs/two'] : mode === 'external' ? [origin.replace('127.0.0.1', 'localhost') + '/jobs/one'] : ['/jobs/one', '/jobs/one#description'];
      res.end(html(`<h1>${company} Careers</h1>` + links.map(link => `<a href="${link}">${title} — Berlin</a>`).join('')));
    } else if (url.pathname === '/aggregator') {
      res.end(html(jsonld({ '@context': 'https://schema.org', '@type': 'Organization', name: 'Unrelated Recruitment Marketplace', url: `${origin}/aggregator` }) +
        `<h1>Jobs at ${company}</h1><a href="/jobs/one">${title}</a>`));
    } else if (url.pathname.startsWith('/jobs/')) {
      const job = {
        '@context': 'https://schema.org', '@type': 'JobPosting', title,
        identifier: url.pathname, url: `${mode === 'external' ? origin.replace('127.0.0.1', 'localhost') : origin}${url.pathname}`,
        hiringOrganization: { '@type': 'Organization', name: company, sameAs: `${origin}/employer` },
        jobLocation: { '@type': 'Place', address: { '@type': 'PostalAddress', addressLocality: 'Berlin', addressCountry: 'DE' } },
        description: 'Lead our AI team. English is the working language. German is optional and is not required.',
        datePosted: new Date(Date.now() - 86400000).toISOString(), validThrough: '2099-12-31T23:59:59Z', inLanguage: 'en',
      };
      if (mode === 'unknown') { delete job.datePosted; delete job.inLanguage; job.description = 'Lead our AI team.'; }
      if (mode === 'expired') job.validThrough = '2020-01-01T00:00:00Z';
      if (mode === 'wrong-company') job.hiringOrganization.name = 'Another Fictional Employer';
      if (mode === 'wrong-title') job.title = 'Senior AI Engineer';
      if (mode === 'slow') { setTimeout(() => { if (!res.destroyed) res.end(html(jsonld(job))); }, 1500); return; }
      if (mode === 'oversized') { res.end(html('x'.repeat(100000) + jsonld(job))); return; }
      res.end(html(`<link rel="canonical" href="${job.url}">` + jsonld({ '@graph': [job] })));
    } else { res.statusCode = 404; res.end('Not found'); }
  });
  await new Promise(resolve => server.listen(0, resolve));
  origin = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); await rm(root, { recursive: true, force: true }); });
  const tracker = JSON.stringify([]);
  await writeFile(path.join(root, 'tracker-MASTER.json'), tracker);
  const config = {
    version: 1, filters: { locations: ['Berlin'], titleIncludes: ['AI'], languages: ['en'], maxAgeDays: 30 },
    timeoutMs: 2000, maxResponseBytes: 200000,
    automatic: { searchUrl: `${origin}/search`, allowLoopback: true, maxRequests: 16, maxPages: 12, maxDepth: 3, maxSearchResults: 4, maxRedirects: 2, cacheTtlHours: 24 },
    ...options.config,
  };
  if (options.automatic) config.automatic = { ...config.automatic, ...options.automatic };
  await writeFile(path.join(root, 'discovery.json'), JSON.stringify(config));
  const header = options.hint ? 'Company,Job Title,Location(s),LinkedIn URL,Careers page' : 'Company,Job Title,Location(s),LinkedIn URL';
  await writeFile(path.join(root, 'leads.csv'), `${header}\r\n${company},${title},Berlin,${linkedin}${options.hint ? `,${origin}/aggregator` : ''}\r\n`);
  return {
    root, origin, hits, setMode(value) { mode = value; },
    async run() {
      const result = await cli('discover.mjs', root, ['run', '--config', 'discovery.json', '--input', 'leads.csv', '--output', 'queue.json']);
      assert.equal(result.code, 0, `discovery CLI: ${result.stderr}\n${result.stdout}`);
      assert.equal(await readFile(path.join(root, 'tracker-MASTER.json'), 'utf8'), tracker, 'discovery leaves tracker bytes unchanged');
      return JSON.parse(await readFile(path.join(root, 'queue.json'), 'utf8'));
    },
  };
}

test('AUTO-01: no sources or URL hints discovers an official linked role, deduplicates fragments, preserves stable IDs and provenance', async t => {
  const f = await fixture(t);
  const queue = await f.run();
  assert.equal(queue.version, 1);
  assert.equal(queue.candidates.length, 1, JSON.stringify(queue));
  const candidate = queue.candidates[0];
  assert.equal(candidate.company, company);
  assert.equal(candidate.title, title);
  assert.equal(candidate.url, `${f.origin}/jobs/one`);
  assert.equal(candidate.provenance.leadUrl, linkedin);
  assert.equal(candidate.provenance.careersUrl, `${f.origin}/careers`);
  assert.equal(candidate.provenance.sourceUrl, `${f.origin}/jobs/one`);
  assert.ok(Number.isFinite(Date.parse(candidate.provenance.verifiedAt)));
  const evidence = JSON.stringify(candidate.provenance.evidence ?? candidate.evidence);
  assert.ok(evidence?.includes('/employer') && evidence.includes('/careers') && evidence.includes('/jobs/one'), 'evidence retains employer-to-posting chain');
  const again = await f.run();
  assert.equal(again.candidates[0].id, candidate.id);
  const files = await readdir(path.join(f.root, 'state', 'discovery'), { recursive: true });
  assert.ok(files.some(name => name.endsWith('resolved-companies.json')), 'derived company cache persisted');
  f.setMode('withdrawn');
  const withdrawn = await f.run();
  assert.equal(withdrawn.candidates.length, 0, 'cached resolution must be revalidated');
});

test('AUTO-02: missing date, language and German evidence exports needs-input and unchanged application CLI pauses', async t => {
  const f = await fixture(t, { mode: 'unknown' });
  const queue = await f.run();
  assert.equal(queue.candidates.length, 1, JSON.stringify(queue));
  const c = queue.candidates[0];
  assert.equal(c.publishedAt, null);
  assert.equal(c.language, null);
  assert.equal(c.germanRequired, null);
  assert.equal(c.screening.status, 'needs-input');
  assert.ok(c.screening.reasons.length >= 1);
  await mkdir(path.join(f.root, 'scripts'), { recursive: true });
  await cp(path.join(project, 'scripts', 'tracker.mjs'), path.join(f.root, 'scripts', 'tracker.mjs'));
  await writeFile(path.join(f.root, 'application.json'), JSON.stringify({
    version: 1, autoSubmit: false, weeklyCap: 50, maxPerRun: 1, stateDir: 'state/application', trackerFile: 'tracker-MASTER.json',
    filters: { locations: ['Berlin'], languages: ['en'], maxAgeDays: 30 }, applications: {},
    browser: { adapter: 'playwright', headless: true, mappingFile: 'mapping.json' }, model: { adapter: 'none' },
  }));
  await writeFile(path.join(f.root, 'mapping.json'), JSON.stringify({ version: 1, allowedHosts: ['127.0.0.1'], fields: [], uploads: [], requiredAnswers: [], submitSelector: '#submit', successSelector: '#receipt', successText: 'Application received' }));
  const applied = await cli('apply.mjs', f.root, ['run', '--config', 'application.json', '--queue', 'queue.json']);
  assert.equal(applied.code, 0, applied.stderr);
  assert.match(applied.stdout, /needs-input/);
  assert.equal(f.hits.filter(hit => hit.includes('submit')).length, 0);
});

for (const mode of ['bait', 'wrong-company', 'wrong-title', 'expired', 'closed', 'ambiguous']) {
  test(`AUTO-03-${mode}: rejects unsafe or unresolved official matching`, async t => {
    const f = await fixture(t, { mode });
    const queue = await f.run();
    assert.equal(queue.candidates.length, 0, JSON.stringify(queue));
    assert.ok(queue.unresolved.length || queue.diagnostics.length, 'failure remains observable');
  });
}

test('AUTO-04: CSV careers hints cannot establish employer ownership alone', async t => {
  const f = await fixture(t, { mode: 'bait', hint: true });
  const queue = await f.run();
  assert.equal(queue.candidates.length, 0, JSON.stringify(queue));
});

test('AUTO-05: loopback is refused by default before any HTTP request', async t => {
  const f = await fixture(t, { automatic: { allowLoopback: false } });
  const queue = await f.run();
  assert.equal(queue.candidates.length, 0);
  assert.equal(f.hits.length, 0);
  assert.ok(queue.unresolved.length || queue.diagnostics.length);
});

test('AUTO-06: request budget prevents unbounded traversal', async t => {
  const f = await fixture(t, { automatic: { maxRequests: 2 } });
  const queue = await f.run();
  assert.ok(f.hits.length <= 2, `received ${f.hits.length} requests`);
  assert.equal(queue.candidates.length, 0);
  assert.ok(queue.unresolved.length || queue.diagnostics.length);
});

for (const mode of ['slow', 'oversized']) {
  test(`AUTO-07-${mode}: response time and byte limits leave an explicit unresolved result`, async t => {
    const f = await fixture(t, { mode, config: { timeoutMs: 250, maxResponseBytes: 2000 } });
    const start = Date.now();
    const queue = await f.run();
    assert.equal(queue.candidates.length, 0);
    assert.ok(queue.unresolved.length || queue.diagnostics.length);
    assert.ok(Date.now() - start < 8000, 'bounded CLI completion');
  });
}

test('AUTO-08: explicit automatic disabled performs no search', async t => {
  const f = await fixture(t, { automatic: { enabled: false } });
  const queue = await f.run();
  assert.equal(queue.candidates.length, 0);
  assert.equal(f.hits.length, 0);
});

test('AUTO-09: an actual employer careers link authorizes a different ATS hostname', async t => {
  const f = await fixture(t, { mode: 'external' });
  const queue = await f.run();
  assert.equal(queue.candidates.length, 1, JSON.stringify(queue));
  assert.equal(queue.candidates[0].url, f.origin.replace('127.0.0.1', 'localhost') + '/jobs/one');
  const evidence = JSON.stringify(queue.candidates[0].provenance.evidence ?? queue.candidates[0].evidence);
  assert.ok(evidence.includes('localhost') && evidence.includes('/careers'));
});

for (const mode of ['redirect-loop', 'credential-redirect']) {
  test(`AUTO-10-${mode}: unsafe or excessive redirects cannot export a candidate`, async t => {
    const f = await fixture(t, { mode });
    const queue = await f.run();
    assert.equal(queue.candidates.length, 0, JSON.stringify(queue));
    assert.ok(queue.unresolved.length || queue.diagnostics.length);
    assert.ok(f.hits.length <= 5, 'redirects are bounded');
    if (mode === 'credential-redirect') assert.ok(!f.hits.includes('/jobs/one'), 'credential-bearing redirect rejected before fetch');
  });
}
