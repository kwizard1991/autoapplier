import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';
import test from 'node:test';

const execute = promisify(execFile);
const applyCli = fileURLToPath(new URL('../scripts/apply.mjs', import.meta.url));
const trackerCli = fileURLToPath(new URL('../scripts/tracker.mjs', import.meta.url));
const company = 'Fictional Workshop';
const role = 'Principal AI Engineer';
const email = 'avery@example.test';
const birthDate = '1993-04-06';
const success = '<main id="receipt">Application received</main>';
const fixtureFacts = `career:
  - employer: Fictional Observatory
    title: Principal Engineer
    dates: 2018 - 2025
    location: Berlin
    facts:
      - Built dashboards for overnight inventory monitoring.
      - Maintained the Lantern Relay prototype # founder-only
      - Maintained the Cinder Vault prototype # founder-only; consent unresolved
skills_pool:
  monitoring:
    - Octal Beacon
  analysis:
    - SQL
education:
  - MSc Applied Mathematics, Fictional Metropolitan University
certifications: []
`;
const fixtureProfile = `identity:
  full_name: Avery Sample
  first_name: Avery
  last_name: Sample
  email: ${email}
  date_of_birth: '${birthDate}'
form_address:
  city: Berlin
  country: Germany
availability:
  notice_period: one month
standard_answers: {}
work_authorization:
  eu: true
`;

function html(body) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Fictional application</title></head><body>${body}</body></html>`;
}

function form({fields = '', button, script = ''} = {}) {
  return html(`<main><h1>Apply for this role</h1>
    <form action="/submit" method="post" enctype="multipart/form-data">
      <label for="email">Email address</label><input id="email" name="email" type="email" required>
      ${fields}
      <label for="cv">Resume</label><input id="cv" name="resume" type="file" accept=".pdf" required>
      ${button ?? '<button id="submit" type="submit">Submit application</button>'}
    </form>${script}</main>`);
}

function reply(response, code, body = '', headers = {}) {
  response.writeHead(code, {'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', ...headers});
  response.end(body);
}

async function employer(t, {page = form(), respond = response => reply(response, 200, html(success))} = {}) {
  const requests = [];
  const server = createServer(async (request, response) => {
    const path = new URL(request.url, 'http://127.0.0.1').pathname;
    const hit = {method: request.method, path, contentType: request.headers['content-type']};
    requests.push(hit);
    if (request.method === 'POST') {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      hit.body = Buffer.concat(chunks).toString('latin1');
      respond(response, hit);
    } else if (path === '/jobs/exact') {
      reply(response, 200, page);
    } else if (path === '/native-receipt' || path === '/unrelated-receipt') {
      reply(response, 200, html(success));
    } else {
      reply(response, 204);
    }
  });
  await new Promise((ok, fail) => {
    server.once('error', fail);
    server.listen(0, '127.0.0.1', ok);
  });
  t.after(() => new Promise(ok => {
    server.close(ok);
    server.closeAllConnections();
  }));
  const origin = `http://127.0.0.1:${server.address().port}`;
  return {origin, url: `${origin}/jobs/exact`, requests, posts: () => requests.filter(hit => hit.method === 'POST')};
}

async function workspace(t, site, {mapped = false, autoSubmit = true, fields = [], answers = {}, title = role, trackerRows = [], decision = ''} = {}) {
  const root = await mkdtemp(join(tmpdir(), 'autoapplier-round146-'));
  t.after(() => rm(root, {recursive: true, force: true, maxRetries: 3}));
  await Promise.all(['profile', 'state', 'scripts'].map(directory => mkdir(join(root, directory))));
  const time = new Date(Date.now() - 3_600_000).toISOString();
  const candidate = {
    id: 'fictional-workshop-role', company, title, location: 'Berlin', url: site.url,
    publishedAt: time, language: 'en', germanRequired: false,
    description: 'Build dashboards using Octal Beacon and SQL. Lead prototype investigations on Lantern Relay and Cinder Vault.',
    provenance: {careersUrl: `${site.origin}/careers`, sourceUrl: `${site.origin}/directory`, leadUrl: `${site.origin}/listing`, verifiedAt: time},
  };
  const config = {
    version: 1, autoSubmit, weeklyCap: 10, maxPerRun: 1,
    stateDir: 'state/application', trackerFile: 'tracker-MASTER.json',
    filters: {locations: ['Berlin'], languages: ['en'], maxAgeDays: 30},
    applications: Object.keys(answers).length ? {[candidate.id]: {answers}} : {},
    browser: mapped
      ? {adapter: 'playwright', headless: true, mappingFile: 'mapping.json', timeoutMs: 2500}
      : {adapter: 'automatic', headless: true, timeoutMs: 2500},
    model: {adapter: 'none'},
    preparation: {mode: 'automatic', factsFile: 'profile/facts.yaml', profileFile: 'profile/profile.yaml', voiceFile: 'profile/voice.md', archetype: 'auto', coverLetter: true},
    history: {decisionFiles: ['state/dead-leads.md']},
  };
  const mapping = {
    version: 1, allowedHosts: ['127.0.0.1'],
    fields: [{answer: 'email', selector: '#email'}, ...fields],
    uploads: [{document: 0, selector: '#cv'}], requiredAnswers: ['email', ...fields.map(field => field.answer)],
    submitSelector: '#submit', successSelector: '#receipt', successText: 'Application received',
  };
  const trackerPath = join(root, 'tracker-MASTER.json');
  const localTrackerCli = join(root, 'scripts', 'tracker.mjs');
  const ledgerPath = join(root, 'state', 'dead-leads.md');
  const files = {
    'application.json': JSON.stringify(config),
    'mapping.json': JSON.stringify(mapping),
    'queue.json': JSON.stringify({version: 1, generatedAt: time, candidates: [candidate], unresolved: [], diagnostics: []}),
    'tracker-MASTER.json': JSON.stringify(trackerRows),
    'profile/facts.yaml': fixtureFacts,
    'profile/profile.yaml': fixtureProfile,
    'profile/voice.md': 'Use plain, direct language. Avoid em dashes, semicolons and superlatives.\n',
    'state/dead-leads.md': `# Fictional decisions\n\n${decision}`,
  };
  await Promise.all([
    ...Object.entries(files).map(([name, value]) => writeFile(join(root, name), value)),
    copyFile(trackerCli, localTrackerCli),
  ]);
  return {
    root, candidate, localTrackerCli, ledgerPath,
    tracker: async () => JSON.parse(await readFile(trackerPath, 'utf8')),
    run: async () => {
      const {stdout} = await execute(process.execPath, [applyCli, 'run', '--root', root, '--config', 'application.json', '--queue', 'queue.json'], {timeout: 45_000});
      return JSON.parse(stdout);
    },
    checkpoint: async () => {
      const state = join(root, 'state', 'application');
      const files = await readdir(state, {withFileTypes: true});
      const snapshots = await Promise.all(files.filter(item => item.isFile() && item.name.endsWith('.json')).map(async item => JSON.parse(await readFile(join(state, item.name), 'utf8'))));
      const matches = snapshots.filter(value => value.version === 1 && value.records && Array.isArray(value.receipts));
      assert.equal(matches.length, 1, 'Expected one public application checkpoint');
      const [checkpoint] = matches;
      const record = Object.values(checkpoint.records).find(value => value.candidateId === candidate.id);
      assert.ok(record, 'Checkpoint must contain the supplied candidate');
      return {record, receipts: checkpoint.receipts};
    },
  };
}

function assertNativePost(site, destination = '/submit') {
  const posts = site.posts();
  assert.equal(posts.length, 1, 'One and only one native application POST');
  const [post] = posts;
  assert.equal(post.path, destination);
  assert.match(post.contentType, /^multipart\/form-data; boundary=/i);
  assert.match(post.body, /name="email"\r\n\r\navery@example\.test\r\n/);
  assert.match(post.body, /name="resume"; filename="[^"\r\n]+\.pdf"/i);
  return post;
}

async function assertPreflightStop(site, fixture) {
  const {record, receipts} = await fixture.checkpoint();
  assert.equal(record.status, 'needs-input', record.reason);
  assert.ok(record.reason, 'The applicant needs an actionable stop reason');
  assert.ok(!record.attemptId, 'The submit boundary must not be recorded');
  assert.deepEqual(receipts, []);
  assert.deepEqual(site.posts(), []);
  assert.ok(site.requests.some(hit => hit.path === '/jobs/exact'), 'Must reach the employer form');
  assert.ok(!site.requests.some(hit => hit.path === '/file-selected'), 'Must stop before selecting any file');
}

async function assertSubmitted(fixture, receiptPath) {
  const {record, receipts} = await fixture.checkpoint();
  assert.equal(record.status, 'submitted', record.reason);
  assert.ok(record.attemptId);
  assert.equal(receipts.length, 1);
  assert.equal(receipts[0].candidateId, fixture.candidate.id);
  assert.equal(new URL(receipts[0].evidence.url).pathname, receiptPath);
  assert.equal(receipts[0].reconciled, true);
  const rows = await fixture.tracker();
  assert.equal(rows.filter(row => row.stage === 'Applied' && row.company === company && row.role === fixture.candidate.title).length, 1);
}

test('[4, 5] an unrelated receipt document does not confirm a rejected or empty POST', async t => {
  for (const code of [403, 204]) {
    await t.test(`native ${code} POST followed by a separate GET receipt`, async t => {
      const delayedNavigation = `<script>document.querySelector('form').addEventListener('submit', () => {
        setTimeout(() => location.assign('/unrelated-receipt'), 75);
      });</script>`;
      const failurePage = html(`<p>Application request rejected</p><script>location.replace('/unrelated-receipt')</script>`);
      const site = await employer(t, {
        page: form({script: code === 204 ? delayedNavigation : ''}),
        respond: response => reply(response, code, code === 403 ? failurePage : ''),
      });
      const fixture = await workspace(t, site, {mapped: code === 204});
      await fixture.run();
      assertNativePost(site);
      const {record, receipts} = await fixture.checkpoint();
      assert.equal(record.status, 'submission-unknown', record.reason);
      assert.ok(record.attemptId);
      assert.deepEqual(receipts, []);
      assert.deepEqual(await fixture.tracker(), []);
      await fixture.run();
      assert.equal(site.posts().length, 1, 'Retry must preserve the uncertain attempt');
    });
  }
});

test('[4, 5] genuine 200 and 303 native response receipts confirm submissions', async t => {
  for (const code of [200, 303]) {
    await t.test(`native ${code} receipt`, async t => {
      const site = await employer(t, {
        respond: response => code === 200
          ? reply(response, 200, html(success))
          : reply(response, 303, '', {location: '/native-receipt'}),
      });
      const fixture = await workspace(t, site, {mapped: code === 303});
      await fixture.run();
      assertNativePost(site);
      if (code === 303) assert.ok(site.requests.some(hit => hit.method === 'GET' && hit.path === '/native-receipt'));
      await assertSubmitted(fixture, code === 200 ? '/submit' : '/native-receipt');
    });
  }
});

const observeFileSelection = `document.querySelector('#cv').addEventListener('change', () => fetch('/file-selected'));`;

test('[3, 4] checks the mapped submitter override even when another submit button is unchanged', async t => {
  for (const changed of [false, true]) {
    await t.test(changed ? 'transformed mapped action stops before upload' : 'unchanged mapped action is used', async t => {
      const changeAction = `document.querySelector('#email').addEventListener('input', () => {
        document.querySelector('#submit').setAttribute('formaction', '/unexpected');
      });`;
      const site = await employer(t, {page: form({
        button: '<button id="other" type="submit">Other action</button><button id="submit" type="submit" formaction="/selected">Submit application</button>',
        script: `<script>${observeFileSelection}${changed ? changeAction : ''}</script>`,
      })});
      const fixture = await workspace(t, site, {mapped: true});
      await fixture.run();
      if (changed) {
        await assertPreflightStop(site, fixture);
      } else {
        assertNativePost(site, '/selected');
        await assertSubmitted(fixture, '/selected');
      }
    });
  }
});

test('[3] accessible consent cannot use an unrelated affirmative work answer', async t => {
  const site = await employer(t, {page: form({
    fields: `<span id="declaration">I consent</span><span id="purpose">to receiving marketing emails</span>
      <input id="declaration-control" name="work_authorization" type="checkbox" aria-labelledby="declaration purpose" value="yes" required>`,
    script: `<script>${observeFileSelection}</script>`,
  })});
  const fixture = await workspace(t, site, {
    mapped: true, fields: [{answer: 'work_authorization', selector: '#declaration-control'}], answers: {work_authorization: true},
  });
  await fixture.run();
  await assertPreflightStop(site, fixture);
});

test('[3] native hidden DOB input cannot require disclosure by adding required', async t => {
  const site = await employer(t, {page: form({
    fields: `<input id="dob" name="date_of_birth" type="hidden" value="${birthDate}" required>`,
  })});
  const fixture = await workspace(t, site, {answers: {date_of_birth: birthDate}});
  await fixture.run();
  const {record, receipts} = await fixture.checkpoint();
  if (site.posts().length === 0) {
    await assertPreflightStop(site, fixture);
  } else {
    const post = assertNativePost(site);
    assert.doesNotMatch(post.body, /1993-04-06/);
    assert.equal(record.status, 'submitted', record.reason);
    assert.equal(receipts.length, 1);
  }
});

test('[3, 4] replacing a selected CV with same-name/type/size bytes stops before an attempt', async t => {
  const site = await employer(t, {page: form({script: `<script>
    document.querySelector('#cv').addEventListener('change', ({target}) => {
      const original = target.files[0];
      if (!original) return;
      const replacement = new Uint8Array(original.size).fill(90);
      const files = new DataTransfer();
      files.items.add(new File([replacement], original.name, {type: original.type, lastModified: original.lastModified}));
      target.files = files.files;
    });
  </script>`})});
  const fixture = await workspace(t, site);
  await fixture.run();
  await assertPreflightStop(site, fixture);
});

test('[3] mapped boolean selects use their visible Yes/No meaning with reversed option values', async t => {
  for (const answer of [true, false]) {
    await t.test(`approved answer ${answer}`, async t => {
      const site = await employer(t, {page: form({fields: `<label for="work">Authorized to work in Germany?</label>
        <select id="work" name="work_authorization" required>
          <option value="">Choose</option><option value="yes">No</option><option value="no">Yes</option>
        </select>`})});
      const fixture = await workspace(t, site, {
        mapped: true, fields: [{answer: 'work_authorization', selector: '#work'}], answers: {work_authorization: answer},
      });
      await fixture.run();
      const post = assertNativePost(site);
      const selectedValue = answer ? 'no' : 'yes';
      assert.ok(post.body.includes(`name="work_authorization"\r\n\r\n${selectedValue}\r\n`));
      await assertSubmitted(fixture, '/submit');
    });
  }
});

test('[2, 5] fictional inventory and voice sources preserve eligible skills and restrict founder claims', async t => {
  for (const founder of [true, false]) {
    await t.test(founder ? 'founder role' : 'non-founder role', async t => {
      const site = await employer(t);
      const fixture = await workspace(t, site, {autoSubmit: false, title: founder ? 'Founder in Residence' : role});
      await fixture.run();
      const {record, receipts} = await fixture.checkpoint();
      assert.equal(record.status, 'checked', record.reason);
      assert.equal(record.documents.length, 2);
      assert.ok(record.documents.every(document => document.endsWith('.pdf')));
      const manifestFile = resolve(fixture.root, record.manifest);
      const manifest = await readFile(manifestFile, 'utf8');
      assert.match(manifest, /automated/i);
      const state = join(fixture.root, 'state', 'application');
      const paths = await readdir(state, {recursive: true});
      const textPaths = paths.filter(path => path.endsWith('.txt'));
      assert.ok(textPaths.length >= 2, 'Prepare both plain-text application documents');
      const contents = (await Promise.all(textPaths.map(path => readFile(join(state, path), 'utf8')))).join('\n').replace(/\s+/g, ' ');
      assert.match(contents, /Octal Beacon/i);
      assert.match(contents, /Fictional Observatory/);
      assert.doesNotMatch(contents, /maintained (?:the )?Cinder Vault prototype/i);
      if (founder) assert.match(contents, /Lantern Relay prototype/i);
      else assert.doesNotMatch(contents, /maintained (?:the )?Lantern Relay prototype/i);
      assert.deepEqual(receipts, []);
      assert.deepEqual(site.requests, [], 'Prepare-only mode must never contact the employer');
    });
  }
});

function unsent(site, {title = role, link = site.url, note = 'Posting-only, never applied, role closed.', applied = ''} = {}) {
  return {company, role: title, link, location: 'Berlin', source: 'Fictional employer site', stage: 'Rejected', applied, notes: note};
}

function reopening(site) {
  return `- 2025-01-02 | ${company} | ${role} | ${site.url} | Reopened by owner, posting-only.\n`;
}

test('[1, 4] exact reopen reconciles the tracker posting despite tracking parameters and preserves its neighbor', async t => {
  const site = await employer(t);
  const current = unsent(site, {link: `${site.url}?utm_source=old-email&utm_medium=alert#listing`, note: '2025-01-01, posting-only, never applied, role closed. Keep the original customer note.'});
  const neighbor = unsent(site, {title: 'Applied AI Engineer', link: `${site.origin}/jobs/neighbor`, note: 'Posting-only, never applied, other role closed.'});
  const fixture = await workspace(t, site, {trackerRows: [current, neighbor], decision: reopening(site)});
  await fixture.run();
  assertNativePost(site);
  await assertSubmitted(fixture, '/submit');
  const rows = await fixture.tracker();
  assert.equal(rows.length, 2, 'Update the original posting in place');
  assert.deepEqual(rows.find(row => row.role === neighbor.role), neighbor);
  const reopened = rows.find(row => row.role === role);
  assert.ok(reopened.applied);
  assert.ok(reopened.notes.includes(current.notes));
});

test('[1, 4] an exact newer reopening overrides the dated posting-only never-sent decision', async t => {
  const site = await employer(t);
  const prior = unsent(site, {note: '2025-01-01, posting-only, never applied, role closed.'});
  const fixture = await workspace(t, site, {trackerRows: [prior], decision: reopening(site)});
  await fixture.run();
  assertNativePost(site);
  await assertSubmitted(fixture, '/submit');
  const rows = await fixture.tracker();
  assert.equal(rows.length, 1);
  assert.ok(rows[0].notes.includes(prior.notes));
});

test('[1, 4] persisted confirmation reconciles after a later exclusion without contacting the employer again', async t => {
  const site = await employer(t);
  const fixture = await workspace(t, site);
  await writeFile(fixture.localTrackerCli, 'console.error("Fictional tracker outage"); process.exitCode = 10;\n');
  await fixture.run();
  assertNativePost(site);
  const interrupted = await fixture.checkpoint();
  assert.equal(interrupted.receipts.length, 1, 'Confirmation must already be durable');
  assert.equal(interrupted.receipts[0].reconciled, false);
  assert.deepEqual(await fixture.tracker(), []);
  const before = site.requests.length;

  await Promise.all([
    copyFile(trackerCli, fixture.localTrackerCli),
    writeFile(fixture.ledgerPath, `# Fictional decisions\n\n- ${new Date().toISOString().slice(0, 10)} | ${company} | ${role} | ${site.url} | Declined by owner, posting-only.\n`),
  ]);
  await fixture.run();
  const complete = await fixture.checkpoint();
  assert.equal(complete.receipts[0].id, interrupted.receipts[0].id);
  await assertSubmitted(fixture, '/submit');
  assert.equal(site.requests.length, before, 'Reconciliation uses durable evidence without employer requests');
});
