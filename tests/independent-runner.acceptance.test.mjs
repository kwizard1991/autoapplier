import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, readFile, readdir, copyFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve, join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:http';

// Independent acceptance tests: public CLI/queue contracts, fictional local data only.
const project = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const scripts = { discovery: join(project, 'scripts/discover.mjs'), application: join(project, 'scripts/apply.mjs') };
const now = () => new Date().toISOString();
const posting = (overrides = {}) => ({ id: 'official-1', title: 'Director AI', location: 'Berlin', url: 'https://jobs.fictional.example/1', publishedAt: now(), language: 'en', germanRequired: false, description: 'Lead a fictional AI team.', ...overrides });
const candidate = (overrides = {}) => ({ ...posting(), id: 'fictional-candidate-1', company: 'Fictional Labs', provenance: { careersUrl: 'https://fictional.example/careers', sourceUrl: 'https://jobs.fictional.example/feed', leadUrl: 'https://www.linkedin.com/jobs/view/fictional', verifiedAt: now() }, ...overrides });

async function put(root, path, data) {
  const file = join(root, path);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, typeof data === 'string' ? data : JSON.stringify(data));
}
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'independent-runner-acceptance-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await put(root, 'tracker-MASTER.json', []);
  await mkdir(join(root, 'scripts'), { recursive: true });
  await copyFile(join(project, 'scripts/tracker.mjs'), join(root, 'scripts/tracker.mjs'));
  return root;
}
function cli(kind, args, { cwd = tmpdir(), timeout = 70000 } = {}) {
  return new Promise((resolveResult, reject) => {
    const child = spawn(process.execPath, [scripts[kind], ...args], { cwd, env: { ...process.env }, windowsHide: true });
    let stdout = '', stderr = '', timedOut = false;
    const timer = setTimeout(() => { timedOut = true; child.kill(); }, timeout);
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (code, signal) => { clearTimeout(timer); resolveResult({ code, signal, stdout, stderr, timedOut }); });
  });
}
function success(result) {
  assert.equal(result.timedOut, false, `CLI timed out: ${result.stderr}`);
  assert.equal(result.code, 0, `CLI failed: ${result.stderr}\n${result.stdout}`);
  return JSON.parse(result.stdout);
}
async function discover(root, leads, postings, sources) {
  await put(root, 'leads.csv', leads);
  await put(root, 'postings.json', postings);
  await put(root, 'discovery.json', { version: 1, sources: sources ?? [{ company: 'Fictional Labs', kind: 'file', file: 'postings.json', careersUrl: 'https://fictional.example/careers', allowedHosts: ['jobs.fictional.example'] }], filters: { locations: ['Berlin'], titleIncludes: ['AI'], maxAgeDays: 30 }, timeoutMs: 1000 });
  const result = await cli('discovery', ['run', '--root', root, '--config', 'discovery.json', '--input', 'leads.csv', '--output', 'queue.json']);
  success(result);
  return JSON.parse(await readFile(join(root, 'queue.json'), 'utf8'));
}
async function application(root, candidates = [candidate()], overrides = {}) {
  await put(root, 'queue.json', { version: 1, generatedAt: now(), candidates, unresolved: [], diagnostics: [] });
  await put(root, 'cv.pdf', '%PDF-1.4\n% Fictional reviewed document\n');
  const applications = Object.fromEntries(candidates.map(c => [c.id, { answers: { email: 'fictional@example.test' }, documents: ['cv.pdf'], reviewed: true }]));
  const config = { version: 1, autoSubmit: false, weeklyCap: 50, maxPerRun: 1, stateDir: 'state/application', trackerFile: 'tracker-MASTER.json', filters: { locations: ['Berlin'], languages: ['en'], maxAgeDays: 30 }, applications, browser: { adapter: 'playwright', headless: true, mappingFile: 'mapping.json' }, model: { adapter: 'none' }, ...overrides };
  await put(root, 'application.json', config);
  return config;
}
const run = root => cli('application', ['run', '--root', root, '--config', 'application.json', '--queue', 'queue.json']);
async function stateText(root) {
  const texts = [];
  async function visit(dir) {
    for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) await visit(path);
      else if (entry.name.endsWith('.json')) texts.push(await readFile(path, 'utf8'));
    }
  }
  await visit(join(root, 'state'));
  return texts.join('\n');
}

test('A01 both CLI help commands work without root/config; unknown options fail', async () => {
  for (const kind of Object.keys(scripts)) {
    const help = await cli(kind, ['--help']);
    assert.equal(help.code, 0, help.stderr);
    assert.match(help.stdout, /root|usage|run/i);
    const invalid = await cli(kind, ['--not-a-real-option']);
    assert.notEqual(invalid.code, 0);
    assert.ok(invalid.stderr.trim());
  }
});

test('A02 CSV import resolves exactly one official posting and exports stable versioned provenance', async t => {
  const root = await fixture(t);
  const csv = 'Company,Title,Location,URL\nFictional Labs,Director AI,Berlin,https://www.linkedin.com/jobs/view/fictional\n';
  const queue = await discover(root, csv, [posting()]);
  assert.equal(queue.version, 1);
  assert.equal(queue.candidates.length, 1);
  assert.equal(queue.unresolved.length, 0);
  const c = queue.candidates[0];
  assert.equal(c.url, posting().url);
  assert.equal(c.company, 'Fictional Labs');
  assert.equal(c.provenance.careersUrl, 'https://fictional.example/careers');
  assert.equal(c.provenance.leadUrl, 'https://www.linkedin.com/jobs/view/fictional');
  assert.ok(c.provenance.sourceUrl);
  assert.ok(Number.isFinite(Date.parse(c.provenance.verifiedAt)));
  const repeat = await discover(root, csv, [posting()]);
  assert.equal(repeat.candidates[0].id, c.id);
  assert.deepEqual(JSON.parse(await readFile(join(root, 'tracker-MASTER.json'), 'utf8')), []);
  assert.deepEqual(await readdir(join(root, 'state/application')).catch(() => []), []);
});

test('A03 ambiguous, unmatched, expired and nonofficial postings remain unresolved', async t => {
  const cases = [
    [posting(), posting({ id: 'other', url: 'https://jobs.fictional.example/2' })],
    [posting({ title: 'Software Engineer' })],
    [posting({ publishedAt: '2020-01-01T00:00:00Z' })],
    [posting({ url: 'https://www.linkedin.com/jobs/view/fictional' })],
  ];
  for (const postings of cases) {
    const root = await fixture(t);
    const queue = await discover(root, 'company,title,location,linkedin_url\nFictional Labs,Director AI,Berlin,https://www.linkedin.com/jobs/view/fictional\n', postings);
    assert.equal(queue.candidates.length, 0, JSON.stringify(queue));
    assert.equal(queue.unresolved.length, 1);
    assert.ok(queue.unresolved[0].reason);
  }
});

test('A04 supplied queue and reviewed documents run without discovery or a model; disabled submission stays local', async t => {
  const root = await fixture(t);
  await application(root);
  await put(root, 'discovery.json', '{this is deliberately invalid and must not be read');
  success(await run(root));
  success(await cli('application', ['status', '--root', root, '--config', 'application.json']));
  const state = await stateText(root);
  assert.ok(state.trim(), 'Application must persist its independent operational state');
  assert.doesNotMatch(state, /"status"\s*:\s*"submitted"/);
  assert.deepEqual(JSON.parse(await readFile(join(root, 'tracker-MASTER.json'), 'utf8')), []);
});

test('A05 invalid version, invalid cap and unknown config keys fail clearly', async t => {
  for (const overrides of [{ version: 999 }, { weeklyCap: -1 }, { autoSubmit: 'yes' }, { unexpectedConfiguration: true }]) {
    const root = await fixture(t);
    await application(root, [candidate()], overrides);
    const result = await run(root);
    assert.notEqual(result.code, 0, JSON.stringify(overrides));
    assert.ok(result.stderr.trim(), 'Configuration errors belong on stderr');
  }
});

test('A06 missing required filter evidence and existing company applications cannot become submitted', async t => {
  for (const stage of ['Applied', 'Interview', 'Offer', 'Rejected']) {
    const root = await fixture(t);
    await put(root, 'tracker-MASTER.json', [{ company: 'Fictional Labs', role: 'Other role', link: 'https://fictional.example/old', location: 'Berlin', source: 'Fictional', stage, applied: '2026-01-01', followup: '', notes: '' }]);
    await application(root, [candidate()], { autoSubmit: true });
    const result = await run(root);
    assert.equal(result.timedOut, false);
    assert.doesNotMatch(await stateText(root), /"status"\s*:\s*"submitted"/);
    assert.equal(JSON.parse(await readFile(join(root, 'tracker-MASTER.json'), 'utf8')).length, 1);
  }
  const root = await fixture(t);
  await application(root, [candidate({ language: null, publishedAt: null })], { autoSubmit: true });
  const result = await run(root);
  assert.equal(result.timedOut, false);
  assert.match(await stateText(root), /needs-input|rejected/);
});

let playwrightAvailable = false;
try { await import('playwright'); playwrightAvailable = true; } catch (error) { if (error.code !== 'ERR_MODULE_NOT_FOUND') throw error; }
async function browserFixture(t, { uncertain = false, extraField = false } = {}) {
  let submissions = 0;
  const server = createServer((req, res) => {
    if (req.url === '/submit') {
      submissions++;
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(uncertain ? '<p>Processing</p>' : '<div id="receipt">Application received</div>');
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(`<form method="post" action="/submit" enctype="multipart/form-data"><label>Email<input id="email" name="email" type="email" required></label><input id="cv" name="cv" type="file" required>${extraField ? '<input name="unknown_answer" required>' : ''}<button id="submit" type="submit">Submit application</button></form>`);
  });
  await new Promise(resolveListen => server.listen(0, '127.0.0.1', resolveListen));
  t.after(() => new Promise(resolveClose => { server.closeAllConnections(); server.close(resolveClose); }));
  const url = `http://127.0.0.1:${server.address().port}/`;
  const root = await fixture(t);
  const c = candidate({ url });
  await application(root, [c], { autoSubmit: true, weeklyCap: 1 });
  await put(root, 'mapping.json', { version: 1, allowedHosts: ['127.0.0.1'], fields: [{ answer: 'email', selector: '#email' }], uploads: [{ document: 0, selector: '#cv' }], requiredAnswers: ['email'], submitSelector: '#submit', successSelector: '#receipt', successText: 'Application received' });
  return { root, c, url, count: () => submissions };
}

test('A07 optional Playwright submits once, writes receipt/tracker and enforces cross-run company duplicate and weekly cap', { skip: !playwrightAvailable, timeout: 120000 }, async t => {
  const f = await browserFixture(t);
  success(await run(f.root));
  assert.equal(f.count(), 1);
  assert.match(await stateText(f.root), /"status"\s*:\s*"submitted"/);
  const tracker = JSON.parse(await readFile(join(f.root, 'tracker-MASTER.json'), 'utf8'));
  assert.equal(tracker.length, 1);
  assert.match(tracker[0].stage, /^Applied$/i);
  await run(f.root);
  assert.equal(f.count(), 1, 'Same candidate must not submit twice');
  await application(f.root, [candidate({ id: 'second-role', url: f.url, title: 'VP AI' })], { autoSubmit: true, weeklyCap: 1 });
  await run(f.root);
  assert.equal(f.count(), 1, 'Same company must not submit twice across runs');
  await application(f.root, [candidate({ id: 'different-company', company: 'Other Fictional Company', url: f.url })], { autoSubmit: true, weeklyCap: 1 });
  await run(f.root);
  assert.equal(f.count(), 1, 'Weekly cap must persist across runs');
});

test('A08 optional Playwright unknown required field stops before submission', { skip: !playwrightAvailable, timeout: 120000 }, async t => {
  const f = await browserFixture(t, { extraField: true });
  const result = await run(f.root);
  assert.equal(result.timedOut, false);
  assert.equal(f.count(), 0);
  assert.match(await stateText(f.root), /needs-input/);
});

test('A09 optional Playwright uncertain result is durable and never automatically retried', { skip: !playwrightAvailable, timeout: 160000 }, async t => {
  const f = await browserFixture(t, { uncertain: true });
  const first = await run(f.root);
  assert.equal(first.timedOut, false, 'Runner must bound its success-evidence wait');
  assert.equal(f.count(), 1);
  assert.match(await stateText(f.root), /submission-unknown/);
  await run(f.root);
  assert.equal(f.count(), 1, 'An uncertain submission must never be clicked again');
  assert.match(await stateText(f.root), /submission-unknown/);
  assert.deepEqual(JSON.parse(await readFile(join(f.root, 'tracker-MASTER.json'), 'utf8')), []);
});

test('A10 root-shared application lock blocks different configs and is never silently stolen', async t => {
  const root = await fixture(t);
  const config = await application(root);
  await put(root, 'second-application.json', { ...config, stateDir: 'state/application/another' });
  // An existing lock has deliberately stale diagnostic data: clearance is manual.
  const lock = JSON.stringify({ pid: 999999999, createdAt: '2000-01-01T00:00:00Z', owner: 'fictional-other-run' });
  await put(root, 'state/.application.lock', lock);
  for (const configFile of ['application.json', 'second-application.json']) {
    const result = await cli('application', ['run', '--root', root, '--config', configFile, '--queue', 'queue.json']);
    assert.equal(result.timedOut, false);
    assert.notEqual(result.code, 0, 'An existing root lock must block every application config');
    assert.match(result.stderr, /lock|already.*run|active.*run/i);
    assert.equal(await readFile(join(root, 'state/.application.lock'), 'utf8'), lock, 'A refused run must preserve the existing lock');
  }
  assert.deepEqual(JSON.parse(await readFile(join(root, 'tracker-MASTER.json'), 'utf8')), []);
});

test('A11 optional Playwright maxPerRun limits submissions independently of the weekly cap', { skip: !playwrightAvailable, timeout: 120000 }, async t => {
  const f = await browserFixture(t);
  const other = candidate({ id: 'another-fictional-company', company: 'Another Fictional Company', url: f.url });
  await application(f.root, [f.c, other], { autoSubmit: true, weeklyCap: 50, maxPerRun: 1 });
  success(await run(f.root));
  assert.equal(f.count(), 1, 'Only one of two eligible companies may submit in this run');
  const tracker = JSON.parse(await readFile(join(f.root, 'tracker-MASTER.json'), 'utf8'));
  assert.equal(tracker.length, 1);
  assert.ok(['Fictional Labs', 'Another Fictional Company'].includes(tracker[0].company));
});
