import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import test from 'node:test';

const runProcess = promisify(execFile);
const repo = fileURLToPath(new URL('../', import.meta.url));
const now = new Date(Date.now() - 3_600_000).toISOString();
const profile = `identity:
  full_name: Avery Fixture
  first_name: Avery
  last_name: Fixture
  email: avery.fixture@example.test
form_address:
  street: Sample Street 22
  postal_code: '12345'
  city: Berlin
  country: Germany
availability:
  notice_period: one month
standard_answers: {}
work_authorization:
  germany: Authorized to work
`;
const facts = `career:
  - employer: Fictional Common Loom
    title: Applied Research Lead
    dates: 2018 - 2022
    location: Berlin
    facts:
      - Built heliotrope replenishment forecasts.
      - Designed warehouse inventory validation.
      - Measured demand planning errors.
      - Built zephyr document retrieval.
      - Evaluated retrieval ranking for archives.
      - Measured semantic search precision.
      - Shipped a calibration dashboard.
      - Maintained privacy review documentation.
      - Audited batch data quality.
      - Presented quarterly roadmap reviews.
      - 'NOT BUILT: Violet submarine control software.'
      - 'UNCONFIRMED: Mandarin fluency at C2.'
      - 'DO NOT CLAIM: Orion patent ownership.'
  # USE ONLY on founder-track / founder-base CVs
  - employer: Fictional Saffron Foundry
    title: Founder
    dates: 2022 - 2025
    location: Berlin
    facts:
      - 'Built heliotrope replenishment forecasts for saffron submarines.'
skills_pool:
  engineering:
    - Python
    - Applied statistics
education:
  - MSc Applied Statistics, Fictional Institute
certifications: []
`;
const voice = 'Use plain, direct language. Avoid em dashes, semicolons and superlatives.\n';

function posting(origin, id, company, title, description = 'Build a calibration dashboard for internal use.') {
  return {
    id, company, title, location: 'Berlin', url: `${origin}/jobs/${id}`,
    publishedAt: now, language: 'en', germanRequired: false, description,
    provenance: {
      careersUrl: `${origin}/careers`, sourceUrl: `${origin}/feed`, leadUrl: null, verifiedAt: now,
    },
  };
}

function queue(candidates) {
  return { version: 1, generatedAt: now, candidates, unresolved: [], diagnostics: [] };
}

async function fixture(t, { retain = false } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'automatic-application-acceptance-'));
  if (!retain) t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
  for (const dir of ['profile', 'state', 'scripts']) await mkdir(join(root, dir));
  await Promise.all([
    writeFile(join(root, 'profile', 'profile.yaml'), profile),
    writeFile(join(root, 'profile', 'facts.yaml'), facts),
    writeFile(join(root, 'profile', 'voice.md'), voice),
    writeFile(join(root, 'state', 'dead-leads.md'), '# Dead leads\n'),
    writeFile(join(root, 'tracker-MASTER.json'), '[]\n'),
    copyFile(join(repo, 'scripts', 'tracker.mjs'), join(root, 'scripts', 'tracker.mjs')),
  ]);
  return root;
}

function automaticConfig(overrides = {}) {
  return {
    version: 1, autoSubmit: false, weeklyCap: 50, maxPerRun: 50,
    stateDir: 'state/application/default', trackerFile: 'tracker-MASTER.json',
    filters: { locations: ['Berlin'], languages: ['en'], maxAgeDays: 30 },
    applications: {}, browser: { adapter: 'automatic', headless: true, timeoutMs: 5000, allowedHosts: ['127.0.0.1'] },
    model: { adapter: 'none' },
    preparation: {
      mode: 'automatic', factsFile: 'profile/facts.yaml', profileFile: 'profile/profile.yaml',
      voiceFile: 'profile/voice.md', archetype: 'auto', coverLetter: true,
    },
    history: { decisionFiles: ['state/dead-leads.md'] },
    ...overrides,
  };
}

async function jsonFile(path, value) {
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`);
}

async function runApplication(root, candidates, overrides = {}, configPath = 'application.json') {
  await jsonFile(join(root, 'queue.json'), queue(candidates));
  await jsonFile(join(root, configPath), automaticConfig(overrides));
  try {
    const { stdout } = await runProcess(process.execPath, [
      join(repo, 'scripts', 'apply.mjs'), 'run', '--root', root, '--config', configPath, '--queue', 'queue.json',
    ], { cwd: root, timeout: 50_000, maxBuffer: 2 * 1024 * 1024, windowsHide: true });
    return JSON.parse(stdout);
  } catch (error) {
    assert.fail(`${error.message}\n${error.stdout ?? ''}\n${error.stderr ?? ''}`);
  }
}

async function filesUnder(folder) {
  let entries;
  try {
    entries = await readdir(folder, { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  return (await Promise.all(entries.map(entry => {
    const path = join(folder, entry.name);
    return entry.isDirectory() ? filesUnder(path) : [path];
  }))).flat();
}

function objectsIn(value) {
  if (value === null || typeof value !== 'object') return [];
  return [value, ...Object.values(value).flatMap(objectsIn)];
}

async function snapshots(root) {
  const paths = await filesUnder(join(root, 'state', 'application'));
  const json = await Promise.all(paths.filter(path => extname(path) === '.json').map(async path => ({
    path, value: JSON.parse(await readFile(path, 'utf8')),
  })));
  return { paths, json };
}

function statuses(output, state, candidate) {
  return [output, ...state.json.map(file => file.value)].flatMap(objectsIn)
    .filter(record => (record.candidateId === candidate.id || record.id === candidate.id) && typeof record.status === 'string');
}

function assertStatus(output, state, candidate, expected) {
  const actual = statuses(output, state, candidate);
  const record = actual.find(record => [].concat(expected).includes(record.status));
  assert.ok(record, `${candidate.id} expected ${expected}, observed ${JSON.stringify(actual)}`);
  return record;
}

async function textArtifacts(state) {
  return Promise.all(state.paths.filter(path => extname(path) === '.txt').map(async path => ({
    path, text: await readFile(path, 'utf8'),
  })));
}

function pdfPages(bytes) {
  const text = bytes.toString('latin1');
  assert.match(text, /^%PDF-\d+\.\d+/);
  assert.match(text.trimEnd(), /%%EOF$/);
  return [...text.matchAll(/\/Type\s*\/Page\b/g)].length;
}

async function formFixture(t, settings = {}) {
  const forms = [];
  const uploads = [];
  const drafts = [];
  const submissions = [];
  const rankRequests = [];
  const errors = [];
  const server = createServer((request, response) => {
    serve(request, response).catch(error => {
      errors.push(error);
      response.writeHead(500).end('Synthetic fixture error');
    });
  });

  async function serve(request, response) {
    const url = new URL(request.url, 'http://127.0.0.1');
    if (request.method === 'GET' && url.pathname === '/upload-observed') {
      assert.match(url.searchParams.get('field'), /^(resume|cover_letter)$/);
      uploads.push(url.searchParams.get('job'));
      response.writeHead(204).end();
      return;
    }
    if (request.method === 'POST' && url.pathname.startsWith('/draft/')) {
      drafts.push(url.pathname.split('/').at(-1));
      response.writeHead(204).end();
      return;
    }
    if (request.method === 'POST' && url.pathname === '/rank' && settings.onRank) {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      rankRequests.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      await settings.onRank();
      const content = JSON.stringify({ factIds: ['career[0].facts[0]'] });
      response.writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify({ choices: [{ message: { content } }] }));
      return;
    }
    if (request.method === 'POST' && url.pathname.startsWith('/submit/')) {
      const id = url.pathname.split('/').at(-1);
      const chunks = [];
      let size = 0;
      for await (const chunk of request) {
        size += chunk.length;
        assert.ok(size <= 4 * 1024 * 1024, 'fictional form exceeded its body limit');
        chunks.push(chunk);
      }
      const data = await new Request(`http://127.0.0.1${url.pathname}`, {
        method: 'POST', headers: { 'content-type': request.headers['content-type'] }, body: Buffer.concat(chunks),
      }).formData();
      submissions.push({ id, data });
      const body = settings.unknownReceipt?.includes(id)
        ? '<h1>Review portal</h1><p>We cannot show the status of this request.</p>'
        : '<main id="receipt" role="status"><h1>Application received</h1><p>Thank you for applying. Your application was successfully submitted.</p></main>';
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(body);
      return;
    }
    if (request.method === 'GET' && url.pathname.startsWith('/jobs/')) {
      const id = url.pathname.split('/').at(-1);
      forms.push(id);
      await settings.onForm?.(id);
      const applyUrl = settings.applyLinks?.[id];
      if (applyUrl) {
        response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
          .end(`<main><h1>Fictional employer vacancy</h1><a href="${applyUrl}">Apply for this job</a></main>`);
        return;
      }
      const manual = settings.manual?.includes(id);
      const unknown = settings.unknownAnswer?.includes(id)
        ? '<label for="other">When was your most recent safety clearance issued?</label><input id="other" name="other" required>'
        : '';
      const consent = settings.hiddenConsent?.includes(id)
        ? '<label for="consent" hidden>I agree to optional use of my personal data for marketing.</label><input id="consent" type="hidden" name="marketing_consent" value="yes">'
        : '';
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Fictional employer fixture</title></head>
<body><main><h1>Fictional employer application</h1>
<form action="/submit/${id}" method="post" enctype="multipart/form-data">
  ${manual ? '' : `<label for="first">First name</label><input id="first" name="first_name" autocomplete="given-name" required>
  <label for="last">Last name</label><input id="last" name="last_name" autocomplete="family-name" required>`}
  <label for="email">Email</label><input id="email" name="email" autocomplete="email" type="email" required>
  ${unknown}
  ${consent}
  <label for="cv">Resume / CV</label><input id="cv" name="resume" type="file" accept="application/pdf,.pdf" required>
  ${manual ? '' : '<label for="letter">Cover letter</label><input id="letter" name="cover_letter" type="file" accept="application/pdf,.pdf" required>'}
  <button type="submit" id="submit">Submit application</button>
</form></main>
<script>
  for (const input of document.querySelectorAll('input[type="file"]')) {
    input.addEventListener('change', () => {
      if (!input.files.length) return;
      const observation = new URLSearchParams({ job: ${JSON.stringify(id)}, field: input.name });
      void fetch('/upload-observed?' + observation, { keepalive: true, cache: 'no-store' }).catch(() => {});
    });
  }
  ${settings.saveDraft?.includes(id) ? `document.querySelector('#email').addEventListener('input', () => {
    void fetch(${JSON.stringify(`/draft/${id}`)}, { method: 'POST', body: 'fictional-draft' }).catch(() => {});
  });` : ''}
</script></body></html>`);
      return;
    }
    response.writeHead(404).end('Fixture route not found');
  }

  server.requestTimeout = 10_000;
  server.headersTimeout = 10_000;
  await new Promise((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(0, '127.0.0.1', resolveListen);
  });
  t.after(async () => {
    const closed = new Promise((resolveClose, rejectClose) => {
      server.close(error => error ? rejectClose(error) : resolveClose());
    });
    server.closeAllConnections();
    await closed;
    assert.deepEqual(errors, [], 'HTTP fixture errors');
  });
  return { origin: `http://127.0.0.1:${server.address().port}`, forms, uploads, drafts, submissions, rankRequests };
}

function trackerRow(company, stage, overrides = {}) {
  return {
    company, role: 'Earlier Research Lead', link: 'https://previous-posting.example.test/archive',
    location: 'Berlin', source: 'Fictional tracker fixture', stage, notes: '', ...overrides,
  };
}

test('1. Company history, aliases and explicit posting scope are checked before preparation', { timeout: 55_000 }, async t => {
  const root = await fixture(t);
  const web = await formFixture(t);
  const jobs = [
    posting(web.origin, 'brand', 'Fictional Parent Brand', 'Applied Metrics Lead'),
    posting(web.origin, 'historic', 'Fictional Historic', 'Applied Automation Lead'),
    posting(web.origin, 'declined-offer', 'Fictional Declined Offer', 'Offer History Lead'),
    posting(web.origin, 'watch', 'Fictional Watch', 'Forecasting Watch Lead'),
    posting(web.origin, 'no-apply-watch', 'Fictional No Apply', 'No Apply History Lead'),
    posting(web.origin, 'unsent', 'Fictional Unsent', 'Research Delivery Lead'),
    posting(web.origin, 'old-posting', 'Fictional Observatory', 'Obsolete Governance Lead'),
    posting(web.origin, 'new-posting', 'Fictional Observatory', 'New Archive Analytics Lead'),
    posting(web.origin, 'banned', 'Fictional Ban', 'Company Ban Analytics Lead'),
    posting(web.origin, 'reopened', 'Fictional Reopened', 'Reopened Research Lead'),
    posting(web.origin, 'uncertain', 'Fictional Uncertain', 'Uncertain Analytics Lead'),
  ];
  const [brand, historic, declinedOffer, watch, noApply, unsent, oldPosting, newPosting, banned, reopened, uncertain] = jobs;
  const trackerPath = join(root, 'tracker-MASTER.json');
  await jsonFile(trackerPath, [
    trackerRow('Fictional Parent', 'Applied', { applied: '2021-01-05' }),
    trackerRow(historic.company, 'Rejected', { notes: 'Applied before tracker and rejected.' }),
    trackerRow(declinedOffer.company, 'Rejected', { notes: 'NOT A REAL REJECTION - applied and received an offer, which applicant declined.' }),
    trackerRow(watch.company, 'Shortlist', { notes: 'Watch row, no application sent.' }),
    trackerRow(noApply.company, 'Shortlist', { notes: 'Owner decision: put this company on the no-apply list.' }),
    trackerRow(unsent.company, 'Rejected', { notes: 'NOT A REAL REJECTION - never applied.' }),
  ]);
  const ledgerPath = join(root, 'state', 'dead-leads.md');
  await writeFile(ledgerPath, [
    '# Fictional prior decisions',
    `- 2025-01-01 | ${oldPosting.company} | Previous Archive Analytics Lead | ${oldPosting.url} | SKIPPED by owner, role-level, NOT a company ban. Contract is specific to this posting.`,
    `- 2025-01-01 | ${banned.company} | Earlier Analytics Lead | ${web.origin}/old-ban | SKIPPED by owner, company-level: do not apply.`,
    `- 2025-01-01 | ${reopened.company} | Earlier Research Lead | ${web.origin}/old-closed | SKIPPED by owner, company-level: do not apply.`,
    `- 2025-01-02 | ${reopened.company} | New Research Lead | ${web.origin}/new-open | REOPENED by owner, company-level: allow future roles.`,
    `- 2025-01-03 | ${uncertain.company} | An Earlier Role | ${web.origin}/some-role | SKIPPED by owner. Scope undecided.`,
    '',
  ].join('\n'));
  const aliasesPath = join(root, 'profile', 'company-aliases.json');
  await jsonFile(aliasesPath, { version: 1, groups: [{ canonical: 'Fictional Parent', aliases: [brand.company] }] });
  const historyInputs = await Promise.all([trackerPath, ledgerPath, aliasesPath].map(path => readFile(path)));

  const result = await runApplication(root, jobs, {
    history: { decisionFiles: ['state/dead-leads.md'], aliasesFile: 'profile/company-aliases.json' },
  });
  const state = await snapshots(root);
  for (const candidate of [brand, historic, declinedOffer, noApply, oldPosting, banned]) {
    const record = assertStatus(result, state, candidate, 'rejected');
    assert.ok(record.reason, `${candidate.id} should record an exclusion reason`);
  }
  assert.ok(assertStatus(result, state, uncertain, 'needs-input').reason);
  const prepared = (await textArtifacts(state)).map(artifact => artifact.text).join('\n');
  for (const candidate of [watch, unsent, newPosting, reopened]) {
    assert.ok(prepared.includes(candidate.title), `${candidate.id} should have a prepared cover letter`);
  }
  for (const candidate of [brand, historic, declinedOffer, noApply, oldPosting, banned, uncertain]) {
    assert.ok(!prepared.includes(candidate.title), `${candidate.id} should stop before document preparation`);
  }
  assert.deepEqual(web.forms, [], 'document-only mode must not open the employer form');
  assert.deepEqual(await Promise.all([trackerPath, ledgerPath, aliasesPath].map(path => readFile(path))), historyInputs);
});

test('1. A later posting exception reopens only that posting under a company policy exclusion', { timeout: 55_000 }, async t => {
  const root = await fixture(t);
  const origin = 'http://127.0.0.1:1';
  const company = 'Fictional Violet Observatory';
  const exception = posting(origin, 'posting-exception', company, 'Explicitly Reopened Metrics Lead');
  const other = posting(origin, 'without-exception', company, 'Unrelated Metrics Lead');
  await writeFile(join(root, 'state', 'dead-leads.md'), [
    '# Fictional prior decisions',
    `- 2025-01-01 | ${company} | Earlier Analytics Lead | ${origin}/old | POLICY block, company-level: hours/culture exclusion; do not apply.`,
    `- 2025-02-01 | ${company} | ${exception.title} | ${exception.url} | REOPENED by owner, posting-only, role-level exception to company policy for this posting only.`,
    '',
  ].join('\n'));

  const output = await runApplication(root, [exception, other]);
  const state = await snapshots(root);
  assert.ok(assertStatus(output, state, other, 'rejected').reason);
  const prepared = (await textArtifacts(state)).map(artifact => artifact.text).join('\n');
  assert.ok(prepared.includes(exception.title), 'the later posting exception should permit preparation');
  assert.ok(!prepared.includes(other.title), 'the company policy should still exclude the unrelated posting');
});

test('1 and 4. A curated alias cannot bypass an unknown attempt from a configuration that supplied aliases', { timeout: 90_000 }, async t => {
  const root = await fixture(t);
  const web = await formFixture(t, { unknownReceipt: ['canonical-attempt'] });
  const original = posting(web.origin, 'canonical-attempt', 'Fictional Craft Workshop', 'Workshop Forecasting Lead');
  const alias = posting(web.origin, 'alias-attempt', 'Fictional Craft Brand', 'Brand Forecasting Lead');
  await jsonFile(join(root, 'profile', 'company-aliases.json'), {
    version: 1, groups: [{ canonical: original.company, aliases: [alias.company] }],
  });
  const first = await runApplication(root, [original], {
    autoSubmit: true,
    history: { decisionFiles: ['state/dead-leads.md'], aliasesFile: 'profile/company-aliases.json' },
  });
  assertStatus(first, await snapshots(root), original, 'submission-unknown');
  assert.deepEqual(JSON.parse(await readFile(join(root, 'tracker-MASTER.json'), 'utf8')), []);

  const second = await runApplication(root, [alias], {
    autoSubmit: true, stateDir: 'state/application/without-aliases',
  }, 'without-aliases.json');
  assert.ok(assertStatus(second, await snapshots(root), alias, ['rejected', 'needs-input']).reason);
  assert.deepEqual(web.forms, [original.id]);
  assert.deepEqual(web.submissions.map(({ id }) => id), [original.id]);
});

test('2 and 5. No-model tailoring uses approved facts and records printable evidence for two distinct roles', { timeout: 55_000 }, async t => {
  const root = await fixture(t, { retain: true });
  t.diagnostic(`Fictional document evidence root: ${root}`);
  const origin = 'http://127.0.0.1:1';
  const warehouse = posting(origin, 'warehouse', 'Fictional Warehouse', 'Warehouse Forecasting Lead',
    'Build heliotrope replenishment forecasts. Design warehouse inventory validation and measure demand planning errors.');
  const archives = posting(origin, 'archives', 'Fictional Archives', 'Archive Retrieval Lead',
    'Build zephyr document retrieval. Evaluate retrieval ranking for archives and measure semantic search precision.');
  const data = await runApplication(root, [warehouse, archives]);
  const state = await snapshots(root);
  const plain = await textArtifacts(state);
  const letters = [warehouse, archives].map(job => {
    const matches = plain.filter(artifact => artifact.text.includes(job.title) && artifact.text.includes(job.company));
    assert.ok(matches.length, `${job.id} should have text identifying the company and role: ${JSON.stringify(data)}`);
    return matches.map(artifact => artifact.text).join('\n');
  });
  assert.match(letters[0], /heliotrope replenishment|warehouse inventory|demand planning/i);
  assert.match(letters[1], /zephyr document retrieval|retrieval ranking|semantic search/i);

  const cvs = plain.filter(artifact => artifact.text.includes('Fictional Common Loom')
    && artifact.text.includes('Applied Research Lead') && /2018\s*[-–—]\s*2022/.test(artifact.text));
  assert.ok(cvs.length >= 2, 'expected a CV for each job with the unchanged employer, title and dates');
  assert.ok(cvs.some(artifact => /heliotrope replenishment/i.test(artifact.text)));
  assert.ok(cvs.some(artifact => /zephyr document retrieval/i.test(artifact.text)));
  assert.ok(new Set(cvs.map(artifact => artifact.text)).size >= 2, 'tailored CV text should differ across jobs');
  const allText = plain.map(artifact => artifact.text).join('\n');
  assert.doesNotMatch(allText, /Violet submarine|Mandarin fluency|Orion patent|Saffron Foundry|saffron submarines/i);

  const inputs = await Promise.all(['facts.yaml', 'profile.yaml', 'voice.md'].map(name => readFile(join(root, 'profile', name))));
  const inputDigests = inputs.map(bytes => createHash('sha256').update(bytes).digest('hex'));
  const manifests = state.json.filter(({ value }) => {
    const text = JSON.stringify(value);
    return inputDigests.every(digest => text.includes(digest)) && /lint|overflow|qualityChecks|clipping/i.test(text);
  });
  assert.ok(manifests.length, 'a persisted quality manifest must bind the local fact, profile and voice inputs');
  const provenance = JSON.stringify(manifests.map(({ value }) => value));
  for (const id of [warehouse.id, archives.id]) assert.ok(provenance.includes(id), `${id} must be linked to document checks`);
  assert.match(provenance, /automat(?:ic|ed)/i);
  assert.doesNotMatch(provenance, /"humanReviewed"\s*:\s*true|"provenance"\s*:\s*"human-reviewed"/i);
  assert.match(provenance, /selectedFact|factRefs|factIds|selectedFacts/i);

  const pdfs = state.paths.filter(path => extname(path) === '.pdf');
  assert.equal(pdfs.length, 4, 'expected one CV and one cover-letter PDF for each job');
  for (const pdf of pdfs) {
    const count = pdfPages(await readFile(pdf));
    assert.ok(count >= 1 && count <= 2, `${pdf} has ${count} printed pages`);
    t.diagnostic(`Fictional PDF: ${pdf}`);
  }
});

test('2. Negative fact comments at different positions exclude the claim from generated text', { timeout: 55_000 }, async t => {
  const root = await fixture(t);
  const restrictedFacts = facts.replace('      - Shipped a calibration dashboard.', [
    '      - Shipped a calibration dashboard.',
    '      - Built opaline dashboard indexing.',
    '      - Built amethyst dashboard tooling. # UNCONFIRMED',
    '      # DO NOT CLAIM: Built citrine dashboard automation.',
    '      - Built citrine dashboard automation.',
  ].join('\n'));
  await writeFile(join(root, 'profile', 'facts.yaml'), `${restrictedFacts}\n# DO NOT CLAIM: Built opaline dashboard indexing.\n`);
  const job = posting('http://127.0.0.1:1', 'comment-rules', 'Fictional Minerals', 'Dashboard Lead',
    'Build opaline, amethyst and citrine dashboard capabilities. Own calibration dashboards.');
  await runApplication(root, [job]);
  const plain = await textArtifacts(await snapshots(root));
  const cv = plain.find(artifact => artifact.text.includes('Fictional Common Loom'));
  assert.ok(cv, 'a CV should retain the permitted career history');
  assert.match(cv.text, /Shipped a calibration dashboard/i);
  assert.doesNotMatch(plain.map(artifact => artifact.text).join('\n'), /Built (?:opaline|amethyst|citrine) dashboard/i);
});

test('2 and 5. Posting excerpts render as plain text and medium lint findings are retained', { timeout: 55_000 }, async t => {
  const root = await fixture(t);
  const job = posting('http://127.0.0.1:1', 'html-description', 'Fictional Flagstone', 'Robust Forecasting Lead',
    '<p>Build <strong>calibration dashboards</strong> &amp; validate results&nbsp;inside the archive.</p>');
  await runApplication(root, [job]);
  const state = await snapshots(root);
  const letter = (await textArtifacts(state)).find(artifact => artifact.text.includes(job.title) && artifact.text.includes(job.company));
  assert.ok(letter, 'the generated letter should identify this role and company');
  assert.match(letter.text, /calibration dashboards\s*&\s*validate results\s+inside the archive/i);
  assert.doesNotMatch(letter.text, /<\/?(?:p|strong)\b|&(?:amp|nbsp);/i);
  const checks = state.json.filter(({ value }) => /lint/i.test(JSON.stringify(value)));
  const findings = checks.flatMap(({ value }) => objectsIn(value)).map(record =>
    Object.values(record).filter(value => typeof value === 'string').join(' '));
  assert.ok(findings.some(finding => /\bmed(?:ium)?\b/i.test(finding) && /flag-phrase/i.test(finding) && /robust/i.test(finding)),
    'the persisted lint evidence should retain the medium flag for “robust”');
});

test('2. A conflicting voice instruction is followed or reported as unsupported', { timeout: 55_000 }, async t => {
  const root = await fixture(t);
  const opening = 'Gostaria de conversar sobre esta vaga.';
  await writeFile(join(root, 'profile', 'voice.md'), [
    '# Fictional applicant voice',
    'Use plain and direct language. Avoid em dashes, semicolons and superlatives.',
    `Write the cover letter in Portuguese and begin its first paragraph with this exact opening sentence: ${opening}`,
    '',
  ].join('\n'));
  const job = posting('http://127.0.0.1:1', 'voice-conflict', 'Fictional Tone', 'Voice Policy Lead');
  const output = await runApplication(root, [job]);
  const state = await snapshots(root);
  const stop = statuses(output, state, job).find(record => record.status === 'needs-input');
  const letter = (await textArtifacts(state)).find(artifact => artifact.text.includes(job.title) && artifact.text.includes(job.company));
  if (stop) {
    assert.match(stop.reason, /voice|writing|language|instruction/i);
  } else {
    assert.ok(letter, 'a prepared cover letter should identify the role and company');
    const firstSentence = letter.text.split(/\r?\n/).map(line => line.trim()).find(line => /[.!?](?:\s|$)/.test(line));
    assert.ok(firstSentence?.startsWith(opening), `the first prose sentence should honor the voice guide: ${firstSentence}`);
  }
});

test('2 and 4. A source change while the model ranks facts stops before employer navigation', { timeout: 55_000 }, async t => {
  const root = await fixture(t);
  const factsPath = join(root, 'profile', 'facts.yaml');
  const web = await formFixture(t, {
    onRank: () => writeFile(factsPath, `${facts}\n# The approved source changed during ranking.\n`),
  });
  const job = posting(web.origin, 'source-change', 'Fictional Source Update', 'Model Source Lead');
  const output = await runApplication(root, [job], {
    autoSubmit: true,
    model: {
      adapter: 'http', endpoint: `${web.origin}/rank`, model: 'fictional-ranking', timeoutMs: 5000,
      maxRequests: 1, maxResponseBytes: 16_384, maxTokens: 256,
    },
  });
  assert.equal(web.rankRequests.length, 1, 'the loopback model must see a ranking request');
  const record = assertStatus(output, await snapshots(root), job, 'needs-input');
  assert.match(record.reason, /source|changed|stale|input/i);
  assert.deepEqual(web.forms, []);
  assert.deepEqual(web.uploads, []);
  assert.deepEqual(web.submissions, []);
});

test('3. Unknown required question stops before attachments or a submit click', { timeout: 55_000 }, async t => {
  const root = await fixture(t);
  const web = await formFixture(t, { unknownAnswer: ['missing-answer'] });
  const job = posting(web.origin, 'missing-answer', 'Fictional Question', 'Research Lead');
  const output = await runApplication(root, [job], { autoSubmit: true });
  const record = assertStatus(output, await snapshots(root), job, 'needs-input');
  assert.match(record.reason, /clearance|unknown|missing|required|answer/i);
  assert.ok(web.forms.includes(job.id), 'the runner must reach the form to discover its unknown question');
  assert.deepEqual(web.uploads, []);
  assert.deepEqual(web.submissions, []);
});

test('3. A mapped form with generated documents stops for an unmapped required answer before upload', { timeout: 55_000 }, async t => {
  const root = await fixture(t);
  const id = 'generated-mapped-answer';
  const web = await formFixture(t, { manual: [id], unknownAnswer: [id] });
  const job = posting(web.origin, id, 'Fictional Mapped Questions', 'Mapped Research Lead');
  await writeManualMapping(root);
  const config = automaticConfig();
  const output = await runApplication(root, [job], {
    autoSubmit: true, preparation: { ...config.preparation, coverLetter: false },
    browser: { adapter: 'playwright', headless: true, mappingFile: 'mapping.json' },
  });
  const record = assertStatus(output, await snapshots(root), job, 'needs-input');
  assert.match(record.reason, /clearance|unknown|missing|required|answer|unmapped/i);
  assert.deepEqual(web.forms, [id]);
  assert.deepEqual(web.uploads, []);
  assert.deepEqual(web.submissions, []);
});

test('3. Substantive hidden consent requires an approved answer before any upload', { timeout: 55_000 }, async t => {
  const root = await fixture(t);
  const id = 'hidden-consent';
  const web = await formFixture(t, { hiddenConsent: [id] });
  const job = posting(web.origin, id, 'Fictional Consent', 'Consent Research Lead');
  const output = await runApplication(root, [job], { autoSubmit: true });
  const record = assertStatus(output, await snapshots(root), job, 'needs-input');
  assert.match(record.reason, /consent|marketing|privacy|hidden/i);
  assert.deepEqual(web.forms, [id]);
  assert.deepEqual(web.uploads, []);
  assert.deepEqual(web.submissions, []);
});

test('3 and 4. A same-host draft POST is blocked before the durable submit attempt', { timeout: 55_000 }, async t => {
  const root = await fixture(t);
  const id = 'draft-save';
  const web = await formFixture(t, { saveDraft: [id] });
  const job = posting(web.origin, id, 'Fictional Draft Save', 'Draft Guard Research Lead');
  const output = await runApplication(root, [job], { autoSubmit: true });
  const state = await snapshots(root);
  assert.ok(assertStatus(output, state, job, 'needs-input').reason);
  assert.ok(statuses(output, state, job).every(record => !record.attemptId));
  assert.deepEqual(web.forms, [id]);
  assert.deepEqual(web.drafts, []);
  assert.deepEqual(web.submissions, []);
});

test('3 and 4. Cross-host Apply links are followed only when the target is in verified provenance', { timeout: 90_000 }, async t => {
  const root = await fixture(t);
  const ats = await formFixture(t);
  const targetHost = ats.origin.replace('127.0.0.1', 'localhost');
  const blockedId = 'unverified-apply';
  const allowedId = 'verified-apply';
  const blockedForm = `${targetHost}/jobs/${blockedId}`;
  const allowedForm = `${targetHost}/jobs/${allowedId}`;
  const employer = await formFixture(t, { applyLinks: { [blockedId]: blockedForm, [allowedId]: allowedForm } });
  const blocked = posting(employer.origin, blockedId, 'Fictional Unverified Host', 'Unverified Host Research Lead');
  const allowed = posting(employer.origin, allowedId, 'Fictional Verified Host', 'Verified Host Research Lead');
  allowed.provenance.careersUrl = `${targetHost}/careers`;
  allowed.provenance.sourceUrl = allowedForm;
  const output = await runApplication(root, [blocked, allowed], {
    autoSubmit: true, browser: { adapter: 'automatic', headless: true, timeoutMs: 5000 },
  });
  const state = await snapshots(root);
  assert.ok(assertStatus(output, state, blocked, 'needs-input').reason);
  assertStatus(output, state, allowed, 'submitted');
  assert.deepEqual(employer.forms, [blockedId, allowedId]);
  assert.deepEqual(ats.forms, [allowedId]);
  assert.deepEqual(ats.submissions.map(({ id }) => id), [allowedId]);
});

test('3, 4 and 5. Automatic mapping fills approved values, uploads PDFs and saves a verified receipt once', { timeout: 90_000 }, async t => {
  const root = await fixture(t, { retain: true });
  t.diagnostic(`Fictional form evidence root: ${root}`);
  const web = await formFixture(t);
  const first = posting(web.origin, 'submit-once', 'Fictional Submit', 'Automatic Application Lead');
  const later = posting(web.origin, 'per-run-cap', 'Fictional Cap', 'Capped Application Lead');
  t.diagnostic(`Fictional form URL: ${first.url}`);
  const application = {
    autoSubmit: true, maxPerRun: 1,
    applications: { [first.id]: { answers: { email: 'approved.override@example.test' } } },
  };
  const result = await runApplication(root, [first, later], application);
  const state = await snapshots(root);
  assertStatus(result, state, first, 'submitted');
  assert.deepEqual(web.submissions.map(({ id }) => id), [first.id], 'the per-run cap prevents a second submission');
  const submitted = web.submissions[0].data;
  assert.equal(submitted.get('first_name'), 'Avery');
  assert.equal(submitted.get('last_name'), 'Fixture');
  assert.equal(submitted.get('email'), 'approved.override@example.test');
  assert.ok(web.uploads.includes(first.id), 'the fixture must observe real file-input changes');
  for (const field of ['resume', 'cover_letter']) {
    const document = submitted.get(field);
    assert.ok(document && typeof document.arrayBuffer === 'function', `${field} was not uploaded as a file`);
    assert.ok(pdfPages(Buffer.from(await document.arrayBuffer())) > 0);
  }
  const receipt = state.json.flatMap(file => objectsIn(file.value))
    .find(record => record.candidateId === first.id && record.evidence && record.submittedAt);
  assert.ok(receipt, 'verified success must persist an application receipt');
  assert.match(JSON.stringify(receipt.evidence), /Application received|successfully submitted|Thank you for applying/i);
  assert.equal(receipt.reconciled, true);
  const tracker = JSON.parse(await readFile(join(root, 'tracker-MASTER.json'), 'utf8'));
  assert.equal(tracker.filter(row => row.company === first.company && row.role === first.title && row.stage === 'Applied').length, 1);

  const pngs = state.paths.filter(path => extname(path) === '.png');
  assert.ok(pngs.length >= 2, 'expected screenshots of preparation and receipt');
  for (const screenshot of pngs) {
    const bytes = await readFile(screenshot);
    assert.ok(bytes.length > 100 && bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')));
    t.diagnostic(`Fictional form screenshot: ${screenshot}`);
  }

  await runApplication(root, [first, later], {
    ...application, stateDir: 'state/application/alternate', weeklyCap: 1,
  }, 'alternate.json');
  assert.deepEqual(web.submissions.map(({ id }) => id), [first.id], 'the duplicate guard and weekly cap survive a configuration change');
  assert.deepEqual(web.forms, [first.id], 'already submitted or capped candidates must not open a form');
});

test('4. An ambiguous post-click outcome persists and cannot be retried under another configuration', { timeout: 90_000 }, async t => {
  const root = await fixture(t);
  const web = await formFixture(t, { unknownReceipt: ['ambiguous-submit'] });
  const job = posting(web.origin, 'ambiguous-submit', 'Fictional Ambiguity', 'Unconfirmed Submission Lead');
  const first = await runApplication(root, [job], { autoSubmit: true });
  const state = await snapshots(root);
  const record = assertStatus(first, state, job, 'submission-unknown');
  assert.ok(record.attemptId, 'the post-click uncertainty must be tied to a durable attempt');
  assert.deepEqual(web.submissions.map(({ id }) => id), [job.id]);
  assert.deepEqual(JSON.parse(await readFile(join(root, 'tracker-MASTER.json'), 'utf8')), []);

  await runApplication(root, [job], { autoSubmit: true, stateDir: 'state/application/retry' }, 'retry.json');
  assert.deepEqual(web.submissions.map(({ id }) => id), [job.id], 'recovery must never issue an extra submit');
  assert.deepEqual(web.forms, [job.id]);
  assert.deepEqual(JSON.parse(await readFile(join(root, 'tracker-MASTER.json'), 'utf8')), []);
});

test('4. A durable receipt recovers tracker reconciliation without another form interaction', { timeout: 90_000 }, async t => {
  const root = await fixture(t);
  const web = await formFixture(t);
  const job = posting(web.origin, 'reconcile', 'Fictional Recovery', 'Recoverable Application Lead');
  const trackerCli = join(root, 'scripts', 'tracker.mjs');
  const trackerPath = join(root, 'tracker-MASTER.json');
  const priorRoles = [
    trackerRow(job.company, 'Shortlist', {
      role: 'Other Watch Role', link: `${web.origin}/watch-role`, notes: 'Watch row, no application sent.',
    }),
    trackerRow(job.company, 'Rejected', {
      role: 'Other Unsent Role', link: `${web.origin}/unsent-role`, notes: 'NOT A REAL REJECTION - never applied.',
    }),
  ];
  await jsonFile(trackerPath, priorRoles);
  await writeFile(trackerCli, 'process.stderr.write("Fixture tracker is temporarily unavailable\\n"); process.exitCode = 1;\n');
  await runApplication(root, [job], { autoSubmit: true });
  const before = await snapshots(root);
  assert.ok(before.json.flatMap(file => objectsIn(file.value)).some(record =>
    record.candidateId === job.id && record.evidence && record.reconciled === false));
  assert.deepEqual(JSON.parse(await readFile(trackerPath, 'utf8')), priorRoles);

  await copyFile(join(repo, 'scripts', 'tracker.mjs'), trackerCli);
  await runApplication(root, [job], { autoSubmit: true });
  const after = await snapshots(root);
  assert.ok(after.json.flatMap(file => objectsIn(file.value)).some(record =>
    record.candidateId === job.id && record.evidence && record.reconciled === true));
  const tracker = JSON.parse(await readFile(trackerPath, 'utf8'));
  const applied = tracker.filter(row => row.company === job.company && row.stage === 'Applied');
  assert.equal(applied.length, 1);
  assert.equal(applied[0].role, job.title);
  assert.equal(applied[0].link, job.url);
  for (const prior of priorRoles) assert.deepEqual(tracker.find(row => row.link === prior.link), prior);
  assert.deepEqual(web.forms, [job.id]);
  assert.deepEqual(web.submissions.map(({ id }) => id), [job.id]);
});

test('1 and 4. A company application recorded while loading the form prevents the submit click', { timeout: 55_000 }, async t => {
  const root = await fixture(t);
  const company = 'Fictional Concurrent History';
  const trackerPath = join(root, 'tracker-MASTER.json');
  const web = await formFixture(t, {
    onForm: () => jsonFile(trackerPath, [trackerRow(company, 'Applied', { applied: now.slice(0, 10) })]),
  });
  const job = posting(web.origin, 'history-change', company, 'History Recheck Lead');
  const output = await runApplication(root, [job], { autoSubmit: true });
  const record = assertStatus(output, await snapshots(root), job, ['rejected', 'needs-input']);
  assert.match(record.reason, /history|applied|prior|already|tracker|duplicate/i);
  assert.deepEqual(web.forms, [job.id]);
  assert.deepEqual(web.submissions, []);
});

function suppliedPdf() {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << >> >>',
  ];
  let pdf = '%PDF-1.4\n';
  const offsets = objects.map((body, index) => {
    const offset = Buffer.byteLength(pdf);
    pdf += `${index + 1} 0 obj\n${body}\nendobj\n`;
    return offset;
  });
  const xref = Buffer.byteLength(pdf);
  pdf += 'xref\n0 4\n0000000000 65535 f \n';
  for (const offset of offsets) pdf += `${String(offset).padStart(10, '0')} 00000 n \n`;
  return `${pdf}trailer\n<< /Size 4 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
}

function writeManualMapping(root) {
  return jsonFile(join(root, 'mapping.json'), {
    version: 1, allowedHosts: ['127.0.0.1'], fields: [{ answer: 'email', selector: '#email' }],
    uploads: [{ document: 0, selector: '#cv' }], requiredAnswers: ['email'],
    submitSelector: '#submit', successSelector: '#receipt', successText: 'Application received',
  });
}

test('4. Existing reviewed documents and explicit Playwright mappings remain usable', { timeout: 55_000 }, async t => {
  const root = await fixture(t);
  const web = await formFixture(t, { manual: ['manual'] });
  const candidate = posting(web.origin, 'manual', 'Fictional Manual', 'Supplied Document Lead');
  await writeFile(join(root, 'supplied-cv.pdf'), suppliedPdf());
  await writeManualMapping(root);
  const output = await runApplication(root, [candidate], {
    autoSubmit: true, preparation: undefined, history: undefined,
    applications: { [candidate.id]: {
      answers: { email: 'fictional.manual@example.test' }, documents: ['supplied-cv.pdf'], reviewed: true,
    } },
    browser: { adapter: 'playwright', headless: true, mappingFile: 'mapping.json' },
  });
  assertStatus(output, await snapshots(root), candidate, 'submitted');
  assert.deepEqual(web.submissions.map(({ id }) => id), [candidate.id]);
  const { data } = web.submissions[0];
  assert.equal(data.get('email'), 'fictional.manual@example.test');
  assert.equal(await data.get('resume').text(), suppliedPdf());
});

test('1 and 4. An explicitly configured company alias also blocks supplied reviewed documents', { timeout: 55_000 }, async t => {
  const root = await fixture(t);
  const id = 'configured-supplied-alias';
  const web = await formFixture(t, { manual: [id] });
  const candidate = posting(web.origin, id, 'Fictional Copper Relay', 'Fictional Alias Research Lead');
  await jsonFile(join(root, 'tracker-MASTER.json'), [trackerRow('Fictional Lantern Workshop', 'Applied', { applied: '2021-01-05' })]);
  await jsonFile(join(root, 'state', 'aliases.json'), { version: 1, groups: [{ canonical: 'Fictional Lantern Workshop', aliases: ['Fictional Copper Relay'] }] });
  await writeFile(join(root, 'supplied-cv.pdf'), suppliedPdf());
  await writeManualMapping(root);
  const output = await runApplication(root, [candidate], {
    autoSubmit: true, preparation: undefined, history: { aliasesFile: 'state/aliases.json' },
    applications: { [id]: {
      answers: { email: 'fictional.alias@example.test' }, documents: ['supplied-cv.pdf'], reviewed: true,
    } },
    browser: { adapter: 'playwright', headless: true, mappingFile: 'mapping.json' },
  });
  assert.ok(assertStatus(output, await snapshots(root), candidate, ['rejected', 'needs-input']).reason);
  assert.deepEqual(web.forms, []);
  assert.deepEqual(web.uploads, []);
  assert.deepEqual(web.submissions, []);
});
