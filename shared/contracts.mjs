import { createHash } from 'node:crypto';

export const normalizeIdentity = value => String(value ?? '').normalize('NFKC').trim().replace(/\s+/gu, ' ').toLowerCase();
export function candidateId(company, url) {
  const parsed = new URL(url); parsed.hash = '';
  return createHash('sha256').update(`${normalizeIdentity(company)}\n${parsed.href}`).digest('hex').slice(0, 24);
}
export function httpUrl(value, label = 'URL') {
  if (typeof value !== 'string') throw new Error(`${label} must be a URL`);
  const url = new URL(value);
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) throw new Error(`${label} must be HTTP(S) without credentials`);
  return url;
}
export function validateQueue(queue) {
  if (!queue || queue.version !== 1 || !Array.isArray(queue.candidates)) throw new Error('Unsupported candidate queue; version 1 and candidates required');
  const seen = new Set();
  for (const candidate of queue.candidates) {
    for (const key of ['id', 'company', 'title', 'location', 'url']) {
      if (typeof candidate[key] !== 'string' || !candidate[key].trim()) throw new Error(`Candidate ${key} required`);
    }
    httpUrl(candidate.url, 'Candidate url');
    if (seen.has(candidate.id)) throw new Error('Duplicate candidate id');
    seen.add(candidate.id);
  }
  return queue;
}
