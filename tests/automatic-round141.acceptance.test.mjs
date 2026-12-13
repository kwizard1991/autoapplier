import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {createHash} from 'node:crypto';
import {copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join, resolve, sep} from 'node:path';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';

const exec = promisify(execFile);
const application = fileURLToPath(new URL('../scripts/apply.mjs', import.meta.url));
const tracker = fileURLToPath(new URL('../scripts/tracker.mjs', import.meta.url));
const canonicalVoice = fileURLToPath(new URL('./fixtures/voice.md', import.meta.url));
const candidateId = 'aurora-observatory-lead';
const emailAddress = 'robin.verne@example.test';
const birthDate = '1988-04-17';
const receiptText = 'Application received';
const emailControl = '<label for="email">Email</label><input id="email" name="email" type="email" required>';
const cvControl = '<label for="cv">Resume</label><input id="cv" name="resume" type="file" accept="application/pdf" required>';
const submitControl = '<button id="submit" type="submit">Submit application</button>';
const acceptedReceipt = `<h1 id="receipt">${receiptText}</h1>`;
const rejectedReceipt = '<h1>Application rejected</h1><p>Your application could not be processed.</p>';
const pngSignature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

const safeCareer = `
  - employer: Maple Instrument Workshop
    title: Senior Machine Learning Engineer
    dates: 2018 - 2025
    location: Berlin
    facts:
      - Built retrieval evaluation for scientific instrument notes.
      - Trained text classifiers for telescope maintenance records.
      - Led an engineering group that maintained model deployment and monitoring.
      - Automated validation of observation data with Python.
`;
const safeFacts = `career:${safeCareer}
skills_pool:
  technical: [Python, model evaluation, information retrieval, machine learning]
education:
  - MSc Applied Mathematics, North Estuary Institute, 2017
certifications: []
`;
const applicantProfile = `identity:
  full_name: Robin Verne
  first_name: Robin
  last_name: Verne
  email: ${emailAddress}
  phone: '+490000000001'
form_address:
  street: Sample Street 1
  city: Berlin
  postal_code: '10115'
  country: Germany
form_dob: '${birthDate}'
availability:
  notice_period: one month
work_authorization:
  eu: true
standard_answers: {}
`;

function nativeForm({controls = '', email = emailControl, cv = cvControl, button = submitControl, extra = ''} = {}) {
  return `<!doctype html><meta charset="utf-8"><title>Application form</title>
<h1>Application form</h1>
<form id="application" action="/submit" method="post" enctype="multipart/form-data">
  ${email}${controls}${cv}${button}
</form>${extra}`;
}

function explicitMapping({fields = [], uploads = [{document: 0, selector: '#cv'}]} = {}) {
  return {
    version: 1,
    allowedHosts: ['127.0.0.1'],
    fields: [{answer: 'email', selector: '#email'}, ...fields],
    uploads,
    requiredAnswers: ['email'],
    submitSelector: '#submit',
    successSelector: '#receipt',
    successText: receiptText,
  };
}

function observeFilesAndClicks(script = '') {
  return `<script>
function observe(path) {
  void fetch('/observer/' + path, {keepalive: true}).catch(() => {});
}
document.querySelector('#cv')?.addEventListener('change', () => observe('file'));
document.querySelector('#submit')?.addEventListener('click', () => observe('click'));
${script}
</script>`;
}

function reply(response, html) {
  response.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'});
  response.end(html);
}

async function fixture(t, {
  html = nativeForm(),
  submitReply = acceptedReceipt,
  mapped = false,
  mapping = explicitMapping(),
  answers = {},
  autoSubmit = true,
  facts = safeFacts,
  voice = 'Use direct language.\n',
  archetype = 'auto',
  model = false,
  title = 'Principal AI Engineer',
} = {}) {
  const root = await mkdtemp(join(tmpdir(), 'aurora-application-'));
  const traffic = [];
  const server = createServer(async (request, response) => {
    const path = new URL(request.url, 'http://127.0.0.1').pathname;
    const entry = {method: request.method, path, headers: request.headers, body: ''};
    traffic.push(entry);
    try {
      if (request.method === 'POST') {
        const chunks = [];
        for await (const chunk of request) chunks.push(chunk);
        entry.body = Buffer.concat(chunks).toString('latin1');
      }
      if (path === '/model') {
        response.writeHead(500).end('Unexpected model request');
      } else if (path.startsWith('/observer/')) {
        response.writeHead(204).end();
      } else if (path === '/submit' || path === '/changed') {
        if (typeof submitReply === 'function') await submitReply(entry, response);
        else reply(response, submitReply);
      } else if (path.startsWith('/jobs/')) {
        reply(response, html);
      } else {
        response.writeHead(404).end();
      }
    } catch (error) {
      response.destroy(error);
    }
  });
  t.after(async () => {
    server.closeAllConnections();
    if (server.listening) await new Promise((done) => server.close(done));
    await rm(root, {recursive: true, force: true, maxRetries: 3});
  });
  await new Promise((done, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', done);
  });

  const origin = `http://127.0.0.1:${server.address().port}`;
  const candidate = {
    id: candidateId,
    company: 'Aurora Observatory Instruments',
    title,
    location: 'Berlin',
    url: `${origin}/jobs/exact`,
    publishedAt: new Date(Date.now() - 3_600_000).toISOString(),
    language: 'en',
    germanRequired: false,
    description: 'Build information retrieval and machine learning for scientific observations. Lead Python model evaluation for operational teams.',
    provenance: {
      careersUrl: `${origin}/careers`,
      sourceUrl: `${origin}/feed`,
      leadUrl: `${origin}/lead`,
      verifiedAt: new Date().toISOString(),
    },
  };
  const config = {
    version: 1,
    autoSubmit,
    weeklyCap: 50,
    maxPerRun: 1,
    stateDir: 'state/application',
    trackerFile: 'tracker-MASTER.json',
    filters: {locations: ['Berlin'], languages: ['en'], maxAgeDays: 30},
    applications: Object.keys(answers).length ? {[candidateId]: {answers}} : {},
    browser: mapped
      ? {adapter: 'playwright', headless: true, mappingFile: 'mapping.json', timeoutMs: 1800}
      : {adapter: 'automatic', headless: true, timeoutMs: 1800},
    model: model ? {
      adapter: 'http', endpoint: `${origin}/model`, model: 'fictional-ranking',
      timeoutMs: 1800, maxRequests: 1, maxResponseBytes: 4096, maxTokens: 200,
    } : {adapter: 'none'},
    preparation: {
      mode: 'automatic', factsFile: 'profile/facts.yaml', profileFile: 'profile/profile.yaml',
      voiceFile: 'profile/voice.md', archetype, coverLetter: true,
    },
    history: {decisionFiles: ['state/dead-leads.md']},
  };
  const write = (name, value) => writeFile(join(root, name), value, 'utf8');
  const writeJson = (name, value) => write(name, JSON.stringify(value));
  const readJson = async (name) => JSON.parse(await readFile(join(root, name), 'utf8'));
  const writeQueue = (candidates) => writeJson('queue.json', {
    version: 1, generatedAt: new Date().toISOString(), candidates, unresolved: [], diagnostics: [],
  });
  await Promise.all(['profile', 'state', 'scripts'].map((name) => mkdir(join(root, name))));
  await Promise.all([
    copyFile(tracker, join(root, 'scripts', 'tracker.mjs')),
    write('profile/facts.yaml', facts),
    write('profile/profile.yaml', applicantProfile),
    voice === canonicalVoice ? copyFile(canonicalVoice, join(root, 'profile', 'voice.md')) : write('profile/voice.md', voice),
    write('state/dead-leads.md', '# Fictional posting decisions\n'),
    writeJson('tracker-MASTER.json', []),
    writeJson('application.json', config),
    writeJson('mapping.json', mapping),
    writeQueue([candidate]),
  ]);
  const run = async () => {
    const result = await exec(process.execPath, [application, 'run', '--root', root,
      '--config', 'application.json', '--queue', 'queue.json'], {cwd: root, timeout: 45_000});
    return JSON.parse(result.stdout);
  };
  return {root, traffic, candidate, run, write, writeJson, readJson, writeQueue};
}

function recordFor(checkpoint) {
  const record = Object.values(checkpoint.records).find((entry) => entry.candidateId === candidateId);
  assert.ok(record, `Expected a record for the fixture candidate. ${JSON.stringify(checkpoint)}`);
  return record;
}

function outboundToApplication(traffic) {
  return traffic.filter(({path}) => path === '/submit' || path === '/changed');
}

async function assertPreflightStop(f, {requireVisit = true} = {}) {
  const checkpoint = await f.run();
  const record = recordFor(checkpoint);
  assert.equal(record.status, 'needs-input', JSON.stringify(record));
  if (requireVisit) assert.ok(f.traffic.some(({path}) => path === '/jobs/exact'), 'The fixture form was never inspected');
  assert.deepEqual(outboundToApplication(f.traffic), []);
  assert.deepEqual(f.traffic.filter(({path}) => path.startsWith('/observer/')), []);
  assert.deepEqual(checkpoint.receipts, []);
  assert.deepEqual(await f.readJson('tracker-MASTER.json'), []);
}

function assertNativeSubmission(checkpoint, traffic) {
  const record = recordFor(checkpoint);
  assert.equal(record.status, 'submitted', JSON.stringify(record));
  assert.equal(checkpoint.receipts.length, 1);
  const [send] = outboundToApplication(traffic);
  assert.equal(outboundToApplication(traffic).length, 1);
  assert.equal(send.path, '/submit');
  assert.equal(send.method, 'POST');
  assert.equal(send.headers['sec-fetch-mode'], 'navigate');
  assert.equal(send.headers['sec-fetch-dest'], 'document');
  assert.match(send.headers['content-type'], /^multipart\/form-data; boundary=/i);
  assert.match(send.body, /name="resume"; filename="[^"\r\n]+\.pdf"\r\nContent-Type: application\/pdf\r\n\r\n%PDF-/i);
  assert.ok(send.body.includes(`\r\n\r\n${emailAddress}\r\n`), 'Missing exact fictional email');
  return send;
}

async function allFiles(directory) {
  const entries = await readdir(directory, {withFileTypes: true});
  const children = await Promise.all(entries.map((entry) => {
    const path = join(directory, entry.name);
    return entry.isDirectory() ? allFiles(path) : path;
  }));
  return children.flat();
}

async function documentText(f, checkpoint) {
  const record = recordFor(checkpoint);
  assert.equal(record.documents?.length, 2, JSON.stringify(record));
  const paths = (await allFiles(join(f.root, 'state', 'application'))).filter((path) => path.endsWith('.txt'));
  assert.ok(paths.length >= 2, 'Expected plain-text CV and letter artifacts');
  const texts = await Promise.all(paths.map((path) => readFile(path, 'utf8')));
  return texts.join('\n');
}

test('[3] generated explicit mapping may not omit the CV upload', async (t) => {
  const f = await fixture(t, {
    mapped: true, mapping: explicitMapping({uploads: []}),
    html: nativeForm({cv: cvControl.replace(' required', ''), extra: observeFilesAndClicks()}),
  });
  await assertPreflightStop(f, {requireVisit: false});
});

for (const control of ['answer', 'CV upload']) {
  test(`[3] the generated mapped ${control} must belong to the actual submitter form`, async (t) => {
    const outside = (markup) => markup.replace('<input ', '<input form="unrelated" ');
    const html = nativeForm({
      email: control === 'answer' ? outside(emailControl) : emailControl,
      cv: control === 'CV upload' ? outside(cvControl) : cvControl,
      extra: '<form id="unrelated" action="/changed" method="post" enctype="multipart/form-data"></form>' + observeFilesAndClicks(),
    });
    const f = await fixture(t, {mapped: true, html});
    await assertPreflightStop(f);
  });
}

test('[3] a mapped work-authorization override cannot authorize marketing consent', async (t) => {
  const f = await fixture(t, {
    mapped: true,
    answers: {work_authorization: true},
    mapping: explicitMapping({fields: [{answer: 'work_authorization', selector: '#marketing'}]}),
    html: nativeForm({
      controls: '<label><input id="marketing" name="marketing_opt_in" type="checkbox"> Subscribe to marketing emails</label>',
      extra: observeFilesAndClicks(),
    }),
  });
  await assertPreflightStop(f);
});

for (const [label, change] of [
  ['same-host destination', `document.querySelector('#application').action = '/changed'`],
  ['submitter method', `document.querySelector('#submit').setAttribute('formmethod', 'get')`],
  ['submitter encoding', `document.querySelector('#submit').setAttribute('formenctype', 'application/x-www-form-urlencoded')`],
]) {
  test(`[3] mapped form fill stops before upload or click when input changes the ${label}`, async (t) => {
    const f = await fixture(t, {
      mapped: true,
      html: nativeForm({extra: observeFilesAndClicks(`document.querySelector('#email').addEventListener('input', () => { ${change}; });`)}),
    });
    await assertPreflightStop(f);
  });
}

test('[3] optional visible DOB may be omitted and required DOB uses the exact approved value', async (t) => {
  for (const required of [false, true]) {
    await t.test(required ? 'required' : 'optional', async (scenario) => {
      const field = `<label for="birth">Date of birth</label><input id="birth" name="date_of_birth" type="date"${required ? ' required' : ''}>`;
      const f = await fixture(scenario, {html: nativeForm({controls: field})});
      const checkpoint = await f.run();
      if (required) {
        const send = assertNativeSubmission(checkpoint, f.traffic);
        assert.ok(send.body.includes(`name="date_of_birth"\r\n\r\n${birthDate}\r\n`), 'Required DOB must use the exact approved value');
      } else {
        const sends = outboundToApplication(f.traffic);
        if (sends.length) {
          const send = assertNativeSubmission(checkpoint, f.traffic);
          assert.ok(!send.body.includes(birthDate), 'Optional DOB transmitted a private profile value');
        } else {
          assert.equal(recordFor(checkpoint).status, 'needs-input');
          assert.deepEqual(checkpoint.receipts, []);
        }
      }
    });
  }
});

for (const mapped of [false, true]) {
  const label = mapped ? 'mapped' : 'automatic';
  test(`[3] ${label} form cannot transmit an optional hidden DOB matching the approved profile`, async (t) => {
    const f = await fixture(t, {
      mapped,
      html: nativeForm({controls: `<input type="hidden" name="date_of_birth" value="${birthDate}">`}),
    });
    const checkpoint = await f.run();
    const record = recordFor(checkpoint);
    const sends = outboundToApplication(f.traffic);
    assert.ok(f.traffic.some(({path}) => path === '/jobs/exact'), 'The fixture form was never inspected');
    assert.ok(sends.every(({body}) => !body.includes(birthDate)), 'An optional hidden DOB left the browser');
    if (sends.length) assertNativeSubmission(checkpoint, f.traffic);
    else {
      assert.equal(record.status, 'needs-input', JSON.stringify(record));
      assert.deepEqual(checkpoint.receipts, []);
    }
  });
}

test('[3] checked ARIA-disabled consent needs an answer while native-disabled consent is omitted', async (t) => {
  const formWithConsent = (attribute) => nativeForm({
    controls: `<label><input type="checkbox" name="marketing_opt_in" value="yes" checked ${attribute}> Subscribe to marketing emails</label>`,
    extra: observeFilesAndClicks(),
  });
  await t.test('ARIA-disabled', async (scenario) => {
    const f = await fixture(scenario, {html: formWithConsent('aria-disabled="true"')});
    await assertPreflightStop(f);
  });
  await t.test('native-disabled', async (scenario) => {
    const f = await fixture(scenario, {html: formWithConsent('disabled')});
    const send = assertNativeSubmission(await f.run(), f.traffic);
    assert.doesNotMatch(send.body, /name="marketing_opt_in"/);
  });
});

for (const mapped of [false, true]) {
  const label = mapped ? 'mapped' : 'automatic';
  test(`[4] ${label} generated adapter rejects provisional success from a JavaScript fetch`, async (t) => {
    const javascript = `
<p id="receipt" role="status" hidden>Application received</p>
<script>
document.querySelector('#application').addEventListener('submit', (event) => {
  event.preventDefault();
  const receipt = document.querySelector('#receipt');
  receipt.hidden = false;
  fetch('/submit', {method: 'POST', body: new FormData(event.currentTarget)})
    .then((response) => response.text())
    .then((body) => { receipt.innerHTML = body; })
    .catch(() => { receipt.textContent = 'Application rejected'; });
});
</script>`;
    const f = await fixture(t, {
      mapped,
      html: nativeForm({extra: javascript}),
      submitReply: async (_entry, response) => {
        await new Promise((done) => setTimeout(done, 450));
        reply(response, rejectedReceipt);
      },
    });
    const checkpoint = await f.run();
    const record = recordFor(checkpoint);
    assert.ok(f.traffic.some(({path}) => path === '/jobs/exact'), 'The fixture form was never inspected');
    assert.ok(['needs-input', 'submission-unknown'].includes(record.status), JSON.stringify(record));
    assert.ok(outboundToApplication(f.traffic).every(({headers}) => headers['sec-fetch-mode'] !== 'navigate'));
    assert.deepEqual(checkpoint.receipts, []);
    assert.deepEqual(await f.readJson('tracker-MASTER.json'), []);
  });

  test(`[4] ${label} generated adapter cannot turn a native HTTP 200 rejection into a receipt`, async (t) => {
    const f = await fixture(t, {mapped, submitReply: rejectedReceipt});
    const checkpoint = await f.run();
    const record = recordFor(checkpoint);
    assert.equal(record.status, 'submission-unknown', JSON.stringify(record));
    const [request] = outboundToApplication(f.traffic);
    assert.equal(outboundToApplication(f.traffic).length, 1);
    assert.equal(request.headers['sec-fetch-mode'], 'navigate');
    assert.deepEqual(checkpoint.receipts, []);
    assert.deepEqual(await f.readJson('tracker-MASTER.json'), []);
    const before = f.traffic.length;
    const retry = await f.run();
    assert.equal(recordFor(retry).status, 'submission-unknown');
    assert.equal(f.traffic.length, before, 'Rerunning an uncertain application must not contact the employer');
  });
}

test('[4, 5] generated explicit mapping submits a CV and saves private filled and receipt PNGs', async (t) => {
  const f = await fixture(t, {mapped: true});
  const checkpoint = await f.run();
  assertNativeSubmission(checkpoint, f.traffic);
  const applicationState = join(f.root, 'state', 'application');
  const pngs = (await allFiles(f.root)).filter((path) => path.endsWith('.png'));
  assert.ok(pngs.length >= 2, 'Expected filled-form and receipt screenshots');
  assert.ok(pngs.every((path) => path.startsWith(applicationState + sep)));
  const images = await Promise.all(pngs.map((path) => readFile(path)));
  assert.ok(images.every((data) => data.subarray(0, 8).equals(pngSignature)), 'Evidence was not stored as PNG');
  assert.ok(images.some((data) => !data.equals(images[0])), 'Filled form and receipt must be separate images');
  const [receipt] = checkpoint.receipts;
  assert.equal(receipt.url, f.candidate.url);
  assert.equal(receipt.reconciled, true, JSON.stringify(receipt));
});

function postingRow(candidate, fields = {}) {
  return {
    company: candidate.company,
    role: candidate.title,
    link: candidate.url,
    location: candidate.location,
    source: 'company',
    stage: 'Rejected',
    applied: '',
    notes: 'Skipped by owner, posting-only, never applied, 2025-01-01.',
    ...fields,
  };
}

function reopening(candidate) {
  return `# Fictional decisions\n\n- 2025-01-02 | ${candidate.company} | ${candidate.title} | ${candidate.url} | Reopened by owner, posting-only.\n`;
}

test('[1, 4] a later exact owner reopening submits once and reconciles the exact row on empty-queue resume', async (t) => {
  const f = await fixture(t);
  const exact = postingRow(f.candidate);
  const neighbor = postingRow(f.candidate, {
    role: 'Staff Optics Engineer', link: `${new URL(f.candidate.url).origin}/jobs/other`,
    notes: 'Skipped by owner, posting-only, never applied, 2025-01-01. Preserve this other posting.',
  });
  await f.writeJson('tracker-MASTER.json', [exact, neighbor]);

  const declined = await f.run();
  assert.ok(['needs-input', 'rejected'].includes(recordFor(declined).status));
  assert.deepEqual(f.traffic, []);

  await copyFile(join(f.root, 'scripts', 'tracker.mjs'), join(f.root, 'scripts', 'tracker-real.mjs'));
  await f.write('scripts/tracker.mjs', `
import {access, appendFile} from 'node:fs/promises';
await appendFile(new URL('../tracker-calls.ndjson', import.meta.url), JSON.stringify(process.argv.slice(2)) + '\\n');
try { await access(new URL('../tracker-ready', import.meta.url)); }
catch { process.stderr.write('Fictional tracker temporarily unavailable\\n'); process.exit(19); }
await import('./tracker-real.mjs');
`);
  await f.write('state/dead-leads.md', reopening(f.candidate));

  const submitted = await f.run();
  assertNativeSubmission(submitted, f.traffic);
  const [savedReceipt] = submitted.receipts;
  assert.equal(savedReceipt.reconciled, false, JSON.stringify(savedReceipt));
  assert.deepEqual(await f.readJson('tracker-MASTER.json'), [exact, neighbor]);
  const previousCalls = await readFile(join(f.root, 'tracker-calls.ndjson'), 'utf8');
  assert.ok(previousCalls.trim(), 'The failed reconciliation must have called the tracker CLI');

  const employerRequests = f.traffic.length;
  await f.writeQueue([]);
  await f.write('tracker-ready', '');
  const resumed = await f.run();
  assert.equal(f.traffic.length, employerRequests, 'Reconciliation contacted the employer again');
  assert.equal(resumed.receipts.length, 1);
  assert.equal(resumed.receipts[0].id, savedReceipt.id);
  assert.equal(resumed.receipts[0].reconciled, true, JSON.stringify(resumed.receipts[0]));
  const newCalls = await readFile(join(f.root, 'tracker-calls.ndjson'), 'utf8');
  assert.ok(newCalls.length > previousCalls.length, 'Resume did not reconcile through the tracker CLI');

  const updated = await f.readJson('tracker-MASTER.json');
  assert.equal(updated.length, 2);
  assert.deepEqual(updated.find(({link}) => link === neighbor.link), neighbor);
  const applied = updated.find(({link}) => link === exact.link);
  assert.ok(applied, 'The opened posting was replaced by a different URL');
  assert.equal(applied.stage, 'Applied');
  assert.equal(applied.company, exact.company);
  assert.equal(applied.role, exact.role);
  assert.match(applied.applied, /^\d{4}-\d{2}-\d{2}$/);
});

test('[1] an exact owner reopening cannot clear a previously sent application', async (t) => {
  const f = await fixture(t);
  const prior = postingRow(f.candidate, {stage: 'Applied', applied: '2025-01-01', notes: 'Submitted and confirmed.'});
  await f.writeJson('tracker-MASTER.json', [prior]);
  await f.write('state/dead-leads.md', reopening(f.candidate));
  const checkpoint = await f.run();
  assert.ok(['needs-input', 'rejected'].includes(recordFor(checkpoint).status));
  assert.deepEqual(f.traffic, []);
  assert.deepEqual(checkpoint.receipts, []);
  assert.deepEqual(await f.readJson('tracker-MASTER.json'), [prior]);
});

const deniedLiteral = 'Deployed model evaluation for Cobalt Satellite Forecasting.';
const literalFacts = safeFacts.replace('      - Automated validation', `      - ${deniedLiteral}\n      - Automated validation`);

for (const [label, policy] of [
  ['quoted exact literal', `# Never claim "${deniedLiteral}"`],
  ['rule followed by rationale', `# Never claim ${deniedLiteral} Rationale: this was a different team.`],
]) {
  test(`[2] a document-level Never claim rule protects a ${label}`, async (t) => {
    const f = await fixture(t, {autoSubmit: false, facts: `${policy}\n${literalFacts}`});
    const checkpoint = await f.run();
    const record = recordFor(checkpoint);
    assert.deepEqual(f.traffic, []);
    if (record.status === 'needs-input') {
      assert.equal(record.documents?.length ?? 0, 0);
      return;
    }
    const text = await documentText(f, checkpoint);
    assert.match(text, /Maple Instrument Workshop/i);
    assert.doesNotMatch(text, /Cobalt Satellite Forecasting/i);
  });
}

const restrictedCareer = `
  - employer: Garnet Camera Cooperative
    title: Ultraviolet Systems Lead
    dates: 2011 - 2014
    location: Berlin
    facts:
      - Led scientific information retrieval for the Parallax Photometer.
`;

function scopedFacts(restriction) {
  return safeFacts.replace('career:', `career:\n${restriction}${restrictedCareer.trimEnd()}\n`);
}

for (const [label, annotation, archetype] of [
  ['known role restriction', '  # Not supported', 'auto'],
  ['unknown local restriction', '  # Restriction: stellar-license-only', 'auto'],
  ['founder-only cannot override deny', '  # Founder-only\n  # Not supported', 'founder'],
]) {
  test(`[2] ${label} excludes employer, title, dates and facts from the restricted role`, async (t) => {
    const f = await fixture(t, {autoSubmit: false, facts: scopedFacts(annotation), archetype});
    const checkpoint = await f.run();
    const text = await documentText(f, checkpoint);
    assert.match(text, /Maple Instrument Workshop/i);
    assert.doesNotMatch(text, /Garnet Camera Cooperative|Ultraviolet Systems Lead|2011\s*[-–]\s*2014|Parallax Photometer/i);
    assert.deepEqual(f.traffic, []);
  });
}

test('[2] key, collection and inline restrictions inherit while permitted biography remains usable', async (t) => {
  const career = safeCareer.replace('      - Automated validation of observation data with Python.', `      - Designed Jasper Detector Estimation. # Not supported
      - Automated validation of observation data with Python.`);
  const facts = `career:${career}
# Founder-only
skills_pool:
  technical:
    - Zircon Retrieval Calibration
    - Amber Spectrometer Validation
# Not supported
education:
  - Topaz Retrieval Certification
certifications:
  - Citrine Instrument Certification
`;
  const f = await fixture(t, {autoSubmit: false, facts, archetype: 'leadership'});
  const checkpoint = await f.run();
  const text = await documentText(f, checkpoint);
  assert.match(text, /Maple Instrument Workshop/i);
  assert.doesNotMatch(text, /Zircon Retrieval Calibration|Amber Spectrometer Validation|Jasper Detector Estimation|Topaz Retrieval Certification/i);
});

test('[2] unknown document-wide restrictions stop before model or employer contact', async (t) => {
  const f = await fixture(t, {
    facts: `# Document-wide restrictions: use claims only after approval in the lunar ledger.\n${safeFacts}`,
    model: true,
  });
  const checkpoint = await f.run();
  const record = recordFor(checkpoint);
  assert.equal(record.status, 'needs-input', JSON.stringify(record));
  assert.equal(record.documents?.length ?? 0, 0);
  assert.deepEqual(f.traffic, []);
  assert.deepEqual(checkpoint.receipts, []);
});

test('[2, 5] the canonical bounded voice policy still prepares fictional permitted documents offline', async (t) => {
  const f = await fixture(t, {autoSubmit: false, voice: canonicalVoice});
  const checkpoint = await f.run();
  const record = recordFor(checkpoint);
  const text = await documentText(f, checkpoint);
  assert.match(text, /Maple Instrument Workshop/i);
  assert.match(text, /Aurora Observatory Instruments/i);
  assert.match(text, /Principal AI Engineer/i);
  const manifest = JSON.parse(await readFile(resolve(f.root, record.manifest), 'utf8'));
  const voiceInput = await readFile(join(f.root, 'profile', 'voice.md'));
  const voiceHash = createHash('sha256').update(voiceInput).digest('hex');
  assert.ok(JSON.stringify(manifest).includes(voiceHash), 'The manifest must record the canonical voice input hash');
  assert.equal(manifest.provenance, 'automated');
  for (const document of ['cv', 'letter']) {
    const checks = manifest.qualityChecks?.[document];
    assert.ok(checks, `The manifest must record quality checks for the ${document}`);
    for (const check of ['text', 'clipping', 'overflow', 'lint']) {
      assert.equal(checks[check], 'pass', `The ${document} must pass its ${check} check`);
    }
  }
  const provenance = JSON.stringify({manifest, documents: record.documents});
  assert.doesNotMatch(provenance, /"(?:human[-_ ]?reviewed|manually[-_ ]?reviewed)"\s*:\s*true|:\s*"(?:human[-_ ]?reviewed|manually[-_ ]?reviewed)"/i,
    'Generated documents may not claim human review');
  assert.deepEqual(f.traffic, []);
  assert.deepEqual(checkpoint.receipts, []);
});
