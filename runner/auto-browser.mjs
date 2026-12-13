import { randomUUID, createHash } from 'node:crypto';
import { lstat, mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { basename, isAbsolute, relative, resolve, sep } from 'node:path';
import { localPath } from './config.mjs';
import { normalizeAnswerKey, validAnswer } from './answers.mjs';
import { approvedChoice, approvedCheckbox } from './choice-policy.mjs';
import { receiptExpression, receiptConflict, requireDeclarations } from './form-semantics.mjs';
export { approvedChoice } from './choice-policy.mjs';
export { supportedReceipt } from './form-semantics.mjs';

const fields = {
  first_name: ['given name', 'first name', 'forename'],
  last_name: ['family name', 'last name', 'surname'],
  full_name: ['name', 'full name', 'legal name', 'your name'],
  email: ['email', 'e mail', 'email address', 'e mail address'],
  phone: ['phone', 'telephone', 'phone number', 'mobile number', 'mobile phone', 'tel'],
  phone_local_digits: ['national phone number', 'tel national'],
  phone_country_code: ['phone country code', 'tel country code'],
  linkedin: ['linkedin', 'linkedin profile', 'linkedin url', 'linkedin profile url'],
  website: ['website', 'personal website', 'portfolio url'],
  street: ['street', 'street address', 'address line 1', 'address', 'address line1'],
  postal_code: ['postal code', 'zip', 'zip code', 'postcode'],
  city: ['city', 'town', 'address level2'],
  state_region: ['state', 'region', 'state region', 'province', 'address level1'],
  country: ['country', 'country name'],
  date_of_birth: ['date of birth', 'dob', 'birth date', 'bday'],
  notice_period: ['notice period', 'what is your notice period'],
  start: ['start date', 'available start date', 'availability', 'when can you start'],
  resume: ['cv', 'resume', 'résumé', 'resume cv', 'cv resume', 'upload resume', 'upload cv'],
  cover_letter: ['cover letter', 'upload cover letter'],
  work_authorization_germany: ['work authorization germany', 'are you authorized to work in germany'],
  work_authorization_eu: ['work authorization eu', 'are you authorized to work in the eu',
    'i am authorized to work in the european union', 'are you authorized to work in the european union'],
  eu_sponsorship_needed: ['eu sponsorship needed', 'do you require sponsorship to work in the eu'],
};
const fieldKeys = new Map(Object.entries(fields).flatMap(([key, aliases]) =>
  [key, ...aliases.map(normalizeAnswerKey)].map(alias => [alias, key])));
const textTypes = new Set(['text', 'email', 'tel', 'url', 'number', 'date', 'textarea']);
const submitNames = /^(submit(?: (?:your )?application)?|send application|apply(?: now)?)$/i;

export function answerKey(text, answers) {
  const key = normalizeAnswerKey(text);
  return fieldKeys.get(key) ?? (Object.hasOwn(answers, key) ? key : '');
}

export const transportField = name => /^(?:_?csrf(?:middlewaretoken|_token)?|authenticity_token|_token|utf8|job_?id|posting_?id|requisition_?id)$/i.test(name);

export function requireRecordedValue(name, value, answers, required = false) {
  if (!name || transportField(name)) return;
  const key = answerKey(name, answers);
  if (key === 'date_of_birth' && !required) throw new Error('Optional birth-date value may not be submitted');
  if (!key || !Object.hasOwn(answers, key) || String(answers[key]) !== value) {
    throw new Error('Substantive form value requires an exact recorded choice');
  }
}

// Capture successful native controls without executing a page's formdata handler.
// Compare the actual outbound multipart body so submit handlers cannot add claims.
export async function nativePayload(submit) {
  return submit.evaluate(async button => {
    const form = button.form;
    if (!form) throw new Error('Expected native application form');
    const entries = [];
    for (const control of [...form.elements]) {
      if (!control.name || control.matches(':disabled') || ['button', 'reset', 'fieldset', 'output'].includes(control.type) ||
          (control.type === 'submit' && control !== button) ||
          (['checkbox', 'radio'].includes(control.type) && !control.checked)) continue;
      if (control.type === 'file') {
        if (!control.files.length) throw new Error('Unselected file control requires input');
        for (const file of control.files) {
          const bytes = await file.arrayBuffer();
          const digest = [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map(x => x.toString(16).padStart(2, '0')).join('');
          entries.push([control.name, { name: file.name, size: file.size, type: file.type, digest }]);
        }
      } else if (control.tagName === 'SELECT') {
        for (const option of control.selectedOptions) if (!option.matches(':disabled')) entries.push([control.name, option.value]);
      } else entries.push([control.name, control.value.replace(/\r?\n/g, '\r\n')]);
    }
    return entries;
  });
}

export async function verifySelectedFile(control, file) {
  const expected = createHash('sha256').update(await readFile(file)).digest('hex');
  const selected = await control.evaluate(async element => {
    if (element.files?.length !== 1) return null;
    const file = element.files[0];
    const digest = [...new Uint8Array(await crypto.subtle.digest('SHA-256', await file.arrayBuffer()))]
      .map(value => value.toString(16).padStart(2, '0')).join('');
    return { name: file.name, digest };
  });
  if (!selected || selected.name !== basename(file) || selected.digest !== expected) {
    throw new Error('Selected attachment differs from the checked source document');
  }
}

export async function verifyPayload(request, expected) {
  const contentType = request.headers()['content-type'];
  if (!contentType?.toLowerCase().startsWith('multipart/form-data;')) throw new Error('Expected native multipart application request');
  const data = await new Response(request.postDataBuffer(), { headers: { 'content-type': contentType } }).formData();
  const entries = [];
  for (const [name, value] of data) entries.push([name, typeof value === 'string' ? value : {
    name: value.name, size: value.size, type: value.type,
    digest: createHash('sha256').update(Buffer.from(await value.arrayBuffer())).digest('hex'),
  }]);
  // Chromium omits uploaded file bytes from intercepted multipart postData.
  // Verify file identity here; selected-file readback and source digests bind bytes.
  for (const entry of entries) if (typeof entry[1] !== 'string' && entry[1].size === 0) {
    const matches = expected.filter(([name,value]) => name === entry[0] && typeof value !== 'string' && value.name === entry[1].name && value.type === entry[1].type);
    if (matches.length === 1) entry[1] = matches[0][1];
  }
  const sorted = items => JSON.stringify(items.map(item => JSON.stringify(item)).sort());
  if (sorted(entries) !== sorted(expected)) throw new Error('Outbound application values differ from the checked form');
}

export async function submissionBoundary(context, page, allows) {
  let violation, action, payload, approvedRequest, armed = false, dispatched = false;
  let latestNavigation, successfulRequest, responseLoader, committedLoader, loadedLoader;
  const reject = reason => { violation ??= reason; };
  await context.routeWebSocket('**/*', socket => {
    reject('WebSocket transport requires a supported application adapter');
    return socket.close();
  });
  await context.route('**/*', async route => {
    const request = route.request();
    if (!allows(request.url())) { reject('Unexpected browser host'); return route.abort(); }
    if (request.isNavigationRequest()) {
      let frame; try { frame = request.frame(); } catch { /* Popup before frame creation. */ }
      if (frame !== page.mainFrame()) { reject('Unexpected browser frame or popup'); return route.abort(); }
      latestNavigation = request;
      successfulRequest = undefined;
    }
    if (request.method() === 'POST' && request.url() === action) {
      if (!armed || dispatched) { reject('Application attempted to submit outside the single submit boundary'); return route.abort(); }
      if (!request.isNavigationRequest() || request.frame() !== page.mainFrame()) {
        reject('Application requires native main-frame submission'); return route.abort();
      }
      dispatched = true;
      try { await verifyPayload(request, payload); } catch (error) { reject(error.message); return route.abort(); }
      approvedRequest = request;
    } else if (!['GET', 'HEAD', 'OPTIONS'].includes(request.method())) {
      reject('Unexpected mutating request outside the single submit boundary'); return route.abort();
    }
    return route.continue();
  });
  page.on('request', request => {
    if (!approvedRequest || !request.isNavigationRequest() || request.frame() !== page.mainFrame()) return;
    let parent = request;
    while (parent && parent !== approvedRequest) parent = parent.redirectedFrom();
    if (parent === approvedRequest) latestNavigation = request;
  });
  const cdp = await context.newCDPSession(page);
  await cdp.send('Page.enable');
  await cdp.send('Network.enable');
  await cdp.send('Page.setLifecycleEventsEnabled', { enabled: true });
  const { frameTree } = await cdp.send('Page.getFrameTree');
  const mainFrameId = frameTree.frame.id;
  cdp.on('Network.responseReceived', event => {
    if (event.frameId === mainFrameId && event.type === 'Document' && approvedRequest &&
        latestNavigation && event.response.url === latestNavigation.url() &&
        event.response.status >= 200 && event.response.status < 300 &&
        ![204,205].includes(event.response.status)) responseLoader = event.loaderId;
  });
  cdp.on('Page.frameNavigated', ({ frame }) => {
    if (frame.id === mainFrameId) committedLoader = frame.loaderId;
  });
  cdp.on('Page.lifecycleEvent', event => {
    if (event.frameId === mainFrameId && event.name === 'DOMContentLoaded') loadedLoader = event.loaderId;
  });
  cdp.on('Fetch.requestPaused', async event => {
    const { requestId, request, responseStatusCode, responseHeaders } = event;
    const location = responseHeaders?.find(header => header.name.toLowerCase() === 'location')?.value;
    try {
      if (location && [301,302,303,307,308].includes(responseStatusCode)) {
        const next = new URL(location, request.url).href;
        if (!allows(next) || ([307,308].includes(responseStatusCode) && !['GET','HEAD'].includes(request.method))) {
          reject('Unexpected redirect or repeated application request');
          await cdp.send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' }); return;
        }
      }
      await cdp.send('Fetch.continueRequest', { requestId });
    } catch {
      reject('Could not verify the browser redirect');
      await cdp.send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' }).catch(() => {});
    }
  });
  await cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Response' }] });
  page.on('response', response => {
    let request = response.request();
    if (!request.isNavigationRequest() || request.frame() !== page.mainFrame()) return;
    while (request && request !== approvedRequest) request = request.redirectedFrom();
    if (approvedRequest && request === approvedRequest && response.status() >= 200 && response.status() < 300 &&
        ![204,205].includes(response.status())) successfulRequest = response.request();
  });
  return {
    check() { if (violation) throw new Error(violation); },
    arm(url, entries) { action = url; payload = entries; armed = true; },
    get document() {
      return this.received ? responseLoader : null;
    },
    get received() {
      return !!successfulRequest && successfulRequest === latestNavigation && !!responseLoader &&
        responseLoader === committedLoader && responseLoader === loadedLoader;
    },
  };
}

function planFields(controls, answers, documents) {
  const known = new Set();
  const operations = [];
  for (const [index, control] of controls.entries()) {
    const { type, label, name, autocomplete, required, disabled, visible, value, checked, choices } = control;
    if (type === 'hidden') {
      if (disabled || !name) continue;
      // Transport metadata carries no applicant declaration. Other successful
      // hidden controls need an exact recorded answer, including negative values.
      if (transportField(name)) continue;
      const key = answerKey(name, answers);
      if (key === 'date_of_birth') throw new Error('Hidden birth-date value may not be submitted');
      if (!key || !Object.hasOwn(answers, key) || String(answers[key]) !== value) {
        throw new Error('Hidden substantive form value requires a recorded choice');
      }
      operations.push({ index, type, value });
      continue;
    }
    if ((!visible || disabled) && !required && type !== 'file' && (disabled || (!value && !checked))) continue;
    if (!name || disabled || (!visible && type !== 'file')) throw new Error('Unsupported or inaccessible form field');

    const accessibleKey = answerKey(label, answers);
    const otherKeys = [answerKey(name, answers), answerKey(autocomplete, answers)].filter(Boolean);
    const key = label ? accessibleKey : otherKeys[0];
    if (!key || otherKeys.some(other => other !== key)) throw new Error('Unknown or conflicting form answer');
    if (key === 'date_of_birth' && !required) {
      if (value) throw new Error('Unexpected value in an optional birth-date field');
      continue;
    }

    if (type === 'radio') continue;
    if (known.has(key)) throw new Error('Form asks for the same answer multiple times');
    known.add(key);
    if (type === 'file') {
      const file = (key === 'resume' || key === 'cover_letter') && documents[key === 'resume' ? 0 : 1];
      if (!file) throw new Error('Requested upload does not match an approved application document');
      operations.push({ index, type, value: file });
      continue;
    }
    if (!Object.hasOwn(answers, key) || !validAnswer(answers[key])) {
      throw new Error(`Missing approved form answer for ${key}`);
    }
    const answer = answers[key];
    if (type === 'checkbox' && typeof answer === 'boolean') {
      operations.push({ index, type, value: approvedCheckbox(control, answer) });
    } else if (type === 'select-one') {
      operations.push({ index, type, value: approvedChoice(choices, answer).value });
    } else if (textTypes.has(type)) {
      operations.push({ index, type, value: String(answer) });
    } else {
      throw new Error('Unsupported form control or answer type');
    }
  }
  for (const name of new Set(controls.filter(control => control.type === 'radio').map(control => control.name))) {
    const group = controls.map((control, index) => ({ ...control, index }))
      .filter(control => control.type === 'radio' && control.name === name);
    const key = answerKey(group[0].label, answers) || answerKey(name, answers);
    if (!key || known.has(key) || group.some(control => answerKey(control.label, answers) !== key) ||
        !Object.hasOwn(answers, key) || !validAnswer(answers[key])) {
      throw new Error('Missing an unambiguous approved answer for a radio group');
    }
    known.add(key);
    const selected = approvedChoice(group.map(control => ({ ...control, label: control.choiceLabel })), answers[key]);
    operations.push(...group.map(({ index }) => ({ index, type: 'radio', value: index === selected.index })));
  }
  if (!operations.some(operation => operation.type === 'file' && operation.value === documents[0])) {
    throw new Error('No unambiguous CV upload in the application form');
  }
  return operations;
}

// Runs in the browser so that field metadata and handles come from the same DOM snapshot.
export function inspectForm(form, selectedSubmitter) {
  const enabled = element => !element.matches(':disabled');
  const visible = element => !!element.getClientRects().length &&
    getComputedStyle(element).visibility === 'visible' && !element.closest('[inert]');
  const clean = value => (value ?? '').replace(/\s+/g, ' ').trim();
  const label = element => clean(
    element.getAttribute('aria-labelledby')?.split(/\s+/)
      .map(id => document.getElementById(id)?.textContent).filter(Boolean).join(' ') ||
    element.getAttribute('aria-label') ||
    [...element.labels ?? []].map(label => {
      const copy = label.cloneNode(true);
      copy.querySelectorAll('input, textarea, select, button').forEach(control => control.remove());
      return copy.textContent;
    }).join(' '),
  );
  const formElements = Array.from(form.elements);
  // Image buttons are absent from HTMLFormControlsCollection.
  const images = Array.from(document.querySelectorAll('input[type="image"]')).filter(element => element.form === form);
  const buttons = [...formElements.filter(element => element.type === 'submit'), ...images]
    .filter(visible);
  const submit = selectedSubmitter?.form === form ? selectedSubmitter : buttons.length === 1 ? buttons[0] : null;
  const formAttributes = {
    url: location.href,
    action: submit?.hasAttribute('formaction') ? submit.formAction : form.action,
    name: submit && (label(submit) || clean(submit.textContent) || clean(submit.value)),
    submitName: submit?.name || '',
    submitValue: submit?.value || '',
    image: submit?.type === 'image',
    method: submit?.hasAttribute('formmethod') ? submit.formMethod : form.method,
    target: (submit?.hasAttribute('formtarget') ? submit.formTarget : form.target) ||
      document.querySelector('base[target]')?.target || '_self',
    encoding: submit?.hasAttribute('formenctype') ? submit.formEnctype : form.enctype,
    skipValidation: form.noValidate || submit?.formNoValidate,
    customControl: !!form.querySelector('[contenteditable]:not([contenteditable="false"]), [role="combobox"]:not(input, select), [role="textbox"]:not(input, textarea), [role="checkbox"]:not(input), [role="radio"]:not(input)'),
    declarations: [],
  };

  // Submission can make a declaration without a named control. Freeze these
  // statements, including hidden prose, alongside successful native controls.
  const statements = new Set();
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) {
    const node = walker.currentNode, parent = node.parentElement;
    if (!parent || parent.closest('script,style,noscript,template,option,button')) continue;
    const controlledLabel = parent.closest('label');
    if (controlledLabel?.control?.form === form) continue;
    const block = parent.closest('p,li,div,section,form') || parent;
    const copy = block.cloneNode(true);
    copy.querySelectorAll('script,style,noscript,template,input,select,textarea,button,label').forEach(element => element.remove());
    const text = clean(copy.textContent);
    if (/(?:by\s+(?:submitting|applying|clicking|sending)|(?:submit|apply|send).{0,50}(?:agree|consent|certify|attest|accept)|\bI\s+(?:agree|consent|certify|attest|confirm|declare|accept)\b)/i.test(text)) {
      statements.add(text);
    }
  }
  formAttributes.declarations = [...statements];

  const elements = formElements.filter(element =>
    !['submit', 'button', 'reset', 'fieldset', 'output'].includes(element.type) && element.tagName !== 'FIELDSET');
  const controls = elements.map(element => ({
    type: element.type,
    id: element.id,
    name: element.name,
    label: element.type === 'radio' ? clean(element.closest('fieldset')?.querySelector(':scope > legend')?.textContent) : label(element),
    choiceLabel: element.type === 'radio' ? label(element) : '',
    autocomplete: element.autocomplete?.split(/\s+/).at(-1) ?? '',
    required: element.type !== 'hidden' && (!!element.required || element.getAttribute('aria-required') === 'true'),
    disabled: !enabled(element),
    visible: visible(element),
    readonly: !!element.readOnly,
    checked: !!element.checked,
    value: element.value ?? '',
    files: Array.from(element.files ?? [], file => file.name),
    choices: Array.from(element.options ?? [], option => ({
      value: option.value, label: clean(option.label), disabled: !enabled(option),
    })),
    valid: !element.validity || element.validity.valid,
  }));
  return { formAttributes, controls, submit, elements };
}

async function snapshot(page) {
  const forms = page.locator('form');
  if (await forms.count() !== 1 || !await forms.isVisible()) {
    throw new Error('Expected a single application form with no hidden alternatives');
  }
  const handles = await forms.evaluateHandle(inspectForm);
  const formAttributes = await (await handles.getProperty('formAttributes')).jsonValue();
  const controls = await (await handles.getProperty('controls')).jsonValue();
  return { formAttributes, controls, handles };
}

export function fingerprint({ formAttributes, controls }) {
  return JSON.stringify([formAttributes, controls.map(({ checked, value, files, valid, ...metadata }) => ({
    ...metadata, ...(['radio', 'checkbox', 'hidden'].includes(metadata.type) ? { value } : {}),
  }))]);
}

function verify(snapshot, initial, operations) {
  if (fingerprint(snapshot) !== fingerprint(initial)) throw new Error('Application form changed during preparation');
  for (const { index, type, value } of operations) {
    const control = snapshot.controls[index];
    const exact = type === 'file' ? control.files.length === 1 && control.files[0] === basename(value)
      : type === 'radio' || type === 'checkbox' ? control.checked === value
      : control.value === value;
    if (!exact || !control.valid) throw new Error('A filled application value or attachment did not match');
  }
}

function knownReceipt({ pattern, visibleOnly }) {
  const expression = new RegExp(pattern, 'i');
  const nodes = document.querySelectorAll('h1,h2,h3,h4,h5,h6,p,span,div,main,[role="status"],[role="alert"]');
  for (const node of nodes) {
    if (visibleOnly && (!node.getClientRects().length || getComputedStyle(node).visibility !== 'visible')) continue;
    const text = (visibleOnly ? node.innerText : node.textContent)?.replace(/\s+/g, ' ').trim();
    if (text && expression.test(text)) return text;
  }
  return '';
}

async function confinedEvidenceDir(root, evidenceDir) {
  const destination = localPath(root, evidenceDir);
  const pathFromState = relative(localPath(root, 'state/application'), destination);
  if (isAbsolute(pathFromState) || pathFromState.startsWith('..')) {
    throw new Error('Screenshot path must be confined to application state');
  }
  let current = root;
  for (const part of relative(root, destination).split(sep)) {
    current = resolve(current, part);
    try {
      if ((await lstat(current)).isSymbolicLink()) throw new Error('Screenshot path may not use a symbolic link');
    } catch (error) {
      if (error.code === 'ENOENT') break;
      throw error;
    }
  }
  return destination;
}

export async function saveScreenshot(page, root, evidenceDir, label, timeout) {
  const destination = await confinedEvidenceDir(root, evidenceDir);
  await mkdir(destination, { recursive: true, mode: 0o700 });
  const file = localPath(root, relative(root, resolve(destination, `${label}-${randomUUID()}.png`)));
  await writeFile(file, await page.screenshot({ timeout, animations: 'disabled' }), { mode: 0o600, flag: 'wx' });
  return relative(root, file);
}

function allowedDestination(original, hosts, rawUrl) {
  try {
    const url = new URL(rawUrl);
    return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password &&
      (original.protocol !== 'https:' || url.protocol === 'https:') && hosts.has(url.hostname);
  } catch {
    return false;
  }
}

export async function submitAutomaticApplication({
  root, candidate, application, browser: config, beforeSubmit, onFilled, evidenceDir,
}) {
  const original = new URL(candidate.url);
  const hosts = new Set([original.hostname, ...(config.allowedHosts ?? [])]);
  if (Number.isFinite(Date.parse(candidate.provenance?.verifiedAt))) {
    const careers = new URL(candidate.provenance.careersUrl);
    if (['http:', 'https:'].includes(careers.protocol) && !careers.username && !careers.password) hosts.add(careers.hostname);
  }
  const allows = url => allowedDestination(original, hosts, url);
  if (!allows(original.href)) throw new Error('Application host is not allowed');

  const documents = application.documents.map(file => localPath(root, file));
  for (const file of documents) {
    if (!(await stat(file)).isFile()) throw new Error('Application document is not a file');
  }
  await mkdir(await confinedEvidenceDir(root, evidenceDir), { recursive: true, mode: 0o700 });

  const timeout = config.timeoutMs ?? 5000;
  const { chromium } = await import('playwright');
  const browser = await chromium.launch({ headless: config.headless, timeout });
  try {
    const context = await browser.newContext({ acceptDownloads: false, serviceWorkers: 'block' });
    const page = await context.newPage();
    page.setDefaultTimeout(timeout);
    page.setDefaultNavigationTimeout(timeout);

    const boundary = await submissionBoundary(context, page, allows);
    let action;

    const guard = async () => {
      boundary.check();
      if (!allows(page.url()) || page.frames().length !== 1 || context.pages().length !== 1) {
        throw new Error('Unexpected application navigation or frame');
      }
      if (await page.locator('iframe, frame, input[type="password"], [data-sitekey], [id*="captcha" i], [class*="captcha" i]').count() ||
          /verify (?:that )?you are human|security challenge|(?:sign|log) in to apply|create an account to apply/i.test(await page.locator('body').innerText())) {
        throw new Error('Authentication, embedded forms or challenges require input');
      }
    };
    const navigate = async url => {
      const result = await page.goto(url, { waitUntil: 'domcontentloaded' });
      if (!result?.ok()) throw new Error('Application page did not return a usable response');
      await guard();
    };
    await navigate(original.href);
    if (await page.locator('form:visible').count() === 0) {
      const link = page.getByRole('link', { name: /^(?:apply|apply now|apply for this (?:job|position)|apply for this role)$/i });
      if (await link.count() !== 1) throw new Error('No unambiguous application form or Apply link');
      const href = await link.evaluate(element => element.href);
      if (!allows(href)) throw new Error('Apply link points to an unexpected host');
      await navigate(href);
    }
    const checkReceipt = async visibleOnly => {
      if (visibleOnly && await page.evaluate(receiptConflict, receiptExpression)) return '';
      return page.evaluate(knownReceipt, { pattern: receiptExpression, visibleOnly });
    };
    if (await checkReceipt(false)) throw new Error('Success evidence was already present before submission');

    const initial = await snapshot(page);
    const attrs = initial.formAttributes;
    requireDeclarations(attrs.declarations, application.answers);
    if (!attrs.name || !submitNames.test(attrs.name) || attrs.image || attrs.method !== 'post' ||
        attrs.target !== '_self' || attrs.encoding !== 'multipart/form-data' || attrs.skipValidation || attrs.customControl) {
      throw new Error('Unsupported or ambiguous application submit control');
    }
    if (!allows(attrs.action)) throw new Error('Form action host is not allowed');
    requireRecordedValue(attrs.submitName, attrs.submitValue, application.answers);
    const actionUrl = new URL(attrs.action);
    actionUrl.hash = '';
    action = actionUrl.href;
    const operations = planFields(initial.controls, application.answers, documents);
    const elements = await initial.handles.getProperty('elements');
    const controls = (await elements.getProperties());
    const inputs = operations.filter(operation => !['file', 'hidden'].includes(operation.type));
    const files = operations.filter(operation => operation.type === 'file');
    for (const { index, type, value } of inputs) {
      const element = controls.get(String(index)).asElement();
      if (initial.controls[index].readonly && initial.controls[index].value === value) continue;
      if (type === 'radio') {
        if (value) await element.check({ timeout });
      } else if (type === 'checkbox') {
        await element.setChecked(value, { timeout });
      } else if (type === 'select-one') {
        await element.selectOption(value, { timeout });
      } else {
        await element.fill(value, { timeout });
      }
    }
    // Text input can reveal more questions. Check before each file transfer.
    const entered = operations.filter(operation => operation.type !== 'file');
    for (const operation of files) {
      await guard();
      const current = await snapshot(page);
      verify(current, initial, entered);
      const group = await current.handles.getProperty('elements');
      const element = (await group.getProperty(String(operation.index))).asElement();
      await element.setInputFiles(operation.value, { timeout });
      entered.push(operation);
    }

    const filledScreenshot = await saveScreenshot(page, root, evidenceDir, 'filled', timeout);
    await onFilled({ screenshot: filledScreenshot });
    await guard();
    const ready = await snapshot(page);
    verify(ready, initial, operations);
    if (await checkReceipt(false)) throw new Error('Success evidence was already present before submission');
    const submit = (await ready.handles.getProperty('submit')).asElement();
    await submit.click({ trial: true, timeout });
    await guard();
    verify(await snapshot(page), initial, operations);

    const payload = await nativePayload(submit);
    for (const operation of files) {
      await verifySelectedFile(controls.get(String(operation.index)).asElement(), operation.value);
    }
    await guard();
    verify(await snapshot(page), initial, operations);
    await beforeSubmit();
    boundary.arm(action, payload);
    await submit.click({ timeout });
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      await guard();
      const document = boundary.document;
      const evidence = document && await checkReceipt(true);
      if (evidence) {
        if (boundary.document !== document) throw new Error('Receipt document changed during verification');
        const receiptScreenshot = await saveScreenshot(page, root, evidenceDir, 'receipt', timeout);
        await guard();
        if (boundary.document !== document) throw new Error('Receipt document changed during verification');
        return { url: page.url(), evidence, filledScreenshot, receiptScreenshot };
      }
      await new Promise(resolvePoll => setTimeout(resolvePoll, 75));
    }
    throw new Error('Fresh application success evidence was not found');
  } finally {
    await browser.close();
  }
}
