import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const repo = fileURLToPath(new URL('../', import.meta.url));
const stateDir = 'state/application';
const company = 'Fictional Waterworks';
const role = 'Reporting Engineer';
const email = 'rowan@example.test';
const priorDocument = 'state/application/prior/previous-cv.pdf';
const priorNote = 'Fictional hiring team requested a follow-up.';
const priorContact = 'fictional-hiring@example.test';

const facts = `career:
  - employer: Fictional Gauge Laboratory
    title: Reporting Analyst
    dates: 2018 to 2023
    location: Berlin
    facts:
      - Built water-level monitoring reports using Python and SQL.
      - Automated weekly quality checks for field sensor readings.
skills_pool:
  data: [Python, SQL, Reporting]
education:
  - Diploma in Statistics, Fictional Institute of Measurement
certifications:
  - Fictional Reporting Certificate
`;

const profile = `identity:
  full_name: Rowan Example
  first_name: Rowan
  last_name: Example
  email: ${email}
form_address:
  city: Berlin
  country: Germany
availability:
  notice_period: one month
standard_answers: {}
work_authorization:
  eu: true
`;

const success = '<h1 id="receipt">Application received</h1>';
const rejection = '<aside role="alert">Your application was rejected by the submission system.</aside>';
const noSubmission = '<aside role="alert">Your application was not submitted.</aside>';

function authorizationCheckbox(attributes = '') {
  return `<label><input id="authorization" type="checkbox" name="work_authorization_eu" ${attributes} required>
    I am authorized to work in the European Union</label>`;
}

function applicationForm({ fields = '', submitAttributes = '', submitLabel = 'Submit application', introduction = '' } = {}) {
  return `<!doctype html><meta charset="utf-8"><title>Fictional application</title>
    <h1>Job application</h1>${introduction}
    <form method="post" action="/send" enctype="multipart/form-data">
      <label>Email <input id="email" name="email" type="email" autocomplete="email" required></label>
      ${fields}
      <label>Upload CV <input id="cv" type="file" name="resume" accept=".pdf" required></label>
      <button id="submit" type="submit" ${submitAttributes}>${submitLabel}</button>
    </form>
    <script>
      document.querySelector('#cv').addEventListener('change', () => {
        if (document.querySelector('#cv').files.length) {
          fetch('/attachment-selected', { keepalive: true });
        }
      });
    </script>`;
}

async function localEmployer(t, { form, receipt = success } = {}) {
  const posts = [];
  const attachmentSelections = [];
  const server = createServer(async (request, response) => {
    const { pathname } = new URL(request.url, 'http://127.0.0.1');
    if (request.method === 'POST') {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      posts.push({ path: pathname, body: Buffer.concat(chunks).toString('latin1') });
      response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      response.end(`<!doctype html><meta charset="utf-8"><title>Submission response</title>${receipt}`);
    } else if (pathname === '/attachment-selected') {
      attachmentSelections.push(pathname);
      response.writeHead(204).end();
    } else if (pathname.startsWith('/jobs/')) {
      response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      response.end(typeof form === 'function' ? form(server.address().port) : form ?? applicationForm());
    } else {
      response.writeHead(404).end();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve());
    server.closeAllConnections();
  }));
  return { origin: `http://127.0.0.1:${server.address().port}`, posts, attachmentSelections };
}

async function json(path, value) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify(value, null, 2));
}

async function readJson(path) {
  return JSON.parse(await readFile(path, 'utf8'));
}

function candidate(employer, { id = 'waterworks-reporting', companyName = company, title = role, path = '/jobs/reporting', leadPath = path } = {}) {
  const url = `${employer.origin}${path}`;
  const now = new Date().toISOString();
  return {
    id, company: companyName, title, location: 'Berlin', url, publishedAt: now,
    language: 'en', germanRequired: false,
    description: 'Build water-level reports and field sensor quality checks using Python and SQL.',
    provenance: {
      careersUrl: `${employer.origin}/careers`, sourceUrl: url,
      leadUrl: `${employer.origin}${leadPath}`, verifiedAt: now,
    },
  };
}

function trackerRow(job, fields) {
  return {
    company: job.company, role: job.title, location: job.location, stage: 'Applied',
    link: job.url, applied: new Date().toISOString().slice(0, 10), cv: priorDocument,
    notes: priorNote, source: 'Fictional fixture', contact: priorContact, followup: '',
    ...fields,
  };
}

function decisionLine(date, job, url, decision) {
  return `- ${date} | ${job.company} | ${job.title} | ${url} | ${decision}`;
}

async function fixture(t, {
  employer, jobs = [candidate(employer)], mapped = false, mappedAnswers = [],
  answers = {}, weeklyCap = 50, rows = [], decisions = [], aliases,
}) {
  const root = await mkdtemp(join(tmpdir(), 'automatic-round155-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await Promise.all(['profile', 'state', 'scripts'].map(directory => mkdir(join(root, directory))));

  const application = {
    version: 1, autoSubmit: true, weeklyCap, maxPerRun: 1, stateDir,
    trackerFile: 'tracker-MASTER.json',
    filters: { locations: ['Berlin'], languages: ['en'], maxAgeDays: 30 },
    applications: Object.keys(answers).length ? { [jobs[0].id]: { answers } } : {},
    browser: mapped
      ? { adapter: 'playwright', mappingFile: 'mapping.json', headless: true, timeoutMs: 8000 }
      : { adapter: 'automatic', headless: true, timeoutMs: 8000 },
    model: { adapter: 'none' },
    preparation: {
      mode: 'automatic', factsFile: 'profile/facts.yaml', profileFile: 'profile/profile.yaml',
      voiceFile: 'profile/voice.md', archetype: 'auto', coverLetter: false,
    },
    history: { decisionFiles: ['state/dead-leads.md'] },
  };
  if (aliases) application.history.aliasesFile = 'profile/company-aliases.json';

  await Promise.all([
    writeFile(join(root, 'profile/facts.yaml'), facts),
    writeFile(join(root, 'profile/profile.yaml'), profile),
    writeFile(join(root, 'profile/voice.md'), 'Use direct language.\n'),
    writeFile(join(root, 'state/dead-leads.md'), [
      '# Fictional decisions', '', ...decisions, '',
    ].join('\n')),
    copyFile(join(repo, 'scripts/tracker.mjs'), join(root, 'scripts/tracker.mjs')),
    json(join(root, 'application.json'), application),
    json(join(root, 'queue.json'), { version: 1, generatedAt: new Date().toISOString(), candidates: jobs, unresolved: [], diagnostics: [] }),
    json(join(root, 'tracker-MASTER.json'), rows),
    aliases && json(join(root, 'profile/company-aliases.json'), { version: 1, groups: aliases }),
    mapped && json(join(root, 'mapping.json'), {
      version: 1, allowedHosts: ['127.0.0.1'],
      fields: [{ answer: 'email', selector: '#email' }, ...mappedAnswers],
      uploads: [{ document: 0, selector: '#cv' }],
      requiredAnswers: ['email', ...mappedAnswers.map(({ answer }) => answer)],
      submitSelector: '#submit', successSelector: '#receipt', successText: 'Application received',
    }),
  ]);

  return {
    root,
    checkpoint: (directory = stateDir) => readJson(join(root, directory, 'state.json')),
    tracker: () => readJson(join(root, 'tracker-MASTER.json')),
    async run() {
      const { stdout } = await exec(process.execPath, [
        'scripts/apply.mjs', 'run', '--root', root, '--config', 'application.json', '--queue', 'queue.json',
      ], { cwd: repo, timeout: 90000, maxBuffer: 1024 * 1024 });
      return JSON.parse(stdout);
    },
  };
}

function recordFor(checkpoint, id) {
  const record = Object.values(checkpoint.records).find(record => record.candidateId === id);
  assert.ok(record, `Expected a checkpoint record for ${id}`);
  return record;
}

async function assertStoppedBeforeSelection(f, employer, id = 'waterworks-reporting') {
  const state = await f.checkpoint();
  const record = recordFor(state, id);
  assert.equal(record.status, 'needs-input', record.reason);
  assert.ok(!record.attemptId, 'the CLI crossed the durable attempt boundary');
  assert.equal(employer.attachmentSelections.length, 0, 'selected a CV on an ineligible form');
  assert.equal(employer.posts.length, 0, 'sent a POST on an ineligible form');
  assert.deepEqual(state.receipts, []);
  assert.deepEqual(await f.tracker(), []);
}

async function assertSubmitted(f, employer, id = 'waterworks-reporting') {
  const state = await f.checkpoint();
  assert.equal(recordFor(state, id).status, 'submitted');
  assert.equal(employer.posts.length, 1);
  assert.equal(employer.posts[0].path, '/send');
  assert.ok(employer.attachmentSelections.length >= 1, 'positive control must observe the CV selection');
  const receipts = state.receipts.filter(receipt => receipt.candidateId === id);
  assert.equal(receipts.length, 1);
  assert.equal(receipts[0].reconciled, true, receipts[0].reconciliationError);
}

const authorizationMapping = { answer: 'work_authorization_eu', selector: '#authorization' };
const authorizationAnswer = { work_authorization_eu: true };

for (const mapped of [false, true]) {
  const mode = mapped ? 'generated mapped' : 'generated inferred';

  test(`1 ${mode} stops when a checked authorization checkbox would send no`, async t => {
    const employer = await localEmployer(t, {
      form: applicationForm({ fields: authorizationCheckbox('value="no" checked') }),
    });
    const f = await fixture(t, { employer, mapped, mappedAnswers: [authorizationMapping], answers: authorizationAnswer });
    await f.run();
    await assertStoppedBeforeSelection(f, employer);
  });

  test(`1 ${mode} sends the native on value for an approved affirmative authorization checkbox`, async t => {
    const employer = await localEmployer(t, { form: applicationForm({ fields: authorizationCheckbox() }) });
    const f = await fixture(t, { employer, mapped, mappedAnswers: [authorizationMapping], answers: authorizationAnswer });
    await f.run();
    await assertSubmitted(f, employer);
    assert.match(employer.posts[0].body, /name="work_authorization_eu"\r\n\r\non\r\n/);
    assert.match(employer.posts[0].body, /name="resume"; filename="[^"\r\n]+\.pdf"/);
  });

  test(`1 ${mode} stops for a required marketing declaration without its own approval`, async t => {
    const employer = await localEmployer(t, {
      form: applicationForm({ fields: `${authorizationCheckbox()}
        <label><input id="marketing" type="checkbox" name="marketing_consent" checked required>
          I consent to receiving recruitment marketing and newsletters</label>` }),
    });
    const f = await fixture(t, { employer, mapped, mappedAnswers: [authorizationMapping], answers: authorizationAnswer });
    await f.run();
    await assertStoppedBeforeSelection(f, employer);
  });

  test(`1 ${mode} stops for an unapproved marketing declaration in the native payload`, async t => {
    const employer = await localEmployer(t, {
      form: applicationForm({
        fields: '<input type="hidden" name="marketing_consent" value="yes">',
      }),
    });
    const f = await fixture(t, { employer, mapped });
    await f.run();
    await assertStoppedBeforeSelection(f, employer);
  });

  for (const [description, negativeEvidence] of [['explicit rejection', rejection], ['explicit non-submission', noSubmission]]) {
    test(`2 ${mode} cannot confirm delivery when the success heading contradicts ${description}`, async t => {
      const employer = await localEmployer(t, { receipt: `<main>${success}</main>${negativeEvidence}` });
      const f = await fixture(t, { employer, mapped });
      await f.run();

      const state = await f.checkpoint();
      const record = recordFor(state, 'waterworks-reporting');
      assert.equal(record.status, 'submission-unknown', record.reason);
      assert.ok(record.attemptId, 'successful preflight should reach the submit boundary');
      assert.deepEqual(state.receipts, []);
      assert.deepEqual(await f.tracker(), []);
      assert.equal(employer.posts.length, 1);

      await f.run();
      assert.equal(employer.posts.length, 1, 'an uncertain send must not be replayed');
      assert.deepEqual((await f.checkpoint()).receipts, []);
      assert.deepEqual(await f.tracker(), []);
    });
  }
}

test('3 generated mapped mode cannot use work authorization to answer an unrelated personal text question', async t => {
  const employer = await localEmployer(t, {
    form: applicationForm({ fields: '<label>What is your citizenship? <input id="citizenship" name="citizenship" required></label>' }),
  });
  const f = await fixture(t, {
    employer, mapped: true, mappedAnswers: [{ answer: 'work_authorization_eu', selector: '#citizenship' }],
    answers: authorizationAnswer,
  });
  await f.run();
  await assertStoppedBeforeSelection(f, employer);
});

test('3 generated mapped mode checks the initial submitter destination before selecting attachments', async t => {
  const employer = await localEmployer(t, {
    form: port => applicationForm({ submitAttributes: `formaction="http://localhost:${port}/unapproved"` }),
  });
  const f = await fixture(t, { employer, mapped: true });
  await f.run();
  await assertStoppedBeforeSelection(f, employer);
});

test('3 generated mapped mode pauses an application that requests account creation', async t => {
  const employer = await localEmployer(t, {
    form: applicationForm({
      introduction: '<p>You must create an account to apply for this role.</p>',
      submitLabel: 'Create account and submit application',
    }),
  });
  const f = await fixture(t, { employer, mapped: true });
  await f.run();
  await assertStoppedBeforeSelection(f, employer);
});

async function pendingReceipt(f, job, { directory = stateDir, submittedAt = new Date().toISOString() } = {}) {
  const receipt = {
    id: 'fictional-prior-send', candidateId: job.id, company: job.company, title: job.title,
    location: job.location, url: job.url, document: priorDocument, submittedAt,
    evidence: { url: `${new URL(job.url).origin}/send`, evidence: 'Application received' },
    reconciled: false,
  };
  await json(join(f.root, directory, 'state.json'), {
    version: 1,
    records: { [job.id]: {
      candidateId: job.id, company: job.company, status: 'submitted', updatedAt: submittedAt,
      attemptId: receipt.id, documents: [receipt.document],
    } },
    receipts: [receipt],
  });
  if (directory !== stateDir) {
    await json(join(f.root, 'state/.application-registry.json'), { version: 1, stateDirs: [directory] });
  }
  return receipt;
}

for (const sameSend of [false, true]) {
  test(`4 weekly cap ${sameSend ? 'deduplicates an exact mirrored send' : 'counts distinct CVs for the same company, posting and date'}`, async t => {
    const employer = await localEmployer(t);
    const previous = candidate(employer, {
      id: 'fictional-previous', companyName: 'Fictional Rain Laboratory', title: 'Water Analyst', path: '/jobs/previous',
    });
    const now = new Date().toISOString();
    const row = trackerRow(previous, { applied: now.slice(0, 10), cv: sameSend ? priorDocument : 'state/application/earlier-cv.pdf' });
    const f = await fixture(t, { employer, weeklyCap: 2, rows: [row] });
    await pendingReceipt(f, previous, { directory: 'state/application/prior', submittedAt: now });

    await f.run();
    if (sameSend) {
      await assertSubmitted(f, employer);
      assert.equal((await f.tracker()).length, 2);
    } else {
      const state = await f.checkpoint();
      const record = recordFor(state, 'waterworks-reporting');
      assert.match(record.reason, /application limit reached|weekly.*(?:cap|limit)|(?:cap|limit).*weekly/i);
      assert.ok(!record.attemptId);
      assert.equal(employer.posts.length, 0);
      assert.equal(employer.attachmentSelections.length, 0);
      assert.deepEqual(await f.tracker(), [row]);
    }
  });
}

test('5 an exact owner reopening reconciles the alias-branded tracker row and keeps its history', async t => {
  const employer = await localEmployer(t);
  const job = candidate(employer);
  const alias = 'Fictional Waterworks Research';
  const priorDate = new Date(Date.now() - 2 * 86400000).toISOString().slice(0, 10);
  const latestDate = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
  const archived = `${priorDate} Owner declined this posting only. Application was not submitted. Keep this fictional archived note.`;
  const original = trackerRow(job, { company: alias, stage: 'Rejected', applied: '', cv: '', notes: archived });
  const f = await fixture(t, {
    employer, jobs: [job], rows: [original], aliases: [{ canonical: job.company, aliases: [alias] }],
    decisions: [
      decisionLine(priorDate, job, job.url, 'Owner declined this posting only. Application was not submitted.'),
      decisionLine(latestDate, job, job.url, 'Reopened by owner: posting-only; this exact posting'),
    ],
  });

  await f.run();
  await assertSubmitted(f, employer);
  const rows = await f.tracker();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].stage, 'Applied');
  assert.equal(rows[0].role, original.role);
  assert.ok(rows[0].notes.includes(archived), 'reconciliation lost the original decision note');
  assert.equal(rows[0].contact, priorContact);
});

test('5 a lead URL that normalizes to the known careers index does not inherit a different role exclusion', async t => {
  const employer = await localEmployer(t);
  const job = candidate(employer, { leadPath: '/careers?utm_source=fictional-sweep&utm_medium=list' });
  const previous = candidate(employer, { id: 'research-director', title: 'Research Director', path: '/jobs/research-director' });
  const decisionDate = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
  const f = await fixture(t, {
    employer, jobs: [job],
    decisions: [decisionLine(decisionDate, previous, job.provenance.careersUrl, 'Owner declined this posting only. Application was not submitted.')],
  });

  await f.run();
  await assertSubmitted(f, employer);
  assert.equal((await f.tracker())[0].role, job.title);
});

test('5 a pending receipt for an Interview row reconciles without resending or changing the tracker row', async t => {
  const employer = await localEmployer(t);
  const job = candidate(employer);
  const submittedAt = new Date().toISOString();
  const row = trackerRow(job, { stage: 'Interview', applied: submittedAt.slice(0, 10) });
  const f = await fixture(t, { employer, jobs: [job], rows: [row] });
  const receipt = await pendingReceipt(f, job, { submittedAt });

  await f.run();

  const stored = (await f.checkpoint()).receipts.find(saved => saved.id === receipt.id);
  assert.equal(stored.reconciled, true, stored.reconciliationError);
  assert.equal(employer.posts.length, 0);
  assert.equal(employer.attachmentSelections.length, 0);
  assert.deepEqual(await f.tracker(), [row]);
});
