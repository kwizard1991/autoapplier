import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { checkHistory, historyKey } from '../history.mjs';

const tracker = 'tracker-MASTER.json';
const ledger = 'state/dead-leads.md';
const origin = 'https://forms.example.test';
const job = (company, id = 'new', title = 'Research Lead') => ({ company, title, url: `${origin}/jobs/${id}` });
const row = (company, stage, notes = '', extra = {}) => ({ ...job(company, 'earlier'), role: 'Research Lead', stage, notes, ...extra });
const decision = (date, candidate, reason) => `- ${date} | ${candidate.company} | ${candidate.title} | ${candidate.url} | ${reason}`;

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'application-history-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'state'));
  const put = (path, data) => writeFileSync(join(root, path), typeof data === 'string' ? data : JSON.stringify(data));
  put(tracker, []);
  return { root, put };
}

test('uses current tracker data, active stages and confirmed undated evidence', t => {
  const { root, put } = fixture(t);
  const applicant = job('Fictional Foundry');
  assert.equal(checkHistory(root, applicant), null);
  put(tracker, [
    row(applicant.company, 'Applied'),
    row('Fictional Archive', 'Rejected', 'NOT A REAL REJECTION - applied and received an offer, which applicant declined.'),
    row('Fictional Atelier', 'Rejected', 'Rejected. Founder-track programme (pre-tracker). OFF-LIMITS under one-application-per-company.'),
    row('Fictional Pier', 'Rejected', 'Inbox reconcile 2025-01-03. 12-10 rejection; no confirmation found.'),
    row('Fictional Watch', 'Shortlist', 'Watch row, no application sent.'),
    row('Fictional Draft', 'Rejected', 'NOT A REAL REJECTION - never applied.'),
  ]);
  for (const candidate of [applicant, job('Fictional Archive'), job('Fictional Atelier'), job('Fictional Pier')]) {
    const result = checkHistory(root, candidate);
    assert.equal(result?.status, 'rejected');
    assert.match(result.reason, /tracker-MASTER\.json.*appl/i);
  }
  assert.equal(checkHistory(root, job('Fictional Watch')), null);
  assert.equal(checkHistory(root, job('Fictional Draft'))?.status, 'needs-input');
  assert.equal(checkHistory(root, job('Fictional Draft', 'other', 'Other Engineer')), null);
});

test('matches explicit alias groups and the compatibility rule for tracker qualifiers', t => {
  const { root, put } = fixture(t);
  put(tracker, [
    row('Fictional Loom', 'Applied'),
    row('Fictional Studio (Editing)', 'Applied'),
  ]);
  put('aliases.json', { version: 1, groups: [{ canonical: 'Fictional Loom', aliases: ['Fictional Textile'] }] });
  const config = { aliasesFile: 'aliases.json' };
  assert.equal(historyKey(root, ' Fictional   Textile ', config), historyKey(root, 'Fictional Loom', config));
  assert.equal(checkHistory(root, job('Fictional Textile')), null);
  for (const company of ['Fictional Textile', 'Fictional Studio']) {
    assert.equal(checkHistory(root, job(company), config)?.status, 'rejected');
  }
  assert.equal(checkHistory(root, job('Fictional Textile Holdings'), config), null);
  put('aliases.json', { version: 1, groups: [
    { canonical: 'Fictional Loom', aliases: ['Fictional Textile'] },
    { canonical: 'Fictional Studio', aliases: ['Fictional Textile'] },
  ] });
  assert.equal(checkHistory(root, job('Fictional Textile'), config)?.status, 'needs-input');
});

test('company reopenings do not lift an independent posting exclusion or any past application', t => {
  const { root, put } = fixture(t);
  const old = job('Fictional Horizon', 'earlier');
  const newer = job(old.company);
  put(ledger, [
    decision('2025-02-01', old, 'SKIPPED by owner, company-level: do not apply.'),
    decision('2025-01-01', old, 'SKIPPED by owner, role-level, NOT a company ban. Contract is specific to this posting.'),
  ].join('\n'));
  put('owner.md', decision('2025-02-03', newer, 'REOPENED by owner, company-level: allow future roles.'));
  const config = { decisionFiles: ['owner.md'] };
  assert.equal(checkHistory(root, newer)?.status, 'rejected');
  assert.equal(checkHistory(root, newer, config), null);
  assert.equal(checkHistory(root, { ...old, url: `${old.url}/?utm_medium=listing#apply` }, config)?.status, 'rejected');
  put(tracker, [row(old.company, 'Interview')]);
  assert.equal(checkHistory(root, newer, config)?.status, 'rejected');
  assert.match(checkHistory(root, newer, config).reason, /tracker-MASTER\.json/);
});

test('treats original source links as evidence and keeps requisition parameters distinct', t => {
  const { root, put } = fixture(t);
  const old = { ...job('Fictional Record'), url: `${origin}/jobs?jobId=1` };
  const current = { ...old, url: `${origin}/jobs?jobId=2` };
  put('state/dead-postings-2025-01-01.md', decision('2025-01-01', old, 'KILLED: language requirement specific to the role.'));
  assert.equal(checkHistory(root, old)?.status, 'rejected');
  assert.equal(checkHistory(root, current), null);
  assert.equal(checkHistory(root, { ...current, provenance: { leadUrl: old.url } })?.status, 'rejected');
});

test('distinguishes a shortlist no-apply note from a role-specific declined tracker row', t => {
  const { root, put } = fixture(t);
  put(tracker, [
    row('Fictional Maps', 'Shortlist', 'Owner decision: put this company on the no-apply list.'),
    row('Fictional Prints', 'Rejected', 'Owner declined after reading JD: not a desired role. NOT an employer rejection; no application submitted.', { link: job('Fictional Prints', 'earlier').url }),
  ]);
  assert.equal(checkHistory(root, job('Fictional Maps'))?.status, 'rejected');
  assert.equal(checkHistory(root, job('Fictional Prints', 'earlier'))?.status, 'rejected');
  assert.equal(checkHistory(root, job('Fictional Prints')), null);
});

test('pauses for unresolved scope, a contradictory tracker row and conflicting ledger decisions', t => {
  const { root, put } = fixture(t);
  const unclear = job('Fictional Museum');
  const conflicting = job('Fictional Gallery');
  put(tracker, [row('Fictional Hall', 'Applied', 'Never applied.')]);
  put(ledger, [
    decision('2025-01-01', unclear, 'SKIPPED by owner. Scope undecided.'),
    decision('2025-01-01', conflicting, 'SKIPPED by owner, company-level: do not apply.'),
    decision('2025-01-01', conflicting, 'REOPENED by owner, company-level: allow future roles.'),
  ].join('\n'));
  for (const company of [unclear.company, conflicting.company, 'Fictional Hall']) {
    assert.equal(checkHistory(root, job(company))?.status, 'needs-input');
  }
  assert.equal(checkHistory(root, job('Fictional Unrelated')), null);
});

test('pauses on a malformed history input and a missing explicitly configured ledger', t => {
  const { root, put } = fixture(t);
  const candidate = job('Fictional Canopy');
  assert.equal(checkHistory(root, candidate, { decisionFiles: ['missing.md'] })?.status, 'needs-input');
  put(ledger, '- 2025-02-30 | Fictional Canopy | Research Lead | records missing');
  assert.equal(checkHistory(root, candidate)?.status, 'needs-input');
  put(ledger, '# No decisions');
  put(tracker, '{');
  assert.equal(checkHistory(root, candidate)?.status, 'needs-input');
});

test('preserves application records with current receipt proof after earlier unsent drafts', t => {
  const { root, put } = fixture(t);
  const candidate = job('Fictional Montage');
  put(tracker, [row(candidate.company, 'Applied', 'Draft prepared, not submitted. CURRENT STATUS: Submitted successfully 2025-01-03 with verified receipt.', { applied: '2025-01-03' })]);
  assert.equal(checkHistory(root, candidate)?.status, 'rejected');
});

test('checks recorded ownership evidence against the current tracker', t => {
  const { root, put } = fixture(t);
  const candidate = job('Fictional Clockwork');
  put(ledger, decision('2025-01-03', candidate, 'KILLED: company-level, ownership: Fictional Clockwork Holdings is tracked.'));
  put(tracker, [row('Fictional Clockwork Holdings', 'Shortlist')]);
  assert.equal(checkHistory(root, candidate)?.status, 'needs-input');
});
