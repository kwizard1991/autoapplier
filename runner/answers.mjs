import { readFile } from 'node:fs/promises';
import { parse } from 'yaml';
import { localPath } from './config.mjs';

const addressKeys = new Set(['street', 'postal_code', 'city', 'state_region', 'country']);
const profileSections = [
  ['identity', {
    first_name: 'first_name', last_name: 'last_name', full_name: 'full_name', email: 'email',
    phone_display: 'phone', phone_local_digits: 'phone_local_digits',
    phone_country_code: 'phone_country_code', linkedin: 'linkedin', website: 'website',
  }],
  ['form_address', {
    street: 'street', postal: 'postal_code', postal_code: 'postal_code', city: 'city',
    state_region: 'state_region', country: 'country',
  }],
  ['availability', { notice_period: 'notice_period', start: 'start' }],
  ['work_authorization', {
    germany: 'work_authorization_germany', eu: 'work_authorization_eu',
    eu_sponsorship_needed: 'eu_sponsorship_needed',
  }],
];

export function normalizeAnswerKey(value) {
  return value.normalize('NFKC').replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');
}

export function validAnswer(value) {
  if (typeof value !== 'string') return typeof value === 'boolean' || Number.isFinite(value);
  const text = value.normalize('NFKC').trim();
  return text.length > 0 &&
    !/^(?:unknown|unconfirmed|not recorded|not provided|not disclosed|not confirmed|to be confirmed|tbd|ask (?:the )?owner)\b/i.test(text) &&
    !/\b(?:do not list|without asking|otherwise monthly)\b/i.test(text);
}

export async function loadAnswers(root, preparation, overrides = {}) {
  const source = await readFile(localPath(root, preparation.profileFile), 'utf8');
  let profile;
  try {
    profile = parse(source);
  } catch {
    throw new Error('Approved answer profile is invalid YAML');
  }
  if (!profile || typeof profile !== 'object' || Array.isArray(profile)) {
    throw new Error('Approved answer profile must be an object');
  }

  const answers = Object.create(null);
  for (const [section, fields] of profileSections) {
    for (const [sourceKey, key] of Object.entries(fields)) {
      const value = profile[section]?.[sourceKey];
      if (!validAnswer(value)) continue;
      if (Object.hasOwn(answers, key) && answers[key] !== value) {
        throw new Error(`Conflicting approved answers for ${key}`);
      }
      answers[key] = value;
    }
  }
  if (validAnswer(profile.form_dob)) answers.date_of_birth = profile.form_dob;
  for (const [sourceKey, value] of Object.entries(profile.standard_answers ?? {})) {
    const key = normalizeAnswerKey(sourceKey);
    if (key && validAnswer(value) && !addressKeys.has(key) && !Object.hasOwn(answers, key)) {
      answers[key] = value;
    }
  }
  for (const [sourceKey, value] of Object.entries(overrides)) {
    const key = normalizeAnswerKey(sourceKey);
    if (!key || !validAnswer(value)) throw new Error('Per-job answers must contain approved scalar values');
    if (addressKeys.has(key) && answers[key] !== value) {
      throw new Error('Application address must come from the approved form address');
    }
    answers[key] = value;
  }
  return answers;
}
