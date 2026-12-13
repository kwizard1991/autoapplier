import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

async function localFiles(t) {
  const root = await mkdtemp(join(tmpdir(), 'form-answers-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
  await mkdir(join(root, 'profile'));
  await Promise.all([
    writeFile(join(root, 'resume.pdf'), 'Fictional PDF fixture'),
    writeFile(join(root, 'profile', 'profile.yaml'), `
identity:
  email: fixture@example.test
  first_name: Noor
  last_name: Example
  street: A private street
form_address:
  street: Fixture street
  postal: '02100'
availability:
  start: One month
standard_answers:
  non_compete: 'No'
  clearance: Unconfirmed
  references: 'Available on request — do not list names without asking the owner'
  travel: 'Ask the owner'
salary:
  target: 123000
`),
  ]);
  return root;
}

test('approved scalars use the form address and keep exact profile values and overrides', async t => {
  const { loadAnswers } = await import('../answers.mjs');
  const root = await localFiles(t);
  const answers = await loadAnswers(root, { profileFile: 'profile/profile.yaml' }, { email: 'override@example.test' });
  assert.equal(answers.email, 'override@example.test');
  assert.equal(answers.first_name, 'Noor');
  assert.equal(answers.street, 'Fixture street');
  assert.equal(answers.postal_code, '02100');
  assert.equal(answers.start, 'One month');
  assert.equal(answers.non_compete, 'No');
  assert.equal(answers.clearance, undefined);
  assert.equal(answers.references, undefined);
  assert.equal(answers.travel, undefined);
  assert.equal(answers.salary, undefined);
  assert.equal(answers.target, undefined);
  await assert.rejects(loadAnswers(root, { profileFile: 'profile/profile.yaml' }, { clearance: 'Not recorded' }), /approved/i);
});

const form = (fields = '', script = '', action = '/submit') => `<!doctype html>
  <h1>Fictional employer application</h1>
  <form method="post" enctype="multipart/form-data" action="${action}">
    <label>First name <input name="first_name" required autocomplete="given-name"></label>
    ${fields}
    <label>Resume / CV <input type="file" name="resume" required></label>
    <button>Submit application</button>
  </form>
  <script>
    document.querySelector('[name="resume"]').addEventListener('change', () => fetch('/upload-observed'));
    ${script}
  </script>`;

async function fixture(t, markup, { receipt = '<h1>Application received</h1>', redirect } = {}) {
  const root = await localFiles(t);
  const received = [];
  const server = createServer(async (req, res) => {
    const body = [];
    for await (const chunk of req) body.push(chunk);
    received.push({ path: req.url, body: Buffer.concat(body).toString() });
    if (req.url === '/submit' && redirect) return res.writeHead(307, { location: redirect }).end();
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(req.url === '/job' ? markup : req.url === '/submit' ? receipt : '');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    const closed = new Promise(resolve => server.close(resolve));
    server.closeAllConnections();
    await closed;
  });
  const { submitAutomaticApplication } = await import('../auto-browser.mjs');
  const origin = `http://127.0.0.1:${server.address().port}`;
  const application = { answers: { first_name: 'Noor' }, documents: ['resume.pdf'] };
  const events = [];
  const submit = (options = {}) => submitAutomaticApplication({
    root, candidate: { url: `${origin}/job` }, application,
    browser: { headless: true, timeoutMs: 2000 }, evidenceDir: 'state/application/evidence',
    beforeSubmit: async () => events.push('boundary'),
    onFilled: async () => events.push('filled'),
    ...options,
  });
  return { root, received, events, submit, origin, application };
}

test('an optional substantive question stops before the first upload or boundary', async t => {
  const run = await fixture(t, form('<label>What salary do you expect? <input name="expected_salary"></label>'));
  await assert.rejects(run.submit(), /answer|field/i);
  assert.deepEqual(run.received.map(request => request.path), ['/job']);
  assert.deepEqual(run.events, []);
});

test('an answer-triggered required question stops before the first upload', async t => {
  const run = await fixture(t, form('', `document.querySelector('[name="first_name"]').addEventListener('input', () => {
    document.querySelector('form').insertAdjacentHTML('beforeend', '<label>Clearance number <input required name="clearance"></label>');
  });`));
  await assert.rejects(run.submit(), /changed|required|answer|field/i);
  assert.deepEqual(run.received.map(request => request.path), ['/job']);
  assert.deepEqual(run.events, []);
});

test('an unapproved submit action stops before fields and files are sent', async t => {
  const run = await fixture(t, form('', '', 'https://other.invalid/apply'));
  await assert.rejects(run.submit(), /host|destination|action/i);
  assert.deepEqual(run.received.map(request => request.path), ['/job']);
  assert.deepEqual(run.events, []);
});

test('a second hidden form makes the application page ambiguous', async t => {
  const run = await fixture(t, form() + '<form hidden></form>');
  await assert.rejects(run.submit(), /one|multiple|form/i);
  assert.deepEqual(run.received.map(request => request.path), ['/job']);
  assert.deepEqual(run.events, []);
});

test('screenshot storage cannot follow a junction out of application state', async t => {
  const run = await fixture(t, form());
  await mkdir(join(run.root, 'state', 'application'), { recursive: true });
  await symlink(join(run.root, 'profile'), join(run.root, 'state', 'application', 'evidence'), 'junction');
  await assert.rejects(run.submit(), /confined|path/i);
  assert.deepEqual(run.received, []);
});

test('a same-host redirect cannot replay the submitted multipart POST', async t => {
  const run = await fixture(t, form(), { redirect: '/again' });
  await assert.rejects(run.submit());
  assert.deepEqual(run.events, ['filled', 'boundary']);
  assert.equal(run.received.filter(request => request.path === '/submit').length, 1);
  assert.ok(run.received.every(request => request.path !== '/again'));
});

test('exact answers and the attachment are submitted once with fresh receipt screenshots', async t => {
  const run = await fixture(t, form('<label>Email <input type="email" name="email" required></label>'));
  run.application.answers.email = 'fixture@example.test';
  const receipt = await run.submit();
  assert.deepEqual(run.events, ['filled', 'boundary']);
  const submitted = run.received.filter(request => request.path === '/submit');
  assert.equal(submitted.length, 1);
  assert.match(submitted[0].body, /name="first_name"\r\n\r\nNoor\r\n/);
  assert.match(submitted[0].body, /name="email"\r\n\r\nfixture@example\.test\r\n/);
  assert.match(submitted[0].body, /filename="resume\.pdf"/);
  assert.match(receipt.evidence, /Application received/i);
  for (const file of [receipt.filledScreenshot, receipt.receiptScreenshot]) {
    assert.equal((await readFile(join(run.root, file))).subarray(1, 4).toString(), 'PNG');
  }
});

test('success already in the form cannot authorize a click', async t => {
  const run = await fixture(t, form('<h2>Application received</h2>'));
  await assert.rejects(run.submit(), /evidence|receipt|success/i);
  assert.ok(run.received.every(request => request.path !== '/submit'));
  assert.deepEqual(run.events, []);
});

test('a form validation failure mentioning an unsuccessful submission is uncertain after one click', async t => {
  const run = await fixture(t, form(), { receipt: '<p>Your application was not successfully submitted.</p>' });
  await assert.rejects(run.submit(), /evidence|receipt|success/i);
  assert.deepEqual(run.events, ['filled', 'boundary']);
  assert.equal(run.received.filter(request => request.path === '/submit').length, 1);
});
