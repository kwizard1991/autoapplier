import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { copyFile, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execute = promisify(execFile);
const applyCli = fileURLToPath(new URL('../scripts/apply.mjs', import.meta.url));
const trackerCli = fileURLToPath(new URL('../scripts/tracker.mjs', import.meta.url));
const candidateId = 'quill-reporting-berlin';
const company = 'Quill Weather Works';
const role = 'Reporting Engineer';
const workQuestion = 'Are you authorized to work in the EU?';
const workAnswer = 'work_authorization_eu';
const successText = 'Application received';
const testOptions = { timeout: 240_000 };

const facts = `
career:
  - employer: Fictional Beacon Studio
    title: Reporting Engineer
    dates: "2020 - 2025"
    location: Berlin
    facts:
      - Built SQL dashboards for reporting teams.
      - Automated reporting quality checks in Python.
skills_pool:
  analytics:
    - SQL
    - Python
education:
  - MSc in Statistics, Fictional Beacon University
certifications: []
`.trimStart();

const profile = `
identity:
  full_name: Avery Fiction
  first_name: Avery
  last_name: Fiction
  email: avery@example.test
form_address:
  street: Sample Strasse 10
  postal_code: "10100"
  city: Berlin
  country: Germany
availability:
  notice_period: one month
standard_answers: {}
work_authorization:
  eu: true
`.trimStart();

const voice = 'Use plain, direct language. Avoid em dashes, semicolons and superlatives.\n';

function applicationForm({ question, options, choiceType }) {
  let choice = '';
  if (options && choiceType === 'select') {
    choice = `
    <label for="work-choice">${question}</label>
    <select id="work-choice" name="${workAnswer}" required>
      <option value="">Choose an answer</option>
      ${options.map(([label, value]) => `<option value="${value}">${label}</option>`).join('')}
    </select>`;
  } else if (options) {
    choice = `
    <fieldset>
      <legend>${question}</legend>
      ${options.map(([label, value], index) => `
        <input type="radio" name="${workAnswer}" id="choice-${index}" value="${value}" required>
        <label for="choice-${index}">${label}</label>
      `).join('')}
    </fieldset>`;
  }
  return `<!doctype html>
    <html lang="en"><title>Reporting Engineer application</title>
    <main>
      <h1>Apply for Reporting Engineer</h1>
      <form method="post" action="/send" enctype="multipart/form-data">
        <label for="email">Email</label><input id="email" name="email" type="email" required>
        ${choice}
        <label for="cv">Resume / CV</label><input id="cv" name="resume" type="file" accept=".pdf" required>
        <button id="submit" type="submit">Submit application</button>
      </form>
    </main>
    <script>
      document.querySelector('#cv').addEventListener('change', (event) => {
        if (!event.target.files.length) return;
        const request = new XMLHttpRequest();
        request.open('GET', '/attachment-observed', false);
        request.send();
      });
    </script>
    </html>`;
}

async function fixture(t, {
  mode = 'automatic',
  question = workQuestion,
  options,
  choiceType = 'radio',
  confirmation = successText,
  tracker = () => [],
  decisions = () => '# Decisions\n',
  interruptReconciliation = false,
} = {}) {
  const root = await mkdtemp(join(tmpdir(), 'automatic-round150-'));
  const requests = { forms: 0, attachments: [], submissions: [] };
  const localTrackerCli = join(root, 'scripts', 'tracker.mjs');
  const pausedTrackerCli = join(root, 'scripts', 'tracker.paused');
  const statePath = 'state/application/state.json';
  const trackerPath = 'tracker-MASTER.json';
  let serverError;
  const form = applicationForm({ question, options, choiceType });

  const server = createServer(async (request, response) => {
    try {
      if (request.method === 'GET' && request.url === '/jobs/exact') {
        requests.forms += 1;
        response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        response.end(form);
        return;
      }
      if (request.method === 'GET' && request.url === '/attachment-observed') {
        requests.attachments.push(request.url);
        response.writeHead(204).end();
        return;
      }
      if (request.method === 'POST' && request.url === '/send') {
        const chunks = [];
        for await (const chunk of request) chunks.push(chunk);
        const body = Buffer.concat(chunks).toString('latin1');
        requests.submissions.push(body);
        if (interruptReconciliation && requests.submissions.length === 1) {
          await rename(localTrackerCli, pausedTrackerCli);
        }
        response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        response.end(`<!doctype html><html lang="en"><title>Application result</title><p id="receipt">${confirmation}</p></html>`);
        return;
      }
      response.writeHead(404).end();
    } catch (error) {
      serverError = error;
      response.writeHead(500).end();
    }
  });

  t.after(async () => {
    if (server.listening) {
      const closed = once(server, 'close');
      server.close();
      server.closeAllConnections();
      await closed;
    }
    await rm(root, { recursive: true, force: true });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const site = `http://127.0.0.1:${server.address().port}`;

  const now = new Date().toISOString();
  const candidate = {
    id: candidateId,
    company,
    title: role,
    location: 'Berlin',
    url: `${site}/jobs/exact`,
    publishedAt: now,
    language: 'en',
    germanRequired: false,
    description: 'Build SQL dashboards, validate reporting data, and automate quality checks in Python.',
    provenance: {
      careersUrl: `${site}/careers`,
      sourceUrl: `${site}/directory`,
      leadUrl: `${site}/jobs/lead`,
      verifiedAt: now,
    },
  };
  const config = {
    version: 1,
    autoSubmit: true,
    weeklyCap: 10,
    maxPerRun: 1,
    stateDir: 'state/application',
    trackerFile: trackerPath,
    filters: { locations: ['Berlin'], languages: ['en'], maxAgeDays: 30 },
    applications: {},
    browser: mode === 'mapped'
      ? { adapter: 'playwright', mappingFile: 'mapping.json', headless: true, timeoutMs: 2500 }
      : { adapter: 'automatic', allowedHosts: ['127.0.0.1'], headless: true, timeoutMs: 2500 },
    model: { adapter: 'none' },
    preparation: {
      mode: 'automatic',
      factsFile: 'profile/facts.yaml',
      profileFile: 'profile/profile.yaml',
      voiceFile: 'profile/voice.md',
      archetype: 'auto',
      coverLetter: true,
    },
    history: { decisionFiles: ['state/dead-leads.md'] },
  };

  function writeText(path, contents) {
    return writeFile(join(root, path), contents, 'utf8');
  }
  function writeJson(path, data) {
    return writeText(path, JSON.stringify(data, null, 2));
  }
  async function readJson(path) {
    return JSON.parse(await readFile(join(root, path), 'utf8'));
  }

  await Promise.all(['profile', 'state', 'scripts'].map((path) => mkdir(join(root, path))));
  const files = [
    copyFile(trackerCli, localTrackerCli),
    writeText('profile/facts.yaml', facts),
    writeText('profile/profile.yaml', profile),
    writeText('profile/voice.md', voice),
    writeText('state/dead-leads.md', decisions(site)),
    writeJson(trackerPath, tracker(site)),
    writeJson('application.json', config),
    writeJson('queue.json', { version: 1, generatedAt: now, candidates: [candidate], unresolved: [], diagnostics: [] }),
  ];
  if (mode === 'mapped') {
    const fields = [{ answer: 'email', selector: '#email' }];
    if (options) {
      const yesIndex = options.findIndex(([label]) => label === 'Yes');
      const selector = choiceType === 'select' ? '#work-choice' : `#choice-${Math.max(yesIndex, 0)}`;
      fields.push({ answer: workAnswer, selector });
    }
    files.push(writeJson('mapping.json', {
      version: 1,
      allowedHosts: ['127.0.0.1'],
      fields,
      uploads: [{ document: 0, selector: '#cv' }],
      requiredAnswers: fields.map(({ answer }) => answer),
      submitSelector: '#submit',
      successSelector: '#receipt',
      successText,
    }));
  }
  await Promise.all(files);

  async function run() {
    await execute(process.execPath, [
      applyCli, 'run', '--root', root, '--config', 'application.json', '--queue', 'queue.json',
    ], { cwd: root, timeout: 60_000, maxBuffer: 2 * 1024 * 1024 });
    assert.ifError(serverError);
    const state = await readJson(statePath);
    const record = Object.values(state.records).find((entry) => entry.candidateId === candidateId);
    assert.ok(record, 'the checkpoint contains the fictional queue candidate');
    return { state, record };
  }

  return {
    requests,
    run,
    readTracker: () => readJson(trackerPath),
    writeTracker: (rows) => writeJson(trackerPath, rows),
    restorePendingState: (state) => writeJson(statePath, state),
    restoreTrackerCli: () => rename(pausedTrackerCli, localTrackerCli),
  };
}

function assertStoppedBeforeUpload({ state, record }, requests) {
  assert.ok(requests.forms > 0, 'the CLI visited the fictional application form');
  assert.equal(record?.status, 'needs-input');
  assert.equal(record.attemptId, undefined);
  assert.deepEqual(requests.attachments, []);
  assert.deepEqual(requests.submissions, []);
  assert.deepEqual(state.receipts, []);
}

function assertSentAnswer(requests, expectedValue) {
  assert.equal(requests.submissions.length, 1);
  assert.match(requests.submissions[0], new RegExp(
    `name="${workAnswer}"\\r\\n\\r\\n${expectedValue}\\r\\n`,
  ));
}

function assertPendingReceipt({ state }, requests) {
  assert.equal(requests.submissions.length, 1);
  assert.equal(state.receipts.length, 1);
  assert.equal(state.receipts[0].reconciled, false);
}

test('C1 mapped job-alert choice cannot use a work-authorization answer', testOptions, async (t) => {
  const f = await fixture(t, {
    mode: 'mapped',
    question: 'Would you like to subscribe to job alerts?',
    options: [['Yes', 'yes'], ['No', 'no']],
  });
  assertStoppedBeforeUpload(await f.run(), f.requests);
});

test('C2 mapped authorization sends the displayed Yes even when No is first', testOptions, async (t) => {
  const f = await fixture(t, { mode: 'mapped', options: [['No', 'false'], ['Yes', 'true']] });
  const { record } = await f.run();
  assertSentAnswer(f.requests, 'true');
  assert.equal(record?.status, 'submitted');
});

test('C2 mapped authorization pauses when the approved displayed answer is unavailable', testOptions, async (t) => {
  const f = await fixture(t, { mode: 'mapped', options: [['No', 'false'], ['Unsure', 'unsure']] });
  assertStoppedBeforeUpload(await f.run(), f.requests);
});

test('C3 a mapped receipt containing the expected words can still explicitly reject the submission', testOptions, async (t) => {
  const f = await fixture(t, {
    mode: 'mapped',
    confirmation: 'Application received? No. Your application was not received. Please try again.',
  });
  const result = await f.run();
  assert.equal(f.requests.submissions.length, 1);
  assert.equal(result.record?.status, 'submission-unknown');
  assert.deepEqual(result.state.receipts, []);
  assert.deepEqual(await f.readTracker(), []);
  await f.run();
  assert.equal(f.requests.submissions.length, 1);
});

test('C3 mapped receipt accepts an affirmative confirmation followed by its reference', testOptions, async (t) => {
  const f = await fixture(t, { mode: 'mapped', confirmation: 'Application received. Confirmation Q42.' });
  const result = await f.run();
  assert.equal(f.requests.submissions.length, 1);
  assert.equal(result.record?.status, 'submitted');
  assert.equal(result.state.receipts.length, 1);
  assert.equal(result.state.receipts[0].reconciled, true);
});

function closedPosting(site, notes) {
  return {
    company,
    role: 'Legacy Forecasting Lead',
    stage: 'Rejected',
    applied: '',
    link: `${site}/jobs/legacy`,
    notes,
  };
}

for (const scope of ['Scope uncertain', 'Scope undecided']) {
  test(`C4 ${scope.toLowerCase()} on a confirmed-unsent tracker row pauses a different posting`, testOptions, async (t) => {
    const f = await fixture(t, {
      tracker: (site) => [closedPosting(site, `2025-01-01. Never applied. Role closed. ${scope}.`)],
    });
    const { record } = await f.run();
    assert.equal(record?.status, 'needs-input');
    assert.equal(record.attemptId, undefined);
    assert.deepEqual(f.requests, { forms: 0, attachments: [], submissions: [] });
  });
}

test('C4 confirmed-unsent posting-only history leaves a different role eligible', testOptions, async (t) => {
  const f = await fixture(t, {
    tracker: (site) => [closedPosting(site, '2025-01-01. Posting-only. Never applied. Role closed.')],
  });
  const { record } = await f.run();
  assert.equal(record?.status, 'submitted');
  assert.equal(f.requests.submissions.length, 1);
  assert.equal((await f.readTracker()).length, 2);
});

test('C5 durable receipt reconciles through a verified lead to the single reopened tracker row', testOptions, async (t) => {
  const oldNote = '2025-01-01. Posting-only, never applied. Role closed.';
  const f = await fixture(t, {
    interruptReconciliation: true,
    tracker: (site) => [{
      company,
      role,
      stage: 'Rejected',
      applied: '',
      link: `${site}/jobs/lead?utm_source=fixture`,
      notes: oldNote,
    }],
    decisions: (site) => `# Decisions\n- 2025-01-02 | ${company} | ${role} | ${site}/jobs/lead | Reopened by owner: posting-only.\n`,
  });
  const first = await f.run();
  assertPendingReceipt(first, f.requests);
  assert.equal((await f.readTracker())[0].notes, oldNote);
  const requestsAfterFirstRun = structuredClone(f.requests);
  await f.restoreTrackerCli();

  const resumed = await f.run();
  assert.equal(resumed.state.receipts.length, 1);
  assert.equal(resumed.state.receipts[0].id, first.state.receipts[0].id);
  assert.equal(resumed.state.receipts[0].reconciled, true);
  assert.deepEqual(f.requests, requestsAfterFirstRun);
  const rows = await f.readTracker();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].stage, 'Applied');
  assert.ok(rows[0].notes.includes(oldNote), 'the reopened row retains its historical note');
});

for (const mode of ['mapped', 'automatic']) {
  test(`C6 ${mode} choice with duplicate Yes and No transport values pauses before upload`, testOptions, async (t) => {
    const f = await fixture(t, { mode, choiceType: 'select', options: [['Yes', 'answer'], ['No', 'answer']] });
    assertStoppedBeforeUpload(await f.run(), f.requests);
  });

  test(`C6 ${mode} choice sends the unique transport value associated with displayed Yes`, testOptions, async (t) => {
    const f = await fixture(t, { mode, choiceType: 'select', options: [['No', 'yes'], ['Yes', 'no']] });
    const { record } = await f.run();
    assertSentAnswer(f.requests, 'no');
    assert.equal(record?.status, 'submitted');
  });
}

test('C7 a pending receipt reconciles only with matching prior application evidence', testOptions, async (t) => {
  const f = await fixture(t, { interruptReconciliation: true });
  const first = await f.run();
  assertPendingReceipt(first, f.requests);
  assert.deepEqual(await f.readTracker(), []);
  const requestsAfterFirstRun = structuredClone(f.requests);
  await f.restoreTrackerCli();

  const normalResume = await f.run();
  assert.equal(normalResume.state.receipts[0].reconciled, true);
  const canonicalRows = await f.readTracker();
  assert.equal(canonicalRows.length, 1);
  const [sameSend] = canonicalRows;
  assert.equal(sameSend.stage, 'Applied');
  assert.match(sameSend.applied, /^\d{4}-\d{2}-\d{2}$/);
  assert.ok(sameSend.cv, 'the tracker records which CV was sent');

  const conflictVariants = [
    { attribute: 'applied date', row: { ...sameSend, applied: '2024-06-03' } },
    { attribute: 'CV path', row: { ...sameSend, cv: 'fictional/previous-cv.pdf' } },
  ];
  for (const { attribute, row } of conflictVariants) {
    await t.test(`conflicting prior ${attribute} remains unresolved`, async () => {
      await f.writeTracker([row]);
      await f.restorePendingState(first.state);
      const resumed = await f.run();
      assert.equal(resumed.state.receipts.length, 1);
      const [receipt] = resumed.state.receipts;
      assert.equal(receipt.id, first.state.receipts[0].id);
      assert.equal(receipt.reconciled, false);
      assert.ok(receipt.reconciliationError, 'the receipt records the reconciliation conflict');
      assert.deepEqual(await f.readTracker(), [row]);
      assert.deepEqual(f.requests, requestsAfterFirstRun);
    });
  }

  await t.test('the exact prior send reconciles idempotently', async () => {
    await f.writeTracker(canonicalRows);
    await f.restorePendingState(first.state);
    const resumed = await f.run();
    assert.equal(resumed.state.receipts.length, 1);
    assert.equal(resumed.state.receipts[0].id, first.state.receipts[0].id);
    assert.equal(resumed.state.receipts[0].reconciled, true);
    assert.deepEqual(await f.readTracker(), canonicalRows);
    assert.deepEqual(f.requests, requestsAfterFirstRun);
  });
});
