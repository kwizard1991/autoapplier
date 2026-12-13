import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const applyCli = fileURLToPath(new URL('../scripts/apply.mjs', import.meta.url));
const trackerCli = fileURLToPath(new URL('../scripts/tracker.mjs', import.meta.url));
const email = 'ren.fictional@example.test';
const role = 'Principal AI Engineer';
const description = 'Build document retrieval pipelines and measure search quality for a municipal archive.';
const receiptHtml = '<main id="receipt" role="status">Application received. Confirmation R138-101.</main>';
const aliasesPath = 'profile/company-aliases.json';
const storedAliasesPath = 'state/.application-identities.json';
const positiveFacts = [
  'Built document retrieval pipelines for a municipal archive.',
  'Measured search quality against a set of annotated archive records.',
];

function posting(origin, slug, company = 'Fictional Blue Alder', title = role) {
  const timestamp = new Date(Date.now() - 3_600_000).toISOString();
  return {
    id: `fictional-${slug}`,
    company,
    title,
    location: 'Berlin',
    url: `${origin}/jobs/${slug}`,
    publishedAt: timestamp,
    language: 'en',
    germanRequired: false,
    description,
    provenance: {
      careersUrl: `${origin}/careers`,
      sourceUrl: `${origin}/feed`,
      leadUrl: `${origin}/lead/${slug}`,
      verifiedAt: timestamp,
    },
  };
}

function trackerRow(candidate, options = {}) {
  return {
    company: candidate.company,
    role: candidate.title,
    link: candidate.url,
    location: 'Berlin',
    source: 'Fictional local fixture',
    stage: 'Shortlist',
    applied: '',
    notes: 'Fictional shortlisted posting.',
    ...options,
  };
}

function runNode(script, args, cwd) {
  return new Promise((resolve) => {
    execFile(process.execPath, [script, ...args], { cwd, timeout: 45_000, maxBuffer: 2_000_000 },
      (error, stdout, stderr) => resolve({ error, stdout, stderr }));
  });
}

async function employer(t, form) {
  const hits = [];
  const posts = [];
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    hits.push({ method: req.method, path: url.pathname });
    if (req.method === 'POST') {
      const body = [];
      for await (const chunk of req) body.push(chunk);
      posts.push({ path: url.pathname, body: Buffer.concat(body).toString('latin1') });
      res.setHeader('content-type', 'text/html; charset=utf-8');
      res.end(`<!doctype html><title>Application received</title>${receiptHtml}`);
      return;
    }
    if (url.pathname.startsWith('/jobs/')) {
      res.setHeader('content-type', 'text/html; charset=utf-8');
      res.end(form);
      return;
    }
    res.writeHead(204).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
    server.closeAllConnections();
  }));
  return { origin: `http://127.0.0.1:${server.address().port}`, hits, posts };
}

function applicationForm({ extra = '', script = '', submit = '' } = {}) {
  return `<!doctype html><html lang="en"><title>Apply for Principal AI Engineer</title>
    <h1>Apply for Principal AI Engineer</h1>
    <form method="post" action="/submit" enctype="multipart/form-data">
      <label for="email">Email</label>
      <input id="email" name="email" type="email" autocomplete="email" required>
      ${extra}
      <label for="cv">Resume</label>
      <input id="cv" name="resume" type="file" accept="application/pdf" required>
      <button id="submit" type="submit" ${submit}>Submit application</button>
    </form>
    ${script}
    <script>
      document.querySelector('#cv').addEventListener('change', () => {
        if (!document.querySelector('#cv').files.length) return;
        const signal = new XMLHttpRequest();
        signal.open('GET', '/file-chosen', false);
        signal.send();
      });
    </script>
  </html>`;
}

async function workspace(t, { tracker = [], autoSubmit = true, mapped = false,
  supplied = false, trackerAvailable = true, weeklyCap = 10, restrictedFact = '',
  restrictedCertification = '', aliases = false, applications = {} } = {}) {
  const base = tmpdir();
  const root = await mkdtemp(join(base, 'fictional-application-round138-'));
  assert.match(relative(base, root), /^fictional-application-round138-[\w-]+$/);
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const save = async (path, value) => {
    const target = join(root, path);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, typeof value === 'string' || Buffer.isBuffer(value)
      ? value : JSON.stringify(value, null, 2));
  };
  const readJson = async (path) => JSON.parse(await readFile(join(root, path), 'utf8'));
  const installTracker = async () => {
    await mkdir(join(root, 'scripts'), { recursive: true });
    await copyFile(trackerCli, join(root, 'scripts', 'tracker.mjs'));
  };
  if (trackerAvailable) await installTracker();

  const config = {
    version: 1,
    autoSubmit,
    weeklyCap,
    maxPerRun: Math.min(4, weeklyCap),
    stateDir: 'state/application',
    trackerFile: 'tracker-MASTER.json',
    filters: { locations: ['Berlin'], languages: ['en'], maxAgeDays: 30 },
    applications,
    browser: mapped || supplied
      ? { adapter: 'playwright', headless: true, mappingFile: 'mapping.json', timeoutMs: 2000 }
      : { adapter: 'automatic', headless: true, timeoutMs: 3000 },
    model: { adapter: 'none' },
  };
  if (!supplied) {
    config.preparation = {
      mode: 'automatic', factsFile: 'profile/facts.yaml', profileFile: 'profile/profile.yaml',
      voiceFile: 'profile/voice.md', archetype: 'auto', coverLetter: true,
    };
    config.history = { decisionFiles: ['state/dead-leads.md'] };
    if (aliases) config.history.aliasesFile = aliasesPath;
    await save('state/dead-leads.md', '# Fictional posting decisions\n');
    await save('profile/voice.md', 'Use plain, direct language. Avoid em dashes, semicolons and superlatives.\n');
    await save('profile/profile.yaml', `identity:
  full_name: Ren Fictional
  first_name: Ren
  last_name: Fictional
  email: ${email}
form_address:
  city: Berlin
availability:
  notice_period: one month
standard_answers: {}
work_authorization: {}
`);
    const additionalFact = restrictedFact ? `      - ${restrictedFact} # Draft only. Never mention this fact.\n` : '';
    const certifications = restrictedCertification
      ? `certifications:\n  - ${restrictedCertification}\n# Never claim ${restrictedCertification}.`
      : 'certifications: []';
    await save('profile/facts.yaml', `career:
  - employer: Fictional Lantern Workshop
    title: AI Engineer
    dates: 2018 - 2024
    location: Berlin
    facts:
      - ${positiveFacts[0]}
      - ${positiveFacts[1]}
${additionalFact}skills_pool:
  engineering:
    - document retrieval
    - search quality
education:
  - MSc Information Science, Fictional Institute
${certifications}
`);
  }
  if (mapped || supplied) {
    await save('mapping.json', {
      version: 1,
      allowedHosts: ['127.0.0.1'],
      fields: [{ answer: 'email', selector: '#email' }],
      uploads: [{ document: 0, selector: '#cv' }],
      requiredAnswers: ['email'],
      submitSelector: '#submit',
      successSelector: '#receipt',
      successText: 'Application received',
    });
  }
  await save('tracker-MASTER.json', tracker);
  await save('application.json', config);

  const invoke = async (command, extra = []) => {
    const result = await runNode(applyCli, [command, '--root', root, '--config', 'application.json', ...extra], root);
    if (result.error) return result;
    assert.ok(result.stdout.trim(), `No JSON from ${command}. stderr: ${result.stderr}`);
    return { ...result, value: JSON.parse(result.stdout) };
  };
  return {
    root,
    config,
    save,
    readJson,
    installTracker,
    async run(candidates) {
      await save('queue.json', {
        version: 1, generatedAt: new Date().toISOString(), candidates, unresolved: [], diagnostics: [],
      });
      return invoke('run', ['--queue', 'queue.json']);
    },
    async tracker() { return readJson('tracker-MASTER.json'); },
  };
}

function output(result) {
  assert.ifError(result.error && new Error(`${result.error.message}\n${result.stdout}\n${result.stderr}`));
  assert.ok(result.value && typeof result.value.records === 'object', result.stdout);
  return result.value;
}

function record(state, candidate) {
  const entry = Object.values(state.records).find((row) => row.candidateId === candidate.id);
  assert.ok(entry, `No checkpoint for ${candidate.id}: ${JSON.stringify(state)}`);
  return entry;
}

function stopBeforeAttempt(state, candidate, statuses = ['needs-input']) {
  const entry = record(state, candidate);
  assert.ok(statuses.includes(entry.status), JSON.stringify(entry));
  assert.equal(Boolean(entry.attemptId), false, JSON.stringify(entry));
  assert.equal(state.receipts.length, 0, JSON.stringify(state.receipts));
}

function assertNoBrowserWrite(site) {
  assert.deepEqual(site.hits.filter((hit) => hit.method === 'POST'), []);
  assert.deepEqual(site.posts, []);
}

function confirmSubmitted(state, candidate, reconciled = true) {
  assert.equal(record(state, candidate).status, 'submitted', JSON.stringify(state));
  assert.equal(state.receipts.length, 1, JSON.stringify(state.receipts));
  assert.equal(state.receipts[0].candidateId, candidate.id);
  assert.equal(state.receipts[0].url, candidate.url);
  assert.equal(state.receipts[0].reconciled, reconciled, JSON.stringify(state.receipts[0]));
}

function assertOneSubmission(site) {
  assert.deepEqual(site.posts.map((post) => post.path), ['/submit']);
  assert.match(site.posts[0].body, /name="email"\r\n\r\nren\.fictional@example\.test\r\n/);
  assert.match(site.posts[0].body, /name="resume"; filename="[^"\r\n]+\.pdf"/);
  assert.match(site.posts[0].body, /%PDF-/);
}

function localPdf() {
  const content = 'BT /F1 14 Tf 50 700 Td (Ren Fictional - reviewed resume) Tj ET\n';
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Count 1 /Kids [3 0 R] >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Length ${content.length} >>\nstream\n${content}endstream`,
  ];
  let pdf = '%PDF-1.4\n';
  const offsets = [];
  for (const [index, object] of objects.entries()) {
    offsets.push(pdf.length);
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
  }
  const xref = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) pdf += `${String(offset).padStart(10, '0')} 00000 n \n`;
  return `${pdf}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
}

test('[1] an exact tracker URL wins over a same-title shortlist row with another URL', async (t) => {
  const site = await employer(t, applicationForm());
  const candidate = posting(site.origin, 'exact');
  const adjacent = trackerRow(posting(site.origin, 'also-shortlisted'));
  const same = trackerRow(candidate, { notes: 'Exact requested posting.' });
  const fixture = await workspace(t, { tracker: [adjacent, same] });

  confirmSubmitted(output(await fixture.run([candidate])), candidate);
  assertOneSubmission(site);
  const rows = await fixture.tracker();
  assert.equal(rows.length, 2, JSON.stringify(rows));
  assert.deepEqual(rows.find((row) => row.link === adjacent.link), adjacent);
  assert.equal(rows.find((row) => row.link === candidate.url)?.stage, 'Applied', JSON.stringify(rows));
});

test('[1,4] an empty queue recovers a saved receipt without overwriting the adjacent tracker URL', async (t) => {
  const site = await employer(t, applicationForm());
  const candidate = posting(site.origin, 'receipt-target');
  const adjacent = trackerRow(posting(site.origin, 'existing-same-title'), {
    stage: 'Rejected', notes: 'Application was never sent. Not a real rejection.',
  });
  const fixture = await workspace(t, { tracker: [adjacent], trackerAvailable: false });

  confirmSubmitted(output(await fixture.run([candidate])), candidate, false);
  assertOneSubmission(site);
  assert.deepEqual(await fixture.tracker(), [adjacent]);
  await fixture.installTracker();
  confirmSubmitted(output(await fixture.run([])), candidate);
  const rows = await fixture.tracker();
  assert.deepEqual(rows.find((row) => row.link === adjacent.link), adjacent);
  assert.equal(rows.find((row) => row.link === candidate.url)?.stage, 'Applied', JSON.stringify(rows));
  assert.equal(rows.length, 2, JSON.stringify(rows));
  assertOneSubmission(site);
});

test('[1] a never-sent Rejected row with no URL pauses its exact role only', async (t) => {
  const site = await employer(t, applicationForm());
  const candidate = posting(site.origin, 'uncertain-old-role');
  const differentRole = posting(site.origin, 'different-role', candidate.company, 'AI Retrieval Engineer');
  const rejected = trackerRow(candidate, {
    link: '', stage: 'Rejected', notes: 'Application was never sent. Not a real rejection.',
  });
  const fixture = await workspace(t, { tracker: [rejected], autoSubmit: false });

  const state = output(await fixture.run([candidate, differentRole]));
  stopBeforeAttempt(state, candidate);
  assert.equal(record(state, differentRole).status, 'checked', JSON.stringify(state));
  assert.deepEqual(await fixture.tracker(), [rejected]);
  assert.deepEqual(site.hits, [], 'Dry-run preparation contacted a form');
});

test('[1] a conflicting custom parent cannot replace an established brand relationship', async (t) => {
  const site = await employer(t, applicationForm());
  const brand = 'Fictional Quartz Brand';
  const first = posting(site.origin, 'alias-alpha', brand);
  const second = posting(site.origin, 'alias-beta', brand, 'AI Retrieval Engineer');
  const fixture = await workspace(t, { autoSubmit: false, aliases: true });
  const aliases = (canonical) => ({ version: 1, groups: [{ canonical, aliases: [brand] }] });

  await fixture.save(aliasesPath, aliases('Fictional Parent Alpha'));
  const original = output(await fixture.run([first]));
  assert.equal(record(original, first).status, 'checked');
  const persisted = await fixture.readJson(storedAliasesPath);
  await fixture.save(aliasesPath, aliases('Fictional Parent Beta'));

  const conflict = await fixture.run([second]);
  if (conflict.error) {
    assert.equal(typeof conflict.error.code, 'number', conflict.error.message);
    assert.match(conflict.stderr, /alias|parent|identit|relationship|conflict/i);
  } else {
    stopBeforeAttempt(output(conflict), second);
  }
  assert.deepEqual(await fixture.readJson(storedAliasesPath), persisted);
  assert.deepEqual(site.hits, []);
});

test('[2] a fact comment and a top-level never-claim rule exclude restricted document claims', async (t) => {
  const site = await employer(t, applicationForm());
  const candidate = posting(site.origin, 'restrictions');
  const restrictedFact = 'Maintained the Fictional Sealed Archive search cluster.';
  const certification = 'Fictional Archive Security Certification';
  const fixture = await workspace(t, {
    autoSubmit: false, restrictedFact, restrictedCertification: certification,
  });
  candidate.description += ' This role values search cluster maintenance and archive security expertise.';

  const state = output(await fixture.run([candidate]));
  const entry = record(state, candidate);
  if (entry.status === 'needs-input' || entry.status === 'rejected') {
    stopBeforeAttempt(state, candidate, ['needs-input', 'rejected']);
    assert.match(entry.reason, /fact|restrict|claim|certif|draft/i);
  } else {
    assert.equal(entry.status, 'checked', JSON.stringify(entry));
    assert.ok(entry.manifest && entry.documents.length >= 2, JSON.stringify(entry));
    const { extractText } = await import('unpdf');
    const documents = await Promise.all(entry.documents.map(async (path) => {
      const bytes = await readFile(join(fixture.root, path));
      const { text } = await extractText(new Uint8Array(bytes), { mergePages: true });
      return text.replace(/\s+/g, ' ');
    }));
    assert.match(documents.join('\n'), /document retrieval/i, 'Fictional permitted experience missing');
    for (const document of documents) {
      assert.doesNotMatch(document, /fictional sealed archive/i);
      assert.doesNotMatch(document, /fictional archive security certification/i);
    }
  }
  assert.deepEqual(site.hits, [], 'Dry-run preparation contacted a form');
});

test('[3] generated documents with a mapping block a same-host draft POST before the attempt', async (t) => {
  const site = await employer(t, applicationForm({
    script: `<script>
      document.querySelector('#email').addEventListener('input', () => {
        fetch('/draft', { method: 'POST', body: document.querySelector('#email').value });
      });
    </script>`,
  }));
  const candidate = posting(site.origin, 'mapped-draft');
  const fixture = await workspace(t, { mapped: true });

  const state = output(await fixture.run([candidate]));
  stopBeforeAttempt(state, candidate);
  assert.ok(site.hits.some((hit) => hit.path === '/jobs/mapped-draft'));
  assertNoBrowserWrite(site);
  assert.deepEqual(await fixture.tracker(), []);
});

for (const [slug, control] of [
  ['optional-personal', `<label for="personal">Describe a personal reference the employer may contact</label>
    <textarea id="personal" name="personal_reference"></textarea>`],
  ['default-marketing', `<label><input type="checkbox" name="marketing_consent" checked>
    Send me marketing messages and partner offers</label>`],
]) {
  test(`[3] the mapped generated flow stops before file selection for ${slug}`, async (t) => {
    const site = await employer(t, applicationForm({ extra: control }));
    const candidate = posting(site.origin, slug);
    const fixture = await workspace(t, { mapped: true });

    stopBeforeAttempt(output(await fixture.run([candidate])), candidate);
    assert.ok(site.hits.some((hit) => hit.path === `/jobs/${slug}`));
    assert.equal(site.hits.some((hit) => hit.path === '/file-chosen'), false, JSON.stringify(site.hits));
    assertNoBrowserWrite(site);
  });
}

test('[4] an email-revealed mapped receipt and an inert click cannot confirm submission', async (t) => {
  const site = await employer(t, applicationForm({
    submit: 'onclick="event.preventDefault()"',
    script: `<div id="stale" hidden>${receiptHtml}</div><script>
      document.querySelector('#email').addEventListener('input', () => {
        document.querySelector('#stale').hidden = false;
      });
    </script>`,
  }));
  const candidate = posting(site.origin, 'fake-mapped-receipt');
  const fixture = await workspace(t, { mapped: true });

  const state = output(await fixture.run([candidate]));
  const entry = record(state, candidate);
  assert.ok(['needs-input', 'submission-unknown'].includes(entry.status), JSON.stringify(entry));
  assert.deepEqual(state.receipts, []);
  assertNoBrowserWrite(site);
  assert.deepEqual(await fixture.tracker(), []);
});

test('[4] generated documents and a reviewed mapping can produce one genuine receipt', async (t) => {
  const site = await employer(t, applicationForm());
  const candidate = posting(site.origin, 'real-mapped-receipt');
  const fixture = await workspace(t, { mapped: true });

  confirmSubmitted(output(await fixture.run([candidate])), candidate);
  assertOneSubmission(site);
  assert.ok(site.hits.some((hit) => hit.path === '/file-chosen'), 'Fixture did not observe file selection');
  confirmSubmitted(output(await fixture.run([candidate])), candidate);
  assertOneSubmission(site);
});

test('[3,4] a native submitter carrying privacy consent requires the exact recorded value', async (t) => {
  for (const choice of [undefined, 'declined', 'accepted']) {
    await t.test(`privacy policy ${choice ?? 'absent'}`, async (subtest) => {
      const site = await employer(subtest, applicationForm({ submit: 'name="privacy_consent" value="accepted"' }));
      const candidate = posting(site.origin, `privacy-${choice ?? 'absent'}`);
      const applications = choice === undefined ? {} : { [candidate.id]: { answers: { privacy_consent: choice } } };
      const fixture = await workspace(subtest, { applications });

      const state = output(await fixture.run([candidate]));
      if (choice === 'accepted') {
        confirmSubmitted(state, candidate);
        assertOneSubmission(site);
        assert.match(site.posts[0].body, /name="privacy_consent"\r\n\r\naccepted\r\n/);
      } else {
        stopBeforeAttempt(state, candidate);
        assertNoBrowserWrite(site);
        assert.equal(site.hits.some((hit) => hit.path === '/file-chosen'), false);
      }
    });
  }
});

test('[3,4] an outbound native multipart POST cannot add an unapproved scalar field', async (t) => {
  for (const mapped of [false, true]) {
    await t.test(mapped ? 'explicit mapping' : 'inferred form', async (subtest) => {
      const site = await employer(subtest, applicationForm({
        script: `<script>
          document.querySelector('form').addEventListener('formdata', (event) => {
            event.formData.append('privacy_consent', 'accepted');
          });
        </script>`,
      }));
      const candidate = posting(site.origin, 'added-consent');
      const fixture = await workspace(subtest, { mapped });

      const state = output(await fixture.run([candidate]));
      const entry = record(state, candidate);
      assert.ok(['needs-input', 'submission-unknown'].includes(entry.status), JSON.stringify(entry));
      assert.ok(site.hits.some((hit) => hit.path === '/jobs/added-consent'));
      assert.deepEqual(state.receipts, []);
      assertNoBrowserWrite(site);
      assert.deepEqual(await fixture.tracker(), []);
    });
  }
});

test('[5] an unrelated confirmed-unsent Rejected row leaves weekly cap one available', async (t) => {
  const site = await employer(t, applicationForm());
  const candidate = posting(site.origin, 'weekly-available');
  const unrelated = trackerRow(posting(site.origin, 'weekly-unsent', 'Fictional Silver Cedar'), {
    stage: 'Rejected', notes: 'Application was never sent. Not a real rejection.',
  });
  const fixture = await workspace(t, { tracker: [unrelated], weeklyCap: 1 });

  confirmSubmitted(output(await fixture.run([candidate])), candidate);
  assertOneSubmission(site);
  assert.deepEqual((await fixture.tracker()).find((row) => row.link === unrelated.link), unrelated);
});

test('[5] an unrelated real rejection with an unknown application date consumes weekly cap one', async (t) => {
  const site = await employer(t, applicationForm());
  const candidate = posting(site.origin, 'weekly-full');
  const unrelated = trackerRow(posting(site.origin, 'weekly-real', 'Fictional Red Spruce'), {
    stage: 'Rejected', notes: 'Application was submitted. Employer emailed a rejection after applying.',
  });
  const fixture = await workspace(t, { tracker: [unrelated], weeklyCap: 1 });

  const state = output(await fixture.run([candidate]));
  stopBeforeAttempt(state, candidate, ['needs-input', 'rejected']);
  assert.match(record(state, candidate).reason, /weekly|cap|limit/i);
  assertNoBrowserWrite(site);
  assert.deepEqual(await fixture.tracker(), [unrelated]);
});

test('[5] explicitly supplied reviewed documents keep working through the existing mapping', async (t) => {
  const site = await employer(t, applicationForm());
  const candidate = posting(site.origin, 'supplied-reviewed');
  const fixture = await workspace(t, {
    supplied: true,
    applications: { [candidate.id]: { answers: { email }, documents: ['reviewed.pdf'], reviewed: true } },
  });
  await fixture.save('reviewed.pdf', localPdf());

  confirmSubmitted(output(await fixture.run([candidate])), candidate);
  assertOneSubmission(site);
  assert.match(site.posts[0].body, /Ren Fictional - reviewed resume/);
});
