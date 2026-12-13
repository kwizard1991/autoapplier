import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { httpUrl, normalizeIdentity } from '../shared/contracts.mjs';
import { localPath, readJSON } from './config.mjs';
import { atomicJSON } from './state.mjs';

const tracker = 'tracker-MASTER.json';
const ledger = 'state/dead-leads.md';
const postingLedger = /^dead-postings-\d{4}-\d{2}-\d{2}\.md$/;
const activeStages = new Set(['Applied', 'Interview', 'Offer']);
const stages = new Set(['Lead', 'Shortlist', 'Rejected', ...activeStages]);

const nameKey = name => normalizeIdentity(name);
// Match tracker rows such as "Example Workshop (Research)" to their base name.
const trackerKey = name => normalizeIdentity(nameKey(name).replace(/\s*\([^)]*\)\s*$/u, ''));
const hasName = value => typeof value === 'string' && Boolean(nameKey(value));

function sourceJSON(root, source) {
  try {
    return readJSON(localPath(root, source));
  } catch {
    throw new Error(source + ' could not be read as JSON');
  }
}

function identityKeys(root, config) {
  const keys = new Map();
  const resolve = name => keys.get(nameKey(name)) ?? keys.get(trackerKey(name)) ?? trackerKey(name);
  const savedFile = localPath(root, 'state/.application-identities.json');
  if (existsSync(savedFile)) {
    const saved = readJSON(savedFile);
    if (saved?.version !== 1 || !Array.isArray(saved.groups)) throw new Error('Invalid recorded application identities');
    for (const group of saved.groups) {
      if (!hasName(group?.canonical) || !Array.isArray(group.aliases) || group.aliases.some(name => !hasName(name))) throw new Error('Invalid recorded application identity group');
      const names = [group.canonical, ...group.aliases];
      const key = nameKey(group.canonical);
      for (const name of names) {
        const normalized = nameKey(name);
        if (keys.has(normalized) && keys.get(normalized) !== key) {
          throw new Error('Recorded identities contain contradictory company relationships');
        }
        keys.set(normalized, key);
      }
    }
  }
  resolve.groups = () => [...new Set(keys.values())].map(canonical => ({ canonical,
    aliases: [...keys].filter(([name, key]) => key === canonical && name !== canonical).map(([name]) => name) }));
  if (config.aliasesFile === undefined) return resolve;

  const source = config.aliasesFile;
  const { version, groups } = sourceJSON(root, source) ?? {};
  if (version !== 1 || !Array.isArray(groups)) throw new Error(source + ' requires alias groups at version 1');
  const claimed = new Set();
  const established = new Map(keys);
  for (const group of groups) {
    if (!hasName(group?.canonical) || !Array.isArray(group.aliases) || group.aliases.some(alias => !hasName(alias))) {
      throw new Error(source + ' contains an invalid company alias group');
    }
    const names = [group.canonical, ...group.aliases];
    const normalized = names.map(nameKey);
    const canonicalKey = resolve(group.canonical);
    for (const name of names) {
      const prior = established.get(nameKey(name)) ?? established.get(trackerKey(name));
      if (prior && prior !== canonicalKey) throw new Error(source + ' contradicts a recorded company alias relationship');
    }
    if (new Set(normalized).size !== normalized.length || normalized.some(key => claimed.has(key))) {
      throw new Error(source + ' contains overlapping or contradictory company aliases');
    }
    const related = new Set(names.map(resolve));
    for (const [name, previous] of keys) if (related.has(previous)) keys.set(name, canonicalKey);
    for (const name of normalized) {
      claimed.add(name);
      keys.set(name, canonicalKey);
    }
  }
  return resolve;
}

export function rememberHistoryAliases(root, config = {}) {
  const identify = identityKeys(root, config);
  atomicJSON(localPath(root, 'state/.application-identities.json'), { version: 1, groups: identify.groups() });
}

export function historyKey(root, name, historyConfig = {}) {
  if (!hasName(name)) throw new Error('Company identity is missing');
  return identityKeys(root, historyConfig)(name);
}

function dateOnly(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const date = new Date(value + 'T00:00:00Z');
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value ? value : null;
}

export function postingURL(value) {
  try {
    const url = httpUrl(value);
    url.hash = '';
    url.pathname = url.pathname.replace(/\/+$/u, '') || '/';
    for (const key of [...url.searchParams.keys()]) {
      if (/^utm_/i.test(key)) url.searchParams.delete(key);
    }
    url.searchParams.sort();
    return url.href;
  } catch {
    return null;
  }
}

const noSubmission = /\b(?:never applied|not a real rejection|not an? (?:employer|actual) rejection|dead lead|nothing (?:was )?(?:ever )?(?:sent|submitted)|no application (?:was )?(?:ever )?(?:sent|submitted)|not (?:yet )?(?:applied|submitted)|never (?:sent|submitted)|sent nothing)\b/i;
const allNoSubmissions = new RegExp(noSubmission.source, 'ig');
const actualApplication = /\b(?:applied (?:before|to|on|in|a few|and|pre-tracker)|application (?:was |has been )?(?:successfully )?(?:sent|submitted|received)|application (?:having been sent|receipt)|received an offer|made an offer|employer rejection|real rejection|rejected by|rejection (?:from|email|received)|inbox reconcile[\s\S]*?\b(?:rejection|confirmation)\b|rejected\.[\s\S]*?\b(?:pre-tracker|one-application-per-company)\b)\b/i;
const submissionProof = /\b(?:received an offer|made an offer|having been sent|inbox reconcile[\s\S]*?\b(?:rejection|confirmation)\b|confirmed on|confirmed successful submission|later submitted|(?:successfully (?:sent|submitted|applied)|submitted successfully)|application (?:received|submitted)|already submitted|success page)\b/i;
const uncertainApplication = /\b(?:submission[- ]unknown|(?:submission|application) (?:outcome|status) (?:is )?(?:unknown|uncertain|unconfirmed)|no (?:receipt|confirmation) confirmed|(?:submit attempt|click)[\s\S]*?\b(?:no receipt|no confirmation|verification pending))\b/i;
const noApply = /\b(?:no[- ]?apply|non[- ]?apply|not[- ]to[- ]apply)\s+list\b|\bdo not apply (?:to (?:this|the) company|(?:to )?any (?:future )?roles)\b/i;
const scopeUnknown = /\b(?:scope (?:is )?(?:undecided|unknown|uncertain|unconfirmed|ambiguous)|scope-unconfirmed)\b/i;
const companyScope = /\b(?:company[- ](?:level|wide|ban|scope)|employer[- ]wide|all (?:future )?(?:company )?roles|any (?:future )?(?:company )?roles)\b/i;
const postingScope = /\b(?:posting[- ](?:level|only|specific|scope)|role[- ](?:level|only|specific|scope)|only (?:this|the named) (?:posting|role|requisition))\b/i;
const negatedScope = /\bnot (?:an? )?(?:company[- ](?:level|wide|ban|scope)|role[- ](?:level|only|specific|scope)|posting[- ](?:level|only|specific|scope))\b/g;
const ownerDecision = /\b(?:(?:skipped|passed) by (?:the )?owner|(?:skipped|passed) by owner|owner (?:decision|declined)|owner (?:says he cannot apply|declined))\b/i;
const ownerReopening = /^\s*(?:(?:reopened|overruled) by (?:the )?(?:owner|owner)\b|reopened\s*(?=[:,]|$))/i;

function explicitScope(text) {
  const cleaned = text.toLowerCase().replace(negatedScope, '');
  const company = companyScope.test(cleaned);
  const posting = postingScope.test(cleaned);
  if (scopeUnknown.test(cleaned) || (company && posting)) return 'uncertain';
  return company ? 'company' : posting ? 'posting' : null;
}

function conflictingSubmission(notes, submitted, proof) {
  const withoutDraftNotes = notes
    .replace(/\b(?:kept|draft only),\s*not submitted\b/gi, '')
    .replace(/\bother role,\s*never sent\b/gi, '');
  return (submitted && noSubmission.test(withoutDraftNotes) && !proof)
    || (uncertainApplication.test(notes) && !proof);
}

export function confirmedUnsent(row) {
  if (row.stage !== 'Rejected' || row.applied || typeof row.notes !== 'string') return false;
  const positive = row.notes.replace(allNoSubmissions, '');
  return noSubmission.test(row.notes) && !actualApplication.test(positive) &&
    !submissionProof.test(positive) && !uncertainApplication.test(row.notes);
}

function trackerEvidence(rows, identify, key) {
  const evidence = { applications: [], uncertain: [], decisions: [] };
  for (const [index, row] of rows.entries()) {
    if (!hasName(row?.company)) throw new Error(tracker + ' entry ' + (index + 1) + ' has no company identity');
    const source = tracker + ' entry ' + (index + 1);
    const notes = row.notes ?? '';
    const hasDate = row.applied != null && row.applied !== '';
    const dated = hasDate && dateOnly(row.applied);
    if (typeof notes !== 'string' || !stages.has(row.stage) || (hasDate && !dated)) {
      if (identify(row.company) === key) evidence.uncertain.push(source + ' has malformed application history');
      continue;
    }
    if (identify(row.company) !== key) continue;
    if (/\b(?:name|identity) (?:is )?unconfirmed\b/i.test(notes)) {
      evidence.uncertain.push(source + ' records an application with unconfirmed employer identity');
      continue;
    }

    const unsent = noSubmission.test(notes);
    const positive = notes.replace(allNoSubmissions, '');
    const proof = submissionProof.test(positive);
    const submitted = dated || activeStages.has(row.stage) || proof || actualApplication.test(positive);
    if (conflictingSubmission(notes, submitted, proof)) {
      evidence.uncertain.push(source + ' contains contradictory or uncertain submission evidence');
    } else if (submitted) {
      evidence.applications.push(source + ' records a prior application');
    } else if (row.stage === 'Rejected' && !unsent) {
      evidence.uncertain.push(source + ' has a Rejected stage without a clear submission history');
    }

    const explicit = explicitScope(notes);
    const reopened = ownerReopening.test(notes);
    const owner = ownerDecision.test(notes) || noApply.test(notes);
    const trackerPolicy = unsent && /^held back on hours dealbreaker\b/i.test(notes);
    if (reopened || owner || trackerPolicy || explicit === 'company' || explicit === 'uncertain') {
      const inferred = noApply.test(notes) || trackerPolicy ? 'company'
        : /\b(?:not a desired role|declined .*after reading (?:the )?JD)\b/i.test(notes) ? 'posting' : 'uncertain';
      const scope = explicit ?? inferred;
      const dates = [...new Set((notes.match(/\b\d{4}-\d{2}-\d{2}\b/g) ?? []).map(dateOnly).filter(Boolean))];
      evidence.decisions.push({
        source, scope, date: dates.length === 1 ? dates[0] : null,
        action: reopened ? 'reopen' : owner ? 'owner exclusion' : 'policy exclusion',
        role: row.role, urls: [postingURL(row.link)].filter(Boolean),
      });
    } else if (unsent && row.stage === 'Rejected') {
      const url = postingURL(row.link);
      const dates = [...new Set((notes.match(/\b\d{4}-\d{2}-\d{2}\b/g) ?? []).map(dateOnly).filter(Boolean))];
      evidence.decisions.push({ source, scope: 'posting', date: dates.length === 1 ? dates[0] : null, action: 'posting exclusion', role: row.role, urls: url ? [url] : [] });
    }
  }
  return evidence;
}

function decisionSources(root, fileNames) {
  if (!Array.isArray(fileNames) || fileNames.some(file => !hasName(file))) {
    throw new Error('history.decisionFiles requires relative paths');
  }
  let stateEntries = [];
  try {
    stateEntries = readdirSync(localPath(root, 'state'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw new Error('state decision ledgers could not be read');
  }
  const canonical = stateEntries.filter(name => name === 'dead-leads.md' || postingLedger.test(name)).map(name => 'state/' + name);
  return [...new Map([...canonical, ...fileNames].map(file => [localPath(root, file), file])).values()];
}

// These documented ledger prefixes carry policy scope. Prose containing a keyword
// such as "contract" or "tracked" is insufficient to exclude the whole employer.
const clearCompanyPolicy = /^(?:killed:\s*(?:company[- ]level\b|culture\b|hours\b|grind (?:culture|language)\b|glassdoor .*hours dealbreaker\b|recruiting (?:intermediary|agency)\b|recruitment agency\b|defen[cs]e employer\b)|excluded from agent-sourced batch:\s*repeated.*(?:expectations|hours)|not picked:\s*hours\/culture exclusion\b)/i;
const clearPostingReason = /^(?:dead\b|stale\b|(?:location excluded|german required|closed|unverifiable)\b)|\b(?:german (?:required|mandatory)|(?:requires|requiring) (?:[a-z ]{0,16} )?(?:german|a phd)|(?:posting|job) (?:is )?(?:closed|stale|expired)|salary|off-profile|seniority|location|no longer|contract role|unmet hard requirements)\b/i;
const trackedOwnership = /^(?:killed:\s*company[- ]level,\s*ownership:|killed:\s*part of .*one application per company)/i;

function ledgerScope(role, reason, roleLedger, reopened, owner) {
  const explicit = explicitScope(role + ' ' + reason);
  if (explicit) return explicit;
  if (roleLedger || /\bnot a company ban\b/i.test(reason)) return 'posting';
  if (/^\(?all(?: [^.]+)? roles\b/i.test(role) || noApply.test(reason)
    || /^skipped by owner\b|^excluded:\s*owner says he cannot apply\b|^killed:\s*tracked as .*skipped by owner\b/i.test(reason)) return 'company';
  if (reopened || owner) return 'uncertain';
  if (clearCompanyPolicy.test(reason)) return 'company';
  return clearPostingReason.test(reason) ? 'posting' : 'uncertain';
}

function ledgerEvidence(root, files, identify, key) {
  const evidence = { applications: [], decisions: [] };
  for (const file of files) {
    let content;
    try {
      content = readFileSync(localPath(root, file), 'utf8');
    } catch {
      throw new Error(file + ' could not be read as a decision ledger');
    }
    const roleLedger = /(?:^|\/)dead-postings-\d{4}-\d{2}-\d{2}\.md$/.test(file.replaceAll('\\', '/'));
    let inFence = false;
    for (const [index, line] of content.split(/\r?\n/).entries()) {
      if (/^\s*(?:~~~|\x60\x60\x60)/.test(line)) inFence = !inFence;
      if (inFence || !/^\s*[-*]\s+(?:\d{4}[-/]|\S+\s+\|\s+)/.test(line)) continue;
      const source = file + ':' + (index + 1);
      const [date, company, role, link, ...reasonParts] = line.trim().slice(1).trim().split(/\s+\|\s+/u);
      const reason = reasonParts.join(' | ');
      if (!dateOnly(date) || !hasName(company) || !hasName(link) || !reason) {
        if (!hasName(company) || identify(company) === key) throw new Error(source + ' has a malformed decision row');
        continue;
      }
      if (identify(company) !== key) continue;

      const reopened = ownerReopening.test(reason);
      if (/^applied \d{4}-\d{2}-\d{2}\b|^killed:\s*already applied\b|^overruled by .*:\s*applied \d{4}-\d{2}-\d{2}\b/i.test(reason) && !noSubmission.test(reason)) {
        evidence.applications.push(source + ' records a prior application');
        continue;
      }

      const owner = ownerDecision.test(reason) || noApply.test(reason);
      const scope = ledgerScope(role, reason, roleLedger, reopened, owner);
      const urls = (link.match(/https?:\/\/[^\s<>"\])]+/giu) ?? []).map(postingURL).filter(Boolean);
      evidence.decisions.push({
        source, date, scope, role, urls,
        action: reopened ? 'reopen' : owner ? 'owner exclusion' : scope === 'company' ? 'policy exclusion' : 'posting exclusion',
        requiresApplication: scope === 'company' && trackedOwnership.test(reason),
      });
    }
  }
  return evidence;
}

function latestDecision(decisions) {
  const dated = decisions.filter(item => item.date);
  const date = dated.map(item => item.date).sort().at(-1);
  const latest = decisions.filter(item => !item.date || item.date === date);
  const opened = latest.find(item => item.action === 'reopen');
  const exclusions = latest.filter(item => item.action !== 'reopen');
  const blocked = exclusions.find(item => !item.requiresApplication) ?? exclusions[0];
  if (opened && blocked) return { status: 'needs-input', reason: opened.source + ' conflicts with ' + blocked.source + ' for the same scope' };
  if (blocked?.requiresApplication) {
    return { status: 'needs-input', reason: blocked.source + ' cites ownership without a matching recorded application' };
  }
  if (blocked) return { status: 'rejected', reason: blocked.source + ' records an exclusion for this ' + blocked.scope + ' (' + blocked.action + ')' };
  return null;
}

function listingURL(value) {
  const url = postingURL(value);
  if (!url) return null;
  const { pathname, search } = new URL(url);
  return search || pathname.split('/').filter(Boolean).length > 1 ? url : null;
}

export function postingIdentityURLs(candidate) {
  const careers = postingURL(candidate.provenance?.careersUrl);
  const lead = listingURL(candidate.provenance?.leadUrl);
  return [...new Set([postingURL(candidate.url), lead && lead !== careers ? lead : null].filter(Boolean))];
}

export function checkHistory(root, candidate, historyConfig = {}) {
  try {
    const identify = identityKeys(root, historyConfig);
    const key = identify(candidate.company);
    const url = postingURL(candidate.url);
    if (!key || !url) throw new Error('Candidate history requires a company identity and posting URL');
    const candidateURLs = new Set(postingIdentityURLs(candidate));
    const rows = sourceJSON(root, tracker);
    if (!Array.isArray(rows)) throw new Error(tracker + ' must contain an array of history entries');
    const recorded = trackerEvidence(rows, identify, key);
    const files = decisionSources(root, historyConfig.decisionFiles ?? []);
    const historical = ledgerEvidence(root, files, identify, key);
    const [application] = [...recorded.applications, ...historical.applications];
    if (application) return { status: 'rejected', reason: application };
    if (recorded.uncertain.length) return { status: 'needs-input', reason: recorded.uncertain[0] };

    const decisions = [...recorded.decisions, ...historical.decisions];
    const company = decisions.filter(item => item.scope === 'company');
    const matchingPostings = decisions.filter(item => item.scope === 'posting' && item.urls.some(link => candidateURLs.has(link)));
    const postingReopen = matchingPostings.filter(item => item.action === 'reopen' && item.date)
      .sort((a,b) => b.date.localeCompare(a.date))[0];
    // A later explicit owner exception applies only to its verified posting URL.
    const applicableCompany = postingReopen ? company.filter(item => !item.date || item.date >= postingReopen.date) : company;
    const companyResult = latestDecision(applicableCompany);
    if (companyResult) return companyResult;

    const reopenDate = company.filter(item => item.action === 'reopen').map(item => item.date).filter(Boolean).sort().at(-1);
    const ambiguous = decisions.find(item => item.scope === 'uncertain' && (!reopenDate || !item.date || item.date >= reopenDate));
    if (ambiguous) return { status: 'needs-input', reason: ambiguous.source + ' records a decision with unresolved scope' };

    const roleMatches = item => hasName(item.role) && nameKey(item.role) === nameKey(candidate.title);
    const postings = decisions.filter(item => item.scope === 'posting');
    const postingWithoutURL = postings.find(item => !item.urls.length && roleMatches(item));
    const postingResult = latestDecision(postings.filter(item => item.urls.some(link => candidateURLs.has(link))));
    if (postingResult) return postingResult;
    if (postingWithoutURL) return { status: 'needs-input', reason: postingWithoutURL.source + ' has a matching role without a verifiable posting URL' };
    return null;
  } catch (error) {
    return { status: 'needs-input', reason: 'Company history: ' + error.message };
  }
}
