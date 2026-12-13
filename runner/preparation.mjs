import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { extractText, getDocumentProxy } from 'unpdf';
import { isMap, isScalar, isSeq, parseDocument, visit } from 'yaml';
import { parseFragment } from 'parse5';
import { localPath } from './config.mjs';
import { rankFactIds } from './models.mjs';

const lintScript = fileURLToPath(new URL('../scripts/ai-lint.mjs', import.meta.url));
const hash = value => createHash('sha256').update(value).digest('hex');
const oneLine = value => value.replace(/\s+/gu, ' ').trim();
const founderOnly = /\bfounder[- ]only\b|\bonly\b[^\n]{0,80}\bfounder[- ](?:track|base)\b|\bfounder[- ](?:track|base)\b[^\n]{0,40}\bonly\b/i;
const instructionPatterns = [
  /\b(?:unconfirmed|unsupported|superseded|unclaimable|unverified|unsubstantiated|unknown)\b/i,
  /\bnot (?:built|implemented|confirmed|recorded|selected|ticked|provided|asked|available|documented|verified|yet)\b/i,
  /^(?:no|never|not|did not|note|gap|negative|resolved|correction|confirmed|rule|draft)\b/i,
  /\b(?:writing|screening) agents?\b/i,
  /\b(?:do not|never|only) (?:claim|mention|say|state|use|list|name|include|infer|write|print|invent)\b/i,
  /\b(?:ask (?:before|owner)|lead with (?:it|this)|safe to (?:list|write|mention)|was added|\w+'s correction)\b/i,
  /\((?:added|from cover-letter|owner\b)/i,
];
const hasInstructions = text => instructionPatterns.some(pattern => pattern.test(text));
const factVoice = /[;—]|\b(?:delve|leverag(?:e|ed|es|ing)|seamless(?:ly)?|robust|cutting[- ]edge|passionate|journey|empower\w*|elevate\w*|unlock\w*|proven track record|perfect fit|aligns with|resonates)\b/i;
const comments = node => [node?.commentBefore, node?.comment].filter(Boolean).join('\n');

function requiredText(value, label) {
  if (typeof value !== 'string' || !oneLine(value) || /[\u0000-\u0008\u000B\u000C\u000E-\u001F]/u.test(value)) {
    throw new Error(`${label} is required and must be text`);
  }
  return oneLine(value);
}

function parseMap(source, label) {
  const document = parseDocument(source);
  if (document.errors.length || document.warnings.length || !isMap(document.contents)) {
    throw new Error(`Invalid ${label} YAML mapping`);
  }
  return document.contents;
}

function scalar(node, label) {
  return requiredText(isScalar(node) ? node.value : undefined, label);
}

function careerField(role, key, ref) {
  const field = role.get(key, true);
  scalar(field, `${ref}.${key}`);
  return field.value;
}

export function catalogue(source, archetype) {
  const document = parseDocument(source);
  const facts = parseMap(source, 'facts');
  const founder = archetype === 'founder';
  const eligibility = (_ref, generic) => generic;
  const normalizeClaim = text => oneLine(text).replace(/[.!]+$/u, '').toLowerCase();
  const candidates = new Set();
  visit(document, (key, node) => { if (key !== 'key' && isScalar(node) && typeof node.value === 'string') candidates.add(normalizeClaim(node.value)); });
  const denied = new Set();
  const firstKey = facts.items[0]?.key;
  const globalNotes = [comments(document), comments(facts), firstKey?.commentBefore].filter(Boolean).join('\n');
  const directive = /\b(?:do not|never) (?:claim|mention|say|state|use|list|name|include|write|print)\s*:?\s+(.+)/i;
  for (const line of globalNotes.split('\n').map(line => line.trim()).filter(Boolean)) {
    const target = line.match(directive)?.[1]?.trim();
    if (!target) throw new Error('Unresolved document-wide fact restriction');
    const quoted = target.match(/^["“']([^"”']+)["”'](?:[.!]?\s|$)/u);
    const literal = quoted && normalizeClaim(quoted[1]);
    const matches = [...candidates].filter(claim => literal ? claim === literal :
      normalizeClaim(target) === claim || normalizeClaim(target).startsWith(claim + '. ') || normalizeClaim(target).startsWith(claim + '; '));
    if (matches.length !== 1) throw new Error('Unresolved document-wide fact restriction target');
    denied.add(matches[0]);
  }
  const combine = (...states) => states.includes('exclude') || states.includes('unknown') ? 'exclude'
    : states.includes('founder-only') ? 'founder-only' : 'allow';
  const annotation = (note, context = '') => {
    if (!note?.trim()) return 'allow';
    // Denial wins even when a comment also grants founder-only usage.
    if (directive.test(note) || /\b(?:not supported|negative|draft only|exclude)\b/i.test(note)) return 'exclude';
    if (/^(?:founder[- ]only(?: fact for founder-base CVs)?|use only on founder-track\s*\/\s*founder-base CVs)[.!]?$/i.test(note.trim())) return 'founder-only';
    return 'unknown';
  };
  const nodeNote = (node, context) => annotation(comments(node), context);
  const accepted = state => state === 'allow' || (state === 'founder-only' && founder);
  const claimState = node => !isScalar(node) || typeof node.value !== 'string' || hasInstructions(node.value) || founderOnly.test(node.value) || denied.has(normalizeClaim(node.value)) ? 'exclude' : 'allow';
  const pairFor = (map, name) => map.items.find(pair => pair.key?.value === name);
  const keyNote = pair => {
    if (!pair) return 'allow';
    if (pair.key === firstKey) return annotation(pair.key.comment);
    return nodeNote(pair.key);
  };
  // YAML puts a comment between a collection key and its first item on the
  // collection node. Inline key comments restrict the collection; a preceding
  // item comment belongs to that first item. Preserve that distinction.
  const sequenceNotes = pair => {
    const node = pair?.value;
    const gap = source.slice(pair?.key?.range?.[1] ?? 0, node?.range?.[0] ?? 0);
    const inline = /^\s*:[ \t]*#/u.test(gap);
    return { group: combine(keyNote(pair), annotation(node?.comment), inline ? annotation(node?.commentBefore) : 'allow'),
      first: inline ? 'allow' : annotation(node?.commentBefore, 'role') };
  };
  const factList = (pair, prefix, inherited = 'allow') => {
    if (!pair?.value) return [];
    const node = pair.value;
    if (!isSeq(node)) throw new Error(`${prefix} must be a YAML sequence of approved text facts`);
    const scope = sequenceNotes(pair);
    return node.items.flatMap((item, index) => {
      const state = eligibility(`${prefix}[${index}]`, combine(inherited, scope.group, index === 0 ? scope.first : 'allow', nodeNote(item), claimState(item)));
      if (!accepted(state)) return [];
      const claim = scalar(item, `${prefix}[${index}]`);
      if (factVoice.test(claim) || claim.length > 360) return [];
      return [{ ref: `${prefix}[${index}]`, claim, restricted: state === 'founder-only' }];
    });
  };
  const career = facts.get('career', true);
  if (!isSeq(career) || !career.items.length) throw new Error('Facts career must be a nonempty YAML sequence');
  const careerScope = sequenceNotes(pairFor(facts, 'career'));
  const roles = career.items.flatMap((role, index) => {
    const ref = `career[${index}]`;
    if (!isMap(role)) throw new Error(`${ref} must be a career mapping`);
    const metadata = ['employer', 'title', 'dates'].map(key => pairFor(role, key));
    const scope = role.has('scope') ? scalar(role.get('scope', true), `${ref}.scope`) : '';
    const scopePair = pairFor(role, 'scope');
    const state = eligibility(ref, combine(careerScope.group, index === 0 ? careerScope.first : 'allow', nodeNote(role, 'role'),
      ...metadata.flatMap(pair => [keyNote(pair), nodeNote(pair?.value, 'role'), claimState(pair?.value)]),
      scope ? /^founder[- ]only$/i.test(scope) ? 'founder-only' : 'unknown' : 'allow',
      keyNote(scopePair), nodeNote(scopePair?.value),
      role.items.some(pair=>!['employer','title','dates','location','facts','scope'].includes(pair.key?.value)) ? 'unknown' : 'allow'));
    if (!accepted(state)) return [];
    const employer = careerField(role, 'employer', ref);
    const title = careerField(role, 'title', ref);
    const dates = careerField(role, 'dates', ref);
    const location = role.has('location') ? careerField(role, 'location', ref) : '';
    const roleFacts = role.get('facts', true);
    if (!isSeq(roleFacts)) throw new Error(`${ref}.facts must be a YAML sequence of approved text facts`);
    const locationPair = pairFor(role, 'location');
    const permittedLocation = locationPair && accepted(eligibility(ref+'.location',combine(state,keyNote(locationPair),nodeNote(locationPair.value),claimState(locationPair.value))));
    const admitted = factList(pairFor(role, 'facts'), `${ref}.facts`, state);
    if (!admitted.length) return [];
    return [{ ref, employer, title, dates, location: permittedLocation ? location : '', restricted: state === 'founder-only', facts: admitted }];
  });
  if (!roles.some(role => role.facts.length)) throw new Error('Facts contain no permitted career evidence for this role');
  const groups = facts.get('skills_pool', true);
  if (groups != null && !isMap(groups)) throw new Error('Facts skills_pool must be a YAML mapping');
  const groupPair = pairFor(facts, 'skills_pool');
  const groupState = combine(keyNote(groupPair), nodeNote(groups));
  const skills = (groups?.items ?? []).flatMap(pair =>
    factList(pair, `skills_pool.${scalar(pair.key, 'Skill category')}`, groupState));
  return {
    roles, skills,
    policy: { id: 'inherited-eligibility-v1', provenance: 'automated', sourceHash: hash(source) },
    education: factList(pairFor(facts, 'education'), 'education'),
    certifications: factList(pairFor(facts, 'certifications'), 'certifications'),
  };
}

function identity(source) {
  const profile = parseMap(source, 'profile');
  const person = profile.get('identity', true);
  if (!isMap(person)) throw new Error('Profile identity must be a YAML mapping');
  const name = scalar(person.get('full_name', true), 'Profile full_name');
  const email = scalar(person.get('email', true), 'Profile email');
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new Error('Profile email is invalid');
  const optional = key => person.has(key) ? scalar(person.get(key, true), `Profile ${key}`) : '';
  const location = [optional('city'), optional('country')].filter(Boolean).join(', ');
  const contact = [location, email, optional('phone_display'), optional('linkedin'), optional('website')].filter(Boolean);
  return { name, contact };
}

function chooseArchetype(setting, title) {
  if (['founder', 'founder_track'].includes(setting)) return 'founder';
  if (['corporate', 'leadership'].includes(setting)) return 'corporate';
  if (['startup_ai_engineer', 'ic'].includes(setting)) return 'startup_ai_engineer';
  if (setting !== undefined && setting !== 'auto') throw new Error('Unknown document archetype');
  if (/\b(?:founder|entrepreneur)[- ]in[- ]residence\b|^(?:EIR|FiR)$|^(?:technical )?(?:co[- ]?)?founder(?=\s*(?:$|[(&/,]|and\b))/i.test(title)) {
    return 'founder';
  }
  return /\b(?:head of|director|manager|lead)\b/i.test(title) ? 'corporate' : 'startup_ai_engineer';
}

const stopWords = new Set('about after and are build built can create designed from for have into job make more our role should team than that the their them these this those use what when where who will with work would you your'.split(' '));
const tokens = value => (value.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])
  .filter(word => (word.length >= 3 || ['ai', 'ml', 'ab', 'bi', 'ci', 'cd'].includes(word)) && !stopWords.has(word));

async function chooseEvidence(catalog, job, archetype, model) {
  const title = new Set(tokens(job.title));
  const details = new Set(tokens(job.description));
  const base = new Set(tokens({
    corporate: 'leadership team mentoring strategy roadmap delivery enterprise hiring',
    startup_ai_engineer: 'built engineering product deployment implementation systems evaluation',
    founder: 'founding ownership product strategy deployment team hiring',
  }[archetype]));
  const overlap = (left, right) => [...left].filter(word => right.has(word)).length;
  const relevance = text => {
    const terms = new Set(tokens(text));
    return 3 * overlap(terms, title) + 2 * overlap(terms, details);
  };
  const score = text => relevance(text) + 0.1 * overlap(new Set(tokens(text)), base);
  const ranking = new Map();
  const adapter = model?.adapter ?? 'none';
  if (adapter === 'http') {
    const safeFacts = catalog.roles.filter(role => !role.restricted)
      .flatMap(role => role.facts.filter(fact => !fact.restricted));
    if (!safeFacts.length) throw new Error('No permitted facts available for model ranking');
    const ids = await rankFactIds({
      facts: Object.fromEntries(safeFacts.map(({ ref, claim }) => [ref, claim])),
      job: `${job.title}\n${job.description.slice(0, 24_000)}`,
    }, model);
    ids.forEach((id, i) => ranking.set(id, i));
  } else if (adapter !== 'none') {
    throw new Error('Automatic preparation requires a deterministic or configured HTTP ranking adapter');
  }
  const rank = fact => ranking.get(fact.ref) ?? Number.MAX_SAFE_INTEGER;
  const ranked = facts => [...facts].sort((a, b) => rank(a) - rank(b) || score(b.claim) - score(a.claim));
  return { ranked, relevance, mode: adapter === 'http' ? 'model' : 'deterministic' };
}

function postingDetail(description, relevance) {
  const sentences = Array.from(new Intl.Segmenter('en', { granularity: 'sentence' }).segment(description),
    ({ segment }) => oneLine(segment));
  const detail = sentences.filter(line => line && !hasInstructions(line) && !factVoice.test(line))
    .sort((a, b) => relevance(b) - relevance(a))[0];
  if (!detail) throw new Error('Job description has no usable detail for the cover letter');
  if (detail.length <= 190) return detail;
  return detail.slice(0, 187).replace(/\s+\S*$/, '') + '…';
}

function readableDescription(raw) {
  const walk = node => {
    if (['script', 'style', 'template'].includes(node.tagName)) return '';
    if (node.nodeName === '#text') return node.value;
    return (node.childNodes ?? []).map(walk).join(' ') + ' ';
  };
  return requiredText(walk(parseFragment(raw)), 'Readable job description');
}

// Only these bounded prose instructions have an implemented, testable meaning.
// A broader guide must be resolved by the owner rather than silently ignored.
function supportedVoice(raw) {
  const guide = requiredText(raw, 'Voice guide');
  const sentences = guide.split(/(?<=[.!])\s+/u);
  if (sentences.some(sentence => !/^(?:Use (?:plain,? )?direct language\.|Avoid em dashes, semicolons and superlatives\.)$/i.test(sentence))) {
    throw new Error('Unsupported voice-policy instructions; use a supported bounded guide or supplied reviewed documents');
  }
  return { id: 'plain-direct-v1', avoidPunctuation: /Avoid em dashes/i.test(guide),
    limits: 'Fixed direct templates and bounded punctuation checks; subjective voice is not certified.' };
}

function checkVoice(text, policy, kind) {
  if (policy.avoidPunctuation && /[;—]|\b(?:best ever|world[- ]class|unparalleled|unmatched)\b/i.test(text)) {
    throw new Error('Generated letter violates the configured voice policy');
  }

}

const block = (text, tag = 'p', className = '') => ({ text, tag, className });
const section = text => block(text, 'h2');
const bulletList = facts => ({ items: facts.map(fact => block(fact.claim, 'li')), tag: 'ul' });

function composeCV(person, catalog, evidence) {
  const allEvidence = catalog.roles.flatMap(role => role.facts);
  const summary = evidence.ranked(allEvidence)[0];
  const blocks = [block(person.name, 'h1'), block(person.contact.join(' | '), 'p', 'contact'),
    section('Professional Summary'), block(summary.claim)];
  const selected = [summary.ref];
  const skills = evidence.ranked(catalog.skills).filter(fact => evidence.relevance(fact.claim)).slice(0, 10);
  if (skills.length) {
    blocks.push(section('Core Skills'), block([...new Set(skills.map(fact => fact.claim))].join(' • ')));
    selected.push(...skills.map(fact => fact.ref));
  }
  blocks.push(section('Professional Experience'));
  for (const role of catalog.roles) {
    const facts = evidence.ranked(role.facts).slice(0, 3);
    const relevant = facts.filter(fact => evidence.relevance(fact.claim));
    const bullets = relevant.length ? relevant : facts.slice(0, 1);
    const items = [block(role.title, 'h3'), block([role.employer, role.location, role.dates].filter(Boolean).join(' | '), 'p', 'meta')];
    if (bullets.length) items.push(bulletList(bullets));
    blocks.push({ items, tag: 'section', className: 'role' });
    selected.push(role.ref, ...bullets.map(fact => fact.ref));
  }
  for (const [heading, facts] of [['Education', catalog.education], ['Certifications', catalog.certifications]]) {
    if (!facts.length) continue;
    blocks.push(section(heading), ...facts.map(fact => block(fact.claim)));
    selected.push(...facts.map(fact => fact.ref));
  }
  return { blocks, selected: [...new Set(selected)] };
}

function period(text) {
  return /[.?!]$/.test(text) ? text : text + '.';
}

function letterEvidence(fact, employer) {
  if (/^(?:Built|Led|Created|Implemented|Shipped|Designed|Integrated|Trained|Used|Worked|Maintained|Delivered|Authored|Developed|Reviewed|Tested|Evaluated|Improved|Managed|Measured|Reduced|Ran|Launched|Documented|Audited|Presented|Scraped|Deployed|Owned|Predicted|Selected)\b/.test(fact)) {
    return period(`At ${employer}, I ${fact[0].toLowerCase()}${fact.slice(1)}`);
  }
  return period(`My work at ${employer} included ${fact}`);
}

function composeLetter(person, catalog, evidence, job) {
  const choices = catalog.roles.flatMap(role => role.facts.map(fact => ({ ...fact, employer: role.employer })));
  const ranked = evidence.ranked(choices);
  const relevant = ranked.filter(fact => evidence.relevance(fact.claim));
  const facts = (relevant.length ? relevant : ranked).slice(0, 3);
  const detail = postingDetail(job.description, evidence.relevance);
  const blocks = [block(person.name, 'h1'), block(person.contact.join(' | '), 'p', 'contact'),
    block(`${job.title} | ${job.company}`, 'h2'), block('Hello,'),
    ...facts.map(fact => block(letterEvidence(fact.claim, fact.employer))),
    block(`This line in the ${job.company} posting caught my attention. “${detail}”`),
    block(`I'd like to hear how the team would define a good first result on that work. I'm happy to talk through how I approached this kind of problem.`),
    block('Best,'), block(person.name, 'p', 'signature')];
  return { blocks, selected: facts.map(fact => fact.ref) };
}

const escapeHTML = value => value.replace(/[&<>"']/g, char =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
const renderBlock = ({ items, text, tag, className }) =>
  `<${tag}${className ? ` class="${className}"` : ''}>${items ? items.map(renderBlock).join('\n') : escapeHTML(text)}</${tag}>`;
const flatten = blocks => blocks.flatMap(item => item.items ? flatten(item.items) : [item.text]);

const styling = `
@page { size: A4; margin: 14mm 16mm; }
body { font: 10pt/1.35 Arial, Helvetica, sans-serif; color: #111; max-width: 178mm; margin: 0 auto; overflow-wrap: anywhere; }
h1 { font-size: 20pt; line-height: 1.15; margin: 0 0 3px; }
h2 { font-size: 11pt; letter-spacing: .5px; border-bottom: 1.5px solid #111; padding-bottom: 2px; margin: 13px 0 6px; break-after: avoid; }
h3 { font-size: 10.5pt; margin: 0; break-after: avoid; }
p { margin: 0 0 4px; }
.contact, .meta { color: #333; }
.contact { margin-bottom: 12px; }
.role { margin-bottom: 8px; break-inside: avoid; }
ul { margin: 3px 0 0; padding-left: 18px; }
li { margin-bottom: 2px; }
.letter { max-width: 166mm; font-size: 11pt; line-height: 1.5; }
.letter h2 { font-size: 12pt; letter-spacing: 0; margin-bottom: 16px; }
.letter p { margin: 0 0 12px; }
.signature { font-weight: bold; }
`;

function renderDocument(draft, kind, person) {
  const text = flatten(draft.blocks).join('\n') + '\n';
  const title = person.name + (kind === 'cv' ? ' - CV' : ' - Cover Letter');
  const html = `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<title>${escapeHTML(title)}</title><style>${styling}</style>
</head><body class="${kind}">${draft.blocks.map(renderBlock).join('\n')}</body></html>\n`;
  return { ...draft, text, html };
}

function runLint(file) {
  const result = spawnSync(process.execPath, [lintScript, file], { encoding: 'utf8', timeout: 5000, windowsHide: true });
  if (result.status !== 0) throw new Error('Application document failed mechanical lint');
  return { status: /^PASS-WITH-FLAGS\b/m.test(result.stdout) ? 'pass-with-flags' : 'pass', output: result.stdout };
}

const comparable = value => value.normalize('NFKC').replace(/[\s\u00AD]/gu, '');

async function checkPdf(bytes, draft, maxPages) {
  const document = await getDocumentProxy(new Uint8Array(bytes), { disableFontFace: true });
  try {
    const { totalPages, text } = await extractText(document, { mergePages: true });
    if (totalPages < 1 || totalPages > maxPages) throw new Error(`Application PDF exceeds the ${maxPages}-page limit`);
    const actualText = comparable(text);
    if (flatten(draft.blocks).some(line => !actualText.includes(comparable(line)))) {
      throw new Error('Application PDF text is missing or clipped');
    }
    for (let index = 1; index <= totalPages; index++) {
      const page = await document.getPage(index);
      const { width, height } = page.getViewport({ scale: 1 });
      const { items } = await page.getTextContent();
      const words = items.filter(item => item.str?.trim());
      if (!words.length || words.some(item => {
        const x = item.transform[4];
        const y = item.transform[5];
        return x < 1 || y < 1 || x + item.width > width || y + item.height > height;
      })) throw new Error('Application PDF text overflows the printable page');
    }
    return { pages: totalPages, text: 'pass', clipping: 'pass' };
  } finally {
    await document.loadingTask.destroy();
  }
}

async function renderFiles(stage, drafts, timeout) {
  const { chromium } = await import('playwright');
  const browser = await chromium.launch({ headless: true, timeout });
  const output = {};
  try {
    const context = await browser.newContext({ offline: true, serviceWorkers: 'block', viewport: { width: 794, height: 1123 } });
    await context.route('**/*', route => route.abort());
    const page = await context.newPage();
    page.setDefaultTimeout(timeout);
    for (const [kind, draft] of Object.entries(drafts)) {
      const base = kind === 'cv' ? 'CV' : 'Cover Letter';
      const txt = base + '.txt', html = base + '.html', pdf = base + '.pdf';
      const textPath = path.join(stage, txt);
      await writeFile(textPath, draft.text, { flag: 'wx' });
      const lint = runLint(textPath);
      await page.setContent(draft.html, { waitUntil: 'load' });
      await page.emulateMedia({ media: 'print' });
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
      if (overflow) throw new Error('Application document exceeds the printable width');
      const bytes = await page.pdf({ preferCSSPageSize: true, displayHeaderFooter: false, printBackground: false, timeout });
      const quality = await checkPdf(bytes, draft, kind === 'cv' ? 2 : 1);
      await writeFile(path.join(stage, html), draft.html, { flag: 'wx' });
      await writeFile(path.join(stage, pdf), bytes, { flag: 'wx' });
      output[kind] = { files: { pdf, html, txt }, sha256: hash(bytes), quality: { ...quality, overflow: 'pass', lint: lint.status, lintOutput: lint.output } };
    }
  } finally {
    await browser.close();
  }
  return output;
}

async function artifactDirectory(root, relative) {
  const target = localPath(root, relative);
  let current = root;
  for (const component of path.relative(root, target).split(path.sep)) {
    current = path.join(current, component);
    try {
      if (!(await lstat(current)).isDirectory()) throw new Error('Application artifact path must use local directories');
    } catch (error) {
      if (error.code === 'ENOENT') break;
      throw error;
    }
  }
  return target;
}

export async function prepareApplication({ root, candidate, config }) {
  const { factsFile, profileFile, voiceFile, archetype, coverLetter = true } = config.preparation;
  requiredText(candidate.id, 'Candidate ID');
  const job = {
    company: requiredText(candidate.company, 'Job company'),
    title: requiredText(candidate.title, 'Job title'),
    description: readableDescription(requiredText(candidate.description, 'Job description')),
  };
  const candidateDir = `${config.stateDir}/artifacts/${hash(candidate.id)}`;
  const run = randomUUID();
  const finalDir = `${candidateDir}/${run}`;
  const stage = await artifactDirectory(root, `${candidateDir}/.${run}.tmp`);
  const selectedArchetype = chooseArchetype(archetype, job.title);
  const inputs = await Promise.all(Object.entries({ facts: factsFile, profile: profileFile, voice: voiceFile })
    .map(async ([label, file]) => {
      try {
        return [label, { file, bytes: await readFile(localPath(root, file)) }];
      } catch {
        throw new Error(`Could not read required ${label} file`);
      }
    }));
  const sources = Object.fromEntries(inputs);
  const person = identity(sources.profile.bytes.toString('utf8'));
  const facts = catalogue(sources.facts.bytes.toString('utf8'), selectedArchetype);
  const voice = supportedVoice(sources.voice.bytes.toString('utf8'));
  const evidence = await chooseEvidence(facts, job, selectedArchetype, config.model);
  const drafts = { cv: renderDocument(composeCV(person, facts, evidence), 'cv', person) };
  if (coverLetter) {
    drafts.letter = renderDocument(composeLetter(person, facts, evidence, job), 'letter', person);
  }
  for (const [kind, draft] of Object.entries(drafts)) checkVoice(draft.text, voice, kind);
  const inputsHash = Object.fromEntries(inputs.map(([label, { file, bytes }]) => [label, { file, sha256: hash(bytes) }]));
  inputsHash.job = { sha256: hash(JSON.stringify({ id: candidate.id, company: candidate.company,
    title: candidate.title, description: candidate.description, url: candidate.url })) };
  inputsHash.preparationPolicy = { sha256: hash(JSON.stringify({ archetype, selectedArchetype,
    coverLetter, ranking: evidence.mode })) };
  const manifest = `${finalDir}/manifest.json`;
  await mkdir(stage, { recursive: true });
  try {
    const rendered = await renderFiles(stage, drafts, config.browser?.timeoutMs ?? 10000);
    const paths = Object.fromEntries(Object.entries(rendered).map(([kind, { files }]) =>
      [kind, Object.fromEntries(Object.entries(files).map(([format, name]) => [format, `${finalDir}/${name}`]))]));
    for (const [, { file, bytes }] of inputs) {
      if (hash(await readFile(localPath(root, file))) !== hash(bytes)) throw new Error('Prepared source changed during rendering; preparation must be repeated');
    }
    const record = {
      version: 1, candidateId: candidate.id, archetype: selectedArchetype, provenance: 'automated', ranking: evidence.mode,
      inputs: inputsHash, documents: paths,
      selectedFacts: Object.fromEntries(Object.entries(drafts).map(([kind, draft]) => [kind, draft.selected])),
      qualityChecks: Object.fromEntries(Object.entries(rendered).map(([kind, item]) => [kind, item.quality])),
      voiceMethod: 'bounded-prose-constraints-and-mechanical-lint',
      voicePolicy: { id: voice.id, limits: voice.limits, checks: 'pass' },
      factPolicy: facts.policy,
    };
    await writeFile(path.join(stage, 'manifest.json'), JSON.stringify(record, null, 2) + '\n', { flag: 'wx' });
    await rename(stage, await artifactDirectory(root, finalDir));
    return { answers: {}, documents: Object.values(paths).map(files => files.pdf), manifest,
      sourceHashes: Object.fromEntries(inputs.map(([label]) => [label, inputsHash[label]])),
      documentHashes: Object.entries(rendered).map(([kind, item]) => [paths[kind].pdf, item.sha256]) };
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}
