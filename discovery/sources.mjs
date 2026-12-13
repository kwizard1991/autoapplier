import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { httpUrl, normalizeIdentity } from '../shared/contracts.mjs';

export async function boundedRead(file, maxBytes) {
  if ((await stat(file)).size > maxBytes) throw new Error('Input exceeds maxResponseBytes');
  const text = await readFile(file, 'utf8');
  if (Buffer.byteLength(text) > maxBytes) throw new Error('Input exceeds maxResponseBytes');
  return text.replace(/^\uFEFF/u, '');
}
export function parseCsv(text) {
  const rows = []; let row = [], cell = '', quoted = false, closed = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') { cell += '"'; i++; }
      else if (c === '"') { quoted = false; closed = true; }
      else cell += c;
    } else if (c === '"') {
      if (cell || closed) throw new Error('Malformed CSV quote');
      quoted = true;
    } else if (c === ',' || c === '\n' || c === '\r') {
      row.push(cell); cell = ''; closed = false;
      if (c !== ',') { if (row.some(x => x.trim())) rows.push(row); row = []; if (c === '\r' && text[i + 1] === '\n') i++; }
    } else { if (closed) throw new Error('Malformed CSV after quote'); cell += c; }
  }
  if (quoted) throw new Error('Unterminated CSV quote');
  row.push(cell); if (row.some(x => x.trim())) rows.push(row);
  if (!rows.length) throw new Error('CSV header required');
  const aliases = new Map([['job title','title'],['role','title'],['location(s)','location'],['url','linkedin_url'],['linkedin url','linkedin_url'],['linkedin job','linkedin_url'],['careers page','careersUrl'],['careers url','careersUrl'],['careersurl','careersUrl'],['company website','companyUrl'],['website','companyUrl'],['companyurl','companyUrl']]);
  const headers = rows.shift().map(x => { const name = normalizeIdentity(x); return aliases.get(name) ?? name; });
  if (new Set(headers).size !== headers.length) throw new Error('Duplicate CSV headers');
  for (const required of ['company', 'title', 'location']) if (!headers.includes(required)) throw new Error(`CSV ${required} column required`);
  return rows.map(values => {
    if (values.length !== headers.length) throw new Error('CSV row width mismatch');
    return Object.fromEntries(headers.flatMap((key, index) => ['company','title','location','linkedin_url','careersUrl','companyUrl'].includes(key) ? [[key,values[index]]] : []));
  });
}
export async function loadLeads(file, config) {
  const text = await boundedRead(file, config.maxResponseBytes);
  const leads = path.extname(file).toLowerCase() === '.csv' ? parseCsv(text) : JSON.parse(text);
  if (!Array.isArray(leads) || leads.length > config.maxLeads) throw new Error('Input must be an array within maxLeads');
  return leads.map(lead => {
    if (!lead || typeof lead !== 'object') throw new Error('Invalid lead');
    for (const key of ['company', 'title', 'location']) if (typeof lead[key] !== 'string' || !lead[key].trim()) throw new Error(`Lead ${key} required`);
    const leadUrl = lead.linkedin_url ?? lead.linkedinUrl ?? lead.url ?? '';
    if (leadUrl) httpUrl(leadUrl, 'Lead URL');
    const hints = {};
    for (const key of ['careersUrl','companyUrl']) {
      const value = lead[key];
      if (value !== undefined && value !== null && value !== '') { httpUrl(value, key); hints[key] = value; }
    }
    return { company: lead.company.trim(), title: lead.title.trim(), location: lead.location.trim(), leadUrl, ...hints };
  });
}
export async function collectSource(source, root, config) {
  if (source.kind === 'file') {
    const file = path.resolve(root, source.file);
    const postings = JSON.parse(await boundedRead(file, config.maxResponseBytes));
    if (!Array.isArray(postings) || postings.length > config.maxPostings) throw new Error('Postings must be an array within maxPostings');
    return { postings, sourceUrl: pathToFileURL(file).href };
  }
  const sourceUrl = `https://boards-api.greenhouse.io/v1/boards/${encodeURIComponent(source.board)}/jobs?content=true`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), config.timeoutMs);
  try {
    const response = await fetch(sourceUrl, { signal: controller.signal, redirect: 'error' });
    if (!response.ok) throw new Error(`Feed HTTP ${response.status}`);
    if (Number(response.headers.get('content-length')) > config.maxResponseBytes) throw new Error('Feed exceeds maxResponseBytes');
    let bytes = 0; const chunks = [];
    for await (const chunk of response.body) {
      bytes += chunk.length;
      if (bytes > config.maxResponseBytes) throw new Error('Feed exceeds maxResponseBytes');
      chunks.push(chunk);
    }
    const feed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!Array.isArray(feed.jobs) || feed.jobs.length > config.maxPostings) throw new Error('Feed jobs invalid or exceeds maxPostings');
    // Updated timestamps and prose are not proof of publication date or language requirements.
    return { sourceUrl, postings: feed.jobs.map(job => ({id: String(job.id), title: job.title, location: job.location?.name, url: job.absolute_url, description: job.content ?? ''})) };
  } finally { clearTimeout(timer); }
}
